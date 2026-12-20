import fs from 'fs';
import path from 'path';
import { getApps, getApp, initializeApp, cert, type App } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore, FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';

export { FieldValue, Timestamp };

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

function readFirestoreDatabaseId(): string {
  const envDbId = cleanEnvValue(process.env.FIRESTORE_DATABASE_ID);
  if (envDbId) return envDbId;

  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as { firestoreDatabaseId?: string };
    const dbId = typeof parsed?.firestoreDatabaseId === 'string'
      ? parsed.firestoreDatabaseId.trim()
      : '';
    if (dbId) return dbId;
  }

  throw new Error(
    '[adminApp] Missing firestoreDatabaseId in firebase-applet-config.json (and FIRESTORE_DATABASE_ID is unset).'
  );
}

function getServiceAccountConfig(): {
  projectId: string;
  clientEmail: string;
  privateKey: string;
} {
  const projectId = cleanEnvValue(process.env.FIREBASE_PROJECT_ID);
  const clientEmail = cleanEnvValue(process.env.FIREBASE_CLIENT_EMAIL);
  const rawPrivateKey = cleanEnvValue(process.env.FIREBASE_PRIVATE_KEY);
  const privateKey = rawPrivateKey.replace(/\\n/g, '\n');

  const missing: string[] = [];
  if (!projectId) missing.push('FIREBASE_PROJECT_ID');
  if (!clientEmail) missing.push('FIREBASE_CLIENT_EMAIL');
  if (!privateKey) missing.push('FIREBASE_PRIVATE_KEY');

  if (missing.length > 0) {
    throw new Error(
      `[adminApp] Missing required Firebase Admin environment variable(s): ${missing.join(', ')}`
    );
  }

  return { projectId, clientEmail, privateKey };
}

let cachedApp: App | null = null;
let cachedDb: Firestore | null = null;
let cachedDbId: string | null = null;

export function getAdminApp(): App {
  if (cachedApp) return cachedApp;

  if (getApps().length > 0) {
    cachedApp = getApp();
    return cachedApp;
  }

  const { projectId, clientEmail, privateKey } = getServiceAccountConfig();
  cachedApp = initializeApp({
    credential: cert({ projectId, clientEmail, privateKey }),
    projectId,
  });
  return cachedApp;
}

export function getAdminAuth(): Auth {
  return getAuth(getAdminApp());
}

export function getFirestoreDatabaseId(): string {
  if (!cachedDbId) {
    cachedDbId = readFirestoreDatabaseId();
  }
  return cachedDbId;
}

export function getAdminDb(): Firestore {
  if (cachedDb) return cachedDb;

  const app = getAdminApp();
  const databaseId = getFirestoreDatabaseId();
  cachedDb = databaseId === '(default)' ? getFirestore(app) : getFirestore(app, databaseId);
  return cachedDb;
}
