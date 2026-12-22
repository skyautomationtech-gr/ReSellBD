import type { Request, Response } from 'express';
import { getMessaging } from 'firebase-admin/messaging';
import { FieldValue, getAdminApp, getAdminAuth, getAdminDb } from './adminApp.js';
import {
  SOLE_SUPER_ADMIN_EMAIL,
  hasValidSuperAdminOtpClaim,
  rateLimit,
  requireSuperAdminWithOtp,
  requireUser,
  sendAuthError,
  sha256Short,
  type VerifiedCaller,
} from './authGuard.js';

const LOGOUT_DEVICE_RATE_LIMIT_MAX = 30;
const LOGOUT_ALL_RATE_LIMIT_MAX = 10;
const TEST_PUSH_RATE_LIMIT_MAX = 5;
const SHOP_NAME_UPDATE_RATE_LIMIT_MAX = 20;
const SHOP_NAME_MIGRATE_RATE_LIMIT_MAX = 10;
const ONE_HOUR_MS = 60 * 60 * 1000;

const ALLOWED_SELF_SHOP_UPDATE_STATUSES = new Set([
  'pending',
  'rejected',
  'resubmitted',
  'needs_correction',
]);

const INVALID_FCM_ERROR_CODES = new Set([
  'messaging/invalid-registration-token',
  'messaging/registration-token-not-registered',
  'messaging/invalid-argument',
]);

class HttpRouteError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sanitizeString(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, maxLen);
}

function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

function normalizeShopName(name: unknown): string {
  if (typeof name !== 'string' || !name) return '';
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function resolveNotificationPrefs(userData: Record<string, any> | undefined): {
  sound: boolean;
  preview: boolean;
} {
  const raw = (userData && userData.notificationPrefs) || {};
  const leg = (userData && userData.notificationPreferences) || {};
  const pickBool = (val: unknown, fallback: boolean): boolean =>
    typeof val === 'boolean' ? val : fallback;

  return {
    sound: pickBool(raw.sound, pickBool(leg.sound, true)),
    preview: pickBool(raw.preview, true),
  };
}

async function authenticateAndRateLimit(
  req: Request,
  res: Response,
  actionKey: string,
  maxRequests: number
): Promise<VerifiedCaller | null> {
  let caller: VerifiedCaller;
  try {
    caller = await requireUser(req);
  } catch (authErr: any) {
    sendAuthError(res, authErr, 'Please sign in again.');
    return null;
  }

  try {
    const limit = await rateLimit(
      `${actionKey}:${sha256Short(caller.uid)}`,
      maxRequests,
      ONE_HOUR_MS,
      'apiRateLimits'
    );
    if (!limit.allowed) {
      res.status(429).json({
        ok: false,
        code: 'rate_limited',
        message: 'Too many requests. Please try again later.',
        retryAfterSeconds: limit.retryAfterSeconds,
      });
      return null;
    }
  } catch (err: any) {
    console.error(`[${actionKey}] Rate limit check error:`, err?.message || err);
    res.status(500).json({
      ok: false,
      code: 'internal',
      message: 'Could not process request. Please try again.',
    });
    return null;
  }

  return caller;
}

async function writeAuditLog(entry: {
  action: string;
  actorId: string;
  targetUid: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    const db = getAdminDb();
    await db.collection('auditLogs').add({
      action: entry.action,
      actorId: entry.actorId,
      actorUid: entry.actorId,
      userId: entry.actorId,
      targetUid: entry.targetUid,
      ...(entry.details ? { details: entry.details } : {}),
      timestamp: FieldValue.serverTimestamp(),
    });
  } catch (auditErr: any) {
    console.warn(`[device:${entry.action}] Failed to write audit log:`, auditErr?.message || auditErr);
  }
}

async function sendPushAndCollectInvalid(
  tokens: string[],
  payload: {
    notification?: { title: string; body: string };
    data?: Record<string, string>;
    sound?: string;
  }
): Promise<{
  successCount: number;
  failureCount: number;
  invalidTokens: string[];
}> {
  const uniqueTokens = Array.from(new Set(tokens.filter((t) => typeof t === 'string' && t.trim().length > 0)));
  if (uniqueTokens.length === 0) {
    return { successCount: 0, failureCount: 0, invalidTokens: [] };
  }

  const messaging = getMessaging(getAdminApp());
  const message: any = {
    tokens: uniqueTokens,
    ...(payload.notification ? { notification: payload.notification } : {}),
    ...(payload.data && Object.keys(payload.data).length > 0 ? { data: payload.data } : {}),
    android: {
      priority: 'high' as const,
      ...(payload.sound ? { notification: { sound: payload.sound } } : {}),
    },
    apns: {
      payload: {
        aps: {
          contentAvailable: true,
          ...(payload.sound ? { sound: payload.sound } : {}),
        },
      },
    },
  };

  const result = await messaging.sendEachForMulticast(message);
  const invalidTokens: string[] = [];

  result.responses.forEach((resp, idx) => {
    if (!resp.success) {
      const code = String(resp.error?.code || '');
      if (INVALID_FCM_ERROR_CODES.has(code)) {
        invalidTokens.push(uniqueTokens[idx]);
      }
    }
  });

  return {
    successCount: result.successCount,
    failureCount: result.failureCount,
    invalidTokens,
  };
}

async function removeInvalidTokensFromUser(
  uid: string,
  invalidTokens: string[],
  currentSingleToken?: string | null
): Promise<void> {
  if (invalidTokens.length === 0) return;

  const db = getAdminDb();
  const userRef = db.collection('users').doc(uid);

  try {
    const updatePayload: Record<string, any> = {
      fcmTokens: FieldValue.arrayRemove(...invalidTokens),
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (currentSingleToken && invalidTokens.includes(currentSingleToken)) {
      updatePayload.fcmToken = null;
    }
    await userRef.update(updatePayload);
  } catch (err: any) {
    console.warn('[push] Failed to remove invalid tokens from user doc:', err?.message || err);
  }

  try {
    const invalidSet = new Set(invalidTokens);
    const devicesSnap = await userRef.collection('devices').get();
    const batch = db.batch();
    let changed = 0;
    devicesSnap.docs.forEach((docSnap) => {
      const tok = docSnap.data()?.fcmToken;
      if (typeof tok === 'string' && invalidSet.has(tok)) {
        batch.update(docSnap.ref, { fcmToken: null });
        changed++;
      }
    });
    if (changed > 0) {
      await batch.commit();
    }
  } catch (err: any) {
    console.warn('[push] Failed to clear invalid tokens from devices:', err?.message || err);
  }
}

/**
 * POST /api/device/logout-device
 * Body: { sessionId?, deviceId?, targetSessionId? }
 * - Verifies caller owns userSessions/{sessionId} (403 otherwise).
 * - Marks matching userSessions doc revoked and marks matching users/{uid}/devices doc signed_out
 *   with a rotated activeSessionId so deviceSecurity.ts detects remote sign-out immediately.
 */
export async function handleLogoutDevice(req: Request, res: Response): Promise<void> {
  const caller = await authenticateAndRateLimit(
    req,
    res,
    'device_logout_single',
    LOGOUT_DEVICE_RATE_LIMIT_MAX
  );
  if (!caller) return;

  const sessionId = sanitizeString(req.body?.sessionId ?? req.body?.targetSessionId, 160);
  const deviceId = sanitizeString(req.body?.deviceId, 160);

  if (!sessionId && !deviceId) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Session ID or device ID is required.',
    });
    return;
  }

  const db = getAdminDb();
  const uid = caller.uid;
  const revokedMarker = `revoked_${Date.now()}`;

  try {
    let matchedUserSession = false;
    let matchedDeviceCount = 0;
    let devName = 'Unknown Device';
    const tokensToRemove = new Set<string>();

    // 1. Check and revoke userSessions/{sessionId} (enforce strict ownership)
    if (sessionId) {
      const sessRef = db.collection('userSessions').doc(sessionId);
      const sessSnap = await sessRef.get();
      if (sessSnap.exists) {
        const sessData = sessSnap.data() || {};
        if (sessData.userId !== uid) {
          res.status(403).json({
            ok: false,
            code: 'forbidden',
            message: 'You are not allowed to sign out another user session.',
          });
          return;
        }
        await sessRef.update({
          status: 'revoked',
          revoked: true,
          revokedAt: FieldValue.serverTimestamp(),
          revokedBy: uid,
        });
        matchedUserSession = true;
      }
    }

    // 2. Mark matching users/{uid}/devices docs as signed_out
    const devicesCol = db.collection('users').doc(uid).collection('devices');
    const docsToRevoke = new Map<string, FirebaseFirestore.DocumentSnapshot>();

    if (deviceId) {
      const devSnap = await devicesCol.doc(deviceId).get();
      if (devSnap.exists) {
        docsToRevoke.set(devSnap.id, devSnap);
      }
    }

    if (sessionId) {
      const bySessionSnap = await devicesCol.where('activeSessionId', '==', sessionId).get();
      bySessionSnap.docs.forEach((docSnap) => {
        docsToRevoke.set(docSnap.id, docSnap);
      });
    }

    if (docsToRevoke.size > 0) {
      const batch = db.batch();
      docsToRevoke.forEach((devSnap) => {
        const devData = devSnap.data() || {};
        if (typeof devData.fcmToken === 'string' && devData.fcmToken.trim()) {
          tokensToRemove.add(devData.fcmToken.trim());
        }
        if (typeof devData.deviceName === 'string' && devData.deviceName.trim()) {
          devName = devData.deviceName.trim();
        }
        batch.update(devSnap.ref, {
          status: 'signed_out',
          activeSessionId: revokedMarker,
          fcmToken: null,
          signedOutAt: FieldValue.serverTimestamp(),
          signedOutBy: uid,
        });
        matchedDeviceCount++;
      });
      await batch.commit();
    }

    if (!matchedUserSession && matchedDeviceCount === 0) {
      res.status(404).json({
        ok: false,
        code: 'not_found',
        message: 'That session was not found.',
      });
      return;
    }

    // 3. Notify remote device via FCM force_logout and clean up token
    const tokenList = Array.from(tokensToRemove);
    if (tokenList.length > 0) {
      try {
        await sendPushAndCollectInvalid(tokenList, {
          data: {
            type: 'force_logout',
            deviceId: deviceId || '',
            sessionId: sessionId || '',
            timestamp: String(Date.now()),
          },
        });
      } catch (fcmErr: any) {
        console.warn('[device:logout-device] FCM force_logout skipped:', fcmErr?.message || fcmErr);
      }

      await db
        .collection('users')
        .doc(uid)
        .update({
          fcmTokens: FieldValue.arrayRemove(...tokenList),
        })
        .catch(() => {});
    }

    await writeAuditLog({
      action: 'LOGOUT_DEVICE',
      actorId: uid,
      targetUid: uid,
      details: {
        sessionId: sessionId || null,
        deviceId: deviceId || null,
        deviceName: devName,
        revokedSessions: matchedUserSession ? 1 : 0,
        revokedDevices: matchedDeviceCount,
      },
    });

    res.status(200).json({
      ok: true,
      success: true,
      message: 'Device session signed out successfully.',
      sessionId: sessionId || null,
      deviceId: deviceId || null,
    });
  } catch (err: any) {
    console.error('[device:logout-device] Error:', err?.message || err);
    res.status(500).json({
      ok: false,
      code: 'internal',
      message: 'Could not sign out that device. Please try again.',
    });
  }
}

/**
 * POST /api/device/logout-all
 * Body: {}
 * Revokes all Firebase refresh tokens, marks every userSessions doc revoked,
 * marks every users/{uid}/devices doc signed_out, and updates sessionsValidFrom.
 */
export async function handleLogoutAllDevices(req: Request, res: Response): Promise<void> {
  const caller = await authenticateAndRateLimit(
    req,
    res,
    'device_logout_all',
    LOGOUT_ALL_RATE_LIMIT_MAX
  );
  if (!caller) return;

  const db = getAdminDb();
  const uid = caller.uid;
  const revokedMarker = `revoked_${Date.now()}`;

  try {
    await getAdminAuth().revokeRefreshTokens(uid);

    const userDocRef = db.collection('users').doc(uid);
    const [devicesSnap, sessionsSnap, userSnap] = await Promise.all([
      userDocRef.collection('devices').get(),
      db.collection('userSessions').where('userId', '==', uid).get(),
      userDocRef.get(),
    ]);

    const allTokens = new Set<string>();
    const batches: FirebaseFirestore.WriteBatch[] = [db.batch()];
    let ops = 0;

    const addOp = (fn: (batch: FirebaseFirestore.WriteBatch) => void) => {
      if (ops >= 400) {
        batches.push(db.batch());
        ops = 0;
      }
      fn(batches[batches.length - 1]);
      ops++;
    };

    devicesSnap.docs.forEach((devDoc) => {
      const devData = devDoc.data() || {};
      if (typeof devData.fcmToken === 'string' && devData.fcmToken.trim()) {
        allTokens.add(devData.fcmToken.trim());
      }
      addOp((batch) => {
        batch.update(devDoc.ref, {
          status: 'signed_out',
          activeSessionId: revokedMarker,
          fcmToken: null,
          signedOutAt: FieldValue.serverTimestamp(),
          signedOutBy: uid,
        });
      });
    });

    sessionsSnap.docs.forEach((sessDoc) => {
      const sessData = sessDoc.data() || {};
      if (sessData.status === 'revoked' && sessData.revoked === true) return;
      addOp((batch) => {
        batch.update(sessDoc.ref, {
          status: 'revoked',
          revoked: true,
          revokedAt: FieldValue.serverTimestamp(),
          revokedBy: uid,
        });
      });
    });

    if (userSnap.exists) {
      const userData = userSnap.data() || {};
      if (Array.isArray(userData.fcmTokens)) {
        userData.fcmTokens.forEach((tok: unknown) => {
          if (typeof tok === 'string' && tok.trim()) {
            allTokens.add(tok.trim());
          }
        });
      }
      if (typeof userData.fcmToken === 'string' && userData.fcmToken.trim()) {
        allTokens.add(userData.fcmToken.trim());
      }
      addOp((batch) => {
        batch.update(userDocRef, {
          sessionsValidFrom: FieldValue.serverTimestamp(),
          fcmTokens: [],
          fcmToken: null,
          updatedAt: FieldValue.serverTimestamp(),
        });
      });
    }

    for (const batch of batches) {
      await batch.commit();
    }

    const tokenList = Array.from(allTokens);
    if (tokenList.length > 0) {
      try {
        await sendPushAndCollectInvalid(tokenList, {
          notification: {
            title: 'Security Alert: Signed Out',
            body: 'You were signed out from all devices.',
          },
          data: {
            type: 'force_logout',
            reason: 'logout_all',
            timestamp: String(Date.now()),
          },
        });
      } catch (fcmErr: any) {
        console.warn('[device:logout-all] FCM notification skipped:', fcmErr?.message || fcmErr);
      }
    }

    await writeAuditLog({
      action: 'LOGOUT_ALL_DEVICES',
      actorId: uid,
      targetUid: uid,
      details: {
        devicesCount: devicesSnap.size,
        sessionsCount: sessionsSnap.size,
      },
    });

    res.status(200).json({
      ok: true,
      success: true,
      message: 'All devices signed out and sessions revoked.',
      revokedSessions: sessionsSnap.size,
      revokedDevices: devicesSnap.size,
    });
  } catch (err: any) {
    console.error('[device:logout-all] Error:', err?.message || err);
    res.status(500).json({
      ok: false,
      code: 'internal',
      message: 'Could not sign out all devices. Please try again.',
    });
  }
}

/**
 * POST /api/notifications/test
 * Body: {}
 * Sends a test FCM push notification ONLY to the caller's own registered device tokens
 * and deletes any tokens FCM reports as invalid.
 */
export async function handleSendTestPushNotification(req: Request, res: Response): Promise<void> {
  const caller = await authenticateAndRateLimit(
    req,
    res,
    'notif_test',
    TEST_PUSH_RATE_LIMIT_MAX
  );
  if (!caller) return;

  const db = getAdminDb();
  const uid = caller.uid;

  try {
    const userDoc = await db.collection('users').doc(uid).get();
    if (!userDoc.exists) {
      res.status(404).json({
        ok: false,
        code: 'not_found',
        message: 'User profile not found.',
      });
      return;
    }

    const userData = userDoc.data() || {};
    const tokenSet = new Set<string>();
    if (Array.isArray(userData.fcmTokens)) {
      userData.fcmTokens.forEach((t: unknown) => {
        if (typeof t === 'string' && t.trim()) tokenSet.add(t.trim());
      });
    }
    if (typeof userData.fcmToken === 'string' && userData.fcmToken.trim()) {
      tokenSet.add(userData.fcmToken.trim());
    }

    const tokens = Array.from(tokenSet);
    if (tokens.length === 0) {
      res.status(200).json({
        ok: false,
        code: 'no_token',
        message: 'No device is registered for notifications yet.',
      });
      return;
    }

    const prefs = resolveNotificationPrefs(userData);
    const title = sanitizeString(req.body?.title, 100) || 'ReSellBD Test Alert';
    const rawBody =
      sanitizeString(req.body?.body, 250) || 'Push notifications are successfully configured!';
    const body = prefs.preview ? rawBody : 'Preview hidden — open ReSellBD to view details.';

    const pushResult = await sendPushAndCollectInvalid(tokens, {
      notification: { title, body },
      sound: prefs.sound ? 'default' : undefined,
      data: {
        type: 'test_notification',
        timestamp: String(Date.now()),
      },
    });

    if (pushResult.invalidTokens.length > 0) {
      await removeInvalidTokensFromUser(
        uid,
        pushResult.invalidTokens,
        typeof userData.fcmToken === 'string' ? userData.fcmToken.trim() : null
      );
    }

    await writeAuditLog({
      action: 'SEND_TEST_NOTIFICATION',
      actorId: uid,
      targetUid: uid,
      details: {
        sent: pushResult.successCount,
        failed: pushResult.failureCount,
        removedInvalid: pushResult.invalidTokens.length,
      },
    });

    res.status(200).json({
      ok: true,
      sent: pushResult.successCount,
      failed: pushResult.failureCount,
      removedInvalid: pushResult.invalidTokens.length,
      message:
        pushResult.successCount > 0
          ? `Test notification sent to ${pushResult.successCount} device(s).`
          : 'No active device accepted the test notification.',
    });
  } catch (err: any) {
    console.error('[notifications:test] Error:', err?.message || err);
    res.status(500).json({
      ok: false,
      code: 'internal',
      message: 'Could not send the test notification. Please try again.',
    });
  }
}

/**
 * POST /api/shop-name/update
 * Body: { shopName, targetUid? }
 * Allowed for Super Admin (with OTP claim) OR a reseller correcting a pending/rejected
 * application. Never allowed for an approved reseller whose shop name is locked.
 */
export async function handleUpdateShopName(req: Request, res: Response): Promise<void> {
  const caller = await authenticateAndRateLimit(
    req,
    res,
    'shop_name_update',
    SHOP_NAME_UPDATE_RATE_LIMIT_MAX
  );
  if (!caller) return;

  const rawShopName = sanitizeString(req.body?.shopName ?? req.body?.newShopName, 100);
  const newKey = normalizeShopName(rawShopName);

  if (!newKey || newKey.length < 2) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Shop name must be at least 2 characters long.',
    });
    return;
  }

  const db = getAdminDb();
  const requestedTargetUid = sanitizeString(req.body?.targetUid, 128);
  const targetUid = requestedTargetUid || caller.uid;

  try {
    const callerSnap = await db.collection('users').doc(caller.uid).get();
    if (!callerSnap.exists) {
      res.status(404).json({
        ok: false,
        code: 'not_found',
        message: 'Account profile not found.',
      });
      return;
    }

    const callerData = callerSnap.data() || {};
    const callerRole = String(callerData.role || '').trim().toLowerCase();
    const callerStatus = String(callerData.status || '').trim().toLowerCase();
    const isCallerSoleSuperAdmin =
      (callerRole === 'super_admin' || normalizeEmail(caller.email) === SOLE_SUPER_ADMIN_EMAIL) &&
      hasValidSuperAdminOtpClaim(caller.decoded);

    if (targetUid !== caller.uid) {
      if (!isCallerSoleSuperAdmin) {
        res.status(403).json({
          ok: false,
          code: 'forbidden',
          message: 'Only Super Admin can update another account shop name.',
        });
        return;
      }
    } else if (!isCallerSoleSuperAdmin) {
      if (!ALLOWED_SELF_SHOP_UPDATE_STATUSES.has(callerStatus)) {
        res.status(403).json({
          ok: false,
          code: 'forbidden',
          message: 'Shop name is locked after approval. Please submit a change request instead.',
        });
        return;
      }
    }

    const targetUserRef = db.collection('users').doc(targetUid);

    await db.runTransaction(async (tx) => {
      const targetUserSnap = await tx.get(targetUserRef);
      if (!targetUserSnap.exists) {
        throw new HttpRouteError(404, 'not_found', 'Target account not found.');
      }

      const targetUserData = targetUserSnap.data() || {};
      const targetStatus = String(targetUserData.status || '').trim().toLowerCase();
      if (!isCallerSoleSuperAdmin && !ALLOWED_SELF_SHOP_UPDATE_STATUSES.has(targetStatus)) {
        throw new HttpRouteError(
          403,
          'forbidden',
          'Shop name is locked after approval. Please submit a change request instead.'
        );
      }

      const oldKey = String(
        targetUserData.shopNameKey || normalizeShopName(targetUserData.shopName || '')
      );
      const newReservationRef = db.collection('shopNames').doc(newKey);
      const newReservationSnap = await tx.get(newReservationRef);

      if (newReservationSnap.exists) {
        const resUid = String(newReservationSnap.data()?.uid || '');
        if (resUid && resUid !== targetUid) {
          throw new HttpRouteError(409, 'already_exists', 'This shop name is already taken.');
        }
      }

      if (oldKey && oldKey !== newKey) {
        tx.delete(db.collection('shopNames').doc(oldKey));
      }

      tx.set(
        newReservationRef,
        {
          uid: targetUid,
          shopName: rawShopName,
          shopNameKey: newKey,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      tx.update(targetUserRef, {
        shopName: rawShopName,
        shopNameKey: newKey,
        updatedAt: FieldValue.serverTimestamp(),
      });
    });

    await writeAuditLog({
      action: 'UPDATE_SHOP_NAME',
      actorId: caller.uid,
      targetUid,
      details: { shopNameKey: newKey },
    });

    res.status(200).json({
      ok: true,
      success: true,
      shopName: rawShopName,
      shopNameKey: newKey,
      message: 'Shop name updated successfully.',
    });
  } catch (err: any) {
    if (err instanceof HttpRouteError) {
      res.status(err.status).json({
        ok: false,
        code: err.code,
        message: err.message,
      });
      return;
    }
    console.error('[shop-name:update] Error:', err?.message || err);
    res.status(500).json({
      ok: false,
      code: 'internal',
      message: 'Could not update the shop name. Please try again.',
    });
  }
}

/**
 * POST /api/shop-name/migrate
 * Body: {}
 * Super Admin only (with OTP claim). Backfills shopNameKey and shopNames reservations
 * in batches of 400. Safe to re-run.
 */
export async function handleMigrateShopNames(req: Request, res: Response): Promise<void> {
  let caller;
  try {
    caller = await requireSuperAdminWithOtp(req);
  } catch (authErr: any) {
    sendAuthError(res, authErr, 'Super Admin sign-in and verification required.');
    return;
  }

  try {
    const limit = await rateLimit(
      `shop_name_migrate:${sha256Short(caller.uid)}`,
      SHOP_NAME_MIGRATE_RATE_LIMIT_MAX,
      ONE_HOUR_MS,
      'apiRateLimits'
    );
    if (!limit.allowed) {
      res.status(429).json({
        ok: false,
        code: 'rate_limited',
        message: 'Too many requests. Please try again later.',
        retryAfterSeconds: limit.retryAfterSeconds,
      });
      return;
    }
  } catch (err: any) {
    console.error('[shop-name:migrate] Rate limit check error:', err?.message || err);
    res.status(500).json({
      ok: false,
      code: 'internal',
      message: 'Could not run shop name migration. Please try again.',
    });
    return;
  }

  const db = getAdminDb();

  try {
    const usersSnap = await db.collection('users').get();
    const resellers: Array<{
      uid: string;
      shopName: string;
      resellerId: string;
      email: string;
      shopNameKey: string;
    }> = [];

    usersSnap.forEach((docSnap) => {
      const u = docSnap.data() || {};
      if (u.role === 'reseller' || u.shopName) {
        resellers.push({
          uid: docSnap.id,
          shopName: String(u.shopName || '').trim(),
          resellerId: String(u.resellerId || u.resellerCode || docSnap.id),
          email: String(u.email || ''),
          shopNameKey: String(u.shopNameKey || ''),
        });
      }
    });

    const groups = new Map<string, typeof resellers>();
    for (const r of resellers) {
      if (!r.shopName) continue;
      const key = normalizeShopName(r.shopName);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(r);
    }

    const duplicates: Array<{
      shopNameKey: string;
      shopName: string;
      resellers: Array<{ uid: string; resellerId: string; email: string; shopName: string }>;
    }> = [];
    let migrated = 0;
    let opsCount = 0;
    const batches: FirebaseFirestore.WriteBatch[] = [db.batch()];

    for (const [key, list] of groups.entries()) {
      if (list.length > 1) {
        duplicates.push({
          shopNameKey: key,
          shopName: list[0].shopName,
          resellers: list.map((item) => ({
            uid: item.uid,
            resellerId: item.resellerId,
            email: item.email,
            shopName: item.shopName,
          })),
        });
        continue;
      }

      const single = list[0];
      const currentBatch = batches[batches.length - 1];

      currentBatch.set(
        db.collection('shopNames').doc(key),
        {
          uid: single.uid,
          shopName: single.shopName,
          shopNameKey: key,
          createdAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      currentBatch.update(db.collection('users').doc(single.uid), {
        shopNameKey: key,
        updatedAt: FieldValue.serverTimestamp(),
      });

      migrated++;
      opsCount += 2;
      if (opsCount >= 400) {
        batches.push(db.batch());
        opsCount = 0;
      }
    }

    for (const batch of batches) {
      await batch.commit();
    }

    await writeAuditLog({
      action: 'MIGRATE_SHOP_NAMES',
      actorId: caller.uid,
      targetUid: 'all',
      details: {
        totalResellers: resellers.length,
        migrated,
        duplicateCount: duplicates.length,
      },
    });

    res.status(200).json({
      ok: true,
      success: true,
      migrated,
      migratedCount: migrated,
      totalResellers: resellers.length,
      duplicateCount: duplicates.length,
      duplicates,
    });
  } catch (err: any) {
    console.error('[shop-name:migrate] Error:', err?.message || err);
    res.status(500).json({
      ok: false,
      code: 'internal',
      message: 'Could not run shop name migration. Please try again.',
    });
  }
}
