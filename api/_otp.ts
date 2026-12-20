import nodemailer from 'nodemailer';
import type { Request } from 'express';
import {
  SOLE_SUPER_ADMIN_EMAIL,
  getFirebaseWebApiKey,
  getTrustedAppUrl,
  hasValidSuperAdminOtpClaim,
  requireUser,
  HttpAuthError,
} from './_lib/authGuard.js';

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

function normalizeEmail(email: unknown): string {
  return String(email || '').trim().toLowerCase();
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

export async function verifyFirebaseCallerIdToken(
  req: Request
): Promise<{ uid: string; email: string }> {
  const caller = await requireUser(req);
  if (caller.email === SOLE_SUPER_ADMIN_EMAIL && !hasValidSuperAdminOtpClaim(caller.decoded)) {
    throw new HttpAuthError(
      403,
      'otp_required',
      'Please complete Super Admin two-step verification before continuing.'
    );
  }
  return {
    uid: caller.uid,
    email: caller.email,
  };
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
      const err: any = new Error('An account with this email address already exists.');
      err.status = 409;
      err.code = 'already-exists';
      throw err;
    }
    if (fbMsg.includes('WEAK_PASSWORD')) {
      const err: any = new Error('Password is too weak.');
      err.status = 400;
      err.code = 'invalid-argument';
      throw err;
    }
    const err: any = new Error(fbMsg || 'Failed to create Firebase Auth user.');
    err.status = 400;
    err.code = 'invalid-argument';
    throw err;
  }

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
  tempPassword?: string;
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

  const portalUrl = escapeHtml(getTrustedAppUrl());
  const adminIdLabel = escapeHtml(params.adminId || 'Admin');
  const safeName = escapeHtml(params.fullName);
  const safeEmail = escapeHtml(normalizeEmail(params.toEmail));
  const safeTempPassword = params.tempPassword ? escapeHtml(params.tempPassword) : '';

  const credentialBlock = safeTempPassword
    ? `
          <div style="background: rgba(14,154,167,0.12); border: 1px solid rgba(14,154,167,0.3); border-radius: 12px; padding: 16px; margin-bottom: 20px;">
            <p style="margin: 0 0 8px 0; color: #3DD055; font-size: 13px; font-weight: 700;">Temporary Password:</p>
            <p style="margin: 0 0 10px 0; color: #ffffff; font-size: 15px; font-family: monospace; font-weight: 700; letter-spacing: 0.5px; background: rgba(0,0,0,0.3); padding: 10px 12px; border-radius: 8px; display: inline-block;">
              ${safeTempPassword}
            </p>
            <p style="margin: 0; color: #e2e8f0; font-size: 12px; line-height: 1.5;">
              Please sign in and change this temporary password immediately on your first login.
            </p>
          </div>
      `
    : `
          <div style="background: rgba(14,154,167,0.12); border: 1px solid rgba(14,154,167,0.3); border-radius: 12px; padding: 16px; margin-bottom: 20px;">
            <p style="margin: 0 0 6px 0; color: #3DD055; font-size: 13px; font-weight: 700;">Security Note:</p>
            <p style="margin: 0; color: #e2e8f0; font-size: 12px; line-height: 1.5;">
              Your temporary password will be shared privately by the Super Admin. You can change it after signing in.
            </p>
          </div>
      `;

  await transporter.sendMail({
    from: `"ReSellBD Security" <${user}>`,
    to: normalizeEmail(params.toEmail),
    subject: 'Your ReSellBD Admin account is ready',
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 28px; background: #050B1A; color: #ffffff; border-radius: 20px; border: 1px solid rgba(255,255,255,0.15);">
        <div style="text-align: center; margin-bottom: 24px;">
          <h1 style="color: #3DD055; margin: 0; font-size: 26px; font-weight: 900; letter-spacing: -0.5px;">ReSellBD</h1>
          <p style="color: #0E9AA7; font-size: 13px; margin: 4px 0 0 0; text-transform: uppercase; font-weight: 700; letter-spacing: 1.5px;">Administrative Management Portal</p>
        </div>

        <div style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.15); border-radius: 16px; padding: 24px; margin-bottom: 24px;">
          <h2 style="margin: 0 0 12px 0; color: #ffffff; font-size: 18px; font-weight: 700;">Welcome, ${safeName}!</h2>
          <p style="margin: 0 0 16px 0; color: #cbd5e1; font-size: 14px; line-height: 1.6;">
            Your official <strong>ReSellBD</strong> administrator account is now active.
          </p>

          <table style="width: 100%; border-collapse: collapse; margin-bottom: 18px; font-size: 13px;">
            <tr>
              <td style="padding: 8px 0; color: #94a3b8; width: 140px;">Admin ID:</td>
              <td style="padding: 8px 0; color: #3DD055; font-weight: 700; font-family: monospace; font-size: 14px;">${adminIdLabel}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #94a3b8;">Role:</td>
              <td style="padding: 8px 0; color: #ffffff; font-weight: 600;">System Administrator</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #94a3b8;">Login Email:</td>
              <td style="padding: 8px 0; color: #ffffff; font-weight: 600;">${safeEmail}</td>
            </tr>
          </table>

          ${credentialBlock}

          <div style="text-align: center; margin: 24px 0 8px 0;">
            <a href="${portalUrl}" style="display: inline-block; background: linear-gradient(135deg, #0E9AA7, #3DD055); color: #ffffff; text-decoration: none; font-weight: 700; font-size: 14px; padding: 14px 28px; border-radius: 12px;">
              Open Admin Portal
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
