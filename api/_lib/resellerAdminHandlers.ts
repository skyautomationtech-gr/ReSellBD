import crypto from 'crypto';
import nodemailer from 'nodemailer';
import type { Request, Response } from 'express';
import { FieldValue, getAdminAuth, getAdminDb } from './adminApp.js';
import {
  SOLE_SUPER_ADMIN_EMAIL,
  getTrustedAppUrl,
  rateLimit,
  requireSuperAdminWithOtp,
  sendAuthError,
  sha256Short,
  type VerifiedApprovedCaller,
} from './authGuard.js';
import { getGmailCredentials } from '../_otp.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BD_MOBILE_REGEX = /^01[3-9]\d{8}$/;
const DATE_REGEX = /^\d{2,4}[-/]\d{2}[-/]\d{2,4}$/;
const NID_REGEX = /^[0-9]{8,20}$/;
const BIRTH_CERT_REGEX = /^[0-9]{8,25}$/;
const BANK_ACCOUNT_REGEX = /^[A-Za-z0-9\-\s]{4,40}$/;
const ROUTING_NUMBER_REGEX = /^[0-9]{4,15}$/;
const ALLOWED_PAYOUT_METHODS = new Set(['bkash', 'nagad', 'rocket', 'upay', 'bank']);
const ALLOWED_DOC_TYPES = new Set(['nid', 'birth_certificate']);

const RESELLER_ADMIN_RATE_LIMIT_MAX = 60;
const RESELLER_ADMIN_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour

const LOCKED_FIELD_DISPLAY_LABELS: Record<string, string> = {
  shopName: 'Shop Name (শপের নাম)',
  email: 'Registered Email (ইমেইল)',
  dob: 'Date of Birth (জন্ম তারিখ)',
  documentType: 'Identity Document Type (ডকুমেন্টের ধরন)',
  nidNumber: 'NID Number (এনআইডি নম্বর)',
  nidFrontUrl: 'NID Front Image (এনআইডি সামনের ছবি)',
  nidBackUrl: 'NID Back Image (এনআইডি পেছনের ছবি)',
  nidFrontImageId: 'NID Front Image (এনআইডি সামনের ছবি)',
  nidBackImageId: 'NID Back Image (এনআইডি পেছনের ছবি)',
  nidUrl: 'NID Document Image (এনআইডি ছবি)',
  birthCertificateUrl: 'Birth Certificate Image (জন্ম নিবন্ধন ছবি)',
  birthCertificateImageId: 'Birth Certificate Image (জন্ম নিবন্ধন ছবি)',
  birthCertificateNumber: 'Birth Certificate Number (জন্ম নিবন্ধন নম্বর)',
  payoutMethod: 'Default Payout Method (পেমেন্ট মাধ্যম)',
  payoutMethods: 'Payout Accounts List (পেমেন্ট অ্যাকাউন্ট তালিকা)',
  bkashNumber: 'bKash Account Number',
  nagadNumber: 'Nagad Account Number',
  rocketNumber: 'Rocket Account Number',
  upayNumber: 'Upay Account Number',
  bankName: 'Bank Name',
  branchName: 'Bank Branch Name',
  routingNumber: 'Bank Routing Number',
  accountHolderName: 'Account Holder Name',
  accountNumber: 'Bank / Payout Account Number',
};

const ALLOWED_LOCKED_KEYS = new Set<string>(Object.keys(LOCKED_FIELD_DISPLAY_LABELS));

const FIELD_GROUP_BY_KEY: Record<string, string> = {
  shopName: 'Shop Name',
  email: 'Email Address',
  dob: 'Date of Birth',
  documentType: 'Identity Verification',
  nidNumber: 'Identity Verification',
  nidFrontUrl: 'Identity Verification',
  nidBackUrl: 'Identity Verification',
  nidFrontImageId: 'Identity Verification',
  nidBackImageId: 'Identity Verification',
  nidUrl: 'Identity Verification',
  birthCertificateUrl: 'Identity Verification',
  birthCertificateImageId: 'Identity Verification',
  birthCertificateNumber: 'Identity Verification',
  payoutMethod: 'Payout Details',
  payoutMethods: 'Payout Details',
  bkashNumber: 'Payout Details',
  nagadNumber: 'Payout Details',
  rocketNumber: 'Payout Details',
  upayNumber: 'Payout Details',
  bankName: 'Payout Details',
  branchName: 'Payout Details',
  routingNumber: 'Payout Details',
  accountHolderName: 'Payout Details',
  accountNumber: 'Payout Details',
};

const MOBILE_PAYOUT_KEYS = new Set(['bkashNumber', 'nagadNumber', 'rocketNumber', 'upayNumber']);
const URL_LOCKED_KEYS = new Set(['nidFrontUrl', 'nidBackUrl', 'nidUrl', 'birthCertificateUrl']);
const IMAGE_ID_LOCKED_KEYS = new Set(['nidFrontImageId', 'nidBackImageId', 'birthCertificateImageId']);
const TEXT_PAYOUT_KEYS = new Set(['bankName', 'branchName', 'accountHolderName']);

class RouteValidationError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

function sanitizeString(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, maxLen);
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeShopName(name: unknown): string {
  if (typeof name !== 'string' || !name) return '';
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function normalizeBdMobile(raw: string): string {
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.startsWith('880') && digits.length === 13) {
    return digits.slice(2);
  }
  if (digits.length === 10 && digits.startsWith('1')) {
    return `0${digits}`;
  }
  return digits;
}

function isSafeMediaUrl(url: string): boolean {
  if (!url) return true;
  if (/^\s*(javascript|vbscript|file):/i.test(url)) return false;
  if (/^https?:\/\//i.test(url)) return url.length <= 2048;
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(url)) return url.length <= 700_000;
  return false;
}

function isSoleSuperAdmin(data: Record<string, any> | undefined, authEmail?: string): boolean {
  const role = String(data?.role || '').trim().toLowerCase();
  const docEmail = normalizeEmail(data?.email);
  const targetEmail = normalizeEmail(authEmail || docEmail);
  return (
    role === 'super_admin' ||
    docEmail === SOLE_SUPER_ADMIN_EMAIL ||
    targetEmail === SOLE_SUPER_ADMIN_EMAIL
  );
}

/**
 * Generates a cryptographically strong 16-character temporary password
 * containing uppercase, lowercase, digits, and symbols.
 */
function generateStrongTempPassword(length = 16): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnpqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%^&*-_=+?';
  const all = upper + lower + digits + symbols;

  const chars: string[] = [
    upper[crypto.randomInt(0, upper.length)],
    lower[crypto.randomInt(0, lower.length)],
    digits[crypto.randomInt(0, digits.length)],
    symbols[crypto.randomInt(0, symbols.length)],
  ];

  const targetLen = Math.max(16, length);
  const extraBytes = crypto.randomBytes(targetLen - chars.length);
  for (let i = 0; i < extraBytes.length; i++) {
    chars.push(all[extraBytes[i] % all.length]);
  }

  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }

  return chars.join('');
}

function summarizeChangedGroups(changedKeys: string[]): string[] {
  const groups = new Set<string>();
  for (const key of changedKeys) {
    const grp = FIELD_GROUP_BY_KEY[key];
    if (grp) groups.add(grp);
  }
  return Array.from(groups);
}

function validatePayoutMethodsList(raw: unknown): Record<string, any>[] {
  if (!Array.isArray(raw)) {
    throw new RouteValidationError(400, 'invalid_argument', 'payoutMethods must be an array.');
  }
  if (raw.length > 20) {
    throw new RouteValidationError(400, 'invalid_argument', 'Too many payout methods (maximum 20).');
  }

  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new RouteValidationError(
        400,
        'invalid_argument',
        `Invalid payout method entry at position ${idx + 1}.`
      );
    }

    const entry = item as Record<string, any>;
    const rawType = typeof entry.type === 'string' ? entry.type.trim() : '';
    const typeKey = rawType.toLowerCase();
    if (!ALLOWED_PAYOUT_METHODS.has(typeKey)) {
      throw new RouteValidationError(
        400,
        'invalid_argument',
        `Unsupported payout method type at position ${idx + 1}.`
      );
    }

    const accountNumberRaw = typeof entry.accountNumber === 'string' ? entry.accountNumber.trim() : '';
    let cleanAccountNumber = accountNumberRaw;
    if (typeKey === 'bank') {
      if (!cleanAccountNumber || !BANK_ACCOUNT_REGEX.test(cleanAccountNumber)) {
        throw new RouteValidationError(
          400,
          'invalid_argument',
          `Invalid bank account number at position ${idx + 1}.`
        );
      }
    } else {
      cleanAccountNumber = normalizeBdMobile(accountNumberRaw);
      if (!BD_MOBILE_REGEX.test(cleanAccountNumber)) {
        throw new RouteValidationError(
          400,
          'invalid_argument',
          `Invalid ${rawType} mobile number at position ${idx + 1}.`
        );
      }
    }

    const routingRaw = typeof entry.routingNumber === 'string' ? entry.routingNumber.trim() : '';
    if (routingRaw && !ROUTING_NUMBER_REGEX.test(routingRaw)) {
      throw new RouteValidationError(
        400,
        'invalid_argument',
        `Invalid routing number at position ${idx + 1}.`
      );
    }

    const id = sanitizeString(entry.id, 80) || `pm_${Date.now().toString(36)}_${idx}`;
    const canonicalType =
      typeKey === 'bkash'
        ? 'bKash'
        : typeKey === 'nagad'
          ? 'Nagad'
          : typeKey === 'rocket'
            ? 'Rocket'
            : typeKey === 'upay'
              ? 'Upay'
              : 'Bank';

    return {
      id,
      type: canonicalType,
      accountNumber: cleanAccountNumber,
      accountHolderName: sanitizeString(entry.accountHolderName, 120),
      bankName: entry.bankName ? sanitizeString(entry.bankName, 120) : null,
      branchName: entry.branchName ? sanitizeString(entry.branchName, 120) : null,
      routingNumber: routingRaw || null,
      isDefault: Boolean(entry.isDefault),
      verified: entry.verified !== false,
      payoutVerified: entry.payoutVerified === 'unverified' ? 'unverified' : 'verified',
      addedAt: sanitizeString(entry.addedAt, 40) || new Date().toISOString(),
    };
  });
}

function buildPayoutUpdatesFromEntry(
  reqData: Record<string, any>,
  currentUserData: Record<string, any>
): Record<string, any> {
  const updates: Record<string, any> = {};
  const existingList = Array.isArray(currentUserData.payoutMethods)
    ? [...currentUserData.payoutMethods]
    : [];
  const entry = reqData.requestedPayoutEntry;
  if (!entry || typeof entry !== 'object') return updates;

  const action = entry.action || 'add';
  if (action === 'remove') {
    const targetId = entry.targetPayoutId || entry.id;
    const remaining = existingList.filter((item: any) => item?.id !== targetId);
    if (remaining.length > 0 && !remaining.some((item: any) => item?.isDefault)) {
      remaining[0] = { ...remaining[0], isDefault: true };
    }
    updates.payoutMethods = remaining;
    const newDef = remaining.find((item: any) => item?.isDefault) || remaining[0];
    if (newDef) {
      const defKey = String(newDef.type || 'bKash').toLowerCase();
      updates.payoutMethod = defKey === 'bank' ? 'bank' : defKey;
      updates.accountHolderName = newDef.accountHolderName || '';
      updates.accountNumber = newDef.accountNumber || '';
    } else {
      updates.accountNumber = '';
      updates.accountHolderName = '';
    }
  } else {
    const makeDefault = Boolean(entry.isDefault) || existingList.length === 0;
    const normalizedEntry = {
      id: entry.targetPayoutId || entry.id || `pm_${Date.now().toString(36)}`,
      type: entry.type || 'bKash',
      accountNumber: String(entry.accountNumber || '').trim(),
      accountHolderName: entry.accountHolderName || currentUserData.fullName || '',
      bankName: entry.bankName || null,
      branchName: entry.branchName || null,
      routingNumber: entry.routingNumber || null,
      isDefault: makeDefault,
      verified: true,
      payoutVerified: 'verified',
      addedAt: entry.addedAt || new Date().toISOString(),
    };
    const filtered = existingList
      .filter((item: any) => item?.id !== normalizedEntry.id)
      .map((item: any) => (makeDefault ? { ...item, isDefault: false } : item));
    filtered.push(normalizedEntry);
    updates.payoutMethods = filtered;

    const methodKey = String(normalizedEntry.type || 'bKash').toLowerCase();
    if (makeDefault) {
      updates.payoutMethod = methodKey === 'bank' ? 'bank' : methodKey;
      updates.accountHolderName = normalizedEntry.accountHolderName || '';
      updates.accountNumber = normalizedEntry.accountNumber || '';
    }
    if (methodKey === 'bkash') updates.bkashNumber = normalizedEntry.accountNumber;
    if (methodKey === 'nagad') updates.nagadNumber = normalizedEntry.accountNumber;
    if (methodKey === 'rocket') updates.rocketNumber = normalizedEntry.accountNumber;
    if (methodKey === 'upay') updates.upayNumber = normalizedEntry.accountNumber;
    if (methodKey === 'bank') {
      updates.bankName = normalizedEntry.bankName || '';
      updates.branchName = normalizedEntry.branchName || '';
      updates.routingNumber = normalizedEntry.routingNumber || '';
    }
  }

  return updates;
}

function validateAndSanitizeLockedFields(
  rawUpdates: Record<string, any>,
  options: { targetIsSoleSuperAdmin: boolean }
): { sanitized: Record<string, any>; newShopNameKey: string | null } {
  const sanitized: Record<string, any> = {};
  let newShopNameKey: string | null = null;

  for (const [key, rawValue] of Object.entries(rawUpdates || {})) {
    if (!ALLOWED_LOCKED_KEYS.has(key)) continue;
    if (rawValue === undefined) continue;

    if (key === 'payoutMethods') {
      sanitized.payoutMethods = validatePayoutMethodsList(rawValue);
      continue;
    }

    if (typeof rawValue !== 'string') {
      throw new RouteValidationError(
        400,
        'invalid_argument',
        `Field "${key}" must be a text value.`
      );
    }

    if (key === 'email') {
      const cleanEmail = normalizeEmail(rawValue);
      if (!cleanEmail || cleanEmail.length > 160 || !EMAIL_REGEX.test(cleanEmail)) {
        throw new RouteValidationError(400, 'invalid_argument', 'Please provide a valid email address.');
      }
      if (options.targetIsSoleSuperAdmin && cleanEmail !== SOLE_SUPER_ADMIN_EMAIL) {
        throw new RouteValidationError(403, 'forbidden', 'The sole Super Admin email cannot be changed.');
      }
      sanitized.email = cleanEmail;
      continue;
    }

    if (key === 'shopName') {
      const cleanShop = rawValue.trim();
      if (cleanShop.length < 2 || cleanShop.length > 100) {
        throw new RouteValidationError(
          400,
          'invalid_argument',
          'Shop name must be between 2 and 100 characters.'
        );
      }
      const keyNorm = normalizeShopName(cleanShop);
      if (!keyNorm || keyNorm.length < 2) {
        throw new RouteValidationError(
          400,
          'invalid_argument',
          'Shop name must contain valid letters or numbers.'
        );
      }
      sanitized.shopName = cleanShop;
      sanitized.shopNameKey = keyNorm;
      newShopNameKey = keyNorm;
      continue;
    }

    if (key === 'dob') {
      const val = rawValue.trim();
      if (val && (val.length > 30 || !DATE_REGEX.test(val))) {
        throw new RouteValidationError(400, 'invalid_argument', 'Invalid date of birth format.');
      }
      sanitized.dob = val;
      continue;
    }

    if (key === 'documentType') {
      const val = rawValue.trim().toLowerCase();
      if (val && !ALLOWED_DOC_TYPES.has(val)) {
        throw new RouteValidationError(
          400,
          'invalid_argument',
          'Document type must be either nid or birth_certificate.'
        );
      }
      sanitized.documentType = val;
      continue;
    }

    if (key === 'nidNumber') {
      const val = rawValue.trim();
      if (val && !NID_REGEX.test(val)) {
        throw new RouteValidationError(
          400,
          'invalid_argument',
          'NID number must be 8 to 20 digits.'
        );
      }
      sanitized.nidNumber = val;
      continue;
    }

    if (key === 'birthCertificateNumber') {
      const val = rawValue.trim();
      if (val && !BIRTH_CERT_REGEX.test(val)) {
        throw new RouteValidationError(
          400,
          'invalid_argument',
          'Birth certificate number must be 8 to 25 digits.'
        );
      }
      sanitized.birthCertificateNumber = val;
      continue;
    }

    if (URL_LOCKED_KEYS.has(key)) {
      const val = rawValue.trim();
      if (!isSafeMediaUrl(val)) {
        throw new RouteValidationError(
          400,
          'invalid_argument',
          `Invalid or unsafe image URL provided for ${LOCKED_FIELD_DISPLAY_LABELS[key] || key}.`
        );
      }
      sanitized[key] = val;
      continue;
    }

    if (IMAGE_ID_LOCKED_KEYS.has(key)) {
      const val = rawValue.trim();
      if (val && !/^[A-Za-z0-9_-]{8,128}$/.test(val)) {
        throw new RouteValidationError(
          400,
          'invalid_argument',
          `Invalid image ID provided for ${LOCKED_FIELD_DISPLAY_LABELS[key] || key}.`
        );
      }
      sanitized[key] = val;
      continue;
    }

    if (key === 'payoutMethod') {
      const val = rawValue.trim().toLowerCase();
      if (val && !ALLOWED_PAYOUT_METHODS.has(val)) {
        throw new RouteValidationError(400, 'invalid_argument', 'Unsupported payout method.');
      }
      sanitized.payoutMethod = val;
      continue;
    }

    if (MOBILE_PAYOUT_KEYS.has(key)) {
      const trimmed = rawValue.trim();
      if (!trimmed) {
        sanitized[key] = '';
        continue;
      }
      const normalized = normalizeBdMobile(trimmed);
      if (!BD_MOBILE_REGEX.test(normalized)) {
        throw new RouteValidationError(
          400,
          'invalid_argument',
          `Invalid ${LOCKED_FIELD_DISPLAY_LABELS[key] || key} format. Use 01XXXXXXXXX.`
        );
      }
      sanitized[key] = normalized;
      continue;
    }

    if (key === 'routingNumber') {
      const val = rawValue.trim();
      if (val && !ROUTING_NUMBER_REGEX.test(val)) {
        throw new RouteValidationError(
          400,
          'invalid_argument',
          'Routing number must contain 4 to 15 digits.'
        );
      }
      sanitized.routingNumber = val;
      continue;
    }

    if (key === 'accountNumber') {
      const val = rawValue.trim();
      if (val && !BANK_ACCOUNT_REGEX.test(val)) {
        throw new RouteValidationError(
          400,
          'invalid_argument',
          'Account number must be 4 to 40 letters, digits, hyphens, or spaces.'
        );
      }
      sanitized.accountNumber = val;
      continue;
    }

    if (TEXT_PAYOUT_KEYS.has(key)) {
      const val = rawValue.trim();
      if (val.length > 120) {
        throw new RouteValidationError(
          400,
          'invalid_argument',
          `${LOCKED_FIELD_DISPLAY_LABELS[key] || key} must be at most 120 characters.`
        );
      }
      sanitized[key] = val;
      continue;
    }
  }

  if (Object.keys(sanitized).length === 0) {
    throw new RouteValidationError(
      400,
      'invalid_argument',
      'No valid locked fields provided to update.'
    );
  }

  return { sanitized, newShopNameKey };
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
      `reseller_admin_${actionKey}:${sha256Short(caller.uid)}`,
      RESELLER_ADMIN_RATE_LIMIT_MAX,
      RESELLER_ADMIN_RATE_LIMIT_WINDOW_MS,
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
    console.error(`[reseller-admin:${actionKey}] Rate limit check error:`, err?.message || err);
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
  changedFields?: string[];
  reason?: string;
  requestId?: string;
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
      ...(entry.changedFields ? { changedFields: entry.changedFields } : {}),
      ...(entry.reason !== undefined && entry.reason !== '' ? { reason: entry.reason } : {}),
      ...(entry.requestId ? { requestId: entry.requestId } : {}),
      ...(entry.extra || {}),
      timestamp: FieldValue.serverTimestamp(),
    });
  } catch (auditErr: any) {
    console.warn(`[reseller-admin:${entry.action}] Failed to write audit log:`, auditErr?.message || auditErr);
  }
}

function createTransporter(): { transporter: nodemailer.Transporter; user: string } | null {
  const { user, pass } = getGmailCredentials();
  if (!user || !pass) return null;
  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 8000,
    auth: { user, pass },
  });
  return { transporter, user };
}

function wrapBrandedEmail(params: {
  badgeText: string;
  badgeBg: string;
  headingEn: string;
  headingBn: string;
  bodyHtml: string;
}): string {
  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 28px; background: #050B1A; color: #ffffff; border-radius: 20px; border: 1px solid rgba(255,255,255,0.12);">
      <div style="text-align: center; margin-bottom: 20px;">
        <h1 style="color: #3DD055; margin: 0; font-size: 24px; font-weight: 900;">ReSellBD</h1>
        <span style="display: inline-block; margin-top: 8px; padding: 4px 12px; border-radius: 999px; background: ${escapeHtml(params.badgeBg)}; color: #ffffff; font-size: 11px; font-weight: 700; letter-spacing: 0.5px;">
          ${escapeHtml(params.badgeText)}
        </span>
      </div>
      <div style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.12); border-radius: 16px; padding: 22px;">
        <h2 style="margin: 0 0 6px 0; color: #ffffff; font-size: 18px; font-weight: 700;">${escapeHtml(params.headingEn)}</h2>
        <p style="margin: 0 0 16px 0; color: #94a3b8; font-size: 13px;">${escapeHtml(params.headingBn)}</p>
        ${params.bodyHtml}
      </div>
      <p style="color: #64748b; font-size: 11px; text-align: center; margin: 16px 0 0 0;">
        Sky Automation Tech &bull; ReSellBD Security Notification
      </p>
    </div>
  `;
}

async function sendOptionalEmails(
  recipients: string[],
  subject: string,
  html: string,
  contextTag: string
): Promise<boolean> {
  const uniqueRecipients = Array.from(new Set(recipients.map(normalizeEmail).filter((e) => EMAIL_REGEX.test(e))));
  if (uniqueRecipients.length === 0) return false;

  const mailer = createTransporter();
  if (!mailer) {
    console.warn(`[${contextTag}] SMTP credentials missing; email skipped.`);
    return false;
  }

  let sentAny = false;
  for (const to of uniqueRecipients) {
    try {
      await mailer.transporter.sendMail({
        from: `"ReSellBD" <${mailer.user}>`,
        to,
        subject,
        html,
      });
      sentAny = true;
    } catch (mailErr: any) {
      console.warn(`[${contextTag}] Email send skipped:`, mailErr?.message || mailErr);
    }
  }
  return sentAny;
}

function handleKnownError(res: Response, err: any, fallbackMessage: string, contextTag: string): void {
  if (err instanceof RouteValidationError) {
    res.status(err.status).json({
      ok: false,
      code: err.code,
      message: err.message,
    });
    return;
  }
  console.error(`[${contextTag}] Error:`, err?.message || err);
  res.status(500).json({
    ok: false,
    code: 'internal',
    message: fallbackMessage,
  });
}

/**
 * Updates Firebase Auth email if needed, then runs the single Firestore transaction.
 * If the transaction fails after changing Auth email, rolls Auth email back.
 */
async function updateAuthEmailIfNeeded(
  targetUid: string,
  newEmail: string | undefined,
  currentFirestoreEmail: string
): Promise<{
  emailChangedInAuth: boolean;
  rollbackEmail: () => Promise<void>;
}> {
  const noop = async () => {};
  if (newEmail === undefined || newEmail === normalizeEmail(currentFirestoreEmail)) {
    return { emailChangedInAuth: false, rollbackEmail: noop };
  }

  const adminAuth = getAdminAuth();
  let previousEmail = '';
  let previousVerified = false;
  try {
    const authRecord = await adminAuth.getUser(targetUid);
    previousEmail = normalizeEmail(authRecord.email);
    previousVerified = Boolean(authRecord.emailVerified);
    if (previousEmail === newEmail) {
      return { emailChangedInAuth: false, rollbackEmail: noop };
    }
  } catch (err: any) {
    if (err?.code === 'auth/user-not-found') {
      throw new RouteValidationError(404, 'not_found', 'Target Firebase Auth account was not found.');
    }
    throw err;
  }

  try {
    await adminAuth.updateUser(targetUid, { email: newEmail, emailVerified: false });
  } catch (authErr: any) {
    if (authErr?.code === 'auth/email-already-exists') {
      throw new RouteValidationError(
        409,
        'already_exists',
        'This email address is already registered to another account.'
      );
    }
    throw new RouteValidationError(
      500,
      'internal',
      'Failed to update the login email address. Please try again.'
    );
  }

  const rollbackEmail = async () => {
    if (!previousEmail) return;
    await adminAuth
      .updateUser(targetUid, { email: previousEmail, emailVerified: previousVerified })
      .catch((rbErr: any) => {
        console.error('[reseller-admin] Failed to roll back Auth email:', rbErr?.message || rbErr);
      });
  };

  return { emailChangedInAuth: true, rollbackEmail };
}

/**
 * POST /api/admin/reseller/update-locked-fields
 * Body: { uid | targetUid, fields | updates, reason?, notifyUser? }
 */
export async function handleUpdateResellerLockedFields(req: Request, res: Response): Promise<void> {
  const caller = await authorizeAndRateLimit(req, res, 'update_locked_fields');
  if (!caller) return;

  const targetUid = sanitizeString(req.body?.uid ?? req.body?.targetUid, 128);
  const rawFields = req.body?.fields ?? req.body?.updates;
  const reason = sanitizeString(req.body?.reason, 300);
  const notifyUser = req.body?.notifyUser !== false;

  if (!targetUid || !rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Target user ID and fields object are required.',
    });
    return;
  }

  const db = getAdminDb();

  try {
    const userRef = db.collection('users').doc(targetUid);
    const beforeSnap = await userRef.get();
    if (!beforeSnap.exists) {
      throw new RouteValidationError(404, 'not_found', 'Target user record not found.');
    }

    const beforeData = beforeSnap.data() || {};
    const targetIsSoleSuperAdmin = isSoleSuperAdmin(beforeData);
    const { sanitized, newShopNameKey } = validateAndSanitizeLockedFields(rawFields, {
      targetIsSoleSuperAdmin,
    });

    const { emailChangedInAuth, rollbackEmail } = await updateAuthEmailIfNeeded(
      targetUid,
      sanitized.email,
      normalizeEmail(beforeData.email)
    );

    const changedKeys: string[] = [];
    if (emailChangedInAuth) {
      sanitized.emailVerified = false;
      changedKeys.push('email');
    }

    try {
      await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(userRef);
        if (!freshSnap.exists) {
          throw new RouteValidationError(404, 'not_found', 'Target user record not found.');
        }
        const freshData = freshSnap.data() || {};

        let shopResRef: FirebaseFirestore.DocumentReference | null = null;
        let shopResExists = false;
        let shopResOwnerUid = '';
        if (newShopNameKey) {
          shopResRef = db.collection('shopNames').doc(newShopNameKey);
          const shopResSnap = await tx.get(shopResRef);
          shopResExists = shopResSnap.exists;
          shopResOwnerUid = String(shopResSnap.data()?.uid || '');
          if (shopResExists && shopResOwnerUid && shopResOwnerUid !== targetUid) {
            throw new RouteValidationError(
              409,
              'already_exists',
              'This shop name is already taken. Please choose a different name.'
            );
          }
        }

        for (const key of Object.keys(sanitized)) {
          if (key === 'shopNameKey' || key === 'emailVerified') continue;
          if (JSON.stringify(freshData[key] ?? null) !== JSON.stringify(sanitized[key] ?? null)) {
            if (!changedKeys.includes(key)) changedKeys.push(key);
          }
        }

        if (newShopNameKey && shopResRef) {
          const oldKey = String(
            freshData.shopNameKey || normalizeShopName(freshData.shopName || '')
          );
          if (oldKey && oldKey !== newShopNameKey) {
            tx.delete(db.collection('shopNames').doc(oldKey));
          }
          tx.set(
            shopResRef,
            {
              uid: targetUid,
              shopName: sanitized.shopName,
              shopNameKey: newShopNameKey,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }

        tx.update(userRef, {
          ...sanitized,
          plainPassword: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      });
    } catch (txErr) {
      if (emailChangedInAuth) await rollbackEmail();
      throw txErr;
    }

    // Ensure Super Admin uploaded replacement KYC privateImages belong to targetUid for reseller viewing
    const imageIdKeys = ['nidFrontImageId', 'nidBackImageId', 'birthCertificateImageId'] as const;
    const assignedImageIds = imageIdKeys
      .map((k) => (typeof sanitized[k] === 'string' ? sanitized[k].trim() : ''))
      .filter(Boolean);
    if (assignedImageIds.length > 0) {
      await Promise.allSettled(
        assignedImageIds.map((imgId) =>
          db.collection('privateImages').doc(imgId).set({ ownerId: targetUid }, { merge: true })
        )
      );
    }

    const changedGroups = summarizeChangedGroups(changedKeys);

    await writeAuditLog({
      action: 'super_admin_updated_locked_fields',
      actorId: caller.uid,
      actorEmail: caller.email,
      targetUid,
      changedFields: changedKeys,
      reason,
    });

    if (changedGroups.length > 0) {
      const groupSummary = changedGroups.join(', ');
      await Promise.allSettled([
        db.collection('notices').add({
          targetAudience: 'reseller',
          targetResellerId: targetUid,
          resellerId: targetUid,
          targetRole: 'reseller',
          type: 'security_alert',
          title: 'Protected Account Details Updated',
          message: `Super Admin updated the following account details: ${groupSummary}. If you did not expect this change, please contact support.`,
          createdAt: FieldValue.serverTimestamp(),
        }),
        db.collection('notifications').add({
          userId: targetUid,
          title: 'Protected Account Details Updated',
          message: `Super Admin updated: ${groupSummary}.`,
          type: 'security_alert',
          read: false,
          createdAt: FieldValue.serverTimestamp(),
        }),
      ]);

      if (notifyUser) {
        const safeName = escapeHtml(sanitizeString(beforeData.fullName, 100) || 'Reseller');
        const safeAppUrl = escapeHtml(getTrustedAppUrl());
        const html = wrapBrandedEmail({
          badgeText: 'SECURITY UPDATE • তথ্য আপডেট',
          badgeBg: '#0E9AA7',
          headingEn: 'Verified account details updated',
          headingBn: 'সুপার অ্যাডমিন কর্তৃক আপনার সুরক্ষিত তথ্য আপডেট করা হয়েছে',
          bodyHtml: `
            <p style="margin:0 0 12px 0; color:#e2e8f0; font-size:14px; line-height:1.6;">
              Hello <strong>${safeName}</strong>, a Super Admin updated the following sections of your account:
            </p>
            <div style="background:rgba(14,154,167,0.14); border:1px solid #0E9AA7; border-radius:12px; padding:14px 16px; margin-bottom:16px;">
              <ul style="margin:0; padding-left:18px; color:#ffffff; font-size:13px; line-height:1.7;">
                ${changedGroups.map((grp) => `<li><strong>${escapeHtml(grp)}</strong></li>`).join('')}
              </ul>
            </div>
            <p style="margin:0 0 16px 0; color:#cbd5e1; font-size:13px; line-height:1.6;">
              If you did not request this change, please contact support immediately.
            </p>
            <div style="text-align:center;">
              <a href="${safeAppUrl}" style="display:inline-block; background:#0E9AA7; color:#ffffff; text-decoration:none; font-weight:700; font-size:14px; padding:12px 24px; border-radius:12px;">
                Open ReSellBD
              </a>
            </div>
          `,
        });

        await sendOptionalEmails(
          [normalizeEmail(beforeData.email), normalizeEmail(sanitized.email)],
          'Important: Your ReSellBD account details were updated',
          html,
          'reseller-admin:update-locked-fields'
        );
      }
    }

    res.status(200).json({
      ok: true,
      success: true,
      changedFields: changedKeys,
      updatedFields: changedKeys,
      message: 'Locked fields updated securely.',
    });
  } catch (err: any) {
    handleKnownError(
      res,
      err,
      'Could not update locked fields. Please try again.',
      'reseller-admin:update-locked-fields'
    );
  }
}

/**
 * POST /api/admin/reseller/review-change-request
 * Body: { requestId, decision: 'approved'|'rejected', note? | adminNote?, collectionName? }
 */
export async function handleReviewChangeRequest(req: Request, res: Response): Promise<void> {
  const caller = await authorizeAndRateLimit(req, res, 'review_change_request');
  if (!caller) return;

  const requestId = sanitizeString(req.body?.requestId, 128);
  const collectionName =
    req.body?.collectionName === 'payoutChangeRequests' ? 'payoutChangeRequests' : 'changeRequests';
  const decision =
    req.body?.decision === 'approved'
      ? 'approved'
      : req.body?.decision === 'rejected'
        ? 'rejected'
        : '';
  const note = sanitizeString(req.body?.note ?? req.body?.adminNote, 500);

  if (!requestId || !decision) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Request ID and a valid decision (approved or rejected) are required.',
    });
    return;
  }

  if (decision === 'rejected' && !note) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Please provide a reason when rejecting a change request.',
    });
    return;
  }

  const db = getAdminDb();

  try {
    const reqRef = db.collection(collectionName).doc(requestId);
    const reqSnap = await reqRef.get();
    if (!reqSnap.exists) {
      throw new RouteValidationError(404, 'not_found', 'Change request record not found.');
    }

    const reqData = reqSnap.data() || {};
    if (reqData.status !== 'pending') {
      throw new RouteValidationError(
        409,
        'failed_precondition',
        `This request has already been ${reqData.status}.`
      );
    }

    const targetUid = sanitizeString(reqData.uid ?? reqData.userId ?? reqData.resellerId, 128);
    if (!targetUid) {
      throw new RouteValidationError(
        400,
        'failed_precondition',
        'Change request is missing the target reseller ID.'
      );
    }

    const userRef = db.collection('users').doc(targetUid);
    const userSnap = await userRef.get();
    if (!userSnap.exists) {
      throw new RouteValidationError(404, 'not_found', 'Reseller profile not found.');
    }
    const targetUser = userSnap.data() || {};
    const fieldLabel = sanitizeString(reqData.fieldLabel, 120) || 'Protected Account Field';
    const reviewerName = sanitizeString(caller.userData?.fullName, 100) || 'Super Admin';
    const decidedByLabel = reviewerName || caller.email || 'Super Admin';

    let changedKeys: string[] = [];

    if (decision === 'approved') {
      let rawUpdatesToApply: Record<string, any> = {};
      if (collectionName === 'payoutChangeRequests') {
        rawUpdatesToApply = {
          payoutMethod: reqData.payoutMethod || 'bkash',
          bkashNumber: reqData.bkashNumber || '',
          nagadNumber: reqData.nagadNumber || '',
          rocketNumber: reqData.rocketNumber || '',
          upayNumber: reqData.upayNumber || '',
          bankName: reqData.bankName || '',
          accountNumber: reqData.accountNumber || '',
          accountHolderName: reqData.accountHolderName || '',
          branchName: reqData.branchName || '',
          routingNumber: reqData.routingNumber || '',
        };
      } else {
        rawUpdatesToApply = { ...(reqData.requestedData || {}) };
        if (reqData.fieldKey === 'payout' && reqData.requestedPayoutEntry) {
          Object.assign(rawUpdatesToApply, buildPayoutUpdatesFromEntry(reqData, targetUser));
        }
      }

      const { sanitized, newShopNameKey } = validateAndSanitizeLockedFields(rawUpdatesToApply, {
        targetIsSoleSuperAdmin: isSoleSuperAdmin(targetUser),
      });

      const { emailChangedInAuth, rollbackEmail } = await updateAuthEmailIfNeeded(
        targetUid,
        sanitized.email,
        normalizeEmail(targetUser.email)
      );

      if (emailChangedInAuth) {
        sanitized.emailVerified = false;
        changedKeys.push('email');
      }

      try {
        await db.runTransaction(async (tx) => {
          const freshReqSnap = await tx.get(reqRef);
          if (!freshReqSnap.exists) {
            throw new RouteValidationError(404, 'not_found', 'Change request record not found.');
          }
          const freshReqData = freshReqSnap.data() || {};
          if (freshReqData.status !== 'pending') {
            throw new RouteValidationError(
              409,
              'failed_precondition',
              `This request has already been ${freshReqData.status}.`
            );
          }

          const freshUserSnap = await tx.get(userRef);
          if (!freshUserSnap.exists) {
            throw new RouteValidationError(404, 'not_found', 'Reseller profile not found.');
          }
          const freshUserData = freshUserSnap.data() || {};

          let shopResRef: FirebaseFirestore.DocumentReference | null = null;
          if (newShopNameKey) {
            shopResRef = db.collection('shopNames').doc(newShopNameKey);
            const shopResSnap = await tx.get(shopResRef);
            if (shopResSnap.exists && String(shopResSnap.data()?.uid || '') !== targetUid) {
              throw new RouteValidationError(
                409,
                'already_exists',
                'This shop name is already taken. Please choose a different name.'
              );
            }
          }

          // Recompute structured payoutMethods against fresh user data to prevent lost updates
          let finalUpdates = sanitized;
          if (
            collectionName === 'changeRequests' &&
            freshReqData.fieldKey === 'payout' &&
            freshReqData.requestedPayoutEntry
          ) {
            const recomputedRaw: Record<string, any> = {
              ...(freshReqData.requestedData || {}),
              ...buildPayoutUpdatesFromEntry(freshReqData, freshUserData),
            };
            finalUpdates = validateAndSanitizeLockedFields(recomputedRaw, {
              targetIsSoleSuperAdmin: isSoleSuperAdmin(freshUserData),
            }).sanitized;
            if (emailChangedInAuth) {
              finalUpdates.emailVerified = false;
            }
          }

          for (const key of Object.keys(finalUpdates)) {
            if (key === 'shopNameKey' || key === 'emailVerified') continue;
            if (JSON.stringify(freshUserData[key] ?? null) !== JSON.stringify(finalUpdates[key] ?? null)) {
              if (!changedKeys.includes(key)) changedKeys.push(key);
            }
          }

          if (newShopNameKey && shopResRef) {
            const oldKey = String(
              freshUserData.shopNameKey || normalizeShopName(freshUserData.shopName || '')
            );
            if (oldKey && oldKey !== newShopNameKey) {
              tx.delete(db.collection('shopNames').doc(oldKey));
            }
            tx.set(
              shopResRef,
              {
                uid: targetUid,
                shopName: finalUpdates.shopName,
                shopNameKey: newShopNameKey,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
          }

          tx.update(userRef, {
            ...finalUpdates,
            plainPassword: FieldValue.delete(),
            updatedAt: FieldValue.serverTimestamp(),
          });

          tx.update(reqRef, {
            status: 'approved',
            adminNote: note || null,
            decisionNote: note || null,
            approvedAt: FieldValue.serverTimestamp(),
            approvedBy: reviewerName,
            reviewedBy: caller.uid,
            reviewedByName: reviewerName,
            decidedBy: decidedByLabel,
            reviewedAt: FieldValue.serverTimestamp(),
            decidedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        });
      } catch (txErr) {
        if (emailChangedInAuth) await rollbackEmail();
        throw txErr;
      }

      await writeAuditLog({
        action: 'super_admin_approved_change_request',
        actorId: caller.uid,
        actorEmail: caller.email,
        targetUid,
        requestId,
        changedFields: changedKeys,
        reason: note,
      });
    } else {
      await db.runTransaction(async (tx) => {
        const freshReqSnap = await tx.get(reqRef);
        if (!freshReqSnap.exists) {
          throw new RouteValidationError(404, 'not_found', 'Change request record not found.');
        }
        const freshReqData = freshReqSnap.data() || {};
        if (freshReqData.status !== 'pending') {
          throw new RouteValidationError(
            409,
            'failed_precondition',
            `This request has already been ${freshReqData.status}.`
          );
        }

        tx.update(reqRef, {
          status: 'rejected',
          adminNote: note,
          decisionNote: note,
          rejectionReason: note,
          reviewedBy: caller.uid,
          reviewedByName: reviewerName,
          decidedBy: decidedByLabel,
          reviewedAt: FieldValue.serverTimestamp(),
          decidedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      });

      await writeAuditLog({
        action: 'super_admin_rejected_change_request',
        actorId: caller.uid,
        actorEmail: caller.email,
        targetUid,
        requestId,
        reason: note,
      });
    }

    const displayLabel = collectionName === 'payoutChangeRequests' ? 'Payout Account Details' : fieldLabel;
    const noticeTitle =
      decision === 'approved'
        ? `Change Approved: ${displayLabel}`
        : `Change Request Declined: ${displayLabel}`;
    const noticeMessage =
      decision === 'approved'
        ? `Your request to update ${displayLabel} has been approved by Super Admin.${note ? ` Note: ${note}` : ''}`
        : `Your request to update ${displayLabel} was declined. Reason: ${note}`;

    await Promise.allSettled([
      db.collection('notices').add({
        targetAudience: 'reseller',
        targetResellerId: targetUid,
        resellerId: targetUid,
        targetRole: 'reseller',
        type: 'change_request_decision',
        title: noticeTitle,
        message: noticeMessage,
        requestId,
        decision,
        createdAt: FieldValue.serverTimestamp(),
      }),
      db.collection('notifications').add({
        userId: targetUid,
        title: decision === 'approved' ? 'Change Request Approved' : 'Change Request Declined',
        message:
          decision === 'approved'
            ? `Super Admin approved your ${displayLabel} update.`
            : `Your ${displayLabel} update request was declined: ${note}`,
        type: 'change_request_decision',
        read: false,
        createdAt: FieldValue.serverTimestamp(),
      }),
    ]);

    const oldEmail = normalizeEmail(targetUser.email);
    const requestedEmail = normalizeEmail(reqData?.requestedData?.email);
    const safeName = escapeHtml(sanitizeString(targetUser.fullName, 100) || 'Reseller');
    const safeField = escapeHtml(displayLabel);
    const safeNote = escapeHtml(note);
    const safeAppUrl = escapeHtml(getTrustedAppUrl());
    const isApproved = decision === 'approved';
    const decisionHtml = wrapBrandedEmail({
      badgeText: isApproved ? 'APPROVED • অনুমোদিত' : 'DECLINED • বাতিল',
      badgeBg: isApproved ? '#3DD055' : '#E11D48',
      headingEn: isApproved ? 'Your change request was approved' : 'Your change request could not be approved',
      headingBn: isApproved
        ? 'আপনার তথ্য পরিবর্তনের অনুরোধ অনুমোদিত হয়েছে'
        : 'আপনার তথ্য পরিবর্তনের অনুরোধ অনুমোদিত হয়নি',
      bodyHtml: `
        <p style="margin:0 0 12px 0; color:#e2e8f0; font-size:14px; line-height:1.6;">
          Hello <strong>${safeName}</strong>, your request to update <strong>${safeField}</strong> has been reviewed by Super Admin.
        </p>
        <div style="background:${isApproved ? 'rgba(61,208,85,0.12)' : 'rgba(225,29,72,0.14)'}; border:1px solid ${isApproved ? '#3DD055' : 'rgba(244,63,94,0.5)'}; border-radius:12px; padding:14px 16px; margin-bottom:16px;">
          <div style="font-size:13px; color:#ffffff; margin-bottom:${safeNote ? '8px' : '0'};">
            <strong>Status:</strong> ${isApproved ? 'Approved & Applied' : 'Rejected'}
          </div>
          ${safeNote ? `<div style="font-size:13px; color:#e2e8f0; line-height:1.55;"><strong>Super Admin Note:</strong> ${safeNote}</div>` : ''}
        </div>
        <div style="text-align:center;">
          <a href="${safeAppUrl}" style="display:inline-block; background:#0E9AA7; color:#ffffff; text-decoration:none; font-weight:700; font-size:14px; padding:12px 24px; border-radius:12px;">
            Open ReSellBD
          </a>
        </div>
      `,
    });

    await sendOptionalEmails(
      [oldEmail, requestedEmail],
      isApproved
        ? `Change Request Approved: ${displayLabel}`
        : `Change Request Update: ${displayLabel}`,
      decisionHtml,
      'reseller-admin:review-change-request'
    );

    res.status(200).json({
      ok: true,
      success: true,
      decision,
      message: isApproved
        ? `Approved and applied ${displayLabel} update.`
        : `Rejected change request for ${displayLabel}.`,
    });
  } catch (err: any) {
    handleKnownError(
      res,
      err,
      'Could not review this change request. Please try again.',
      'reseller-admin:review-change-request'
    );
  }
}

/**
 * POST /api/admin/reseller/send-password-reset
 * Body: { uid | targetUid }
 * Emails the password reset link via SMTP and NEVER returns the link in the response.
 */
export async function handleSendResellerPasswordReset(req: Request, res: Response): Promise<void> {
  const caller = await authorizeAndRateLimit(req, res, 'send_password_reset');
  if (!caller) return;

  const targetUid = sanitizeString(req.body?.uid ?? req.body?.targetUid, 128);
  if (!targetUid) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Target user ID is required.',
    });
    return;
  }

  const db = getAdminDb();

  try {
    const mailer = createTransporter();
    if (!mailer) {
      res.status(503).json({
        ok: false,
        code: 'unavailable',
        message: 'Email delivery is not configured on the server.',
      });
      return;
    }

    const userSnap = await db.collection('users').doc(targetUid).get();
    if (!userSnap.exists) {
      throw new RouteValidationError(404, 'not_found', 'User account not found.');
    }

    const targetData = userSnap.data() || {};
    const targetEmail = normalizeEmail(targetData.email);
    if (!targetEmail || !EMAIL_REGEX.test(targetEmail)) {
      throw new RouteValidationError(
        400,
        'failed_precondition',
        'Target account does not have a valid email address.'
      );
    }

    const resetLink = await getAdminAuth().generatePasswordResetLink(targetEmail);
    const safeName = escapeHtml(sanitizeString(targetData.fullName, 100) || 'User');
    const safeResetLink = escapeHtml(resetLink);

    const html = wrapBrandedEmail({
      badgeText: 'PASSWORD RESET • পাসওয়ার্ড রিসেট',
      badgeBg: '#0E9AA7',
      headingEn: 'Reset your ReSellBD password',
      headingBn: 'আপনার ReSellBD পাসওয়ার্ড রিসেট করুন',
      bodyHtml: `
        <p style="margin:0 0 12px 0; color:#e2e8f0; font-size:14px; line-height:1.6;">
          Hello <strong>${safeName}</strong>, click the secure button below to choose a new password for your ReSellBD account.
        </p>
        <p style="margin:0 0 18px 0; color:#cbd5e1; font-size:13px; line-height:1.6;">
          If you did not request a password reset, you can safely ignore this email or contact support.
        </p>
        <div style="text-align:center; margin:18px 0 8px 0;">
          <a href="${safeResetLink}" style="display:inline-block; background:linear-gradient(135deg, #0E9AA7, #3DD055); color:#ffffff; text-decoration:none; font-weight:800; font-size:14px; padding:13px 28px; border-radius:12px;">
            Reset Password
          </a>
        </div>
      `,
    });

    await mailer.transporter.sendMail({
      from: `"ReSellBD" <${mailer.user}>`,
      to: targetEmail,
      subject: 'Reset Your ReSellBD Password',
      html,
    });

    await writeAuditLog({
      action: 'super_admin_sent_password_reset',
      actorId: caller.uid,
      actorEmail: caller.email,
      targetUid,
    });

    res.status(200).json({
      ok: true,
      success: true,
      message: `Password reset email sent to ${targetEmail}.`,
    });
  } catch (err: any) {
    handleKnownError(
      res,
      err,
      'Could not send the password reset email. Please try again.',
      'reseller-admin:send-password-reset'
    );
  }
}

/**
 * POST /api/admin/reseller/set-temporary-password
 * Body: { uid | targetUid }
 * Always generates a 16-char random password on the server, never stores or logs it,
 * revokes active sessions, marks mustChangePassword = true, and returns it ONCE.
 */
export async function handleSetResellerTemporaryPassword(req: Request, res: Response): Promise<void> {
  const caller = await authorizeAndRateLimit(req, res, 'set_temporary_password');
  if (!caller) return;

  const targetUid = sanitizeString(req.body?.uid ?? req.body?.targetUid, 128);
  if (!targetUid) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Target user ID is required.',
    });
    return;
  }

  const db = getAdminDb();
  const adminAuth = getAdminAuth();

  try {
    const userRef = db.collection('users').doc(targetUid);
    const userSnap = await userRef.get();
    if (!userSnap.exists) {
      throw new RouteValidationError(404, 'not_found', 'User account not found.');
    }

    const targetData = userSnap.data() || {};
    if (isSoleSuperAdmin(targetData)) {
      throw new RouteValidationError(
        403,
        'forbidden',
        'Cannot set a temporary password on the sole Super Admin account.'
      );
    }

    const temporaryPassword = generateStrongTempPassword(16);

    await adminAuth.updateUser(targetUid, { password: temporaryPassword });
    await adminAuth.revokeRefreshTokens(targetUid).catch(() => {});

    await userRef.update({
      mustChangePassword: true,
      sessionsValidFrom: FieldValue.serverTimestamp(),
      plainPassword: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    try {
      const devSnap = await userRef.collection('devices').get();
      if (!devSnap.empty) {
        const batch = db.batch();
        devSnap.docs.forEach((docSnap) => {
          batch.update(docSnap.ref, {
            status: 'signed_out',
            signedOutAt: FieldValue.serverTimestamp(),
          });
        });
        await batch.commit();
      }
    } catch (devErr: any) {
      console.warn('[reseller-admin:set-temporary-password] Device sign-out skipped:', devErr?.message || devErr);
    }

    await writeAuditLog({
      action: 'super_admin_set_temporary_password',
      actorId: caller.uid,
      actorEmail: caller.email,
      targetUid,
    });

    await Promise.allSettled([
      db.collection('notices').add({
        targetAudience: 'reseller',
        targetResellerId: targetUid,
        resellerId: targetUid,
        targetRole: 'reseller',
        type: 'security_alert',
        title: 'Temporary Password Issued',
        message: 'A Super Admin issued a temporary password for your account and signed out previous sessions. You must set a new password upon next sign-in.',
        createdAt: FieldValue.serverTimestamp(),
      }),
      db.collection('notifications').add({
        userId: targetUid,
        title: 'Temporary Password Issued',
        message: 'Super Admin set a temporary password on your account. You must set a new password upon next sign-in.',
        type: 'security_alert',
        read: false,
        createdAt: FieldValue.serverTimestamp(),
      }),
    ]);

    const targetEmail = normalizeEmail(targetData.email);
    if (targetEmail) {
      const safeName = escapeHtml(sanitizeString(targetData.fullName, 100) || 'User');
      const safeAppUrl = escapeHtml(getTrustedAppUrl());
      const alertHtml = wrapBrandedEmail({
        badgeText: 'SECURITY ALERT • নিরাপত্তা বার্তা',
        badgeBg: '#D97706',
        headingEn: 'Temporary password issued by Super Admin',
        headingBn: 'সুপার অ্যাডমিন আপনার অ্যাকাউন্টে একটি অস্থায়ী পাসওয়ার্ড সেট করেছেন',
        bodyHtml: `
          <p style="margin:0 0 12px 0; color:#e2e8f0; font-size:14px; line-height:1.6;">
            Hello <strong>${safeName}</strong>, a Super Admin set a temporary password on your account and revoked all active sessions.
          </p>
          <div style="background:rgba(217,119,6,0.14); border:1px solid rgba(245,158,11,0.5); border-radius:12px; padding:14px 16px; margin-bottom:16px;">
            <p style="margin:0; color:#fef3c7; font-size:13px; line-height:1.6;">
              For your security, passwords are never sent by email. You will be required to choose a new personal password on your next sign-in.
            </p>
          </div>
          <div style="text-align:center;">
            <a href="${safeAppUrl}" style="display:inline-block; background:#0E9AA7; color:#ffffff; text-decoration:none; font-weight:700; font-size:14px; padding:12px 24px; border-radius:12px;">
              Sign In to ReSellBD
            </a>
          </div>
        `,
      });

      await sendOptionalEmails(
        [targetEmail],
        'Security Alert: Temporary password set on your account',
        alertHtml,
        'reseller-admin:set-temporary-password'
      );
    }

    res.status(200).json({
      ok: true,
      temporaryPassword,
      message: 'Temporary password applied and active sessions revoked. User must change password on next login.',
    });
  } catch (err: any) {
    handleKnownError(
      res,
      err,
      'Could not set a temporary password. Please try again.',
      'reseller-admin:set-temporary-password'
    );
  }
}

/**
 * POST /api/admin/reseller/remove-plain-passwords
 * Body: {}
 * Removes legacy plainPassword field from all user documents in batches of 400.
 */
export async function handleRemovePlainPasswords(req: Request, res: Response): Promise<void> {
  const caller = await authorizeAndRateLimit(req, res, 'remove_plain_passwords');
  if (!caller) return;

  const db = getAdminDb();

  try {
    const usersSnap = await db.collection('users').get();
    let cleaned = 0;
    let opsInCurrentBatch = 0;
    const batches: FirebaseFirestore.WriteBatch[] = [db.batch()];

    for (const docSnap of usersSnap.docs) {
      const data = docSnap.data() || {};
      if (Object.prototype.hasOwnProperty.call(data, 'plainPassword')) {
        batches[batches.length - 1].update(docSnap.ref, {
          plainPassword: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        cleaned++;
        opsInCurrentBatch++;
        if (opsInCurrentBatch >= 400) {
          batches.push(db.batch());
          opsInCurrentBatch = 0;
        }
      }
    }

    if (cleaned > 0) {
      for (const batch of batches) {
        await batch.commit();
      }
    }

    await writeAuditLog({
      action: 'super_admin_removed_plain_passwords',
      actorId: caller.uid,
      actorEmail: caller.email,
      targetUid: 'all',
      extra: { cleanedCount: cleaned },
    });

    res.status(200).json({
      ok: true,
      cleaned,
      message:
        cleaned > 0
          ? `Removed stored plainPassword from ${cleaned} user account(s).`
          : 'No stored plainPassword fields found.',
    });
  } catch (err: any) {
    handleKnownError(
      res,
      err,
      'Could not clean up stored password fields. Please try again.',
      'reseller-admin:remove-plain-passwords'
    );
  }
}
