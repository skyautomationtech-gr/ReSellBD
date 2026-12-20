import {
  doc,
  getDoc,
  setDoc,
  collection,
  addDoc,
  getDocs,
  query,
  orderBy,
  updateDoc,
  deleteDoc,
  serverTimestamp,
} from 'firebase/firestore';
import { db } from './firebase';
import {
  AppVersionConfig,
  AppVersionHistoryItem,
  ChangelogEntry,
  ReleaseType,
  UpdatePreference,
  UserProfile,
} from '../types';

export const DEFAULT_VERSION = '1.0.0';
const VERSION_HISTORY_STORAGE_KEY = 'resellbd_app_version_history_v1';
const UPDATE_PREF_STORAGE_PREFIX = 'resellbd_update_pref_';

/**
 * Compares two semver strings (e.g. "1.2.0" vs "1.0.0").
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareSemver(a?: string | null, b?: string | null): number {
  const cleanA = String(a || '0.0.0')
    .replace(/^v/i, '')
    .split('-')[0]
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const cleanB = String(b || '0.0.0')
    .replace(/^v/i, '')
    .split('-')[0]
    .split('.')
    .map((n) => parseInt(n, 10) || 0);

  const len = Math.max(cleanA.length, cleanB.length, 3);
  for (let i = 0; i < len; i++) {
    const partA = cleanA[i] || 0;
    const partB = cleanB[i] || 0;
    if (partA > partB) return 1;
    if (partA < partB) return -1;
  }
  return 0;
}

export function formatPackageSize(rawSize?: string | number | null): string | null {
  if (rawSize === null || rawSize === undefined || rawSize === '') return null;
  if (typeof rawSize === 'string') {
    const trimmed = rawSize.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num <= 0) return null;
      return num >= 1024 * 1024
        ? `${(num / (1024 * 1024)).toFixed(1)} MB`
        : `${Math.max(1, Math.round(num / 1024))} KB`;
    }
    return trimmed;
  }
  if (typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize > 0) {
    if (rawSize >= 1024 * 1024) {
      return `${(rawSize / (1024 * 1024)).toFixed(1)} MB`;
    }
    if (rawSize >= 1024) {
      return `${Math.round(rawSize / 1024)} KB`;
    }
    return `${rawSize.toFixed(1)} MB`;
  }
  return null;
}

export function sanitizeExternalUrl(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export type UpdateAvailabilityStatus = 'up_to_date' | 'update_available' | 'required_update';

export interface EvaluatedUpdateState {
  status: UpdateAvailabilityStatus;
  hasUpdate: boolean;
  isRequired: boolean;
  targetVersion: string;
  sizeLabel: string | null;
  downloadUrl: string | null;
}

export function evaluateUpdateStatus(
  installedVersion: string,
  config: AppVersionConfig | null
): EvaluatedUpdateState {
  const targetVersion = (config?.version || installedVersion).trim();
  const isNewerAvailable =
    Boolean(config?.version) && compareSemver(targetVersion, installedVersion) > 0;
  const belowMinimum =
    Boolean(config?.minRequiredVersion) &&
    compareSemver(installedVersion, config?.minRequiredVersion) < 0;
  const isRequired = Boolean((isNewerAvailable && config?.isMandatory) || belowMinimum);
  const hasUpdate = isNewerAvailable || belowMinimum;

  const status: UpdateAvailabilityStatus = isRequired
    ? 'required_update'
    : hasUpdate
      ? 'update_available'
      : 'up_to_date';

  const rawLink =
    config?.apkUrl ||
    config?.storeUrl ||
    (config as { downloadUrl?: string } | null)?.downloadUrl ||
    null;

  return {
    status,
    hasUpdate,
    isRequired,
    targetVersion,
    sizeLabel: formatPackageSize(config?.apkSize ?? config?.fileSize ?? config?.size),
    downloadUrl: sanitizeExternalUrl(rawLink),
  };
}

/**
 * Strict version fetch that surfaces Firestore/network failures for error states.
 */
export async function getAppVersionStrict(): Promise<AppVersionConfig> {
  const vRef = doc(db, 'appVersion', 'current');
  const vSnap = await getDoc(vRef);
  if (vSnap.exists()) {
    return vSnap.data() as AppVersionConfig;
  }
  return {
    version: DEFAULT_VERSION,
    releasedAt: new Date(),
    releaseNotes: 'Initial release of ReSellBD platform.',
  };
}

/**
 * Strict changelog fetch that surfaces Firestore/network failures for error states.
 */
export async function getChangelogsStrict(): Promise<ChangelogEntry[]> {
  const q = query(collection(db, 'changelogs'), orderBy('publishedAt', 'desc'));
  const snap = await getDocs(q);
  const list: ChangelogEntry[] = [];
  snap.forEach((docSnap) => {
    list.push({ id: docSnap.id, ...docSnap.data() } as ChangelogEntry);
  });
  return list.sort((a, b) => compareSemver(b.version, a.version));
}

/**
 * Fetches the current active version configuration.
 * Auto-creates document with default version 1.0.0 if not found (when caller has write permission).
 */
export async function getCurrentAppVersion(): Promise<AppVersionConfig> {
  try {
    const vRef = doc(db, 'appVersion', 'current');
    const vSnap = await getDoc(vRef);
    if (vSnap.exists()) {
      return vSnap.data() as AppVersionConfig;
    } else {
      const initialConfig: AppVersionConfig = {
        version: DEFAULT_VERSION,
        releasedAt: new Date(),
        releaseNotes: 'Initial release of ReSellBD platform.',
      };
      try {
        await setDoc(vRef, initialConfig);
        const cRef = collection(db, 'changelogs');
        await addDoc(cRef, {
          version: DEFAULT_VERSION,
          title: 'Initial Release (v1.0.0)',
          description:
            '• Wholesale reseller product catalog\n• Real-time wallet & commission tracking\n• Order management & courier dispatch\n• Role-based access control & security audit logs',
          releaseType: 'major' as ReleaseType,
          publishedAt: serverTimestamp(),
          publishedBy: 'system',
          publishedByName: 'System Admin',
        });
      } catch {
        // Non-admin clients cannot create appVersion/current; safely fall back
      }

      return initialConfig;
    }
  } catch (err) {
    console.error('Error fetching current app version:', err);
    return { version: DEFAULT_VERSION, releasedAt: new Date() };
  }
}

/**
 * Fetches all published changelogs ordered by publishedAt desc
 */
export async function getChangelogs(): Promise<ChangelogEntry[]> {
  try {
    return await getChangelogsStrict();
  } catch (err) {
    console.error('Error fetching changelogs:', err);
    return [];
  }
}

/**
 * Publishes a new version, creating a changelog and updating appVersion/current
 */
export async function publishNewVersion(params: {
  version: string;
  title: string;
  description: string;
  releaseType: ReleaseType;
  publishedBy: string;
  publishedByName: string;
}): Promise<boolean> {
  try {
    await addDoc(collection(db, 'changelogs'), {
      version: params.version.trim(),
      title: params.title.trim(),
      description: params.description.trim(),
      releaseType: params.releaseType,
      publishedAt: serverTimestamp(),
      publishedBy: params.publishedBy,
      publishedByName: params.publishedByName,
    });

    await setDoc(doc(db, 'appVersion', 'current'), {
      version: params.version.trim(),
      releasedAt: serverTimestamp(),
      releaseNotes: params.title.trim(),
    });

    return true;
  } catch (err) {
    console.error('Error publishing new version:', err);
    return false;
  }
}

/**
 * Updates an existing changelog entry
 */
export async function updateChangelog(id: string, updates: Partial<ChangelogEntry>): Promise<boolean> {
  try {
    const ref = doc(db, 'changelogs', id);
    await updateDoc(ref, updates);
    return true;
  } catch (err) {
    console.error('Error updating changelog:', err);
    return false;
  }
}

/**
 * Deletes a changelog entry
 */
export async function deleteChangelog(id: string): Promise<boolean> {
  try {
    await deleteDoc(doc(db, 'changelogs', id));
    return true;
  } catch (err) {
    console.error('Error deleting changelog:', err);
    return false;
  }
}

/**
 * Updates user's lastSeenVersion
 */
export async function updateUserLastSeenVersion(uid: string, version: string): Promise<void> {
  try {
    await updateDoc(doc(db, 'users', uid), {
      lastSeenVersion: version,
    });
  } catch (err) {
    console.error('Error updating lastSeenVersion:', err);
  }
}

export function getLocalAppVersionHistory(): AppVersionHistoryItem[] {
  try {
    const raw = localStorage.getItem(VERSION_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mergeVersionHistoryEntries(
  localItems: AppVersionHistoryItem[],
  remoteItems: AppVersionHistoryItem[] = []
): AppVersionHistoryItem[] {
  const map = new Map<string, AppVersionHistoryItem>();
  for (const item of [...remoteItems, ...localItems]) {
    if (!item || !item.version) continue;
    const key = `${item.version}__${item.buildNumber || ''}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, item);
    } else {
      const firstSeenAt =
        new Date(item.firstSeenAt).getTime() < new Date(existing.firstSeenAt).getTime()
          ? item.firstSeenAt
          : existing.firstSeenAt;
      const lastSeenAt =
        new Date(item.lastSeenAt).getTime() > new Date(existing.lastSeenAt).getTime()
          ? item.lastSeenAt
          : existing.lastSeenAt;
      map.set(key, {
        ...existing,
        ...item,
        firstSeenAt,
        lastSeenAt,
      });
    }
  }
  return Array.from(map.values())
    .sort((a, b) => {
      const verDiff = compareSemver(b.version, a.version);
      if (verDiff !== 0) return verDiff;
      return new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime();
    })
    .slice(0, 20);
}

/**
 * Records the currently installed version on this device locally and syncs to users/{uid}.appVersionHistory.
 */
export async function recordAppVersionHistory(
  uid: string | undefined,
  installedVersion: string,
  installedBuild: string,
  remoteHistory?: AppVersionHistoryItem[],
  platform?: string
): Promise<AppVersionHistoryItem[]> {
  const nowIso = new Date().toISOString();
  const localItems = getLocalAppVersionHistory();
  const existingLocal = localItems.find(
    (entry) =>
      entry.version === installedVersion &&
      (entry.buildNumber || installedBuild) === installedBuild
  );

  const currentItem: AppVersionHistoryItem = {
    version: installedVersion,
    buildNumber: installedBuild,
    firstSeenAt: existingLocal?.firstSeenAt || nowIso,
    lastSeenAt: nowIso,
    platform: platform || existingLocal?.platform || 'web',
  };

  const updatedLocal = mergeVersionHistoryEntries([currentItem, ...localItems]);
  try {
    localStorage.setItem(VERSION_HISTORY_STORAGE_KEY, JSON.stringify(updatedLocal));
  } catch {
    // ignore storage errors
  }

  const merged = mergeVersionHistoryEntries(updatedLocal, remoteHistory || []);

  if (uid) {
    const remoteHasCurrent = (remoteHistory || []).some(
      (entry) =>
        entry.version === installedVersion &&
        (entry.buildNumber || installedBuild) === installedBuild
    );
    const shouldSync = !remoteHasCurrent || merged.length !== (remoteHistory || []).length;
    if (shouldSync) {
      try {
        await updateDoc(doc(db, 'users', uid), {
          appVersionHistory: merged,
        });
      } catch (err) {
        console.warn('Could not sync appVersionHistory to Firestore:', err);
      }
    }
  }

  return merged;
}

export function getLocalUpdatePreference(uid?: string): UpdatePreference | null {
  try {
    const val = localStorage.getItem(`${UPDATE_PREF_STORAGE_PREFIX}${uid || 'guest'}`);
    if (val === 'notify' || val === 'remind_later' || val === 'required_only') {
      return val;
    }
    return null;
  } catch {
    return null;
  }
}

export async function saveUpdatePreference(
  uid: string | undefined,
  updatePref: UpdatePreference,
  _existingPreferences?: UserProfile['preferences']
): Promise<void> {
  try {
    localStorage.setItem(`${UPDATE_PREF_STORAGE_PREFIX}${uid || 'guest'}`, updatePref);
  } catch {
    // ignore storage errors
  }

  if (!uid) return;

  await updateDoc(doc(db, 'users', uid), {
    'preferences.updatePref': updatePref,
    updatedAt: serverTimestamp(),
  });
}
