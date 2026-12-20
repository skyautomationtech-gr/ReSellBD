import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { NextFunction, Request, Response } from 'express';
import { FieldValue, Timestamp, getAdminAuth, getAdminDb } from './adminApp.js';

export const SOLE_SUPER_ADMIN_EMAIL = 'skyautomationtech@gmail.com';
const DEFAULT_TRUSTED_APP_URL = 'https://re-sellbd.vercel.app';

const BASE_ALLOWED_ORIGINS = [
  'https://re-sellbd.vercel.app',
  'http://localhost',
  'https://localhost',
  'capacitor://localhost',
];

const DEV_ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:5173',
];

interface FirebaseAppletConfig {
  projectId?: string;
  apiKey?: string;
  firestoreDatabaseId?: string;
}

let cachedAppletConfig: FirebaseAppletConfig | null = null;

export function getFirebaseAppletConfig(): FirebaseAppletConfig {
  if (cachedAppletConfig) return cachedAppletConfig;

  try {
    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw) as FirebaseAppletConfig;
      cachedAppletConfig = parsed && typeof parsed === 'object' ? parsed : {};
      return cachedAppletConfig;
    }
  } catch (err) {
    console.warn('[authGuard] Could not read firebase-applet-config.json:', (err as any)?.message || err);
  }

  cachedAppletConfig = {};
  return cachedAppletConfig;
}

export function getFirebaseWebApiKey(): string {
  const cfg = getFirebaseAppletConfig();
  const fromConfig = typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';
  if (fromConfig) return fromConfig;

  const fromEnv = String(
    process.env.FIREBASE_WEB_API_KEY || process.env.VITE_FIREBASE_API_KEY || ''
  ).trim();
  if (fromEnv) return fromEnv;

  throw new Error('[authGuard] Missing apiKey in firebase-applet-config.json.');
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '');
}

export function getTrustedAppUrl(): string {
  const envAppUrl = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (envAppUrl && /^https?:\/\//i.test(envAppUrl)) {
    return envAppUrl;
  }

  const vercelProdHost = String(process.env.VERCEL_PROJECT_PRODUCTION_URL || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (vercelProdHost) {
    return `https://${vercelProdHost}`;
  }

  return DEFAULT_TRUSTED_APP_URL;
}

export function getAllowedOrigins(): Set<string> {
  const allowed = new Set<string>(BASE_ALLOWED_ORIGINS.map(normalizeOrigin));

  if (process.env.NODE_ENV !== 'production') {
    for (const devOrigin of DEV_ALLOWED_ORIGINS) {
      allowed.add(normalizeOrigin(devOrigin));
    }
  }

  const extraRaw = String(process.env.ALLOWED_ORIGINS || '').trim();
  if (extraRaw) {
    for (const entry of extraRaw.split(',')) {
      const cleaned = normalizeOrigin(entry);
      if (cleaned) allowed.add(cleaned);
    }
  }

  return allowed;
}

export function applyCors(req: Request, res: Response, next: NextFunction): void {
  const rawOrigin = req.headers.origin;
  if (!rawOrigin || typeof rawOrigin !== 'string') {
    next();
    return;
  }

  const origin = normalizeOrigin(rawOrigin);
  const allowedOrigins = getAllowedOrigins();

  if (allowedOrigins.has(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Vary', 'Origin');
    res.header('Access-Control-Allow-Credentials', 'true');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.status(200).end();
      return;
    }
    next();
    return;
  }

  // Unknown origin: send no CORS headers
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
}

export function getClientIp(req: Request): string {
  const vercelForwarded = req.headers['x-vercel-forwarded-for'];
  if (typeof vercelForwarded === 'string' && vercelForwarded.trim()) {
    return vercelForwarded.split(',')[0].trim().slice(0, 100);
  }
  if (Array.isArray(vercelForwarded) && vercelForwarded.length > 0) {
    const first = String(vercelForwarded[0] || '').split(',')[0].trim();
    if (first) return first.slice(0, 100);
  }
  return String(req.socket?.remoteAddress || 'unknown').trim().slice(0, 100);
}

export function sha256Short(value: string): string {
  return crypto.createHash('sha256').update(value.trim().toLowerCase()).digest('hex').slice(0, 24);
}

export class HttpAuthError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface VerifiedCaller {
  uid: string;
  email: string;
  decoded: Record<string, any>;
}

export interface VerifiedApprovedCaller extends VerifiedCaller {
  userData: Record<string, any>;
}

function extractBearerToken(req: Request): string {
  const authHeader = String(req.headers.authorization || '');
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

export function hasValidSuperAdminOtpClaim(decoded: Record<string, any> | null | undefined): boolean {
  if (!decoded || typeof decoded !== 'object') return false;
  const otpSession = decoded.otpSession;
  const hasSession =
    otpSession === true || (typeof otpSession === 'string' && otpSession.trim().length > 0);
  const expiresAt = Number(decoded.otpExpiresAt);
  return hasSession && Number.isFinite(expiresAt) && expiresAt > Date.now();
}

export async function requireUser(req: Request): Promise<VerifiedCaller> {
  const idToken = extractBearerToken(req);
  if (!idToken) {
    throw new HttpAuthError(401, 'unauthorized', 'Please sign in again.');
  }

  let decoded: Record<string, any>;
  try {
    decoded = (await getAdminAuth().verifyIdToken(idToken)) as Record<string, any>;
  } catch {
    throw new HttpAuthError(401, 'unauthorized', 'Please sign in again.');
  }

  const uid = typeof decoded?.uid === 'string' ? decoded.uid.trim() : '';
  const email = typeof decoded?.email === 'string' ? decoded.email.trim().toLowerCase() : '';
  if (!uid) {
    throw new HttpAuthError(401, 'unauthorized', 'Please sign in again.');
  }

  return { uid, email, decoded };
}

export async function requireApprovedUser(req: Request): Promise<VerifiedApprovedCaller> {
  const caller = await requireUser(req);
  const db = getAdminDb();
  const userSnap = await db.collection('users').doc(caller.uid).get();

  if (!userSnap.exists) {
    throw new HttpAuthError(403, 'forbidden', 'Your account does not have permission to use this feature.');
  }

  const userData = userSnap.data() || {};
  const role = String(userData.role || '').trim().toLowerCase();
  const status = String(userData.status || '').trim().toLowerCase();
  const isAdmin = role === 'admin' || role === 'super_admin';
  const isApprovedReseller = status === 'approved';

  if (!isAdmin && !isApprovedReseller) {
    throw new HttpAuthError(
      403,
      'forbidden',
      'Your account must be approved before using this feature.'
    );
  }

  return { ...caller, userData };
}

export async function requireSuperAdminWithOtp(req: Request): Promise<VerifiedApprovedCaller> {
  const caller = await requireUser(req);
  const db = getAdminDb();
  const userSnap = await db.collection('users').doc(caller.uid).get();
  const userData = userSnap.exists ? userSnap.data() || {} : {};
  const role = String(userData.role || '').trim().toLowerCase();
  const profileEmail = String(userData.email || caller.email || '').trim().toLowerCase();

  const isSuperAdmin =
    caller.email === SOLE_SUPER_ADMIN_EMAIL &&
    profileEmail === SOLE_SUPER_ADMIN_EMAIL &&
    role === 'super_admin';

  if (!isSuperAdmin) {
    throw new HttpAuthError(403, 'forbidden', 'Super Admin access is required.');
  }

  if (!hasValidSuperAdminOtpClaim(caller.decoded)) {
    throw new HttpAuthError(
      403,
      'otp_required',
      'Please complete Super Admin two-step verification before continuing.'
    );
  }

  return { ...caller, userData };
}

export async function rateLimit(
  bucketKey: string,
  maxCount: number,
  windowMs: number,
  collectionName = 'apiRateLimits'
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const db = getAdminDb();
  const ref = db.collection(collectionName).doc(bucketKey);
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

export function sendAuthError(res: Response, err: unknown, fallbackMessage = 'Request failed.'): void {
  const status = typeof (err as any)?.status === 'number' ? (err as any).status : 500;
  const code = typeof (err as any)?.code === 'string' ? (err as any).code : 'internal';
  const message =
    status < 500 && typeof (err as any)?.message === 'string'
      ? (err as any).message
      : fallbackMessage;
  res.status(status).json({ ok: false, code, message });
}
