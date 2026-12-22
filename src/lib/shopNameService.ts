import { auth } from './firebase';
import { getApiBaseUrl } from './emailOtpService';
import { normalizeShopName } from '../utils/shopName';

export interface CheckShopNameResult {
  available: boolean;
  shopNameKey: string;
  message?: string;
  isOwn?: boolean;
}

async function postAuthenticatedShopRoute<T = any>(
  endpoint: string,
  payload: Record<string, any>
): Promise<T> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Please sign in again.');
  }

  const sendOnce = async (forceRefresh: boolean): Promise<Response> => {
    const idToken = await currentUser.getIdToken(forceRefresh);
    return fetch(`${getApiBaseUrl()}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      credentials: 'same-origin',
      body: JSON.stringify(payload),
    });
  };

  let res = await sendOnce(false);
  if (res.status === 401) {
    res = await sendOnce(true);
  }

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new Error('Unexpected server response. Please try again.');
  }

  const data = await res.json();
  if (!res.ok || !data?.ok) {
    throw new Error(data?.message || 'Request failed. Please try again.');
  }

  return data as T;
}

/**
 * Live check for shop name uniqueness across all resellers via /api/check-shop-name.
 */
export async function checkShopNameAvailability(
  name: string,
  excludeUid?: string
): Promise<CheckShopNameResult> {
  const cleanName = (name || '').trim();
  const shopNameKey = normalizeShopName(cleanName);

  if (!shopNameKey || shopNameKey.length < 2) {
    return {
      available: false,
      shopNameKey,
      message: 'Shop name must be at least 2 characters long.',
    };
  }

  try {
    const res = await fetch(`${getApiBaseUrl()}/api/check-shop-name`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shopName: cleanName, excludeUid }),
    });

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json') && res.ok) {
      const data = await res.json();
      if (typeof data?.available === 'boolean') {
        return {
          available: data.available,
          shopNameKey,
          message: data.message,
          isOwn: data.isOwn,
        };
      }
    }
  } catch (proxyErr) {
    console.warn('API /api/check-shop-name check failed:', proxyErr);
  }

  throw new Error('Could not check the shop name. Try again.');
}

/**
 * Updates a reseller's shop name atomically via POST /api/shop-name/update.
 * Allowed for Super Admin or a reseller correcting a pending/rejected application.
 */
export async function updateShopNameAtomic(
  newShopName: string,
  targetUid?: string
): Promise<{ success: boolean; shopNameKey: string }> {
  const cleanName = newShopName.trim();
  const newKey = normalizeShopName(cleanName);

  if (!newKey || newKey.length < 2) {
    throw new Error('Shop name must be at least 2 characters long.');
  }

  const effectiveUid = targetUid || auth.currentUser?.uid;

  const apiCheck = await checkShopNameAvailability(cleanName, effectiveUid);
  if (!apiCheck.available) {
    throw new Error('This shop name is already taken.');
  }

  const data = await postAuthenticatedShopRoute<{
    ok: true;
    shopNameKey: string;
  }>('/api/shop-name/update', {
    shopName: cleanName,
    ...(targetUid ? { targetUid } : {}),
  });

  return {
    success: true,
    shopNameKey: data.shopNameKey || newKey,
  };
}

/**
 * Triggers the Super Admin migration to reserve shop names and generate shopNameKey
 * for all existing resellers via POST /api/shop-name/migrate.
 */
export async function runShopNameMigration(): Promise<{
  success: boolean;
  totalResellers: number;
  migratedCount: number;
  duplicateCount: number;
  duplicates: Array<{
    shopNameKey: string;
    shopName: string;
    resellers: Array<{ uid: string; resellerId: string; email: string; shopName: string }>;
  }>;
}> {
  const data = await postAuthenticatedShopRoute<{
    ok: true;
    migrated: number;
    migratedCount?: number;
    totalResellers?: number;
    duplicateCount?: number;
    duplicates?: Array<{
      shopNameKey: string;
      shopName: string;
      resellers: Array<{ uid: string; resellerId: string; email: string; shopName: string }>;
    }>;
  }>('/api/shop-name/migrate', {});

  const migratedCount = Number(data.migratedCount ?? data.migrated ?? 0);
  const duplicates = Array.isArray(data.duplicates) ? data.duplicates : [];

  return {
    success: true,
    totalResellers: Number(data.totalResellers ?? migratedCount + duplicates.length),
    migratedCount,
    duplicateCount: Number(data.duplicateCount ?? duplicates.length),
    duplicates,
  };
}
