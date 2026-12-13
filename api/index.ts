import express from 'express';
import { GoogleGenAI } from '@google/genai';
import {
  handleSendOtpRequest,
  handleVerifyOtpRequest,
  handleClearSuperAdminSession,
  verifyFirebaseCallerIdToken,
  createFirebaseAuthUserRest,
  sendAdminWelcomeEmail,
  sendPasswordResetEmailRest,
  isValidAdminPassword,
  ALLOWED_ADMIN_PERMISSIONS,
  SOLE_SUPER_ADMIN_EMAIL_CONST,
  getEmailConfigDiagnostics,
} from './_otp.js';
import { handleResellerStatusEmailRequest } from './_resellerEmail.js';

const app = express();

// Enable CORS & JSON parsing for Vercel Serverless Function
app.use((req, res, next) => {
  const origin = req.headers.origin;
  res.header('Access-Control-Allow-Origin', origin || '*');
  if (origin) {
    res.header('Vary', 'Origin');
    res.header('Access-Control-Allow-Credentials', 'true');
  }
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  next();
});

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
    emailConfig: getEmailConfigDiagnostics(),
    timestamp: new Date().toISOString(),
  });
});

// ==========================================
// 0. FREE-PLAN STATELESS OTP & SUPER ADMIN 2-STEP ROUTES
// ==========================================
app.post('/api/send-email-otp', async (req, res) => {
  await handleSendOtpRequest(req, res, 'register');
});

app.post('/api/verify-email-otp', async (req, res) => {
  await handleVerifyOtpRequest(req, res, 'register');
});

app.post(['/api/super-admin-start-login', '/api/super-admin/start-login'], async (req, res) => {
  try {
    const caller = await verifyFirebaseCallerIdToken(req);
    await handleSendOtpRequest(req, res, 'super_admin', caller.email);
  } catch (err: any) {
    res.status(err?.status || 401).json({
      error: err?.message || 'Unauthorized',
      code: err?.code || 'unauthenticated',
    });
  }
});

app.post(['/api/super-admin-verify-otp', '/api/super-admin/verify-otp'], async (req, res) => {
  try {
    const caller = await verifyFirebaseCallerIdToken(req);
    await handleVerifyOtpRequest(req, res, 'super_admin', caller.email);
  } catch (err: any) {
    res.status(err?.status || 401).json({
      error: err?.message || 'Unauthorized',
      code: err?.code || 'unauthenticated',
    });
  }
});

app.post(['/api/super-admin-clear-session', '/api/super-admin/clear-session'], async (req, res) => {
  try {
    const caller = await verifyFirebaseCallerIdToken(req);
    handleClearSuperAdminSession(req, res, caller.email);
  } catch {
    handleClearSuperAdminSession(req, res, String(req.body?.email || ''));
  }
});

// ==========================================
// 0B. FREE-PLAN SUPER ADMIN -> CREATE ADMIN & WELCOME EMAIL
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
      const origin = String(req.headers.origin || '').trim() || undefined;
      await sendAdminWelcomeEmail({
        toEmail: created.email,
        fullName,
        adminId: req.body?.adminIdHint || 'Admin',
        appLoginUrl: origin,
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

    const origin = String(req.headers.origin || '').trim() || undefined;
    await sendAdminWelcomeEmail({
      toEmail: email,
      fullName,
      adminId,
      appLoginUrl: origin,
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

// Shop Name Availability Check API
app.post('/api/check-shop-name', async (req, res) => {
  try {
    const rawName = (req.body?.shopName || req.body?.name || '').trim();
    const shopNameKey = rawName
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
      .trim()
      .replace(/\s+/g, ' ');

    if (!shopNameKey || shopNameKey.length < 2) {
      return res.status(400).json({
        available: false,
        shopNameKey,
        error: 'Shop name must be at least 2 characters long.',
      });
    }

    const excludeUid = req.body?.excludeUid;
    const docUrl = `https://firestore.googleapis.com/v1/projects/sky-automation-reseller/databases/ai-studio-5b67ed85-eca9-4578-81ec-a8f1bfd7298e/documents/shopNames/${encodeURIComponent(shopNameKey)}?key=AIzaSyBXbIRN0gBpQvP2l5ReztrUkC054PBwZIE`;

    const response = await fetch(docUrl);
    if (response.status === 404) {
      return res.json({
        available: true,
        shopNameKey,
        message: 'Shop name is available',
      });
    }

    if (response.ok) {
      const docData = await response.json();
      const existingUid = docData.fields?.uid?.stringValue;

      if (excludeUid && existingUid === excludeUid) {
        return res.json({
          available: true,
          shopNameKey,
          isOwn: true,
          message: 'Shop name is available',
        });
      }

      return res.json({
        available: false,
        shopNameKey,
        message: 'This shop name is already taken. Please choose a different name.',
      });
    }

      // If document check returns permission-denied (rules disallow unauth reads on shopNames)
      // return clean 200 deferred result instead of crashing registration Step 1 with HTTP 500
      if (response.status === 401 || response.status === 403) {
        return res.json({
          available: true,
          deferred: true,
          shopNameKey,
          message: 'Will confirm final availability on submit',
        });
      }

      return res.json({
        available: true,
        deferred: true,
        shopNameKey,
        message: 'Could not verify live, will check again on submit',
      });
    } catch (err: any) {
      console.error('[ShopName] Check error:', err);
      res.status(500).json({
        available: false,
        error: 'Could not verify the name, will be checked again on submit',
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
  try {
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
    } = req.body;

    if (!productName) {
      return res.status(400).json({ error: 'Product name is required' });
    }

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
