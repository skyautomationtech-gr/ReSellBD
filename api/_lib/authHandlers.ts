import type { Request, Response } from 'express';
import { FieldValue, getAdminDb } from './adminApp.js';
import { getClientIp, rateLimit, requireUser, sendAuthError, sha256Short } from './authGuard.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BD_MOBILE_REGEX = /^01[3-9]\d{8}$/;
const ALLOWED_PAYOUT_METHODS = new Set(['bkash', 'nagad', 'rocket', 'upay', 'bank']);
const ALLOWED_DOC_TYPES = new Set(['nid', 'birth_certificate']);

const RESOLVE_RATE_LIMIT_MAX = 10;
const RESOLVE_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

function normalizeShopName(name: unknown): string {
  if (typeof name !== 'string' || !name) return '';
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function normalizeBdMobileForValidation(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.startsWith('880') && digits.length === 13) {
    return digits.slice(2);
  }
  if (digits.length === 10 && digits.startsWith('1')) {
    return `0${digits}`;
  }
  return digits;
}

function buildMobileCandidates(rawInput: string): string[] {
  const cleanMobile = rawInput.replace(/[^0-9+]/g, '');
  const candidates: string[] = [rawInput, cleanMobile];

  if (cleanMobile.startsWith('+88')) {
    const noPrefix = cleanMobile.replace('+88', '');
    candidates.push(noPrefix);
    candidates.push(`0${noPrefix}`);
    candidates.push(`88${noPrefix}`);
  } else if (cleanMobile.startsWith('880')) {
    const noPrefix = cleanMobile.slice(2); // 01XXXXXXXXX
    candidates.push(noPrefix);
    candidates.push(`+${cleanMobile}`);
  } else if (cleanMobile.startsWith('0')) {
    candidates.push(`+88${cleanMobile}`);
    candidates.push(`88${cleanMobile}`);
    candidates.push(cleanMobile.slice(1)); // 10 digits without leading 0
  } else if (cleanMobile.length === 10 && cleanMobile.startsWith('1')) {
    candidates.push(`0${cleanMobile}`);
    candidates.push(`+880${cleanMobile}`);
    candidates.push(`880${cleanMobile}`);
  }

  return Array.from(new Set(candidates.filter(Boolean)));
}

function buildResellerIdCandidates(rawInput: string): string[] {
  const cleanId = rawInput.trim().toUpperCase();
  const withSgr =
    cleanId.startsWith('RSB-') && !cleanId.startsWith('SGR-') ? `SGR-${cleanId}` : cleanId;
  const withoutSgr = withSgr.replace(/^SGR-/, '');
  return Array.from(new Set([withSgr, withoutSgr, cleanId].filter(Boolean)));
}

function sanitizeString(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, maxLen);
}

function sanitizeAssetUrl(raw: unknown, maxLen = 700_000): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^javascript:/i.test(trimmed)) return '';
  return trimmed.slice(0, maxLen);
}

const PRIVATE_IMAGE_ID_REGEX = /^[A-Za-z0-9_-]{8,128}$/;

function sanitizePrivateImageId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return PRIVATE_IMAGE_ID_REGEX.test(trimmed) ? trimmed : '';
}

function parseTimestampMs(val: any): number {
  if (!val) return 0;
  if (typeof val.toDate === 'function') return val.toDate().getTime();
  if (typeof val.toMillis === 'function') return val.toMillis();
  if (typeof val === 'number') return val;
  if (val instanceof Date) return val.getTime();
  return new Date(val).getTime() || 0;
}

/**
 * POST /api/auth/resolve-login (public, rate-limited)
 * Body: { identifier: string }
 * Returns only: { ok: true, email } or generic { ok: false, code: 'not_found', message: 'Invalid ID or password.' }
 */
export async function handleResolveLogin(req: Request, res: Response): Promise<void> {
  try {
    const ipHash = sha256Short(getClientIp(req));
    const limit = await rateLimit(
      `resolve_login:${ipHash}`,
      RESOLVE_RATE_LIMIT_MAX,
      RESOLVE_RATE_LIMIT_WINDOW_MS,
      'apiRateLimits'
    );
    if (!limit.allowed) {
      res.status(429).json({
        ok: false,
        code: 'rate_limited',
        message: 'Too many attempts. Try again later.',
        retryAfterSeconds: limit.retryAfterSeconds,
      });
      return;
    }

    const rawInput = String(req.body?.identifier ?? req.body?.loginId ?? '').trim();
    if (!rawInput || rawInput.length > 254) {
      res.status(404).json({
        ok: false,
        code: 'not_found',
        message: 'Invalid ID or password.',
      });
      return;
    }

    const db = getAdminDb();
    const usersCol = db.collection('users');
    let foundEmail = '';

    if (rawInput.includes('@')) {
      const emailLower = rawInput.toLowerCase();
      if (EMAIL_REGEX.test(emailLower)) {
        const snap = await usersCol.where('email', '==', emailLower).limit(1).get();
        if (!snap.empty) {
          const emailVal = snap.docs[0].data()?.email;
          if (typeof emailVal === 'string' && emailVal.trim()) {
            foundEmail = emailVal.trim().toLowerCase();
          }
        }
      }
    } else if (/^RSB-|^SGR-/i.test(rawInput) || /[a-z]/i.test(rawInput)) {
      const candidates = buildResellerIdCandidates(rawInput);
      for (const candidate of candidates) {
        let snap = await usersCol.where('resellerId', '==', candidate).limit(1).get();
        if (snap.empty) {
          snap = await usersCol.where('resellerCode', '==', candidate).limit(1).get();
        }
        if (!snap.empty) {
          const emailVal = snap.docs[0].data()?.email;
          if (typeof emailVal === 'string' && emailVal.trim()) {
            foundEmail = emailVal.trim().toLowerCase();
            break;
          }
        }
      }
    } else {
      const mobileCandidates = buildMobileCandidates(rawInput);
      for (const candidate of mobileCandidates) {
        const snap = await usersCol.where('mobile', '==', candidate).limit(1).get();
        if (!snap.empty) {
          const emailVal = snap.docs[0].data()?.email;
          if (typeof emailVal === 'string' && emailVal.trim()) {
            foundEmail = emailVal.trim().toLowerCase();
            break;
          }
        }
      }
    }

    if (!foundEmail) {
      res.status(404).json({
        ok: false,
        code: 'not_found',
        message: 'Invalid ID or password.',
      });
      return;
    }

    res.status(200).json({ ok: true, email: foundEmail });
  } catch (err: any) {
    console.error('[resolveLogin] Error:', err?.message || err);
    res.status(404).json({
      ok: false,
      code: 'not_found',
      message: 'Invalid ID or password.',
    });
  }
}

class FinalizeError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * POST /api/auth/finalize-registration (requires Bearer Firebase ID token of the new user)
 * Body: { formData: object, termsVersion?: string, email?: string }
 * Idempotent: returns { ok: true, alreadyExists: true } if users/{uid} already exists.
 * Returns: { ok: true, resellerId } on success, or { ok: false, code: 'shop_name_taken', message: 'This shop name is already taken.' }
 */
export async function handleFinalizeRegistration(req: Request, res: Response): Promise<void> {
  let caller: { uid: string; email: string; decoded: Record<string, any> };
  try {
    caller = await requireUser(req);
  } catch (authErr: any) {
    sendAuthError(res, authErr, 'Please sign in again.');
    return;
  }

  const uid = caller.uid;
  const tokenEmail = normalizeEmail(caller.email);
  if (!tokenEmail || !EMAIL_REGEX.test(tokenEmail)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'A valid account email is required to finalize registration.',
    });
    return;
  }

  const rawBody = req.body && typeof req.body === 'object' ? req.body : {};
  const formData = rawBody.formData && typeof rawBody.formData === 'object' ? rawBody.formData : null;

  // Reject attempts to finalize under a different email than the signed-in token
  const requestedEmail = normalizeEmail(rawBody.email || formData?.email || '');
  if (requestedEmail && requestedEmail !== tokenEmail) {
    res.status(403).json({
      ok: false,
      code: 'forbidden',
      message: 'Email does not match your signed-in account.',
    });
    return;
  }

  const db = getAdminDb();
  const userRef = db.collection('users').doc(uid);

  // Fast idempotency check before field validation so repeated retries return cleanly
  try {
    const existingSnap = await userRef.get();
    if (existingSnap.exists) {
      res.status(200).json({ ok: true, alreadyExists: true });
      return;
    }
  } catch (readErr: any) {
    console.error('[finalizeRegistration] User existence check failed:', readErr?.message || readErr);
    res.status(500).json({
      ok: false,
      code: 'server',
      message: 'Could not finalize registration. Please try again.',
    });
    return;
  }

  if (!formData) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Registration form data is required.',
    });
    return;
  }

  const fullName = sanitizeString(formData.fullName, 100);
  if (fullName.length < 2) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Full name must be at least 2 characters long.',
    });
    return;
  }

  const rawShopName = sanitizeString(formData.shopName, 120);
  const shopNameKey = normalizeShopName(rawShopName);
  if (!shopNameKey || shopNameKey.length < 2) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Shop name must be at least 2 characters long.',
    });
    return;
  }

  const mobile = normalizeBdMobileForValidation(formData.mobile);
  if (!BD_MOBILE_REGEX.test(mobile)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Please provide a valid Bangladeshi mobile number.',
    });
    return;
  }

  const rawWhatsapp = normalizeBdMobileForValidation(formData.whatsappNumber || formData.whatsapp || mobile);
  const whatsappNumber = rawWhatsapp || mobile;

  const rawPayoutMethod = String(formData.payoutMethod || 'bkash').trim().toLowerCase();
  const payoutMethod = ALLOWED_PAYOUT_METHODS.has(rawPayoutMethod) ? rawPayoutMethod : 'bkash';

  const rawDocType = String(formData.documentType || 'nid').trim().toLowerCase();
  const documentType = ALLOWED_DOC_TYPES.has(rawDocType) ? rawDocType : 'nid';

  const nidFrontImageId = sanitizePrivateImageId(formData.nidFrontImageId);
  const nidBackImageId = sanitizePrivateImageId(formData.nidBackImageId);
  const birthCertificateImageId = sanitizePrivateImageId(formData.birthCertificateImageId);

  if (documentType === 'nid' && (!nidFrontImageId || !nidBackImageId)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'NID front and back photos are required.',
    });
    return;
  }

  if (documentType === 'birth_certificate' && !birthCertificateImageId) {
    res.status(400).json({
      ok: false,
      code: 'invalid_argument',
      message: 'Birth certificate photo is required.',
    });
    return;
  }

  const requiredImageChecks: Array<{ id: string; expectedKind: string }> =
    documentType === 'birth_certificate'
      ? [{ id: birthCertificateImageId, expectedKind: 'birth_certificate' }]
      : [
          { id: nidFrontImageId, expectedKind: 'nid_front' },
          { id: nidBackImageId, expectedKind: 'nid_back' },
        ];

  try {
    const snaps = await Promise.all(
      requiredImageChecks.map((item) => db.collection('privateImages').doc(item.id).get())
    );
    for (let i = 0; i < snaps.length; i++) {
      const snap = snaps[i];
      if (!snap.exists) {
        res.status(400).json({
          ok: false,
          code: 'invalid_argument',
          message: 'Uploaded verification photo could not be found. Please upload again.',
        });
        return;
      }
      const imgData = snap.data() || {};
      if (imgData.ownerId !== uid) {
        res.status(403).json({
          ok: false,
          code: 'forbidden',
          message: 'Verification photo does not belong to your account.',
        });
        return;
      }
      if (imgData.kind && imgData.kind !== requiredImageChecks[i].expectedKind) {
        res.status(400).json({
          ok: false,
          code: 'invalid_argument',
          message: 'Verification photo type mismatch.',
        });
        return;
      }
    }
  } catch (imgErr: any) {
    console.error('[finalizeRegistration] privateImages verify failed:', imgErr?.message || imgErr);
    res.status(500).json({
      ok: false,
      code: 'server',
      message: 'Could not verify uploaded documents. Please try again.',
    });
    return;
  }

  const accountNumber = sanitizeString(formData.accountNumber, 64);
  const payoutMethods = Array.isArray(formData.payoutMethods)
    ? formData.payoutMethods.slice(0, 5)
    : [];
  const termsVersion = sanitizeString(rawBody.termsVersion, 20) || '1.0';

  const counterRef = db.collection('counters').doc('resellerId');
  const shopNameReservationRef = db.collection('shopNames').doc(shopNameKey);
  const emailOtpRef = db.collection('emailOtps').doc(tokenEmail);
  const verifiedEmailRef = db.collection('verifiedEmails').doc(tokenEmail);

  try {
    const txResult = await db.runTransaction(async (t) => {
      // All reads must precede writes in a Firestore transaction
      const [
        existingUserSnap,
        verifiedEmailSnap,
        emailOtpSnap,
        shopNameSnap,
        counterDoc,
      ] = await Promise.all([
        t.get(userRef),
        t.get(verifiedEmailRef),
        t.get(emailOtpRef),
        t.get(shopNameReservationRef),
        t.get(counterRef),
      ]);

      if (existingUserSnap.exists) {
        return { kind: 'already_exists' as const };
      }

      const vData = verifiedEmailSnap.exists ? verifiedEmailSnap.data() : null;
      if (!vData || !vData.verified) {
        throw new FinalizeError(
          412,
          'email_not_verified',
          'Email verification is required before finalizing registration.'
        );
      }

      const verifiedUntil = parseTimestampMs(vData.verifiedUntil);
      if (verifiedUntil && Date.now() > verifiedUntil) {
        throw new FinalizeError(
          412,
          'verification_expired',
          'Email verification has expired. Please verify your email again.'
        );
      }

      if (shopNameSnap.exists) {
        const existingReservation = shopNameSnap.data() || {};
        if (existingReservation.uid && existingReservation.uid !== uid) {
          throw new FinalizeError(
            409,
            'shop_name_taken',
            'This shop name is already taken.'
          );
        }
      }

      const currentCount = counterDoc.exists ? Number(counterDoc.data()?.lastCount || 0) : 0;
      const nextCount = currentCount + 1;
      const assignedResellerId = `RSB-${String(nextCount).padStart(6, '0')}`;

      if (verifiedEmailSnap.exists) t.delete(verifiedEmailRef);
      if (emailOtpSnap.exists) t.delete(emailOtpRef);

      t.set(
        counterRef,
        {
          lastCount: nextCount,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      t.set(shopNameReservationRef, {
        uid,
        shopName: rawShopName,
        shopNameKey,
        createdAt: FieldValue.serverTimestamp(),
      });

      const shopLogoUrl = sanitizeAssetUrl(formData.shopLogoUrl);

      const userPayload = {
        uid,
        resellerId: assignedResellerId,
        resellerCode: assignedResellerId,
        role: 'reseller',
        status: 'pending',
        rejectReason: null,
        emailVerified: true,
        termsVersion,
        termsAcceptedAt: FieldValue.serverTimestamp(),
        privacyAcceptedAt: FieldValue.serverTimestamp(),
        createdAt: FieldValue.serverTimestamp(),

        fullName,
        shopName: rawShopName,
        shopNameKey,
        mobile,
        whatsappNumber,
        whatsapp: whatsappNumber,
        email: tokenEmail,
        dob: sanitizeString(formData.dob, 32),
        gender: sanitizeString(formData.gender, 20) || 'male',

        division: sanitizeString(formData.division || formData.customDivision, 80),
        divisionId: sanitizeString(formData.divisionId, 40),
        district: sanitizeString(formData.district || formData.customDistrict, 80),
        districtId: sanitizeString(formData.districtId, 40),
        upazila: sanitizeString(formData.upazila || formData.customUpazila, 80),
        upazilaId: sanitizeString(formData.upazilaId, 40),
        union: sanitizeString(formData.union || formData.customUnion, 80),
        unionId: sanitizeString(formData.unionId, 40),
        ward: sanitizeString(formData.ward, 40),
        postalCode: sanitizeString(formData.postalCode, 20),
        address: sanitizeString(formData.address, 400),

        payoutMethod,
        payoutMethods,
        accountHolderName: sanitizeString(formData.accountHolderName || fullName, 120),
        accountNumber,
        bkashNumber: payoutMethod === 'bkash' ? accountNumber : '',
        nagadNumber: payoutMethod === 'nagad' ? accountNumber : '',
        rocketNumber: payoutMethod === 'rocket' ? accountNumber : '',
        upayNumber: payoutMethod === 'upay' ? accountNumber : '',
        bankName: sanitizeString(formData.bankName || formData.customBankName, 120),
        branchName: sanitizeString(formData.branchName, 120),
        routingNumber: sanitizeString(formData.routingNumber, 40),

        facebookPage: sanitizeString(formData.facebookPage, 300),
        tiktokUrl: sanitizeString(formData.tiktokUrl, 300),
        instagramUrl: sanitizeString(formData.instagramUrl, 300),
        youtubeUrl: sanitizeString(formData.youtubeUrl, 300),

        shopLogoUrl,
        documentType,
        nidNumber: sanitizeString(formData.nidNumber, 40),
        birthCertificateNumber: sanitizeString(formData.birthCertificateNumber, 40),
        nidFrontImageId: documentType === 'nid' ? nidFrontImageId : '',
        nidBackImageId: documentType === 'nid' ? nidBackImageId : '',
        birthCertificateImageId: documentType === 'birth_certificate' ? birthCertificateImageId : '',
        nidFrontUrl: '',
        nidBackUrl: '',
        birthCertificateUrl: '',
        documentsSubmitted: true,

        profilePhotoUrl: shopLogoUrl,
        shopPhotoUrl: shopLogoUrl,
        nidUrl: '',
      };

      t.set(userRef, userPayload);

      return { kind: 'created' as const, resellerId: assignedResellerId };
    });

    if (txResult.kind === 'already_exists') {
      res.status(200).json({ ok: true, alreadyExists: true });
      return;
    }

    res.status(200).json({
      ok: true,
      resellerId: txResult.resellerId,
    });
  } catch (err: any) {
    if (err instanceof FinalizeError) {
      res.status(err.status).json({
        ok: false,
        code: err.code,
        message: err.message,
      });
      return;
    }
    console.error('[finalizeRegistration] Error:', err?.message || err);
    res.status(500).json({
      ok: false,
      code: 'server',
      message: 'Failed to finalize registration. Please try again.',
    });
  }
}

const CHECK_MOBILE_RATE_LIMIT_MAX = 10;
const CHECK_MOBILE_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

/**
 * POST /api/auth/check-mobile (requires Bearer Firebase ID token, rate-limited 10/15min per user)
 * Body: { mobile: string }
 * Returns only: { ok: true, available: boolean }
 */
export async function handleCheckMobile(req: Request, res: Response): Promise<void> {
  let caller: { uid: string; email: string; decoded: Record<string, any> };
  try {
    caller = await requireUser(req);
  } catch (authErr: any) {
    sendAuthError(res, authErr, 'Please sign in again.');
    return;
  }

  try {
    const limit = await rateLimit(
      `check_mobile:${sha256Short(caller.uid)}`,
      CHECK_MOBILE_RATE_LIMIT_MAX,
      CHECK_MOBILE_RATE_LIMIT_WINDOW_MS,
      'apiRateLimits'
    );
    if (!limit.allowed) {
      res.status(429).json({
        ok: false,
        code: 'rate_limited',
        message: 'Too many attempts. Try again later.',
        retryAfterSeconds: limit.retryAfterSeconds,
      });
      return;
    }

    const rawMobile = typeof req.body?.mobile === 'string' ? req.body.mobile.trim() : '';
    const normalized = normalizeBdMobileForValidation(rawMobile);
    if (!BD_MOBILE_REGEX.test(normalized)) {
      res.status(400).json({
        ok: false,
        code: 'invalid_argument',
        message: 'Enter a valid 11-digit BD mobile number (01[3-9]XXXXXXXX).',
      });
      return;
    }

    const db = getAdminDb();
    const usersCol = db.collection('users');
    const candidates = buildMobileCandidates(normalized);

    let takenByOther = false;
    for (const candidate of candidates) {
      const snap = await usersCol.where('mobile', '==', candidate).limit(2).get();
      if (snap.docs.some((docSnap) => docSnap.id !== caller.uid)) {
        takenByOther = true;
        break;
      }
    }

    res.status(200).json({ ok: true, available: !takenByOther });
  } catch (err: any) {
    console.error('[checkMobile] Error:', err?.message || err);
    res.status(500).json({
      ok: false,
      code: 'server',
      message: 'Unable to verify number availability. Please try again.',
    });
  }
}

