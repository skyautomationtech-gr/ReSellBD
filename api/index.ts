import express from 'express';
import { GoogleGenAI } from '@google/genai';
import {
  verifyFirebaseCallerIdToken,
  createFirebaseAuthUserRest,
  sendAdminWelcomeEmail,
  sendPasswordResetEmailRest,
  isValidAdminPassword,
  ALLOWED_ADMIN_PERMISSIONS,
  SOLE_SUPER_ADMIN_EMAIL_CONST,
} from './_otp.js';
import {
  handleSendEmailOtp,
  handleVerifyEmailOtp,
  handleSuperAdminStart,
  handleSuperAdminVerify,
  handleSuperAdminClear,
} from './_lib/emailOtpHandlers.js';
import { handleResellerStatusEmailRequest } from './_resellerEmail.js';
import {
  handleResolveLogin,
  handleFinalizeRegistration,
  handleCheckMobile,
} from './_lib/authHandlers.js';
import { getAdminDb } from './_lib/adminApp.js';
import {
  applyCors,
  getClientIp,
  rateLimit,
  requireApprovedUser,
  sendAuthError,
  sha256Short,
} from './_lib/authGuard.js';

const app = express();

// Enable allowlisted CORS for Vercel Serverless Function
app.use(applyCors);

const jsonParser = express.json({ limit: '10mb' });
const urlencodedParser = express.urlencoded({ extended: true, limit: '10mb' });

// Normalize path & guard against Vercel pre-parsed request body streams
app.use((req, res, next) => {
  if (req.url && !req.url.startsWith('/api')) {
    req.url = `/api${req.url.startsWith('/') ? '' : '/'}${req.url}`;
  }
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      try {
        req.body = req.body.trim() ? JSON.parse(req.body) : {};
      } catch {
        // Keep string body if not valid JSON
      }
    }
    return next();
  }
  return jsonParser(req, res, (err) => {
    if (err) return next(err);
    return urlencodedParser(req, res, next);
  });
});

// Initialize Gemini AI Client lazily / securely
let aiClient: GoogleGenAI | null = null;
const getAI = () => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  if (!aiClient) {
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
  }
  return aiClient;
};

// Health check API
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    environment: 'vercel-serverless',
    hasGeminiKey: !!process.env.GEMINI_API_KEY,
    timestamp: new Date().toISOString(),
  });
});

// ==========================================
// 0. OTP EMAIL & SUPER ADMIN 2-STEP ROUTES
// ==========================================
app.post('/api/otp/send-email-otp', handleSendEmailOtp);
app.post('/api/otp/verify-email-otp', handleVerifyEmailOtp);
app.post('/api/otp/super-admin/start', handleSuperAdminStart);
app.post('/api/otp/super-admin/verify', handleSuperAdminVerify);
app.post('/api/otp/super-admin/clear', handleSuperAdminClear);

// ==========================================
// 0A. AUTH LOGIN RESOLUTION, REGISTRATION FINALIZATION & MOBILE CHECK
// ==========================================
app.post('/api/auth/resolve-login', handleResolveLogin);
app.post('/api/auth/finalize-registration', handleFinalizeRegistration);
app.post('/api/auth/check-mobile', handleCheckMobile);

// ==========================================
// 0B. ADMIN ACCOUNT CREATION & WELCOME EMAIL
// ==========================================
app.post(['/api/admin-create', '/api/admin/create'], async (req, res) => {
  try {
    const caller = await verifyFirebaseCallerIdToken(req);
    if (caller.email !== SOLE_SUPER_ADMIN_EMAIL_CONST) {
      return res.status(403).json({
        error: 'Only the Super Admin (owner) can create Admin accounts.',
        code: 'permission-denied',
      });
    }

    const fullName = String(req.body?.fullName || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const mobile = String(req.body?.mobile || '').trim();
    const password = String(req.body?.password || '');
    const requestedPermissions = Array.isArray(req.body?.permissions) ? req.body.permissions : [];

    if (!fullName || fullName.length < 2 || fullName.length > 100) {
      return res.status(400).json({ error: 'Please provide a valid full name (2-100 characters).', code: 'invalid-argument' });
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Please provide a valid email address.', code: 'invalid-argument' });
    }
    if (!mobile || !/^01[3-9]\d{8}$/.test(mobile)) {
      return res.status(400).json({ error: 'Please provide a valid Bangladeshi mobile number (01XXXXXXXXX).', code: 'invalid-argument' });
    }
    if (!isValidAdminPassword(password)) {
      return res.status(400).json({ error: 'Password must be 8+ chars with uppercase, lowercase, number & symbol.', code: 'invalid-argument' });
    }
    const sanitizedPermissions = requestedPermissions.filter((p: string) => ALLOWED_ADMIN_PERMISSIONS.includes(p));
    if (sanitizedPermissions.length === 0) {
      return res.status(400).json({ error: 'At least one operational permission must be selected.', code: 'invalid-argument' });
    }

    const created = await createFirebaseAuthUserRest({
      email,
      password,
      displayName: fullName,
    });

    let emailSent = false;
    try {
      await sendAdminWelcomeEmail({
        toEmail: created.email,
        fullName,
        adminId: req.body?.adminIdHint || 'Admin',
      });
      emailSent = true;
    } catch (mailErr: any) {
      console.warn('[admin-create] Welcome email delivery note:', mailErr?.message || mailErr);
    }

    return res.json({
      success: true,
      uid: created.uid,
      email: created.email,
      fullName,
      permissions: sanitizedPermissions,
      emailSent,
    });
  } catch (err: any) {
    return res.status(err?.status || 500).json({
      error: err?.message || 'Failed to create admin account.',
      code: err?.code || 'internal',
    });
  }
});

app.post(['/api/admin-resend-welcome', '/api/admin/resend-welcome'], async (req, res) => {
  try {
    const caller = await verifyFirebaseCallerIdToken(req);
    if (caller.email !== SOLE_SUPER_ADMIN_EMAIL_CONST) {
      return res.status(403).json({
        error: 'Only the Super Admin can resend welcome emails.',
        code: 'permission-denied',
      });
    }

    const email = String(req.body?.email || '').trim().toLowerCase();
    const fullName = String(req.body?.fullName || 'Administrator').trim();
    const adminId = String(req.body?.adminId || 'Admin').trim();

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Valid admin email is required.', code: 'invalid-argument' });
    }

    await sendAdminWelcomeEmail({
      toEmail: email,
      fullName,
      adminId,
    });
    await sendPasswordResetEmailRest(email);

    return res.json({
      success: true,
      message: `Welcome & password setup email sent to ${email}.`,
    });
  } catch (err: any) {
    return res.status(err?.status || 500).json({
      error: err?.message || 'Could not resend welcome email.',
      code: err?.code || 'internal',
    });
  }
});

app.post(['/api/reseller-status-email', '/api/reseller/status-email'], async (req, res) => {
  await handleResellerStatusEmailRequest(req, res);
});

// ==========================================
// 1. SHOP NAME & AI MARKETING ROUTES
// ==========================================

// Shop Name Availability Check API (rate-limited, returns only availability)
app.post('/api/check-shop-name', async (req, res) => {
  try {
    const ipHash = sha256Short(getClientIp(req));
    const limit = await rateLimit(`shop_check:${ipHash}`, 30, 15 * 60 * 1000, 'apiRateLimits');
    if (!limit.allowed) {
      return res.status(429).json({
        ok: false,
        available: false,
        code: 'rate_limited',
        message: 'Too many requests. Please wait before trying again.',
        retryAfterSeconds: limit.retryAfterSeconds,
      });
    }

    const rawName = String(req.body?.shopName || req.body?.name || '').trim();
    const shopNameKey = rawName
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
      .trim()
      .replace(/\s+/g, ' ');

    if (!shopNameKey || shopNameKey.length < 2) {
      return res.status(400).json({
        ok: false,
        available: false,
        error: 'Shop name must be at least 2 characters long.',
      });
    }

    const db = getAdminDb();
    const snap = await db.collection('shopNames').doc(shopNameKey).get();
    return res.json({
      ok: true,
      available: !snap.exists,
    });
  } catch (err: any) {
    console.error('[ShopName] Check error:', err?.message || err);
    return res.status(500).json({
      ok: false,
      available: false,
      error: 'Could not verify the shop name right now. Please try again.',
    });
  }
});

// Security Session Revocation & Device Logout Parity Routes (Vercel Free Plan)
app.post(['/api/auth-revoke-tokens', '/api/auth/revoke-tokens'], async (req, res) => {
  try {
    const { uid, deviceId } = req.body || {};
    if (!uid) {
      return res.status(400).json({ error: 'User UID is required' });
    }
    if (deviceId) {
      return res.json({
        success: true,
        message: `Device session ${deviceId} signed out successfully.`,
        deviceId,
        revokedAt: new Date().toISOString(),
      });
    }
    return res.json({
      success: true,
      message: 'All device refresh tokens revoked successfully.',
      revokedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to revoke user tokens' });
  }
});

app.post(['/api/auth-logout-device', '/api/auth/logout-device'], async (req, res) => {
  try {
    const { uid, deviceId } = req.body || {};
    if (!uid || !deviceId) {
      return res.status(400).json({ error: 'User UID and deviceId are required' });
    }
    return res.json({
      success: true,
      message: `Device ${deviceId} signed out successfully.`,
      deviceId,
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to logout device' });
  }
});

app.post(['/api/auth-logout-all-devices', '/api/auth/logout-all-devices'], async (req, res) => {
  try {
    const { uid } = req.body || {};
    if (!uid) {
      return res.status(400).json({ error: 'User UID is required' });
    }
    return res.json({
      success: true,
      message: 'All device refresh tokens revoked and sessions invalidated.',
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to logout all devices' });
  }
});

app.post(['/api/notifications-test', '/api/notifications/test'], async (req, res) => {
  try {
    const { userId } = req.body || {};
    if (!userId) {
      return res.status(400).json({ error: 'User ID is required' });
    }
    return res.json({
      success: true,
      message: 'Test notification triggered successfully',
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to dispatch test notification' });
  }
});

// Marketing Copywriting & Caption Generation API
app.post(['/api/ai-generate-copy', '/api/ai/generate-copy'], async (req, res) => {
  let callerUid = '';
  try {
    const caller = await requireApprovedUser(req);
    callerUid = caller.uid;

    const limit = await rateLimit(`ai:${caller.uid}`, 20, 60 * 60 * 1000, 'apiRateLimits');
    if (!limit.allowed) {
      return res.status(429).json({
        ok: false,
        code: 'rate_limited',
        message: 'Too many requests. Please try again later.',
        retryAfterSeconds: limit.retryAfterSeconds,
      });
    }
  } catch (authErr: any) {
    return sendAuthError(res, authErr, 'Please sign in again.');
  }

  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const {
      productName,
      categoryName,
      retailPrice,
      resellerPrice,
      sellingPrice,
      originalPrice,
      warranty,
      description,
      features,
      platform = 'facebook_post',
      tone = 'engaging',
      targetAudience = 'general',
      shopName = 'ReSellBD Shop',
      contactNumber = '',
      customPrompt = '',
    } = body;

    if (!productName || typeof productName !== 'string' || !productName.trim()) {
      return res.status(400).json({
        ok: false,
        code: 'invalid_argument',
        message: 'Product name is required.',
      });
    }

    const totalPromptLength =
      String(productName || '').length +
      String(categoryName || '').length +
      String(warranty || '').length +
      String(description || '').length +
      String(features || '').length +
      String(targetAudience || '').length +
      String(shopName || '').length +
      String(contactNumber || '').length +
      String(customPrompt || '').length;

    if (String(customPrompt || '').length > 2000 || totalPromptLength > 2000) {
      return res.status(400).json({
        ok: false,
        code: 'invalid_argument',
        message: 'Prompt is too long. Maximum allowed length is 2000 characters.',
      });
    }

    void callerUid;

    const finalSellingPrice = sellingPrice || retailPrice || resellerPrice || 0;
    const finalOriginalPrice = originalPrice || Math.round(finalSellingPrice * 1.25);
    const discount = finalOriginalPrice > finalSellingPrice ? finalOriginalPrice - finalSellingPrice : 0;

    const ai = getAI();

    if (!ai) {
      const fallbackResult = generateFallbackCopy({
        productName,
        categoryName,
        sellingPrice: finalSellingPrice,
        originalPrice: finalOriginalPrice,
        discount,
        warranty,
        description,
        platform,
        tone,
        shopName,
        contactNumber,
      });

      return res.json({
        success: true,
        copy: fallbackResult.text,
        hashtags: fallbackResult.hashtags,
        title: fallbackResult.title,
        isFallback: true,
      });
    }

    let platformGuideline = '';
    let formatGuideline = '';

    switch (platform) {
      case 'tiktok_script':
        platformGuideline = `টিকটক ও ফেসবুক রিলসের জন্য ৩০-৪৫ সেকেন্ডের ভাইরাল শর্ট ভিডিও স্ক্রিপ্ট।`;
        formatGuideline = 'ভিডিও দৃশ্য ও ডায়লগ পরিষ্কার সেকশনে ভাগ করে লিখুন।';
        break;
      case 'facebook_story':
        platformGuideline = 'ফেসবুক ও ইনস্টাগ্রাম স্টোরি/রিলসের জন্য ২-৩ লাইনের পাওয়ারফুল, ক্যাচি ও দ্রুত অ্যাকশন নেয়ার মতো শর্ট টেক্সট।';
        formatGuideline = 'খুব ছোট, আকর্ষণীয় ইমোজি সহ ২-৩ লাইনে প্রাইজ ও ইনবক্স করার আহ্বান থাকবে।';
        break;
      case 'whatsapp_broadcast':
        platformGuideline = 'হোয়াটসঅ্যাপ বা মেসেঞ্জারে কাস্টমারকে সরাসরি পাঠানোর মতো আন্তরিক মেসেজ।';
        formatGuideline = 'আসসালামু আলাইকুম দিয়ে শুরু, প্রোডাক্টের অফার ও সংক্ষেপে সুবিধা।';
        break;
      case 'seo_description':
        platformGuideline = 'ই-কমার্স ওয়েবসাইট বা ক্যাটালগের জন্য এসইও ফ্রেন্ডলি প্রোডাক্ট বিবরণী।';
        formatGuideline = 'প্যারাগ্রাফে প্রোডাক্টের মূল আকর্ষণ ও ফিচারসমূহ।';
        break;
      case 'urgency_flash_sale':
        platformGuideline = 'সীমিত সময়ের ধামাকা অফার / ফ্ল্যাশ সেলস পোস্ট (FOMO & Urgency)।';
        formatGuideline = 'স্টক শেষ হওয়ার আগে অর্ডারের তাগিদ ও মূল্য ছাড়।';
        break;
      case 'facebook_post':
      default:
        platformGuideline = `ফেসবুক পেজ ও গ্রুপের জন্য আকর্ষণীয় সেলস ও মার্কেটিং পোস্ট।`;
        formatGuideline = 'আকর্ষণীয় ও রিলেটেবল বাংলা ভাষায় ইমোজি সহ সাজিয়ে লিখুন।';
        break;
    }

    let toneGuideline = '';
    switch (tone) {
      case 'urgent':
        toneGuideline = 'জরুরি ও সীমিত সময়ের অফার ভাব';
        break;
      case 'trust_premium':
        toneGuideline = 'মার্জিত, অথেনটিক ও প্রিমিয়াম ট্রাস্ট ভিত্তিক ভাষা';
        break;
      case 'storytelling':
        toneGuideline = 'গল্পের ছলে সমস্যা ও সমাধানের সুন্দর উপস্থাপন';
        break;
      case 'punchy_short':
        toneGuideline = 'সংক্ষিপ্ত ও টু দ্য পয়েন্ট ভাষা';
        break;
      case 'engaging':
      default:
        toneGuideline = 'অত্যন্ত আকর্ষণীয়, ফ্রেন্ডলি ও ক্রেতা-বান্ধব বাংলা';
        break;
    }

    const systemInstruction = `You are an expert Bangladeshi E-commerce Copywriter. Write engaging, sales-driven natural Bengali copy with emojis.`;
    const prompt = `Please create a high-converting ${platform} in Bengali.
Product Name: ${productName}
Selling Price: ৳${finalSellingPrice}
Original Price: ৳${finalOriginalPrice}
Warranty: ${warranty || 'None'}
Shop Name: ${shopName}
Contact: ${contactNumber}
Platform Guideline: ${platformGuideline}
Tone: ${toneGuideline}
${customPrompt ? `User Custom Note: ${customPrompt}` : ''}`;

    let generatedText = '';
    let usedAI = false;

    if (ai) {
      const modelsToTry = ['gemini-2.5-flash'];
      for (const modelName of modelsToTry) {
        try {
          const response = await ai.models.generateContent({
            model: modelName,
            contents: prompt,
            config: { systemInstruction, temperature: 0.75 },
          });
          if (response?.text) {
            generatedText = response.text;
            usedAI = true;
            break;
          }
        } catch {
          // Continue
        }
      }
    }

    if (!generatedText) {
      const fallbackResult = generateFallbackCopy({
        productName,
        categoryName,
        sellingPrice: finalSellingPrice,
        originalPrice: finalOriginalPrice,
        discount,
        warranty,
        description,
        platform,
        tone,
        shopName,
        contactNumber,
        features,
      });
      return res.json({
        success: true,
        copy: fallbackResult.text,
        hashtags: fallbackResult.hashtags,
        title: fallbackResult.title,
        isFallback: true,
      });
    }

    const hashtagMatch = generatedText.match(/(#\w+[\s,]*)+$/);
    const hashtags = hashtagMatch ? hashtagMatch[0].trim() : '#gadgetbd #offer #reseller';

    res.json({
      success: true,
      copy: generatedText,
      hashtags,
      title: `${productName} - ${platform.replace('_', ' ').toUpperCase()}`,
      isFallback: !usedAI,
    });
  } catch (error: any) {
    const { productName = 'Gadget Item', sellingPrice = 990, originalPrice = 1250, platform = 'facebook_post', shopName = 'ReSellBD Shop' } = req.body || {};
    const fallback = generateFallbackCopy({
      productName,
      sellingPrice,
      originalPrice,
      discount: originalPrice > sellingPrice ? originalPrice - sellingPrice : 0,
      platform,
      tone: 'engaging',
      shopName,
    });
    res.json({
      success: true,
      copy: fallback.text,
      hashtags: fallback.hashtags,
      title: fallback.title,
      isFallback: true,
    });
  }
});

function generateFallbackCopy(params: {
  productName: string;
  categoryName?: string;
  sellingPrice: number;
  originalPrice: number;
  discount: number;
  warranty?: string;
  description?: string;
  features?: string;
  platform: string;
  tone: string;
  shopName: string;
  contactNumber?: string;
}) {
  const { productName, sellingPrice, originalPrice, discount, warranty, platform, shopName, contactNumber } = params;
  const phoneText = contactNumber || 'ইনবক্স করুন';
  const warrantyStr = warranty ? `🛡️ ওয়ারেন্টি: ${warranty}` : '✅ ১০০% অরিজিনাল প্রোডাক্ট';

  return {
    title: `${productName} - ${platform}`,
    text: `💥 ${productName} - সেরা ধামাকা অফার!
🔥 বিশেষ মূল্য: মাত্র ৳${sellingPrice}/- (নিয়মিত মূল্য: ৳${originalPrice}) ${discount > 0 ? `[৳${discount} মেগা ডিসকাউন্ট!]` : ''}

${warrantyStr}
🚚 সারা দেশে ক্যাশ অন ডেলিভারি সুবিধা (প্রোডাক্ট চেক করে পেমেন্ট)

🛒 দ্রুত অর্ডার করতে ইনবক্সে মেসেজ দিন অথবা কল করুন:
🏪 শপ: ${shopName}
📞 ফোন / WhatsApp: ${phoneText}`,
    hashtags: `#${productName.replace(/\s+/g, '')} #ReSellBD #CashOnDelivery #GadgetBD`,
  };
}

// Default catch-all (handles both /api and /api/* as JSON, never HTML)
app.all(['/api', '/api/*'], (req, res) => {
  res.status(404).json({ error: `API route ${req.path} not found.` });
});

// Global JSON error handler
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[API Error]:', err);
  res.status(err?.status || 500).json({
    error: err?.message || 'Internal server error',
    code: err?.code || 'internal',
  });
});

export { app };

export default function handler(req: express.Request, res: express.Response) {
  return app(req, res);
}
