import { auth } from './firebase';
import { normalizeShopName } from '../utils/shopName';

export interface FinalizeRegistrationInput {
  uid: string;
  email: string;
  formData: any;
  termsVersion?: string;
  password?: string;
}

export interface FinalizeRegistrationResult {
  success: boolean;
  resellerId: string;
  alreadyExists?: boolean;
  message?: string;
}

function createCodedError(message: string, code: string, retryAfterSeconds?: number): Error {
  const err = new Error(message) as Error & { code?: string; retryAfterSeconds?: number };
  err.code = code;
  if (typeof retryAfterSeconds === 'number') {
    err.retryAfterSeconds = retryAfterSeconds;
  }
  return err;
}

/**
 * Resolves an email, Reseller ID (RSB-275986 / SGR-RSB-275986), or Bangladesh mobile number
 * to the registered account email via POST /api/auth/resolve-login.
 */
export async function resolveLoginIdentifier(identifier: string): Promise<string> {
  const cleanIdentifier = String(identifier || '').trim();
  if (!cleanIdentifier) {
    throw createCodedError('Invalid ID or password.', 'not_found');
  }

  let res: Response;
  try {
    res = await fetch('/api/auth/resolve-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: cleanIdentifier }),
    });
  } catch {
    throw createCodedError(
      'Could not reach the server. Check your connection and try again.',
      'network_error'
    );
  }

  const data = await res.json().catch(() => ({} as any));

  if (res.status === 429) {
    const retryAfterSeconds = Number(data?.retryAfterSeconds || 900);
    const waitMinutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
    throw createCodedError(
      `Too many attempts. Try again in ${waitMinutes} minute${waitMinutes === 1 ? '' : 's'}.`,
      'rate_limited',
      retryAfterSeconds
    );
  }

  if (!res.ok || !data?.ok || typeof data?.email !== 'string' || !data.email.trim()) {
    throw createCodedError('Invalid ID or password.', 'not_found');
  }

  return data.email.trim().toLowerCase();
}

/**
 * Finalizes reseller registration on the server via POST /api/auth/finalize-registration.
 * Requires the signed-in Firebase user's ID token. Never writes users/{uid} from the client.
 */
export async function finalizeResellerRegistration(
  input: FinalizeRegistrationInput
): Promise<FinalizeRegistrationResult> {
  const { email, formData, termsVersion = '1.0' } = input;
  const rawShopName = String(formData?.shopName || '').trim();
  const shopNameKey = normalizeShopName(rawShopName);

  if (!shopNameKey || shopNameKey.length < 2) {
    throw createCodedError('Shop name must be at least 2 characters long.', 'invalid_argument');
  }

  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw createCodedError('Please sign in again.', 'unauthorized');
  }

  let idToken = '';
  try {
    idToken = await currentUser.getIdToken();
  } catch {
    throw createCodedError('Please sign in again.', 'unauthorized');
  }

  // Strip password before sending registration data to the server
  const sanitizedFormData = { ...(formData || {}) };
  delete sanitizedFormData.password;
  delete sanitizedFormData.confirmPassword;
  sanitizedFormData.shopName = rawShopName;
  sanitizedFormData.shopNameKey = shopNameKey;

  let res: Response;
  try {
    res = await fetch('/api/auth/finalize-registration', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        email: String(email || '').trim().toLowerCase(),
        formData: sanitizedFormData,
        termsVersion,
      }),
    });
  } catch {
    throw createCodedError(
      'Could not reach the server. Check your connection and try again.',
      'network_error'
    );
  }

  const data = await res.json().catch(() => ({} as any));

  if (!res.ok || !data?.ok) {
    if (data?.code === 'shop_name_taken' || res.status === 409) {
      throw createCodedError('This shop name is already taken.', 'shop_name_taken');
    }
    throw createCodedError(
      data?.message || 'Failed to finalize registration. Please try again.',
      data?.code || 'server',
      typeof data?.retryAfterSeconds === 'number' ? data.retryAfterSeconds : undefined
    );
  }

  if (data.alreadyExists) {
    return {
      success: true,
      resellerId: '',
      alreadyExists: true,
      message: 'Your account registration is already complete.',
    };
  }

  return {
    success: true,
    resellerId: String(data.resellerId || ''),
    message: 'Registration finalized successfully! Your account is pending admin approval.',
  };
}
