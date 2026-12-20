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
  retryAfterSeconds?: number;
  attemptsLeft?: number;
  code?: string;
}

interface OtpApiErrorShape {
  ok?: boolean;
  code?: string;
  message?: string;
  attemptsLeft?: number;
  retryAfterSeconds?: number;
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

function makeOtpClientError(data: {
  code: string;
  message: string;
  attemptsLeft?: number;
  retryAfterSeconds?: number;
  isWrongCode?: boolean;
  isLocked?: boolean;
  isCooldown?: boolean;
  cooldownSeconds?: number;
}): Error {
  const err: any = new Error(data.message);
  err.code = data.code;
  err.isWrongCode = Boolean(data.isWrongCode);
  err.isLocked = Boolean(data.isLocked);
  err.isCooldown = Boolean(data.isCooldown);
  if (typeof data.attemptsLeft === 'number') {
    err.attemptsLeft = data.attemptsLeft;
  }
  if (typeof data.retryAfterSeconds === 'number') {
    err.retryAfterSeconds = data.retryAfterSeconds;
  }
  if (typeof data.cooldownSeconds === 'number') {
    err.cooldownSeconds = data.cooldownSeconds;
  }
  return err;
}

/**
 * Shared POST JSON helper for the Vercel / Express OTP routes.
 * Never exposes URLs, HTTP status codes, or non-JSON technical output.
 */
export async function postOtpJson<T extends Record<string, any>>(
  path: string,
  body: Record<string, any>,
  bearerToken?: string
): Promise<T> {
  const url = `${getApiBaseUrl()}${path}`;
  let response: Response;

  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch {
    throw makeOtpClientError({
      code: 'network',
      message: 'Could not reach the server. Check your connection and try again.',
    });
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw makeOtpClientError({
      code: 'server',
      message: 'Something went wrong. Please try again.',
    });
  }

  let data: OtpApiErrorShape & T;
  try {
    data = (await response.json()) as OtpApiErrorShape & T;
  } catch {
    throw makeOtpClientError({
      code: 'server',
      message: 'Something went wrong. Please try again.',
    });
  }

  if (!response.ok || !data || data.ok === false) {
    const serverCode = typeof data?.code === 'string' ? data.code : 'server';
    const serverMessage =
      typeof data?.message === 'string' && data.message.trim()
        ? data.message.trim()
        : 'Something went wrong. Please try again.';
    throw makeOtpClientError({
      code: serverCode,
      message: serverMessage,
      attemptsLeft: typeof data?.attemptsLeft === 'number' ? data.attemptsLeft : undefined,
      retryAfterSeconds:
        typeof data?.retryAfterSeconds === 'number' ? data.retryAfterSeconds : undefined,
    });
  }

  return data;
}

/**
 * Normalizes OTP API errors into clean user-facing English messages.
 * Shows the server "message", formats attemptsLeft / retryAfterSeconds,
 * and never displays URLs, status codes, or technical details.
 */
export function formatOtpErrorMessage(err: any, context: 'send' | 'verify' = 'verify'): FormattedOtpError {
  const rawCode = String(err?.code || '').toLowerCase();
  const rawMsg = typeof err?.message === 'string' ? err.message.trim() : '';
  const lowerMsg = rawMsg.toLowerCase();
  const retryAfterSeconds =
    typeof err?.retryAfterSeconds === 'number' && err.retryAfterSeconds > 0
      ? Math.ceil(err.retryAfterSeconds)
      : undefined;
  const attemptsLeft =
    typeof err?.attemptsLeft === 'number' ? err.attemptsLeft : undefined;

  // 1. Network error (fetch failed)
  if (
    rawCode === 'network' ||
    lowerMsg.includes('could not reach the server') ||
    lowerMsg.includes('failed to fetch') ||
    lowerMsg.includes('load failed') ||
    lowerMsg.includes('networkerror')
  ) {
    return {
      message: 'Could not reach the server. Check your connection and try again.',
      isWrongCode: false,
      code: 'network',
    };
  }

  // 2. Lockout
  if (rawCode === 'locked' || err?.isLocked || lowerMsg.includes('locked') || lowerMsg.includes('too many')) {
    return {
      message: rawMsg || 'Too many attempts. Please try again later.',
      isWrongCode: attemptsLeft === 0,
      isLocked: true,
      attemptsLeft: attemptsLeft ?? 0,
      retryAfterSeconds,
      cooldownSeconds: retryAfterSeconds,
      code: 'locked',
    };
  }

  // 3. Cooldown
  if (rawCode === 'cooldown' || err?.isCooldown || (retryAfterSeconds !== undefined && !err?.isLocked)) {
    const sec = retryAfterSeconds ?? (typeof err?.cooldownSeconds === 'number' ? err.cooldownSeconds : 60);
    return {
      message: rawMsg || `Please wait ${sec} seconds before requesting a new code.`,
      isWrongCode: false,
      isCooldown: true,
      cooldownSeconds: sec,
      retryAfterSeconds: sec,
      code: 'cooldown',
    };
  }

  // 4. Wrong code
  if (
    rawCode === 'wrong_code' ||
    err?.isWrongCode ||
    attemptsLeft !== undefined ||
    lowerMsg.includes('wrong code')
  ) {
    const count =
      attemptsLeft !== undefined
        ? attemptsLeft
        : (() => {
            const match = rawMsg.match(/(\d+)\s+attempt/i);
            return match ? parseInt(match[1], 10) : undefined;
          })();
    return {
      message:
        count !== undefined
          ? `Wrong code. ${count} ${count === 1 ? 'attempt' : 'attempts'} left.`
          : rawMsg || 'Wrong code. Please try again.',
      isWrongCode: true,
      attemptsLeft: count,
      code: 'wrong_code',
    };
  }

  // 5. Expired code
  if (rawCode === 'expired' || lowerMsg.includes('expired')) {
    return {
      message: rawMsg || 'Code expired. Please request a new one.',
      isWrongCode: false,
      code: 'expired',
    };
  }

  // 6. Invalid request (use clean server message directly)
  if (rawCode === 'invalid_request') {
    return {
      message: rawMsg || 'Something went wrong. Please try again.',
      isWrongCode: false,
      code: 'invalid_request',
    };
  }

  // 7. Generic server / unexpected response
  return {
    message:
      rawMsg && !/https?:\/\/|status\s*\d{3}|<html/i.test(rawMsg)
        ? rawMsg
        : context === 'send'
        ? 'Could not send the code. Please try again.'
        : 'Something went wrong. Please try again.',
    isWrongCode: false,
    code: 'server',
  };
}

/**
 * Sends a 6-digit email verification OTP via POST /api/otp/send-email-otp.
 */
export async function sendEmailOtpCall(
  email: string,
  purpose = 'reseller_registration'
): Promise<SendOtpResponse> {
  const cleanEmail = String(email || '').trim().toLowerCase();

  try {
    const data = await postOtpJson<{
      ok: true;
      expiresInSeconds?: number;
      cooldownSeconds?: number;
    }>('/api/otp/send-email-otp', { email: cleanEmail, purpose });

    return {
      success: true,
      message: 'Code sent.',
      email: cleanEmail,
      expiresInSeconds: data.expiresInSeconds,
      cooldownSeconds: data.cooldownSeconds,
    };
  } catch (err: any) {
    const formatted = formatOtpErrorMessage(err, 'send');
    throw makeOtpClientError({
      code: formatted.code || 'server',
      message: formatted.message,
      isLocked: formatted.isLocked,
      isCooldown: formatted.isCooldown,
      cooldownSeconds: formatted.cooldownSeconds,
      retryAfterSeconds: formatted.retryAfterSeconds,
      attemptsLeft: formatted.attemptsLeft,
    });
  }
}

/**
 * Verifies a 6-digit email verification OTP via POST /api/otp/verify-email-otp.
 */
export async function verifyEmailOtpCall(
  email: string,
  code: string,
  purpose = 'reseller_registration'
): Promise<VerifyOtpResponse> {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanCode = String(code || '').trim();

  if (!/^\d{6}$/.test(cleanCode)) {
    throw makeOtpClientError({
      code: 'invalid_request',
      message: 'Please enter the full 6-digit code.',
    });
  }

  try {
    const data = await postOtpJson<{ ok: true; verified: true }>(
      '/api/otp/verify-email-otp',
      { email: cleanEmail, purpose, code: cleanCode }
    );

    if (data.verified) {
      return {
        success: true,
        verified: true,
        message: 'Email verified successfully.',
      };
    }

    throw makeOtpClientError({
      code: 'server',
      message: 'Something went wrong. Please try again.',
    });
  } catch (err: any) {
    const formatted = formatOtpErrorMessage(err, 'verify');
    throw makeOtpClientError({
      code: formatted.code || 'server',
      message: formatted.message,
      isWrongCode: formatted.isWrongCode,
      attemptsLeft: formatted.attemptsLeft,
      isLocked: formatted.isLocked,
      retryAfterSeconds: formatted.retryAfterSeconds,
    });
  }
}
