import crypto from 'crypto';
import nodemailer from 'nodemailer';
import type { Request, Response } from 'express';

export type OtpScope = 'register' | 'super_admin';

interface ChallengePayload {
  v: 1;
  kind: 'challenge';
  scope: OtpScope;
  email: string;
  jti: string;
  codeHash: string;
  iat: number;
  exp: number;
}

interface AttemptPayload {
  v: 1;
  kind: 'attempt';
  scope: OtpScope;
  email: string;
  jti: string;
  failedCount: number;
  exp: number;
}

interface LockoutPayload {
  v: 1;
  kind: 'lockout';
  scope: OtpScope;
  email: string;
  until: number;
  exp: number;
}

const DEFAULT_PROJECT_ID = 'sky-automation-reseller';
const DEFAULT_DB_ID = 'ai-studio-5b67ed85-eca9-4578-81ec-a8f1bfd7298e';
const DEFAULT_FIREBASE_WEB_API_KEY = 'AIzaSyBXbIRN0gBpQvP2l5ReztrUkC054PBwZIE';
const SOLE_SUPER_ADMIN_EMAIL = 'skyautomationtech@gmail.com';

const MAX_ATTEMPTS = 5;
const COOLDOWN_MS = 60 * 1000;
const LOCKOUT_MS = 15 * 60 * 1000;
const TTL_MS: Record<OtpScope, number> = {
  register: 10 * 60 * 1000, // 10 minutes
  super_admin: 5 * 60 * 1000, // 5 minutes
};

// Warm-instance convenience caches (all verification guarantees still work statelessly via HMAC tokens)
const latestChallenges = new Map<string, { otpToken: string; attemptToken: string; lastSentAt: number }>();
const failedAttemptsByJti = new Map<string, number>();
const usedJtis = new Map<string, number>();
const lockoutsByKey = new Map<string, number>();

function cleanupCaches(now: number): void {
  for (const [jti, exp] of usedJtis.entries()) {
    if (now > exp) {
      usedJtis.delete(jti);
      failedAttemptsByJti.delete(jti);
    }
  }
  for (const [key, until] of lockoutsByKey.entries()) {
    if (now > until) {
      lockoutsByKey.delete(key);
    }
  }
}

function cleanEnvValue(raw: string | undefined): string {
  if (!raw) return '';
  let val = raw.trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  if (/^MY_(GMAIL_USER|GMAIL_APP_PASSWORD|OTP_SECRET_SALT|APP_URL|GEMINI_API_KEY)$/i.test(val)) {
    return '';
  }
  return val;
}

function resolveAppsScriptUrl(): string {
  const raw = cleanEnvValue(process.env.GMAIL_APPS_SCRIPT_URL || process.env.EMAIL_WEBHOOK_URL);
  if (!raw) return '';
  if (/^AKfycb[A-Za-z0-9_-]+$/.test(raw)) {
    return `https://script.google.com/macros/s/${raw}/exec`;
  }
  return raw;
}

export function getGmailCredentials(): { user: string; pass: string } {
  const user = cleanEnvValue(
    process.env.GMAIL_USER || process.env.SMTP_USER || process.env.EMAIL_USER || SOLE_SUPER_ADMIN_EMAIL
  );
  const rawPass = cleanEnvValue(
    process.env.GMAIL_APP_PASSWORD ||
      process.env.GOOGLE_APP_PASSWORD ||
      process.env.SMTP_PASS ||
      process.env.EMAIL_APP_PASSWORD
  );
  const pass = rawPass.replace(/[\s-]+/g, '').trim();
  return { user, pass };
}

export function getEmailConfigDiagnostics() {
  const envUser = cleanEnvValue(process.env.GMAIL_USER || process.env.SMTP_USER || process.env.EMAIL_USER);
  const { pass } = getGmailCredentials();
  const appsScriptUrl = resolveAppsScriptUrl();
  const resendApiKey = cleanEnvValue(process.env.RESEND_API_KEY || process.env.RES_API_KEY);
  const otpSalt = cleanEnvValue(process.env.OTP_SECRET_SALT);

  return {
    hasEnvGmailUser: Boolean(envUser),
    hasEnvGmailPass: Boolean(pass),
    hasAppsScriptUrl: Boolean(appsScriptUrl),
    hasResendKey: Boolean(resendApiKey),
    hasOtpSalt: Boolean(otpSalt),
  };
}

function getHmacSecret(): string {
  const envSalt = cleanEnvValue(process.env.OTP_SECRET_SALT);
  if (envSalt) {
    return envSalt;
  }
  const { user, pass } = getGmailCredentials();
  return crypto
    .createHash('sha256')
    .update(`${DEFAULT_PROJECT_ID}|${DEFAULT_DB_ID}|${user}|${pass}|resellbd_stateless_otp_v1`)
    .digest('hex');
}

function normalizeEmail(email: unknown): string {
  return String(email || '').trim().toLowerCase();
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function base64UrlEncode(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64url');
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8');
}

function signToken(payload: object): string {
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const sig = crypto
    .createHmac('sha256', getHmacSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyToken<T extends { exp?: number }>(token: unknown): T | null {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;

  const encoded = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!encoded || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getHmacSecret())
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    return JSON.parse(base64UrlDecode(encoded)) as T;
  } catch {
    return null;
  }
}

function hashOtpCode(scope: OtpScope, email: string, code: string, jti: string): string {
  return crypto
    .createHmac('sha256', getHmacSecret())
    .update(`${scope}:${email}:${code}:${jti}`)
    .digest('hex');
}

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) return {};
  const result: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try {
        result[k] = decodeURIComponent(v);
      } catch {
        result[k] = v;
      }
    }
  }
  return result;
}

function setAuthCookies(req: Request, res: Response, scope: OtpScope, tokens: { otpToken?: string; attemptToken?: string; lockoutToken?: string }): void {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const baseFlags = isHttps ? 'Path=/; HttpOnly; SameSite=None; Secure' : 'Path=/; HttpOnly; SameSite=Lax';
  const cookies: string[] = [];

  if (tokens.otpToken !== undefined) {
    const maxAge = Math.ceil(TTL_MS[scope] / 1000);
    cookies.push(`resellbd_otp_${scope}=${encodeURIComponent(tokens.otpToken)}; ${baseFlags}; Max-Age=${maxAge}`);
  }
  if (tokens.attemptToken !== undefined) {
    const maxAge = Math.ceil(TTL_MS[scope] / 1000);
    cookies.push(`resellbd_att_${scope}=${encodeURIComponent(tokens.attemptToken)}; ${baseFlags}; Max-Age=${maxAge}`);
  }
  if (tokens.lockoutToken !== undefined) {
    const maxAge = Math.ceil(LOCKOUT_MS / 1000);
    cookies.push(`resellbd_lock_${scope}=${encodeURIComponent(tokens.lockoutToken)}; ${baseFlags}; Max-Age=${maxAge}`);
  }

  if (cookies.length > 0) {
    res.setHeader('Set-Cookie', cookies);
  }
}

function clearAuthCookies(req: Request, res: Response, scope: OtpScope): void {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const baseFlags = isHttps ? 'Path=/; HttpOnly; SameSite=None; Secure; Max-Age=0' : 'Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
  const existing = res.getHeader('Set-Cookie');
  const existingArr = Array.isArray(existing) ? existing.map(String) : existing ? [String(existing)] : [];
  res.setHeader('Set-Cookie', [
    ...existingArr,
    `resellbd_otp_${scope}=; ${baseFlags}`,
    `resellbd_att_${scope}=; ${baseFlags}`,
  ]);
}

async function sendOtpEmail(params: { toEmail: string; code: string; scope: OtpScope }): Promise<void> {
  const isSuperAdmin = params.scope === 'super_admin';
  const ttlMinutes = isSuperAdmin ? 5 : 10;
  const subject = isSuperAdmin
    ? `${params.code} — ReSellBD Super Admin 2-Step Verification Code`
    : `${params.code} — ReSellBD Email Verification Code`;

  const headline = isSuperAdmin
    ? 'Super Admin Two-Step Verification'
    : 'Verify Your Email Address';

  const subtitle = isSuperAdmin
    ? 'Use the 6-digit security code below to complete your Super Admin sign-in:'
    : 'Use the 6-digit verification code below to verify your email address for ReSellBD Reseller Registration:';

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; max-width: 520px; margin: 0 auto; background: #0b1324; color: #f8fafc; border-radius: 16px; padding: 32px 24px; border: 1px solid #1e293b;">
      <div style="text-align: center; margin-bottom: 24px;">
        <div style="display: inline-block; background: linear-gradient(135deg, #0e9aa7, #3dd055); color: #ffffff; font-weight: 800; font-size: 18px; padding: 8px 18px; border-radius: 10px; letter-spacing: 0.5px;">
          ReSellBD
        </div>
        <h2 style="margin: 18px 0 6px; font-size: 20px; color: #ffffff;">${headline}</h2>
        <p style="margin: 0; font-size: 13px; color: #94a3b8;">${subtitle}</p>
      </div>
      <div style="background: #111c33; border: 1px solid #263653; border-radius: 12px; padding: 20px; text-align: center; margin: 20px 0;">
        <div style="font-size: 34px; font-weight: 900; letter-spacing: 10px; color: #3dd055; font-family: monospace;">
          ${params.code}
        </div>
        <p style="margin: 12px 0 0; font-size: 12px; color: #cbd5e1;">
          This code expires in <strong>${ttlMinutes} minutes</strong>.
        </p>
      </div>
      <p style="font-size: 12px; color: #94a3b8; line-height: 1.6; margin: 16px 0 0;">
        For your security, never share this code with anyone. If you did not request this verification code, you can safely ignore this email.
      </p>
      <div style="margin-top: 24px; padding-top: 16px; border-top: 1px solid #1e293b; text-align: center; font-size: 11px; color: #64748b;">
        &copy; ${new Date().getFullYear()} ReSellBD &bull; Sky Automation Tech
      </div>
    </div>
  `;

  const textBody = `Your ReSellBD verification code is: ${params.code}. It expires in ${ttlMinutes} minutes.`;

  // 0. Try Google Apps Script Web App URL if configured (allows Gmail delivery via HTTPS on Vercel)
  let appsScriptError: string | null = null;
  const appsScriptUrl = resolveAppsScriptUrl();
  if (appsScriptUrl) {
    try {
      const resp = await fetch(appsScriptUrl, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: params.toEmail,
          subject,
          html,
        }),
      });
      const rawText = await resp.text().catch(() => '');
      let data: any = {};
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        data = {};
      }
      if (resp.ok && data?.success) {
        return;
      }
      const isHtmlAuthRedirect = rawText.trim().startsWith('<');
      appsScriptError = isHtmlAuthRedirect
        ? 'Apps Script returned HTML login/permission page (set Who has access: Anyone & authorize GmailApp).'
        : data?.error || `Apps Script HTTP ${resp.status}`;
      console.warn('[sendOtpEmail] Apps Script response warning:', appsScriptError);
    } catch (scriptErr: any) {
      appsScriptError = scriptErr?.message || String(scriptErr);
      console.warn('[sendOtpEmail] Apps Script webhook error:', appsScriptError);
    }
  }

  // 1. Try Resend HTTP API over HTTPS (port 443) - works on Vercel without SMTP blocking
  let resendError: string | null = null;
  const resendApiKey = cleanEnvValue(process.env.RESEND_API_KEY || process.env.RES_API_KEY);
  if (resendApiKey) {
    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${resendApiKey}`,
        },
        body: JSON.stringify({
          from: 'ReSellBD Security <onboarding@resend.dev>',
          to: [params.toEmail],
          subject,
          text: textBody,
          html,
        }),
      });
      if (resp.ok) {
        return;
      }
      const errText = await resp.text().catch(() => '');
      resendError = `Resend HTTP ${resp.status}: ${errText.slice(0, 120)}`;
      console.warn('[sendOtpEmail] Resend HTTP API warning:', resp.status, errText);
    } catch (resendErr: any) {
      resendError = resendErr?.message || String(resendErr);
      console.warn('[sendOtpEmail] Resend HTTP API error:', resendError);
    }
  }

  // 2. Gmail SMTP via Google App Password (port 465 SSL / port 587 STARTTLS)
  const { user, pass } = getGmailCredentials();
  if (!user || !pass) {
    const err: any = new Error(
      appsScriptError
        ? `Apps Script failed (${appsScriptError}) and GMAIL_APP_PASSWORD is not configured on the server.`
        : 'Server email configuration is missing (GMAIL_APP_PASSWORD is not set).'
    );
    err.deliveryReason = appsScriptError ? 'apps_script_failed' : 'missing_credentials';
    throw err;
  }

  const mailOptions = {
    from: `"ReSellBD Security" <${user}>`,
    to: params.toEmail,
    subject,
    text: textBody,
    html,
  };

  const smtpConfigs = [
    { host: 'smtp.gmail.com', port: 465, secure: true, tls: { rejectUnauthorized: false } },
    { host: 'smtp.gmail.com', port: 587, secure: false, requireTLS: true, tls: { rejectUnauthorized: false } },
  ];

  let lastError: any = null;
  for (const cfg of smtpConfigs) {
    try {
      const transporter = nodemailer.createTransport({
        ...cfg,
        connectionTimeout: 4500,
        greetingTimeout: 4500,
        socketTimeout: 7000,
        auth: { user, pass },
      });
      await transporter.sendMail(mailOptions);
      return;
    } catch (err: any) {
      lastError = err;
      const errMsg = String(err?.message || err);
      console.warn(`[sendOtpEmail] Attempt failed on port ${cfg.port}:`, errMsg);
      if (err?.code === 'EAUTH' || errMsg.includes('535') || errMsg.includes('BadCredentials') || errMsg.includes('Username and Password not accepted')) {
        const authErr: any = new Error('Gmail App Password was rejected by Google (535 Invalid login).');
        authErr.deliveryReason = 'gmail_auth_failed';
        throw authErr;
      }
    }
  }

  const rawMsg = String(lastError?.message || '');
  const isTimeout = /timeout|ETIMEDOUT|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ESOCKET/i.test(rawMsg);
  const outErr: any = new Error(
    appsScriptError
      ? `Apps Script (${appsScriptError}) and Gmail SMTP (${rawMsg || 'connection failed'}) both failed.`
      : rawMsg || resendError || 'All SMTP connection attempts failed.'
  );
  outErr.deliveryReason = isTimeout ? 'smtp_timeout' : 'email_delivery_failed';
  throw outErr;
}

let cachedGoogleCerts: { certs: Record<string, string>; expiresAt: number } | null = null;

async function fetchGoogleSecureTokenCerts(forceRefresh = false): Promise<Record<string, string>> {
  const now = Date.now();
  if (!forceRefresh && cachedGoogleCerts && now < cachedGoogleCerts.expiresAt) {
    return cachedGoogleCerts.certs;
  }

  const resp = await fetch(
    'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
  );
  if (!resp.ok) {
    throw new Error(`Failed to fetch Google X.509 certificates (${resp.status})`);
  }

  const certs = (await resp.json()) as Record<string, string>;
  const cacheControl = resp.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeMs = maxAgeMatch ? Math.min(parseInt(maxAgeMatch[1], 10) * 1000, 6 * 60 * 60 * 1000) : 3600 * 1000;

  cachedGoogleCerts = {
    certs,
    expiresAt: now + Math.max(60 * 1000, maxAgeMs),
  };
  return certs;
}

async function verifyIdTokenWithGoogleCerts(idToken: string, projectId: string): Promise<{ uid: string; email: string } | null> {
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  let header: any;
  let payload: any;
  try {
    header = JSON.parse(base64UrlDecode(headerB64));
    payload = JSON.parse(base64UrlDecode(payloadB64));
  } catch {
    return null;
  }

  if (header?.alg !== 'RS256' || typeof header?.kid !== 'string' || !header.kid) {
    return null;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const expectedIssuer = `https://securetoken.google.com/${projectId}`;
  if (
    payload?.aud !== projectId ||
    payload?.iss !== expectedIssuer ||
    typeof payload?.sub !== 'string' ||
    !payload.sub ||
    typeof payload?.exp !== 'number' ||
    payload.exp <= nowSec - 60 ||
    typeof payload?.iat !== 'number' ||
    payload.iat > nowSec + 300
  ) {
    return null;
  }

  let certs = await fetchGoogleSecureTokenCerts(false);
  let certPem = certs[header.kid];
  if (!certPem) {
    certs = await fetchGoogleSecureTokenCerts(true);
    certPem = certs[header.kid];
  }
  if (!certPem) {
    return null;
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();

  const sigBuf = Buffer.from(sigB64, 'base64url');
  const isValid = verifier.verify(certPem, sigBuf);
  if (!isValid || !payload?.email) {
    return null;
  }

  return {
    uid: String(payload.sub),
    email: normalizeEmail(payload.email),
  };
}

export async function verifyFirebaseCallerIdToken(req: Request): Promise<{ uid: string; email: string }> {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const idToken = match ? match[1].trim() : '';

  if (!idToken) {
    const err: any = new Error('Authentication required. Please sign in again.');
    err.status = 401;
    err.code = 'unauthenticated';
    throw err;
  }

  const projectId = (process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID).trim();

  // Primary: Local RS256 verification using Google's cached X.509 certificates (no API-key restriction issues)
  try {
    const verified = await verifyIdTokenWithGoogleCerts(idToken, projectId);
    if (verified) {
      return verified;
    }
  } catch (certErr) {
    console.warn('[OTP:Auth] Cert verification note, trying lookup fallback:', (certErr as any)?.message || certErr);
  }

  // Secondary fallback: Identity Toolkit REST lookup
  const apiKey = (process.env.FIREBASE_WEB_API_KEY || process.env.VITE_FIREBASE_API_KEY || DEFAULT_FIREBASE_WEB_API_KEY).trim();
  const resp = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken }),
  });

  if (!resp.ok) {
    const err: any = new Error('Your sign-in session is invalid or expired. Please sign in again.');
    err.status = 401;
    err.code = 'unauthenticated';
    throw err;
  }

  const data: any = await resp.json();
  const user = data?.users?.[0];
  if (!user?.localId || !user?.email) {
    const err: any = new Error('Unable to verify authenticated user.');
    err.status = 401;
    err.code = 'unauthenticated';
    throw err;
  }

  return {
    uid: String(user.localId),
    email: normalizeEmail(user.email),
  };
}

export async function handleSendOtpRequest(req: Request, res: Response, scope: OtpScope, overrideEmail?: string): Promise<void> {
  const now = Date.now();
  cleanupCaches(now);

  const email = normalizeEmail(overrideEmail || req.body?.email);
  if (!isValidEmail(email)) {
    res.status(400).json({ error: 'Please provide a valid email address.', code: 'invalid-argument' });
    return;
  }

  if (scope === 'super_admin' && email !== SOLE_SUPER_ADMIN_EMAIL) {
    res.status(403).json({ error: 'Unauthorized Super Admin account.', code: 'permission-denied' });
    return;
  }

  const key = `${scope}:${email}`;
  const cookies = parseCookies(req);

  // Check active lockout first
  const rawLockToken = req.body?.lockoutToken || cookies[`resellbd_lock_${scope}`];
  const lockPayload = verifyToken<LockoutPayload>(rawLockToken);
  const tokenLockUntil = lockPayload && lockPayload.kind === 'lockout' && lockPayload.scope === scope && lockPayload.email === email
    ? lockPayload.until
    : 0;
  const memLockUntil = lockoutsByKey.get(key) || 0;
  const activeLockUntil = Math.max(tokenLockUntil, memLockUntil);

  if (activeLockUntil > now) {
    const minsLeft = Math.max(1, Math.ceil((activeLockUntil - now) / 60000));
    res.status(429).json({
      error: `Account locked for ${minsLeft} more minute(s) due to maximum attempts exceeded.`,
      code: 'resource-exhausted',
      isLocked: true,
      lockoutMinutes: minsLeft,
    });
    return;
  }

  // Check 60s resend cooldown (from signed otpToken OR memory cache)
  const incomingOtpToken = req.body?.otpToken || cookies[`resellbd_otp_${scope}`] || latestChallenges.get(key)?.otpToken;
  const existingChallenge = verifyToken<ChallengePayload>(incomingOtpToken);
  const isSameActiveChallenge =
    existingChallenge &&
    existingChallenge.kind === 'challenge' &&
    existingChallenge.scope === scope &&
    existingChallenge.email === email &&
    existingChallenge.exp > now &&
    !usedJtis.has(existingChallenge.jti);

  const memLastSentAt = latestChallenges.get(key)?.lastSentAt || 0;
  const lastSentAt = Math.max(isSameActiveChallenge ? existingChallenge.iat : 0, memLastSentAt);

  if (lastSentAt > 0 && now - lastSentAt < COOLDOWN_MS) {
    const waitSeconds = Math.max(1, Math.ceil((COOLDOWN_MS - (now - lastSentAt)) / 1000));

    if (scope === 'super_admin' && isSameActiveChallenge) {
      const expiresInSeconds = Math.max(1, Math.ceil((existingChallenge.exp - now) / 1000));
      const activeOtpToken = String(incomingOtpToken);
      const activeAttemptToken =
        req.body?.attemptToken ||
        cookies[`resellbd_att_${scope}`] ||
        latestChallenges.get(key)?.attemptToken;

      res.json({
        success: true,
        email,
        emailSent: true,
        cooldownSeconds: waitSeconds,
        expiresInSeconds,
        otpToken: activeOtpToken,
        attemptToken: activeAttemptToken,
        message: `Please wait ${waitSeconds} seconds before requesting a new code.`,
      });
      return;
    }

    res.status(429).json({
      error: `Please wait ${waitSeconds} seconds before requesting a new code.`,
      code: 'resource-exhausted',
      cooldownSeconds: waitSeconds,
    });
    return;
  }

  // Generate fresh 6-digit OTP
  const otpCode = String(crypto.randomInt(100000, 1000000));
  const jti = crypto.randomUUID();
  const ttlMs = TTL_MS[scope];
  const exp = now + ttlMs;

  const challengePayload: ChallengePayload = {
    v: 1,
    kind: 'challenge',
    scope,
    email,
    jti,
    codeHash: hashOtpCode(scope, email, otpCode, jti),
    iat: now,
    exp,
  };

  const attemptPayload: AttemptPayload = {
    v: 1,
    kind: 'attempt',
    scope,
    email,
    jti,
    failedCount: 0,
    exp,
  };

  const otpToken = signToken(challengePayload);
  const attemptToken = signToken(attemptPayload);

  try {
    await sendOtpEmail({ toEmail: email, code: otpCode, scope });
  } catch (mailErr: any) {
    const deliveryReason = String(mailErr?.deliveryReason || 'email_delivery_failed');
    console.warn(`[OTP:${scope}] Email dispatch failed (${deliveryReason}):`, mailErr?.message || mailErr);
    res.status(503).json({
      success: false,
      emailSent: false,
      error: mailErr?.message || 'Could not deliver verification email.',
      code: 'failed-precondition',
      deliveryReason,
    });
    return;
  }

  latestChallenges.set(key, { otpToken, attemptToken, lastSentAt: now });
  failedAttemptsByJti.set(jti, 0);
  setAuthCookies(req, res, scope, { otpToken, attemptToken });

  res.json({
    success: true,
    email,
    emailSent: true,
    expiresInSeconds: Math.round(ttlMs / 1000),
    cooldownSeconds: Math.round(COOLDOWN_MS / 1000),
    otpToken,
    attemptToken,
    message: 'Verification code sent to your email.',
  });
}

export async function handleVerifyOtpRequest(req: Request, res: Response, scope: OtpScope, overrideEmail?: string): Promise<void> {
  const now = Date.now();
  cleanupCaches(now);

  const email = normalizeEmail(overrideEmail || req.body?.email);
  const code = String(req.body?.code || '').trim();

  if (!isValidEmail(email)) {
    res.status(400).json({ error: 'Please provide a valid email address.', code: 'invalid-argument' });
    return;
  }

  if (!/^\d{6}$/.test(code)) {
    res.status(400).json({ error: 'Please enter the full 6-digit verification code.', code: 'invalid-argument' });
    return;
  }

  const key = `${scope}:${email}`;
  const cookies = parseCookies(req);

  // Check active lockout
  const rawLockToken = req.body?.lockoutToken || cookies[`resellbd_lock_${scope}`];
  const lockPayload = verifyToken<LockoutPayload>(rawLockToken);
  const tokenLockUntil = lockPayload && lockPayload.kind === 'lockout' && lockPayload.scope === scope && lockPayload.email === email
    ? lockPayload.until
    : 0;
  const activeLockUntil = Math.max(tokenLockUntil, lockoutsByKey.get(key) || 0);

  if (activeLockUntil > now) {
    const minsLeft = Math.max(1, Math.ceil((activeLockUntil - now) / 60000));
    res.status(429).json({
      error: `Account locked for ${minsLeft} more minute(s) due to maximum verification attempts exceeded.`,
      code: 'resource-exhausted',
      isLocked: true,
      attemptsLeft: 0,
    });
    return;
  }

  // Resolve challenge token
  const rawOtpToken = req.body?.otpToken || cookies[`resellbd_otp_${scope}`] || latestChallenges.get(key)?.otpToken;
  const challenge = verifyToken<ChallengePayload>(rawOtpToken);

  if (!challenge || challenge.kind !== 'challenge' || challenge.scope !== scope || challenge.email !== email) {
    res.status(404).json({
      error: 'No active verification code found. Please request a new code.',
      code: 'not-found',
    });
    return;
  }

  if (usedJtis.has(challenge.jti)) {
    res.status(404).json({
      error: 'No active verification code found. Please request a new code.',
      code: 'not-found',
    });
    return;
  }

  if (now > challenge.exp) {
    res.status(400).json({
      error: 'Verification code has expired. Please request a new code.',
      code: 'deadline-exceeded',
    });
    return;
  }

  // Track failed attempts accurately across stateless lambdas & warm containers
  const rawAttemptToken =
    req.body?.attemptToken ||
    cookies[`resellbd_att_${scope}`] ||
    latestChallenges.get(key)?.attemptToken;
  const parsedAttempt = verifyToken<AttemptPayload>(rawAttemptToken);
  const tokenFailed =
    parsedAttempt &&
    parsedAttempt.kind === 'attempt' &&
    parsedAttempt.scope === scope &&
    parsedAttempt.email === email &&
    parsedAttempt.jti === challenge.jti
      ? parsedAttempt.failedCount
      : 0;
  const memFailed = failedAttemptsByJti.get(challenge.jti) || 0;
  const priorFailed = Math.max(tokenFailed, memFailed);

  const submittedHash = hashOtpCode(scope, email, code, challenge.jti);
  const expectedBuf = Buffer.from(challenge.codeHash, 'utf8');
  const submittedBuf = Buffer.from(submittedHash, 'utf8');
  const isMatch =
    expectedBuf.length === submittedBuf.length && crypto.timingSafeEqual(expectedBuf, submittedBuf);

  if (!isMatch) {
    const newFailed = priorFailed + 1;
    const attemptsLeft = Math.max(0, MAX_ATTEMPTS - newFailed);
    failedAttemptsByJti.set(challenge.jti, newFailed);

    if (attemptsLeft <= 0) {
      usedJtis.set(challenge.jti, challenge.exp);
      const until = now + LOCKOUT_MS;
      lockoutsByKey.set(key, until);
      const lockoutToken = signToken({
        v: 1,
        kind: 'lockout',
        scope,
        email,
        until,
        exp: until,
      } satisfies LockoutPayload);

      setAuthCookies(req, res, scope, { lockoutToken });
      clearAuthCookies(req, res, scope);
      latestChallenges.delete(key);

      res.status(429).json({
        error: 'Maximum verification attempts exceeded. Account locked for 15 minutes.',
        code: 'resource-exhausted',
        isLocked: true,
        attemptsLeft: 0,
        lockoutToken,
      });
      return;
    }

    const nextAttemptToken = signToken({
      v: 1,
      kind: 'attempt',
      scope,
      email,
      jti: challenge.jti,
      failedCount: newFailed,
      exp: challenge.exp,
    } satisfies AttemptPayload);

    const existing = latestChallenges.get(key);
    if (existing) {
      latestChallenges.set(key, { ...existing, attemptToken: nextAttemptToken });
    }
    setAuthCookies(req, res, scope, { attemptToken: nextAttemptToken });

    res.status(403).json({
      error: `Incorrect code. ${attemptsLeft} attempts remaining.`,
      code: 'permission-denied',
      attemptsLeft,
      attemptToken: nextAttemptToken,
    });
    return;
  }

  // Verified! Mark code single-use & clear challenge cookies
  usedJtis.set(challenge.jti, challenge.exp);
  failedAttemptsByJti.delete(challenge.jti);
  latestChallenges.delete(key);
  lockoutsByKey.delete(key);
  clearAuthCookies(req, res, scope);

  if (scope === 'super_admin') {
    const expiresAt = now + 12 * 60 * 60 * 1000; // 12 hours
    res.json({
      success: true,
      verified: true,
      expiresAt,
      message: 'Super Admin OTP verified successfully.',
    });
    return;
  }

  res.json({
    success: true,
    verified: true,
    message: 'Email address verified successfully!',
  });
}

export function handleClearSuperAdminSession(req: Request, res: Response, email: string): void {
  const cleanEmail = normalizeEmail(email);
  if (cleanEmail) {
    latestChallenges.delete(`super_admin:${cleanEmail}`);
  }
  clearAuthCookies(req, res, 'super_admin');
  res.json({ success: true });
}

export const ALLOWED_ADMIN_PERMISSIONS = [
  'approve_resellers',
  'handle_support',
  'manage_products',
  'manage_orders',
  'manage_wallet',
  'manage_commission',
  'view_reports',
  'send_notifications',
  'manage_banners',
];

export const SOLE_SUPER_ADMIN_EMAIL_CONST = SOLE_SUPER_ADMIN_EMAIL;

function getFirebaseWebApiKey(): string {
  return (
    process.env.FIREBASE_WEB_API_KEY ||
    process.env.VITE_FIREBASE_API_KEY ||
    DEFAULT_FIREBASE_WEB_API_KEY
  ).trim();
}

export function isValidAdminPassword(pwd: string): boolean {
  if (typeof pwd !== 'string' || pwd.length < 8) return false;
  return (
    /[A-Z]/.test(pwd) &&
    /[a-z]/.test(pwd) &&
    /[0-9]/.test(pwd) &&
    /[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(pwd)
  );
}

export async function createFirebaseAuthUserRest(params: {
  email: string;
  password: string;
  displayName: string;
}): Promise<{ uid: string; email: string }> {
  const apiKey = getFirebaseWebApiKey();
  const signUpResp = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: normalizeEmail(params.email),
        password: params.password,
        returnSecureToken: true,
      }),
    }
  );

  const signUpData: any = await signUpResp.json().catch(() => ({}));
  if (!signUpResp.ok || !signUpData?.localId) {
    const fbMsg = String(signUpData?.error?.message || '');
    if (fbMsg.includes('EMAIL_EXISTS')) {
      const err: any = new Error(
        'এই ইমেইল দিয়ে ইতিমধ্যে একটি অ্যাকাউন্ট রয়েছে। (An account with this email address already exists.)'
      );
      err.status = 409;
      err.code = 'already-exists';
      throw err;
    }
    if (fbMsg.includes('WEAK_PASSWORD')) {
      const err: any = new Error('পাসওয়ার্ডটি যথেষ্ট শক্তিশালী নয়। (Password is too weak.)');
      err.status = 400;
      err.code = 'invalid-argument';
      throw err;
    }
    const err: any = new Error(fbMsg || 'Failed to create Firebase Auth user.');
    err.status = 400;
    err.code = 'invalid-argument';
    throw err;
  }

  // Set displayName on the newly created Auth account (does not affect caller's session)
  if (signUpData.idToken && params.displayName) {
    await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:update?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idToken: signUpData.idToken,
          displayName: params.displayName,
          returnSecureToken: false,
        }),
      }
    ).catch(() => {});
  }

  return {
    uid: String(signUpData.localId),
    email: normalizeEmail(signUpData.email || params.email),
  };
}

export async function sendPasswordResetEmailRest(email: string): Promise<boolean> {
  try {
    const apiKey = getFirebaseWebApiKey();
    const resp = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestType: 'PASSWORD_RESET',
          email: normalizeEmail(email),
        }),
      }
    );
    return resp.ok;
  } catch {
    return false;
  }
}

export async function sendAdminWelcomeEmail(params: {
  toEmail: string;
  fullName: string;
  adminId?: string;
  appLoginUrl?: string;
}): Promise<void> {
  const { user, pass } = getGmailCredentials();
  if (!user || !pass) {
    throw new Error('Server email configuration is missing.');
  }

  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 8000,
    auth: { user, pass },
  });

  const portalUrl = params.appLoginUrl || process.env.APP_URL || 'https://re-sellbd.vercel.app';
  const adminIdLabel = params.adminId || 'Admin';

  await transporter.sendMail({
    from: `"ReSellBD Security" <${user}>`,
    to: normalizeEmail(params.toEmail),
    subject: 'আপনার ReSellBD Admin অ্যাকাউন্ট তৈরি হয়েছে / Your ReSellBD Admin account is ready',
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 28px; background: #050B1A; color: #ffffff; border-radius: 20px; border: 1px solid rgba(255,255,255,0.15);">
        <div style="text-align: center; margin-bottom: 24px;">
          <h1 style="color: #3DD055; margin: 0; font-size: 26px; font-weight: 900; letter-spacing: -0.5px;">ReSellBD</h1>
          <p style="color: #0E9AA7; font-size: 13px; margin: 4px 0 0 0; text-transform: uppercase; font-weight: 700; letter-spacing: 1.5px;">Administrative Management Portal</p>
        </div>

        <div style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.15); border-radius: 16px; padding: 24px; margin-bottom: 24px;">
          <h2 style="margin: 0 0 12px 0; color: #ffffff; font-size: 18px; font-weight: 700;">স্বাগতম, ${params.fullName}!</h2>
          <p style="margin: 0 0 16px 0; color: #cbd5e1; font-size: 14px; line-height: 1.6;">
            সুপার অ্যাডমিন আপনাকে <strong>ReSellBD</strong> প্ল্যাটফর্মের অ্যাডমিনিস্ট্রেটর হিসেবে অনুমোদন ও যুক্ত করেছেন।
            Your official administrator account is now active.
          </p>

          <table style="width: 100%; border-collapse: collapse; margin-bottom: 18px; font-size: 13px;">
            <tr>
              <td style="padding: 8px 0; color: #94a3b8; width: 140px;">Admin ID / আইডি:</td>
              <td style="padding: 8px 0; color: #3DD055; font-weight: 700; font-family: monospace; font-size: 14px;">${adminIdLabel}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #94a3b8;">Role / পদবী:</td>
              <td style="padding: 8px 0; color: #ffffff; font-weight: 600;">System Administrator (অ্যাডমিন)</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #94a3b8;">Login Email / ইমেইল:</td>
              <td style="padding: 8px 0; color: #ffffff; font-weight: 600;">${normalizeEmail(params.toEmail)}</td>
            </tr>
          </table>

          <div style="background: rgba(14,154,167,0.12); border: 1px solid rgba(14,154,167,0.3); border-radius: 12px; padding: 16px; margin-bottom: 20px;">
            <p style="margin: 0 0 6px 0; color: #3DD055; font-size: 13px; font-weight: 700;">নিরাপত্তা নির্দেশিকা (Security Note):</p>
            <p style="margin: 0; color: #e2e8f0; font-size: 12px; line-height: 1.5;">
              আপনার অস্থায়ী পাসওয়ার্ডটি সুপার অ্যাডমিন আপনাকে ব্যক্তিগতভাবে প্রদান করবেন। পোর্টালে প্রথমবার লগইন করার সাথে সাথেই আপনি আপনার নিজস্ব পাসওয়ার্ড সেট করতে পারবেন।
            </p>
          </div>

          <div style="text-align: center; margin: 24px 0 8px 0;">
            <a href="${portalUrl}" style="display: inline-block; background: linear-gradient(135deg, #0E9AA7, #3DD055); color: #ffffff; text-decoration: none; font-weight: 700; font-size: 14px; padding: 14px 28px; border-radius: 12px;">
              Open Admin Portal (লগইন করুন)
            </a>
          </div>
        </div>

        <p style="color: #64748b; font-size: 11px; text-align: center; margin: 0; line-height: 1.5;">
          Sky Automation Tech &bull; ReSellBD Administrator Network
        </p>
      </div>
    `,
  });
}

