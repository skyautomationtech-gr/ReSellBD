import { httpsCallable } from 'firebase/functions';
import { functions } from './firebase';

export interface SendOtpResponse {
  success: boolean;
  message: string;
  email?: string;
  expiresInSeconds?: number;
  cooldownSeconds?: number;
}

export interface VerifyOtpResponse {
  success?: boolean;
  verified: boolean;
  message?: string;
}

export interface FormattedOtpError {
  message: string;
  isWrongCode: boolean;
  isLocked?: boolean;
  isCooldown?: boolean;
  cooldownSeconds?: number;
  attemptsLeft?: number;
  code?: string;
}

/**
 * Masks an email address into privacy-preserving format: e.g. s***o@gmail.com
 */
export function maskEmail(email: string): string {
  if (!email || !email.includes('@')) return email || '';
  const [user, domain] = email.split('@');
  if (user.length <= 2) {
    return `${user[0] || '*'}***@${domain}`;
  }
  const first = user[0];
  const last = user[user.length - 1];
  return `${first}***${last}@${domain}`;
}

export function getApiBaseUrl(): string {
  const envBase = (import.meta as any)?.env?.VITE_API_BASE_URL;
  return typeof envBase === 'string' && envBase.trim() ? envBase.trim().replace(/\/+$/, '') : '';
}

/**
 * Maps raw Firebase HttpsError codes or messages into clean, English-only user-facing messages.
 * Never exposes technical, configuration, secret, or stack trace details.
 */
export function formatOtpErrorMessage(err: any, context: 'send' | 'verify' = 'verify'): FormattedOtpError {
  const rawCode = String(err?.code || '').toLowerCase();
  const rawMsg = String(err?.message || '').toLowerCase();

  // 1. Lockout (15 minutes)
  if (
    err?.isLocked ||
    rawMsg.includes('locked') ||
    rawMsg.includes('15 minutes') ||
    rawMsg.includes('maximum attempts exceeded') ||
    rawMsg.includes('maximum verification attempts') ||
    rawMsg.includes('account locked')
  ) {
    const minMatch = rawMsg.match(/(\d+)\s+(?:more\s+)?minute/i);
    const mins = minMatch ? minMatch[1] : '15';
    return {
      message: `Account locked for ${mins} minutes due to too many failed attempts.`,
      isWrongCode: true,
      isLocked: true,
      attemptsLeft: 0,
      code: 'resource-exhausted',
    };
  }

  // 2. Wrong code / Incorrect code
  if (
    rawCode.includes('permission-denied') && !rawMsg.includes('unauthorized super admin') ||
    rawMsg.includes('incorrect code') ||
    rawMsg.includes('wrong code') ||
    rawMsg.includes('attempts remaining') ||
    rawMsg.includes('attempts left') ||
    rawMsg.includes('attempt(s) remaining')
  ) {
    const attemptsMatch = rawMsg.match(/(\d+)\s+attempt/i);
    const attemptsLeft =
      typeof err?.attemptsLeft === 'number'
        ? err.attemptsLeft
        : attemptsMatch
        ? parseInt(attemptsMatch[1], 10)
        : undefined;

    return {
      message:
        attemptsLeft !== undefined
          ? `Wrong code. ${attemptsLeft} ${attemptsLeft === 1 ? 'attempt' : 'attempts'} left.`
          : 'Wrong code. Please try again.',
      isWrongCode: true,
      attemptsLeft,
      code: 'permission-denied',
    };
  }

  // 3. Expired code
  if (rawCode.includes('deadline-exceeded') || rawMsg.includes('expired')) {
    return {
      message: 'Code expired. Please request a new one.',
      isWrongCode: false,
      code: 'deadline-exceeded',
    };
  }

  // 4. Cooldown (resend too fast)
  if ((rawCode.includes('resource-exhausted') || rawMsg.includes('wait')) && rawMsg.includes('second')) {
    const secMatch = rawMsg.match(/(\d+)\s+second/i);
    const sec = secMatch ? parseInt(secMatch[1], 10) : 60;
    return {
      message: `Please wait ${sec} seconds before requesting a new code.`,
      isWrongCode: false,
      isCooldown: true,
      cooldownSeconds: sec,
      code: 'resource-exhausted',
    };
  }

  // 5. No active code found
  if (rawCode.includes('not-found') || rawMsg.includes('no active')) {
    return {
      message: 'No active code found. Please request a new one.',
      isWrongCode: false,
      code: 'not-found',
    };
  }

  // 6. Already registered
  if (rawCode.includes('already-exists') || rawMsg.includes('already registered')) {
    return {
      message: 'This email is already registered. Please sign in.',
      isWrongCode: false,
      code: 'already-exists',
    };
  }

  // 7. Network / connection issues
  if (
    rawCode.includes('unavailable') ||
    rawMsg.includes('network') ||
    rawMsg.includes('offline') ||
    rawMsg.includes('failed to fetch') ||
    rawMsg.includes('load failed')
  ) {
    return {
      message: 'Connection problem. Please try again.',
      isWrongCode: false,
      code: 'network',
    };
  }

  // 8. Authentication / Session expired
  if (
    rawCode.includes('unauthenticated') ||
    rawMsg.includes('sign-in session') ||
    rawMsg.includes('authentication required') ||
    rawMsg.includes('unable to verify authenticated')
  ) {
    return {
      message: 'Session expired. Please sign in again.',
      isWrongCode: false,
      code: 'unauthenticated',
    };
  }

  // 9. Unauthorized Super Admin email
  if (rawMsg.includes('unauthorized super admin')) {
    return {
      message: 'This account is not authorized for Super Admin access.',
      isWrongCode: false,
      code: 'permission-denied',
    };
  }

  // 10. Invalid input
  if (rawCode.includes('invalid-argument') || rawMsg.includes('6-digit') || rawMsg.includes('valid email')) {
    return {
      message: rawMsg.includes('valid email')
        ? 'Please enter a valid email address.'
        : 'Please enter the full 6-digit code.',
      isWrongCode: false,
      code: 'invalid-argument',
    };
  }

  // 11. Safe generic fallback (never expose config/secret/mail internals)
  return {
    message:
      context === 'send'
        ? 'Could not send the code. Please try again.'
        : 'Could not verify the code. Please try again.',
    isWrongCode: false,
    code: 'internal',
  };
}

/**
 * Sends a 6-digit registration email OTP via Firebase Cloud Function 'sendEmailOtp' (asia-south1).
 */
export async function sendEmailOtpCall(email: string): Promise<SendOtpResponse> {
  const cleanEmail = String(email || '').trim().toLowerCase();

  try {
    const sendFn = httpsCallable<{ email: string }, SendOtpResponse>(functions, 'sendEmailOtp');
    const result = await sendFn({ email: cleanEmail });
    if (result.data && result.data.success) {
      return result.data;
    }
    throw new Error('Could not send the code. Please try again.');
  } catch (fnErr: any) {
    const formatted = formatOtpErrorMessage(fnErr, 'send');
    const errOut: any = new Error(formatted.message);
    errOut.code = formatted.code;
    errOut.isLocked = formatted.isLocked;
    errOut.isCooldown = formatted.isCooldown;
    errOut.cooldownSeconds = formatted.cooldownSeconds;
    throw errOut;
  }
}

/**
 * Verifies a 6-digit registration email OTP via Firebase Cloud Function 'verifyEmailOtp' (asia-south1).
 */
export async function verifyEmailOtpCall(email: string, code: string): Promise<VerifyOtpResponse> {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanCode = String(code || '').trim();

  if (!/^\d{6}$/.test(cleanCode)) {
    throw new Error('Please enter the full 6-digit code.');
  }

  try {
    const verifyFn = httpsCallable<{ email: string; code: string }, VerifyOtpResponse>(
      functions,
      'verifyEmailOtp'
    );
    const result = await verifyFn({ email: cleanEmail, code: cleanCode });
    if (result.data && result.data.verified) {
      return {
        success: true,
        verified: true,
        message: 'Email verified successfully.',
      };
    }
    throw new Error('Could not verify the code. Please try again.');
  } catch (fnErr: any) {
    const formatted = formatOtpErrorMessage(fnErr, 'verify');
    const customErr: any = new Error(formatted.message);
    customErr.isWrongCode = formatted.isWrongCode;
    customErr.attemptsLeft = formatted.attemptsLeft;
    customErr.isLocked = formatted.isLocked;
    customErr.code = formatted.code;
    throw customErr;
  }
}
