import crypto from 'crypto';
import type { Request, Response } from 'express';
import { FieldValue, getAdminAuth, getAdminDb } from './adminApp.js';
import {
  SOLE_SUPER_ADMIN_EMAIL,
  rateLimit,
  requireSuperAdminWithOtp,
  sendAuthError,
  sha256Short,
  type VerifiedApprovedCaller,
} from './authGuard.js';
import { ALLOWED_ADMIN_PERMISSIONS, sendAdminWelcomeEmail } from '../_otp.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BD_MOBILE_REGEX = /^01[3-9]\d{8}$/;
const MAX_ADMINS_LIMIT = 10;

const ADMIN_RATE_LIMIT_MAX = 30;
const ADMIN_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour

const ALLOWED_PERMISSION_SET = new Set<string>(ALLOWED_ADMIN_PERMISSIONS);

function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

function sanitizeString(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, maxLen);
}

function sanitizePhotoUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /^javascript:/i.test(trimmed)) return '';
  return trimmed.slice(0, 700_000);
}

/**
 * Generates a cryptographically strong temporary password (16 chars)
 * guaranteeing uppercase, lowercase, digits, and symbols.
 */
function generateTempPassword(length = 16): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnpqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%^&*-_=+?';
  const all = upper + lower + digits + symbols;

  const chars: string[] = [
    upper[crypto.randomInt(upper.length)],
    lower[crypto.randomInt(lower.length)],
    digits[crypto.randomInt(digits.length)],
    symbols[crypto.randomInt(symbols.length)],
  ];

  const targetLen = Math.max(14, length);
  const extraBytes = crypto.randomBytes(targetLen - chars.length);
  for (let i = 0; i < extraBytes.length; i++) {
    chars.push(all[extraBytes[i] % all.length]);
  }

  // Fisher-Yates shuffle using crypto.randomInt
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }

  return chars.join('');
}

function isStrongManualPassword(pwd: string): boolean {
  return pwd.length >= 8 && /[A-Za-z]/.test(pwd) && /[0-9]/.test(pwd);
}

function isSuperAdminTarget(data: Record<string, any> | undefined, authEmail?: string): boolean {
  const role = String(data?.role || '').trim().toLowerCase();
  const docEmail = normalizeEmail(data?.email);
  const targetEmail = normalizeEmail(authEmail || docEmail);
  return (
    role === 'super_admin' ||
    docEmail === SOLE_SUPER_ADMIN_EMAIL ||
    targetEmail === SOLE_SUPER_ADMIN_EMAIL
  );
}

async function authorizeAndRateLimit(
  req: Request,
  res: Response,
  actionKey: string
): Promise<VerifiedApprovedCaller | null> {
  let caller: VerifiedApprovedCaller;
  try {
    caller = await requireSuperAdminWithOtp(req);
  } catch (authErr: any) {
    sendAuthError(res, authErr, 'Super Admin sign-in and verification required.');
    return null;
  }

  try {
    const limit = await rateLimit(
      `admin_${actionKey}:${sha256Short(caller.uid)}`,
      ADMIN_RATE_LIMIT_MAX,
      ADMIN_RATE_LIMIT_WINDOW_MS,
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
    console.error(`[admin:${actionKey}] Rate limit check error:`, err?.message || err);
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
  actorEmail: string;
  targetUid: string;
  targetEmail?: string;
  adminId?: string;
  permissions?: string[];
  reason?: string;
  extra?: Record<string, unknown>;
}): Promise<void> {
  try {
    const db = getAdminDb();
    await db.collection('auditLogs').add({
      action: entry.action,
      actorId: entry.actorId,
      actorUid: entry.actorId,
      actorEmail: entry.actorEmail,
      targetUid: entry.targetUid,
      ...(entry.targetEmail ? { targetEmail: entry.targetEmail } : {}),
      ...(entry.adminId ? { adminId: entry.adminId } : {}),
      ...(entry.permissions ? { permissions: entry.permissions } : {}),
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
      ...(entry.extra || {}),
      timestamp: FieldValue.serverTimestamp(),
    });
  } catch (auditErr: any) {
    console.warn(`[admin:${entry.action}] Failed to write audit log:`, auditErr?.message || auditErr);
  }
}

/**
 * POST /api/admin/create
 * Body: { name/fullName, email, mobile, permissions[], profilePhotoUrl?, internalNote? }
 */
export async function handleCreateAdmin(req: Request, res: Response): Promise<void> {
  const caller = await authorizeAndRateLimit(req, res, 'create');
  if (!caller) return;

  const fullName = sanitizeString(req.body?.fullName ?? req.body?.name, 100);
  const email = normalizeEmail(req.body?.email);
  const mobile = sanitizeString(req.body?.mobile, 20);
  const profilePhotoUrl = sanitizePhotoUrl(req.body?.profilePhotoUrl);
  const internalNote = sanitizeString(req.body?.internalNote, 500);
  const requestedRole = String(req.body?.role || 'admin').trim().toLowerCase();
  const requestedPermissions = Array.isArray(req.body?.permissions) ? req.body.permissions : [];

  if (requestedRole === 'super_admin' || email === SOLE_SUPER_ADMIN_EMAIL) {
    res.status(403).json({
      ok: false,
      code: 'forbidden',
      message: 'A second Super Admin account cannot be created.',
    });
    return;
  }

  if (fullName.length < 2) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Please provide a valid full name (2-100 characters).',
    });
    return;
  }

  if (!email || !EMAIL_REGEX.test(email)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Please provide a valid email address.',
    });
    return;
  }

  if (!mobile || !BD_MOBILE_REGEX.test(mobile)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Please provide a valid Bangladeshi mobile number (01[3-9]XXXXXXXX).',
    });
    return;
  }

  const sanitizedPermissions = Array.from(
    new Set(
      requestedPermissions.filter(
        (p: unknown): p is string => typeof p === 'string' && ALLOWED_PERMISSION_SET.has(p)
      )
    )
  );
  if (sanitizedPermissions.length === 0) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Select at least one valid admin permission.',
    });
    return;
  }

  const db = getAdminDb();
  const adminAuth = getAdminAuth();

  try {
    const adminsSnap = await db.collection('users').where('role', '==', 'admin').get();
    let activeAdminCount = 0;
    adminsSnap.forEach((docSnap) => {
      if (docSnap.data()?.status !== 'deleted') activeAdminCount++;
    });

    if (activeAdminCount >= MAX_ADMINS_LIMIT) {
      res.status(429).json({
        ok: false,
        code: 'limit_reached',
        message: `Admin limit reached (maximum ${MAX_ADMINS_LIMIT} active admins allowed).`,
      });
      return;
    }

    const existingFsUser = await db.collection('users').where('email', '==', email).limit(1).get();
    if (!existingFsUser.empty) {
      res.status(409).json({
        ok: false,
        code: 'already_exists',
        message: 'An account with this email already exists.',
      });
      return;
    }

    try {
      const existingAuth = await adminAuth.getUserByEmail(email);
      if (existingAuth) {
        res.status(409).json({
          ok: false,
          code: 'already_exists',
          message: 'An account with this email already exists.',
        });
        return;
      }
    } catch (lookupErr: any) {
      if (lookupErr?.code !== 'auth/user-not-found') {
        throw lookupErr;
      }
    }

    // Generate strong temporary password strictly on the server (never stored or returned)
    const tempPassword = generateTempPassword(16);

    let newAuthUser;
    try {
      newAuthUser = await adminAuth.createUser({
        email,
        password: tempPassword,
        displayName: fullName,
        emailVerified: false,
      });
    } catch (authCreateErr: any) {
      if (authCreateErr?.code === 'auth/email-already-exists') {
        res.status(409).json({
          ok: false,
          code: 'already_exists',
          message: 'An account with this email already exists.',
        });
        return;
      }
      throw authCreateErr;
    }

    const newUid = newAuthUser.uid;
    let assignedAdminId = 'ADM-0001';

    try {
      await db.runTransaction(async (tx) => {
        const counterRef = db.collection('counters').doc('adminId');
        const counterDoc = await tx.get(counterRef);
        const nextCount = counterDoc.exists ? Number(counterDoc.data()?.lastCount || 0) + 1 : 1;
        assignedAdminId = `ADM-${String(nextCount).padStart(4, '0')}`;

        tx.set(
          counterRef,
          {
            lastCount: nextCount,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        tx.set(db.collection('users').doc(newUid), {
          uid: newUid,
          adminId: assignedAdminId,
          fullName,
          email,
          mobile,
          role: 'admin',
          status: 'approved',
          permissions: sanitizedPermissions,
          createdBy: caller.uid,
          createdByName: String(caller.userData?.fullName || 'Super Admin'),
          mustChangePassword: true,
          emailVerified: false,
          profilePhotoUrl,
          internalNote,
          shopName: 'ReSellBD HQ',
          division: 'Dhaka',
          district: 'Dhaka',
          upazila: 'Tejgaon',
          address: 'Headquarters, Dhaka',
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      });
    } catch (txErr: any) {
      console.error('[admin:create] Transaction failed, rolling back Auth user:', txErr?.message || txErr);
      await adminAuth.deleteUser(newUid).catch(() => {});
      res.status(500).json({
        ok: false,
        code: 'internal',
        message: 'Could not save the admin profile. Please try again.',
      });
      return;
    }

    await writeAuditLog({
      action: 'admin_created',
      actorId: caller.uid,
      actorEmail: caller.email,
      targetUid: newUid,
      targetEmail: email,
      adminId: assignedAdminId,
      permissions: sanitizedPermissions,
    });

    let emailSent = false;
    try {
      await sendAdminWelcomeEmail({
        toEmail: email,
        fullName,
        adminId: assignedAdminId,
        tempPassword,
      });
      emailSent = true;
    } catch (emailErr: any) {
      console.error('[admin:create] Welcome email send error:', emailErr?.message || emailErr);
    }

    res.status(200).json({
      ok: true,
      uid: newUid,
      adminId: assignedAdminId,
      email,
      fullName,
      permissions: sanitizedPermissions,
      emailSent,
      message: emailSent
        ? `Admin account (${assignedAdminId}) created for ${fullName} and welcome email sent.`
        : `Admin account (${assignedAdminId}) created for ${fullName}, but the welcome email could not be sent. Use Resend Welcome to issue a new temporary password.`,
    });
  } catch (err: any) {
    console.error('[admin:create] Error:', err?.message || err);
    res.status(500).json({
      ok: false,
      code: 'internal',
      message: 'Failed to create admin account. Please try again.',
    });
  }
}

/**
 * POST /api/admin/resend-welcome
 * Body: { uid }
 */
export async function handleResendAdminWelcome(req: Request, res: Response): Promise<void> {
  const caller = await authorizeAndRateLimit(req, res, 'resend_welcome');
  if (!caller) return;

  const targetUid = sanitizeString(req.body?.uid ?? req.body?.adminUid, 128);
  if (!targetUid) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Admin user ID is required.',
    });
    return;
  }

  const db = getAdminDb();
  const adminAuth = getAdminAuth();

  try {
    const targetRef = db.collection('users').doc(targetUid);
    const targetSnap = await targetRef.get();
    if (!targetSnap.exists) {
      res.status(404).json({
        ok: false,
        code: 'not_found',
        message: 'Admin account not found.',
      });
      return;
    }

    const targetData = targetSnap.data() || {};
    if (isSuperAdminTarget(targetData) || targetData.role !== 'admin') {
      res.status(403).json({
        ok: false,
        code: 'forbidden',
        message: 'This action is only allowed for Admin accounts.',
      });
      return;
    }

    const targetEmail = normalizeEmail(targetData.email);
    if (!targetEmail || !EMAIL_REGEX.test(targetEmail)) {
      res.status(400).json({
        ok: false,
        code: 'invalid_argument',
        message: 'Admin account does not have a valid email address.',
      });
      return;
    }

    const tempPassword = generateTempPassword(16);

    await adminAuth.updateUser(targetUid, { password: tempPassword });
    await adminAuth.revokeRefreshTokens(targetUid).catch(() => {});

    await targetRef.update({
      mustChangePassword: true,
      plainPassword: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    await sendAdminWelcomeEmail({
      toEmail: targetEmail,
      fullName: String(targetData.fullName || 'Administrator'),
      adminId: String(targetData.adminId || 'Admin'),
      tempPassword,
    });

    await writeAuditLog({
      action: 'admin_welcome_email_resent',
      actorId: caller.uid,
      actorEmail: caller.email,
      targetUid,
      targetEmail,
      adminId: String(targetData.adminId || ''),
    });

    res.status(200).json({
      ok: true,
      message: `A new temporary password and welcome email were sent to ${targetEmail}.`,
    });
  } catch (err: any) {
    console.error('[admin:resend-welcome] Error:', err?.message || err);
    res.status(500).json({
      ok: false,
      code: 'internal',
      message: 'Could not resend the welcome email. Please try again.',
    });
  }
}

/**
 * POST /api/admin/change-password
 * Body: { uid, newPassword, mustChangePassword? }
 */
export async function handleAdminChangePassword(req: Request, res: Response): Promise<void> {
  const caller = await authorizeAndRateLimit(req, res, 'change_password');
  if (!caller) return;

  const targetUid = sanitizeString(req.body?.uid ?? req.body?.adminUid, 128);
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
  const mustChangePassword = req.body?.mustChangePassword === false ? false : true;

  if (!targetUid) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Admin user ID is required.',
    });
    return;
  }

  if (!isStrongManualPassword(newPassword)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Password must be at least 8 characters and include both letters and numbers.',
    });
    return;
  }

  const db = getAdminDb();
  const adminAuth = getAdminAuth();

  try {
    const targetRef = db.collection('users').doc(targetUid);
    const targetSnap = await targetRef.get();
    if (!targetSnap.exists) {
      res.status(404).json({
        ok: false,
        code: 'not_found',
        message: 'Admin account not found.',
      });
      return;
    }

    const targetData = targetSnap.data() || {};
    if (isSuperAdminTarget(targetData) || targetData.role !== 'admin') {
      res.status(403).json({
        ok: false,
        code: 'forbidden',
        message: 'This action is only allowed for Admin accounts.',
      });
      return;
    }

    await adminAuth.updateUser(targetUid, { password: newPassword });
    await adminAuth.revokeRefreshTokens(targetUid);

    await targetRef.update({
      mustChangePassword,
      passwordChangedAt: FieldValue.serverTimestamp(),
      plainPassword: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    await writeAuditLog({
      action: 'admin_password_changed',
      actorId: caller.uid,
      actorEmail: caller.email,
      targetUid,
      targetEmail: normalizeEmail(targetData.email),
      adminId: String(targetData.adminId || ''),
    });

    res.status(200).json({
      ok: true,
      message: 'Admin password updated and active sessions signed out.',
    });
  } catch (err: any) {
    console.error('[admin:change-password] Error:', err?.message || err);
    res.status(500).json({
      ok: false,
      code: 'internal',
      message: 'Could not update the admin password. Please try again.',
    });
  }
}

/**
 * POST /api/admin/toggle-status
 * Body: { uid, active: boolean, reason?: string }
 */
export async function handleToggleAdminStatus(req: Request, res: Response): Promise<void> {
  const caller = await authorizeAndRateLimit(req, res, 'toggle_status');
  if (!caller) return;

  const targetUid = sanitizeString(req.body?.uid ?? req.body?.adminUid, 128);
  const reason = sanitizeString(req.body?.reason, 300);

  let active: boolean | null = null;
  if (typeof req.body?.active === 'boolean') {
    active = req.body.active;
  } else if (req.body?.status === 'approved') {
    active = true;
  } else if (req.body?.status === 'suspended') {
    active = false;
  }

  if (!targetUid || active === null) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Admin user ID and active status are required.',
    });
    return;
  }

  const db = getAdminDb();
  const adminAuth = getAdminAuth();

  try {
    const targetRef = db.collection('users').doc(targetUid);
    const targetSnap = await targetRef.get();
    if (!targetSnap.exists) {
      res.status(404).json({
        ok: false,
        code: 'not_found',
        message: 'Admin account not found.',
      });
      return;
    }

    const targetData = targetSnap.data() || {};
    if (isSuperAdminTarget(targetData) || targetUid === caller.uid) {
      res.status(403).json({
        ok: false,
        code: 'forbidden',
        message: 'The Super Admin account cannot be disabled or modified.',
      });
      return;
    }

    if (targetData.role !== 'admin') {
      res.status(403).json({
        ok: false,
        code: 'forbidden',
        message: 'This action is only allowed for Admin accounts.',
      });
      return;
    }

    const newStatus = active ? 'approved' : 'suspended';

    await adminAuth.updateUser(targetUid, { disabled: !active });
    if (!active) {
      await adminAuth.revokeRefreshTokens(targetUid).catch(() => {});
    }

    await targetRef.update({
      status: newStatus,
      suspensionReason: !active ? reason || 'Administrative suspension by Super Admin' : null,
      updatedAt: FieldValue.serverTimestamp(),
    });

    await writeAuditLog({
      action: active ? 'admin_activated' : 'admin_suspended',
      actorId: caller.uid,
      actorEmail: caller.email,
      targetUid,
      targetEmail: normalizeEmail(targetData.email),
      reason,
    });

    res.status(200).json({
      ok: true,
      active,
      status: newStatus,
      message: active
        ? 'Admin account has been activated.'
        : 'Admin account has been suspended.',
    });
  } catch (err: any) {
    console.error('[admin:toggle-status] Error:', err?.message || err);
    res.status(500).json({
      ok: false,
      code: 'internal',
      message: 'Could not update the admin status. Please try again.',
    });
  }
}

/**
 * POST /api/admin/update-permissions
 * Body: { uid, permissions: string[] }
 */
export async function handleUpdateAdminPermissions(req: Request, res: Response): Promise<void> {
  const caller = await authorizeAndRateLimit(req, res, 'update_permissions');
  if (!caller) return;

  const targetUid = sanitizeString(req.body?.uid ?? req.body?.adminUid, 128);
  const rawPermissions = req.body?.permissions;

  if (!targetUid || !Array.isArray(rawPermissions)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Admin user ID and permissions list are required.',
    });
    return;
  }

  const sanitizedPermissions = Array.from(
    new Set(
      rawPermissions.filter(
        (p: unknown): p is string => typeof p === 'string' && ALLOWED_PERMISSION_SET.has(p)
      )
    )
  );

  const db = getAdminDb();

  try {
    const targetRef = db.collection('users').doc(targetUid);
    const targetSnap = await targetRef.get();
    if (!targetSnap.exists) {
      res.status(404).json({
        ok: false,
        code: 'not_found',
        message: 'Admin account not found.',
      });
      return;
    }

    const targetData = targetSnap.data() || {};
    if (isSuperAdminTarget(targetData) || targetData.role !== 'admin') {
      res.status(403).json({
        ok: false,
        code: 'forbidden',
        message: 'This action is only allowed for Admin accounts.',
      });
      return;
    }

    await targetRef.update({
      permissions: sanitizedPermissions,
      updatedAt: FieldValue.serverTimestamp(),
    });

    await writeAuditLog({
      action: 'admin_permissions_updated',
      actorId: caller.uid,
      actorEmail: caller.email,
      targetUid,
      targetEmail: normalizeEmail(targetData.email),
      permissions: sanitizedPermissions,
    });

    res.status(200).json({
      ok: true,
      permissions: sanitizedPermissions,
      message: 'Admin permissions updated successfully.',
    });
  } catch (err: any) {
    console.error('[admin:update-permissions] Error:', err?.message || err);
    res.status(500).json({
      ok: false,
      code: 'internal',
      message: 'Could not update admin permissions. Please try again.',
    });
  }
}
