import nodemailer from 'nodemailer';

function cleanEnvValue(raw: string | undefined): string {
  if (!raw) return '';
  let val = raw.trim();
  if (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

export function getMailConfig(): { user: string; pass: string } {
  const user = cleanEnvValue(process.env.GMAIL_USER);
  const pass = cleanEnvValue(process.env.GMAIL_APP_PASSWORD).replace(/\s+/g, '');

  const missing: string[] = [];
  if (!user) missing.push('GMAIL_USER');
  if (!pass) missing.push('GMAIL_APP_PASSWORD');

  if (missing.length > 0) {
    throw new Error(
      `[mailer] Missing required Gmail SMTP environment variable(s): ${missing.join(', ')}`
    );
  }

  return { user, pass };
}

function createGmailTransporter() {
  const { user, pass } = getMailConfig();
  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user, pass },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });
  return { transporter, gmailUser: user };
}

export type OtpEmailKind = 'email_otp' | 'super_admin';

export function buildRegistrationOtpHtml(code: string, expiryMinutes = 5): string {
  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; background: #050B1A; color: #ffffff; border-radius: 16px; border: 1px solid rgba(255,255,255,0.1);">
      <div style="text-align: center; margin-bottom: 24px;">
        <h1 style="color: #3DD055; margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">ReSellBD</h1>
        <p style="color: #0E9AA7; font-size: 13px; margin: 4px 0 0 0; text-transform: uppercase; font-weight: 700; letter-spacing: 1px;">Reseller Portal Verification</p>
      </div>
      <div style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.15); border-radius: 12px; padding: 20px; text-align: center; margin-bottom: 20px;">
        <p style="margin: 0 0 12px 0; color: #94a3b8; font-size: 14px;">Your 6-digit email verification code is:</p>
        <div style="font-size: 36px; font-weight: 900; letter-spacing: 8px; color: #3DD055; padding: 12px; background: rgba(0,0,0,0.3); border-radius: 8px; display: inline-block; font-family: monospace;">
          ${code}
        </div>
        <p style="margin: 12px 0 0 0; color: #cbd5e1; font-size: 12px;">This code will expire in <strong>${expiryMinutes} minutes</strong>. If you do not see it in Inbox, check your <strong>Spam / Junk</strong> folder.</p>
      </div>
      <p style="color: #64748b; font-size: 11px; text-align: center; margin: 0;">
        Sent automatically by ReSellBD. Do not share this code with anyone.
      </p>
    </div>
  `;
}

export function buildSuperAdminOtpHtml(code: string, expiryMinutes = 5): string {
  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 540px; margin: 0 auto; padding: 28px; background: #050B1A; color: #ffffff; border-radius: 20px; border: 1px solid rgba(255,255,255,0.15);">
      <div style="text-align: center; margin-bottom: 24px;">
        <h1 style="color: #3DD055; margin: 0; font-size: 26px; font-weight: 900; letter-spacing: -0.5px;">ReSellBD Security</h1>
        <p style="color: #0E9AA7; font-size: 13px; margin: 6px 0 0 0; text-transform: uppercase; font-weight: 700; letter-spacing: 1px;">Super Admin Two-Step Verification</p>
      </div>
      <div style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.15); border-radius: 16px; padding: 24px; text-align: center; margin-bottom: 20px;">
        <p style="margin: 0 0 12px 0; color: #94a3b8; font-size: 14px;">Your 6-digit Super Admin verification code is:</p>
        <div style="font-size: 40px; font-weight: 900; letter-spacing: 10px; color: #3DD055; padding: 14px 20px; background: rgba(0,0,0,0.4); border-radius: 12px; display: inline-block; font-family: monospace;">
          ${code}
        </div>
        <p style="margin: 16px 0 0 0; color: #cbd5e1; font-size: 13px;">This code will expire in <strong>${expiryMinutes} minutes</strong>. Maximum 5 verification attempts are allowed before a 15-minute security lock.</p>
      </div>
      <div style="background: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.3); border-radius: 12px; padding: 14px; margin-bottom: 20px; font-size: 12px; color: #fde68a;">
        <strong>Security Notice:</strong> If you did not initiate this login attempt, someone entered your password. Please change your password immediately.
      </div>
      <p style="color: #64748b; font-size: 11px; text-align: center; margin: 0;">
        Sent automatically by ReSellBD via Sky Automation Tech.
      </p>
    </div>
  `;
}

export async function sendOtpEmail(params: {
  toEmail: string;
  code: string;
  kind: OtpEmailKind;
  expiryMinutes?: number;
}): Promise<void> {
  const { transporter, gmailUser } = createGmailTransporter();
  const expiryMinutes = params.expiryMinutes ?? 5;

  if (params.kind === 'super_admin') {
    await transporter.sendMail({
      from: `"ReSellBD Security" <${gmailUser}>`,
      to: params.toEmail,
      subject: `${params.code} is your Super Admin Two-Step Verification Code`,
      html: buildSuperAdminOtpHtml(params.code, expiryMinutes),
    });
    return;
  }

  await transporter.sendMail({
    from: `"ReSellBD Verification" <${gmailUser}>`,
    to: params.toEmail,
    subject: `${params.code} is your ReSellBD Reseller Verification Code`,
    html: buildRegistrationOtpHtml(params.code, expiryMinutes),
  });
}
