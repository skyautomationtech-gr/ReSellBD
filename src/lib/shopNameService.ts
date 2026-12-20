import { httpsCallable } from 'firebase/functions';
import { auth, functions } from './firebase';
import { normalizeShopName } from '../utils/shopName';

export interface CheckShopNameResult {
  available: boolean;
  shopNameKey: string;
  message?: string;
  isOwn?: boolean;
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
    const res = await fetch('/api/check-shop-name', {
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
 * Updates a reseller's shop name cleanly on both Blaze Cloud Functions & Spark Free Plan.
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

  // Check uniqueness via server API first
  const apiCheck = await checkShopNameAvailability(cleanName, effectiveUid);
  if (!apiCheck.available) {
    throw new Error('This shop name is already taken. Please choose a different name.');
  }

  // Try Cloud Function 'updateShopName' (Super Admin only)
  try {
    const updateCallable = httpsCallable<
      { newShopName: string; targetUid?: string },
      { success: boolean; shopNameKey: string }
    >(functions, 'updateShopName');

    const res = await updateCallable({ newShopName: cleanName, targetUid });
    if (res.data?.success) {
      return res.data;
    }
  } catch (fnErr: any) {
    if (fnErr.message?.includes('already taken') || fnErr.code === 'already-exists') {
      throw new Error('This shop name is already taken. Please choose a different name.');
    }
    throw new Error(
      fnErr?.message || 'Shop name is locked. Only Super Admin can update a shop name after registration.'
    );
  }

  return { success: true, shopNameKey: newKey };
}

/**
 * Triggers the admin migration to reserve shop names and generate shopNameKey for all existing resellers.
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
  const migrateCallable = httpsCallable<
    void,
    {
      success: boolean;
      totalResellers: number;
      migratedCount: number;
      duplicateCount: number;
      duplicates: any[];
    }
  >(functions, 'migrateShopNames');

  const res = await migrateCallable();
  if (res.data?.success) {
    return res.data;
  }
  throw new Error('Failed to run shop name migration.');
}
