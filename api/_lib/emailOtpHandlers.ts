import crypto from 'crypto';
import type { Request, Response } from 'express';
import { getAdminAuth, getAdminDb, FieldValue, Timestamp } from './adminApp.js';
import { getMailConfig, sendOtpEmail } from './mailer.js';
import { SOLE_SUPER_ADMIN_EMAIL_CONST } from '../_otp.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SIX_DIGIT_REGEX = /^\d{6}$/;

const OTP_EXPIRY_SECONDS = 300; // 5 minutes
const OTP_EXPIRY_MINUTES = 5;
const COOLDOWN_SECONDS = 60;
const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes
const SUPER_ADMIN_SESSION_HOURS = 12;

// Public email OTP rate limit windows (stored in Firestore `otpRateLimits`)
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const SEND_RATE_LIMIT_MAX_PER_EMAIL = 5;
const SEND_RATE_LIMIT_MAX_PER_IP = 5;
const VERIFY_RATE_LIMIT_MAX_PER_IP = 20;

const ALLOWED_EMAIL_PURPOSES = new Set([
  'reseller_registration',
  'registration',
  'email_verification',
  'email_change',
]);

export type OtpErrorCode =
  | 'cooldown'
  | 'expired'
  | 'wrong_code'
  | 'locked'
  | 'invalid_request'
  | 'server';

interface OtpErrorPayload {
  ok: false;
  code: OtpErrorCode;
  message: string;
  attemptsLeft?: number;
  retryAfterSeconds?: number;
}

function sendError(
  res: Response,
  status: number,
  code: OtpErrorCode,
  message: string,
  extra?: { attemptsLeft?: number; retryAfterSeconds?: number }
): void {
  const payload: OtpErrorPayload = { ok: false, code, message };
  if (typeof extra?.attemptsLeft === 'number') payload.attemptsLeft = extra.attemptsLeft;
  if (typeof extra?.retryAfterSeconds === 'number') payload.retryAfterSeconds = extra.retryAfterSeconds;
  res.status(status).json(payload);
}

function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

function isValidEmail(email: string): boolean {
  return email.length > 3 && email.length <= 254 && EMAIL_REGEX.test(email);
}

function normalizePurpose(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return 'reseller_registration';
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  return ALLOWED_EMAIL_PURPOSES.has(clean) ? clean : null;
}

function getOtpSecretSalt(): string {
  const raw = process.env.OTP_SECRET_SALT;
  let val = raw ? raw.trim() : '';
  if (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    val = val.slice(1, -1).trim();
  }
  if (!val) {
    throw new Error('[emailOtp] Missing required environment variable: OTP_SECRET_SALT');
  }
  return val;
}

function hashOtp(code: string, salt: string): string {
  return crypto
    .createHash('sha256')
    .update(`${String(code).trim()}:${salt}`)
    .digest('hex');
}

function hashesMatch(expectedHex: unknown, candidateHex: string): boolean {
  if (typeof expectedHex !== 'string' || expectedHex.length !== candidateHex.length) {
    return false;
  }
  try {
    const a = Buffer.from(expectedHex, 'hex');
    const b = Buffer.from(candidateHex, 'hex');
    return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function sha256Short(value: string): string {
  return crypto.createHash('sha256').update(value.trim().toLowerCase()).digest('hex').slice(0, 24);
}

function generateSixDigitOtp(): string {
  return String(crypto.randomInt(100000, 1000000));
}

function parseTimestampMs(val: any): number {
  if (!val) return 0;
  if (typeof val.toDate === 'function') return val.toDate().getTime();
  if (typeof val.toMillis === 'function') return val.toMillis();
  if (typeof val === 'number') return val;
  if (val instanceof Date) return val.getTime();
  return new Date(val).getTime() || 0;
}

function getClientIp(req: Request): string {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim().slice(0, 100);
  }
  if (Array.isArray(xff) && xff.length > 0) {
    return String(xff[0]).split(',')[0].trim().slice(0, 100);
  }
  return String(req.socket?.remoteAddress || 'unknown').slice(0, 100);
}

function emailOtpDocId(email: string, purpose: string): string {
  if (purpose === 'reseller_registration' || purpose === 'registration') {
    return email;
  }
  return `${purpose}:${email}`;
}

function superAdminOtpDocId(email: string): string {
  return `superadmin:${normalizeEmail(email)}`;
}

async function consumeRateLimit(
  bucketKey: string,
  maxCount: number,
  windowMs: number
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const db = getAdminDb();
  const ref = db.collection('otpRateLimits').doc(bucketKey);
  const now = Date.now();

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() || {} : {};
    const prev = Array.isArray(data.timestamps)
      ? data.timestamps
          .map((t: unknown) => Number(t))
          .filter((ts: number) => Number.isFinite(ts) && now - ts < windowMs)
      : [];

    if (prev.length >= maxCount) {
      const oldest = Math.min(...prev);
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      return { allowed: false, retryAfterSeconds };
    }

    prev.push(now);
    tx.set(ref, {
      timestamps: prev,
      expiresAt: Timestamp.fromDate(new Date(now + windowMs)),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { allowed: true, retryAfterSeconds: 0 };
  });
}

async function verifySuperAdminBearer(
  req: Request
): Promise<
  | { ok: true; uid: string; email: string; userData: Record<string, any> }
  | { ok: false; status: number; code: OtpErrorCode; message: string }
> {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const idToken = match ? match[1].trim() : '';

  if (!idToken) {
    return {
      ok: false,
      status: 401,
      code: 'invalid_request',
      message: 'Authentication required.',
    };
  }

  let decoded: { uid: string; email?: string };
  try {
    decoded = await getAdminAuth().verifyIdToken(idToken);
  } catch (err: any) {
    console.warn('[superAdminOtp] ID token verification failed:', err?.code || err?.message || 'invalid');
    return {
      ok: false,
      status: 401,
      code: 'invalid_request',
      message: 'Invalid or expired session.',
    };
  }

  const tokenEmail = normalizeEmail(decoded.email);
  if (!decoded.uid || !tokenEmail) {
    return {
      ok: false,
      status: 401,
      code: 'invalid_request',
      message: 'Invalid or expired session.',
    };
  }

  const db = getAdminDb();
  const userSnap = await db.collection('users').doc(decoded.uid).get();
  if (!userSnap.exists) {
    return {
      ok: false,
      status: 403,
      code: 'invalid_request',
      message: 'Access denied.',
    };
  }

  const userData = userSnap.data() || {};
  const userEmail = normalizeEmail(userData.email || tokenEmail);
  const isSoleSuperAdmin =
    tokenEmail === SOLE_SUPER_ADMIN_EMAIL_CONST &&
    userEmail === SOLE_SUPER_ADMIN_EMAIL_CONST &&
    userData.role === 'super_admin';

  if (!isSoleSuperAdmin) {
    return {
      ok: false,
      status: 403,
      code: 'invalid_request',
      message: 'Access denied.',
    };
  }

  return { ok: true, uid: decoded.uid, email: userEmail, userData };
}

/**
 * POST /api/otp/send-email-otp
 * Body: { email: string, purpose?: string }
 */
export async function handleSendEmailOtp(req: Request, res: Response): Promise<void> {
  try {
    const email = normalizeEmail(req.body?.email);
    const purpose = normalizePurpose(req.body?.purpose);

    if (!isValidEmail(email)) {
      sendError(res, 400, 'invalid_request', 'Please enter a valid email address.');
      return;
    }
    if (!purpose) {
      sendError(res, 400, 'invalid_request', 'Invalid verification purpose.');
      return;
    }
    if (email === SOLE_SUPER_ADMIN_EMAIL_CONST) {
      sendError(res, 400, 'invalid_request', 'This email cannot be used here.');
      return;
    }

    // Validate required server secrets before mutating state
    const otpSalt = getOtpSecretSalt();
    getMailConfig();

    const db = getAdminDb();
    const emailHash = sha256Short(email);
    const ipHash = sha256Short(getClientIp(req));

    // Firestore rate limits (per email AND per IP, max 5 sends per 15 min)
    const emailLimit = await consumeRateLimit(
      `send_email:${emailHash}`,
      SEND_RATE_LIMIT_MAX_PER_EMAIL,
      RATE_LIMIT_WINDOW_MS
    );
    if (!emailLimit.allowed) {
      sendError(res, 429, 'locked', 'Too many requests. Please try again later.', {
        retryAfterSeconds: emailLimit.retryAfterSeconds,
      });
      return;
    }

    const ipLimit = await consumeRateLimit(
      `send_ip:${ipHash}`,
      SEND_RATE_LIMIT_MAX_PER_IP,
      RATE_LIMIT_WINDOW_MS
    );
    if (!ipLimit.allowed) {
      sendError(res, 429, 'locked', 'Too many requests. Please try again later.', {
        retryAfterSeconds: ipLimit.retryAfterSeconds,
      });
      return;
    }

    if (purpose === 'reseller_registration' || purpose === 'registration') {
      const existingUserSnap = await db
        .collection('users')
        .where('email', '==', email)
        .limit(1)
        .get();

      if (!existingUserSnap.empty) {
        const existingUser = existingUserSnap.docs[0].data() || {};
        if (existingUser.status === 'approved') {
          sendError(res, 409, 'invalid_request', 'This email is already registered.');
          return;
        }
      }
    }

    const otpDocRef = db.collection('emailOtps').doc(emailOtpDocId(email, purpose));
    const otpDocSnap = await otpDocRef.get();
    const now = Date.now();

    if (otpDocSnap.exists) {
      const otpData = otpDocSnap.data() || {};

      const lockedUntil = parseTimestampMs(otpData.lockedUntil);
      if (lockedUntil > now) {
        const retryAfterSeconds = Math.max(1, Math.ceil((lockedUntil - now) / 1000));
        const waitMinutes = Math.ceil(retryAfterSeconds / 60);
        sendError(
          res,
          429,
          'locked',
          `Too many wrong attempts. Try again in ${waitMinutes} minute${waitMinutes === 1 ? '' : 's'}.`,
          { attemptsLeft: 0, retryAfterSeconds }
        );
        return;
      }

      const lastSent = parseTimestampMs(otpData.lastSentAt);
      const elapsedSeconds = Math.floor((now - lastSent) / 1000);
      if (lastSent > 0 && elapsedSeconds < COOLDOWN_SECONDS) {
        const retryAfterSeconds = COOLDOWN_SECONDS - elapsedSeconds;
        sendError(
          res,
          429,
          'cooldown',
          `Please wait ${retryAfterSeconds} seconds before requesting a new code.`,
          { retryAfterSeconds }
        );
        return;
      }
    }

    const code = generateSixDigitOtp();
    const hashedCode = hashOtp(code, otpSalt);
    const expiresAt = Timestamp.fromDate(new Date(now + OTP_EXPIRY_SECONDS * 1000));

    await otpDocRef.set({
      email,
      type: purpose,
      hashedCode,
      expiresAt,
      attemptsLeft: MAX_ATTEMPTS,
      lastSentAt: FieldValue.serverTimestamp(),
      lockedUntil: null,
    });

    try {
      await sendOtpEmail({
        toEmail: email,
        code,
        kind: 'email_otp',
        expiryMinutes: OTP_EXPIRY_MINUTES,
      });
    } catch (mailErr: any) {
      console.error(`[sendEmailOtp] SMTP delivery failed emailHash=${emailHash}:`, mailErr?.message || mailErr);
      await otpDocRef.delete().catch(() => {});
      sendError(res, 500, 'server', 'Could not send the code. Please try again.');
      return;
    }

    res.status(200).json({
      ok: true,
      expiresInSeconds: OTP_EXPIRY_SECONDS,
      cooldownSeconds: COOLDOWN_SECONDS,
    });
  } catch (err: any) {
    console.error('[sendEmailOtp] Error:', err?.message || err);
    sendError(res, 500, 'server', 'Could not send the code. Please try again.');
  }
}

/**
 * POST /api/otp/verify-email-otp
 * Body: { email: string, purpose?: string, code: string }
 */
export async function handleVerifyEmailOtp(req: Request, res: Response): Promise<void> {
  try {
    const email = normalizeEmail(req.body?.email);
    const purpose = normalizePurpose(req.body?.purpose);
    const code = typeof req.body?.code === 'string' || typeof req.body?.code === 'number'
      ? String(req.body.code).trim()
      : '';

    if (!isValidEmail(email) || !purpose || !SIX_DIGIT_REGEX.test(code)) {
      sendError(res, 400, 'invalid_request', 'Please enter a valid email and 6-digit code.');
      return;
    }
    if (email === SOLE_SUPER_ADMIN_EMAIL_CONST) {
      sendError(res, 400, 'invalid_request', 'This email cannot be used here.');
      return;
    }

    const otpSalt = getOtpSecretSalt();
    const db = getAdminDb();
    const ipHash = sha256Short(getClientIp(req));

    const ipLimit = await consumeRateLimit(
      `verify_ip:${ipHash}`,
      VERIFY_RATE_LIMIT_MAX_PER_IP,
      RATE_LIMIT_WINDOW_MS
    );
    if (!ipLimit.allowed) {
      sendError(res, 429, 'locked', 'Too many requests. Please try again later.', {
        retryAfterSeconds: ipLimit.retryAfterSeconds,
      });
      return;
    }

    const docId = emailOtpDocId(email, purpose);
    const otpDocRef = db.collection('emailOtps').doc(docId);
    const inputHash = hashOtp(code, otpSalt);
    const now = Date.now();

    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(otpDocRef);
      if (!snap.exists) {
        return { kind: 'expired' as const };
      }

      const otpData = snap.data() || {};
      const lockedUntil = parseTimestampMs(otpData.lockedUntil);
      if (lockedUntil > now) {
        return {
          kind: 'locked' as const,
          retryAfterSeconds: Math.max(1, Math.ceil((lockedUntil - now) / 1000)),
        };
      }

      const expiresAt = parseTimestampMs(otpData.expiresAt);
      if (!expiresAt || now > expiresAt) {
        tx.delete(otpDocRef);
        return { kind: 'expired' as const };
      }

      const attemptsLeft =
        typeof otpData.attemptsLeft === 'number' ? otpData.attemptsLeft : MAX_ATTEMPTS;
      if (attemptsLeft <= 0) {
        tx.update(otpDocRef, {
          attemptsLeft: 0,
          lockedUntil: Timestamp.fromDate(new Date(now + LOCKOUT_MS)),
        });
        return {
          kind: 'locked' as const,
          retryAfterSeconds: Math.ceil(LOCKOUT_MS / 1000),
        };
      }

      if (!hashesMatch(otpData.hashedCode, inputHash)) {
        const remaining = attemptsLeft - 1;
        if (remaining <= 0) {
          tx.update(otpDocRef, {
            attemptsLeft: 0,
            lockedUntil: Timestamp.fromDate(new Date(now + LOCKOUT_MS)),
          });
          return {
            kind: 'locked' as const,
            retryAfterSeconds: Math.ceil(LOCKOUT_MS / 1000),
          };
        }

        tx.update(otpDocRef, { attemptsLeft: remaining });
        return { kind: 'wrong_code' as const, attemptsLeft: remaining };
      }

      tx.set(db.collection('verifiedEmails').doc(docId), {
        email,
        purpose,
        verified: true,
        verifiedAt: FieldValue.serverTimestamp(),
        verifiedUntil: Timestamp.fromDate(new Date(now + 30 * 60 * 1000)),
      });
      tx.delete(otpDocRef);
      return { kind: 'verified' as const };
    });

    if (outcome.kind === 'expired') {
      sendError(res, 400, 'expired', 'Code expired. Please request a new one.');
      return;
    }
    if (outcome.kind === 'locked') {
      const mins = Math.ceil(outcome.retryAfterSeconds / 60);
      sendError(
        res,
        429,
        'locked',
        `Too many wrong attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`,
        { attemptsLeft: 0, retryAfterSeconds: outcome.retryAfterSeconds }
      );
      return;
    }
    if (outcome.kind === 'wrong_code') {
      sendError(
        res,
        400,
        'wrong_code',
        `Wrong code. ${outcome.attemptsLeft} ${outcome.attemptsLeft === 1 ? 'attempt' : 'attempts'} left.`,
        { attemptsLeft: outcome.attemptsLeft }
      );
      return;
    }

    res.status(200).json({ ok: true, verified: true });
  } catch (err: any) {
    console.error('[verifyEmailOtp] Error:', err?.message || err);
    sendError(res, 500, 'server', 'Could not verify the code. Please try again.');
  }
}

/**
 * POST /api/otp/super-admin/start
 * Requires header: Authorization: Bearer <Firebase ID token>
 */
export async function handleSuperAdminStart(req: Request, res: Response): Promise<void> {
  try {
    const authResult = await verifySuperAdminBearer(req);
    if (authResult.ok === false) {
      sendError(res, authResult.status, authResult.code, authResult.message);
      return;
    }

    const { uid, email } = authResult;

    // Validate secrets before clearing claims or writing OTP doc
    const otpSalt = getOtpSecretSalt();
    getMailConfig();

    const adminAuth = getAdminAuth();
    const db = getAdminDb();

    // Clear previous OTP-verified session custom claims
    await adminAuth.setCustomUserClaims(uid, {
      role: 'super_admin',
      otpSession: null,
      otpExpiresAt: null,
    });

    const otpDocRef = db.collection('emailOtps').doc(superAdminOtpDocId(email));
    const otpDocSnap = await otpDocRef.get();
    const now = Date.now();

    if (otpDocSnap.exists) {
      const existing = otpDocSnap.data() || {};

      const lockedUntil = parseTimestampMs(existing.lockedUntil);
      if (lockedUntil > now) {
        const retryAfterSeconds = Math.max(1, Math.ceil((lockedUntil - now) / 1000));
        const waitMinutes = Math.ceil(retryAfterSeconds / 60);
        sendError(
          res,
          429,
          'locked',
          `Account locked for ${waitMinutes} minute${waitMinutes === 1 ? '' : 's'}.`,
          { attemptsLeft: 0, retryAfterSeconds }
        );
        return;
      }

      const lastSentAt = parseTimestampMs(existing.lastSentAt);
      const elapsedSeconds = Math.floor((now - lastSentAt) / 1000);
      if (lastSentAt > 0 && elapsedSeconds < COOLDOWN_SECONDS) {
        const retryAfterSeconds = COOLDOWN_SECONDS - elapsedSeconds;
        sendError(
          res,
          429,
          'cooldown',
          `Please wait ${retryAfterSeconds} seconds before requesting a new code.`,
          { retryAfterSeconds }
        );
        return;
      }
    }

    const code = generateSixDigitOtp();
    const hashedCode = hashOtp(code, otpSalt);
    const expiresAt = Timestamp.fromDate(new Date(now + OTP_EXPIRY_SECONDS * 1000));

    await otpDocRef.set({
      uid,
      email,
      type: 'super_admin_login',
      hashedCode,
      expiresAt,
      attemptsLeft: MAX_ATTEMPTS,
      lastSentAt: FieldValue.serverTimestamp(),
      lockedUntil: null,
    });

    try {
      await sendOtpEmail({
        toEmail: email,
        code,
        kind: 'super_admin',
        expiryMinutes: OTP_EXPIRY_MINUTES,
      });
    } catch (mailErr: any) {
      console.error('[superAdminStart] SMTP delivery failed:', mailErr?.message || mailErr);
      await otpDocRef.delete().catch(() => {});
      sendError(res, 500, 'server', 'Could not send the code. Please try again.');
      return;
    }

    try {
      await db.collection('auditLogs').add({
        action: 'super_admin_otp_requested',
        userId: uid,
        userEmail: email,
        role: 'super_admin',
        ip: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || 'unknown').slice(0, 300),
        timestamp: FieldValue.serverTimestamp(),
      });
    } catch (logErr: any) {
      console.warn('[superAdminStart] Audit log skipped:', logErr?.message || logErr);
    }

    res.status(200).json({
      ok: true,
      expiresInSeconds: OTP_EXPIRY_SECONDS,
      cooldownSeconds: COOLDOWN_SECONDS,
    });
  } catch (err: any) {
    console.error('[superAdminStart] Error:', err?.message || err);
    sendError(res, 500, 'server', 'Could not send the code. Please try again.');
  }
}

/**
 * POST /api/otp/super-admin/verify
 * Requires header: Authorization: Bearer <Firebase ID token>
 * Body: { code: string }
 */
export async function handleSuperAdminVerify(req: Request, res: Response): Promise<void> {
  try {
    const authResult = await verifySuperAdminBearer(req);
    if (authResult.ok === false) {
      sendError(res, authResult.status, authResult.code, authResult.message);
      return;
    }

    const code = typeof req.body?.code === 'string' || typeof req.body?.code === 'number'
      ? String(req.body.code).trim()
      : '';
    if (!SIX_DIGIT_REGEX.test(code)) {
      sendError(res, 400, 'invalid_request', 'Please enter the full 6-digit code.');
      return;
    }

    const { uid, email } = authResult;
    const otpSalt = getOtpSecretSalt();
    const db = getAdminDb();
    const adminAuth = getAdminAuth();
    const otpDocRef = db.collection('emailOtps').doc(superAdminOtpDocId(email));
    const inputHash = hashOtp(code, otpSalt);
    const now = Date.now();

    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(otpDocRef);
      if (!snap.exists) {
        return { kind: 'expired' as const };
      }

      const otpData = snap.data() || {};
      if (otpData.uid && otpData.uid !== uid) {
        return { kind: 'forbidden' as const };
      }

      const lockedUntil = parseTimestampMs(otpData.lockedUntil);
      if (lockedUntil > now) {
        return {
          kind: 'locked' as const,
          retryAfterSeconds: Math.max(1, Math.ceil((lockedUntil - now) / 1000)),
        };
      }

      const expiresAt = parseTimestampMs(otpData.expiresAt);
      if (!expiresAt || now > expiresAt) {
        tx.delete(otpDocRef);
        return { kind: 'expired' as const };
      }

      const attemptsLeft =
        typeof otpData.attemptsLeft === 'number' ? otpData.attemptsLeft : MAX_ATTEMPTS;
      if (attemptsLeft <= 0) {
        tx.update(otpDocRef, {
          attemptsLeft: 0,
          lockedUntil: Timestamp.fromDate(new Date(now + LOCKOUT_MS)),
        });
        return {
          kind: 'locked' as const,
          retryAfterSeconds: Math.ceil(LOCKOUT_MS / 1000),
          justLocked: true,
        };
      }

      if (!hashesMatch(otpData.hashedCode, inputHash)) {
        const remaining = attemptsLeft - 1;
        if (remaining <= 0) {
          tx.update(otpDocRef, {
            attemptsLeft: 0,
            lockedUntil: Timestamp.fromDate(new Date(now + LOCKOUT_MS)),
          });
          return {
            kind: 'locked' as const,
            retryAfterSeconds: Math.ceil(LOCKOUT_MS / 1000),
            justLocked: true,
          };
        }

        tx.update(otpDocRef, { attemptsLeft: remaining });
        return { kind: 'wrong_code' as const, attemptsLeft: remaining };
      }

      tx.delete(otpDocRef);
      return { kind: 'verified' as const };
    });

    if (outcome.kind === 'forbidden') {
      sendError(res, 403, 'invalid_request', 'Access denied.');
      return;
    }
    if (outcome.kind === 'expired') {
      sendError(res, 400, 'expired', 'Code expired. Please request a new one.');
      return;
    }
    if (outcome.kind === 'locked') {
      if (outcome.justLocked) {
        await adminAuth
          .setCustomUserClaims(uid, {
            role: 'super_admin',
            otpSession: null,
            otpExpiresAt: null,
          })
          .catch(() => {});
      }
      const mins = Math.ceil(outcome.retryAfterSeconds / 60);
      sendError(
        res,
        429,
        'locked',
        `Account locked for ${mins} minute${mins === 1 ? '' : 's'}.`,
        { attemptsLeft: 0, retryAfterSeconds: outcome.retryAfterSeconds }
      );
      return;
    }
    if (outcome.kind === 'wrong_code') {
      try {
        await db.collection('auditLogs').add({
          action: 'super_admin_otp_failed_attempt',
          userId: uid,
          userEmail: email,
          attemptsRemaining: outcome.attemptsLeft,
          ip: getClientIp(req),
          userAgent: String(req.headers['user-agent'] || 'unknown').slice(0, 300),
          timestamp: FieldValue.serverTimestamp(),
        });
      } catch (_) {}

      sendError(
        res,
        400,
        'wrong_code',
        `Wrong code. ${outcome.attemptsLeft} ${outcome.attemptsLeft === 1 ? 'attempt' : 'attempts'} left.`,
        { attemptsLeft: outcome.attemptsLeft }
      );
      return;
    }

    const sessionId = crypto.randomUUID();
    const sessionExpiresAt = now + SUPER_ADMIN_SESSION_HOURS * 60 * 60 * 1000;

    await adminAuth.setCustomUserClaims(uid, {
      role: 'super_admin',
      otpSession: sessionId,
      otpExpiresAt: sessionExpiresAt,
    });

    await db.collection('adminSessions').doc(uid).set({
      uid,
      email,
      verified: true,
      sessionId,
      expiresAt: sessionExpiresAt,
      verifiedAt: FieldValue.serverTimestamp(),
    });

    try {
      await db.collection('auditLogs').add({
        action: 'super_admin_otp_login_success',
        userId: uid,
        userEmail: email,
        role: 'super_admin',
        sessionId,
        sessionExpiresAt,
        ip: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || 'unknown').slice(0, 300),
        timestamp: FieldValue.serverTimestamp(),
      });
    } catch (logErr: any) {
      console.warn('[superAdminVerify] Audit log skipped:', logErr?.message || logErr);
    }

    res.status(200).json({
      ok: true,
      verified: true,
      expiresAt: sessionExpiresAt,
    });
  } catch (err: any) {
    console.error('[superAdminVerify] Error:', err?.message || err);
    sendError(res, 500, 'server', 'Could not verify the code. Please try again.');
  }
}

/**
 * POST /api/otp/super-admin/clear
 * Requires header: Authorization: Bearer <Firebase ID token>
 */
export async function handleSuperAdminClear(req: Request, res: Response): Promise<void> {
  try {
    const authResult = await verifySuperAdminBearer(req);
    if (authResult.ok === false) {
      sendError(res, authResult.status, authResult.code, authResult.message);
      return;
    }

    const { uid } = authResult;
    const adminAuth = getAdminAuth();
    const db = getAdminDb();

    await adminAuth.setCustomUserClaims(uid, {
      role: 'super_admin',
      otpSession: null,
      otpExpiresAt: null,
    });
    await db.collection('adminSessions').doc(uid).delete().catch(() => {});

    res.status(200).json({ ok: true });
  } catch (err: any) {
    console.error('[superAdminClear] Error:', err?.message || err);
    sendError(res, 500, 'server', 'Could not clear session. Please try again.');
  }
}
