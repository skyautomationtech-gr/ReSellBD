import { User } from 'firebase/auth';
import { auth } from './firebase';
import { formatOtpErrorMessage, postOtpJson } from './emailOtpService';
import { OTP_REQUIRED_ROLES } from '../config/authSecurity';

export interface StartSuperAdminLoginResponse {
  success: boolean;
  message: string;
  email?: string;
  expiresInSeconds?: number;
  cooldownSeconds?: number;
}

export interface VerifySuperAdminOtpResponse {
  success: boolean;
  verified: boolean;
  expiresAt: number;
  message: string;
}

/**
 * Checks whether the current user is required to undergo 2-Step OTP,
 * and verifies their Firebase ID token custom claims (otpSession & otpExpiresAt).
 */
export async function checkSuperAdminOtpStatus(
  firebaseUser: User | null,
  role?: string
): Promise<{ isRequired: boolean; isVerified: boolean; expiresAt?: number }> {
  if (!firebaseUser) {
    return { isRequired: false, isVerified: false };
  }

  const effectiveRole =
    role ||
    (firebaseUser.email?.toLowerCase() === 'skyautomationtech@gmail.com' ? 'super_admin' : 'reseller');
  const isRequired = OTP_REQUIRED_ROLES.includes(effectiveRole as any);

  if (!isRequired) {
    return { isRequired: false, isVerified: true };
  }

  const now = Date.now();

  try {
    const tokenResult = await firebaseUser.getIdTokenResult(false);
    const claims = tokenResult.claims;
    const otpSession = typeof claims.otpSession === 'string' && claims.otpSession.length > 0
      ? claims.otpSession
      : undefined;
    const otpExpiresAt = Number(claims.otpExpiresAt || 0);

    if (otpSession && otpExpiresAt > now) {
      return {
        isRequired: true,
        isVerified: true,
        expiresAt: otpExpiresAt,
      };
    }

    return {
      isRequired: true,
      isVerified: false,
      expiresAt: otpExpiresAt || undefined,
    };
  } catch (err) {
    console.warn('[superAdminAuth] Error inspecting user token claims:', err);
    return { isRequired: true, isVerified: false };
  }
}

async function getBearerToken(): Promise<string> {
  if (!auth.currentUser) {
    const err: any = new Error('Please sign in again.');
    err.code = 'invalid_request';
    throw err;
  }
  return auth.currentUser.getIdToken();
}

/**
 * Initiates the 2-step Super Admin login flow via POST /api/otp/super-admin/start.
 */
export async function startSuperAdminLoginCall(email?: string): Promise<StartSuperAdminLoginResponse> {
  const cleanEmail = String(email || auth.currentUser?.email || '').trim().toLowerCase();

  try {
    const idToken = await getBearerToken();
    const data = await postOtpJson<{
      ok: true;
      expiresInSeconds?: number;
      cooldownSeconds?: number;
    }>('/api/otp/super-admin/start', {}, idToken);

    return {
      success: true,
      message: 'Code sent.',
      email: cleanEmail,
      expiresInSeconds: data.expiresInSeconds,
      cooldownSeconds: data.cooldownSeconds,
    };
  } catch (err: any) {
    const formatted = formatOtpErrorMessage(err, 'send');
    const customErr: any = new Error(formatted.message);
    customErr.isLocked = formatted.isLocked;
    customErr.isCooldown = formatted.isCooldown;
    customErr.cooldownSeconds = formatted.cooldownSeconds;
    customErr.retryAfterSeconds = formatted.retryAfterSeconds;
    customErr.attemptsLeft = formatted.attemptsLeft;
    customErr.code = formatted.code;
    throw customErr;
  }
}

/**
 * Verifies the 6-digit Super Admin OTP via POST /api/otp/super-admin/verify,
 * then refreshes the ID token so the new custom claims arrive immediately.
 */
export async function verifySuperAdminOtpCall(
  code: string,
  _email?: string
): Promise<VerifySuperAdminOtpResponse> {
  const cleanCode = String(code || '').trim();

  if (!/^\d{6}$/.test(cleanCode)) {
    const err: any = new Error('Please enter the full 6-digit code.');
    err.code = 'invalid_request';
    throw err;
  }

  try {
    const idToken = await getBearerToken();
    const data = await postOtpJson<{
      ok: true;
      verified: true;
      expiresAt: number;
    }>('/api/otp/super-admin/verify', { code: cleanCode }, idToken);

    if (data.verified) {
      if (auth.currentUser) {
        await auth.currentUser.getIdToken(true).catch(() => {});
      }
      return {
        success: true,
        verified: true,
        expiresAt: data.expiresAt,
        message: 'Verification complete.',
      };
    }

    const fallback: any = new Error('Something went wrong. Please try again.');
    fallback.code = 'server';
    throw fallback;
  } catch (err: any) {
    const formatted = formatOtpErrorMessage(err, 'verify');
    const customErr: any = new Error(formatted.message);
    customErr.isWrongCode = formatted.isWrongCode;
    customErr.attemptsLeft = formatted.attemptsLeft;
    customErr.isLocked = formatted.isLocked;
    customErr.retryAfterSeconds = formatted.retryAfterSeconds;
    customErr.code = formatted.code;
    throw customErr;
  }
}

/**
 * Clears the Super Admin OTP session via POST /api/otp/super-admin/clear.
 * Failures are ignored so sign-out always completes.
 */
export async function clearSuperAdminOtpSessionCall(email?: string): Promise<void> {
  const cleanEmail = String(email || auth.currentUser?.email || '').trim().toLowerCase();

  if (cleanEmail) {
    try {
      sessionStorage.removeItem(`sky_super_admin_session_${cleanEmail}`);
    } catch (_) {}
  }

  try {
    if (!auth.currentUser) return;
    const idToken = await auth.currentUser.getIdToken().catch(() => '');
    if (!idToken) return;
    await postOtpJson<{ ok: true }>('/api/otp/super-admin/clear', {}, idToken);
  } catch {
    // Ignore failures so sign-out always proceeds
  }
}
