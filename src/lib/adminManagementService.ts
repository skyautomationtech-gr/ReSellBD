import {
  addDoc,
  collection,
  doc,
  serverTimestamp,
  updateDoc,
} from 'firebase/firestore';
import { EmailAuthProvider, reauthenticateWithCredential, updatePassword } from 'firebase/auth';
import { auth, db } from './firebase';
import { getApiBaseUrl } from './emailOtpService';

export interface AdminPermissionDef {
  id: string;
  label: string;
  labelBn: string;
  category: 'resellers' | 'catalog' | 'financial' | 'engagement';
  description: string;
  defaultChecked: boolean;
}

export const ADMIN_PERMISSIONS_LIST: AdminPermissionDef[] = [
  // 1. Reseller & Partner Operations
  {
    id: 'approve_resellers',
    label: 'Approve & Reject Resellers',
    labelBn: 'রিসেলার আবেদন অনুমোদন ও বাতিল',
    category: 'resellers',
    description: 'Review pending reseller applications, verify NID and shop info, approve or request resubmission.',
    defaultChecked: true,
  },
  {
    id: 'handle_support',
    label: 'Handle Support Tickets',
    labelBn: 'সাপোর্ট টিকিট ও অভিযোগ পরিচালনা',
    category: 'resellers',
    description: 'Respond to reseller support inquiries, dispute tickets, and communication requests.',
    defaultChecked: true,
  },

  // 2. Catalog & Orders
  {
    id: 'manage_products',
    label: 'Manage Products, Categories & Brands',
    labelBn: 'পণ্য, ক্যাটাগরি ও ব্র্যান্ড পরিচালনা',
    category: 'catalog',
    description: 'Add and edit products, manage variants, upload photos, and organize catalog categories.',
    defaultChecked: true,
  },
  {
    id: 'manage_orders',
    label: 'Manage & Process Orders',
    labelBn: 'অর্ডার প্রসেসিং ও ডেলিভারি আপডেট',
    category: 'catalog',
    description: 'View customer orders, update tracking status, and coordinate courier dispatch.',
    defaultChecked: true,
  },

  // 3. Financials & Reports
  {
    id: 'manage_wallet',
    label: 'Approve Wallet Deposits & Withdrawals',
    labelBn: 'ওয়ালেট জমা ও উত্তোলন অনুমোদন',
    category: 'financial',
    description: 'Verify deposit transaction IDs, review payout requests, and mark payouts completed.',
    defaultChecked: true,
  },
  {
    id: 'manage_commission',
    label: 'Manage Commission Settings',
    labelBn: 'কমিশন সেটিংস ও রেট পরিচালনা',
    category: 'financial',
    description: 'Configure standard and category-wise reseller commissions.',
    defaultChecked: true,
  },
  {
    id: 'view_reports',
    label: 'View Analytics & Reports',
    labelBn: 'বিক্রয় ও আর্থিক রিপোর্ট দেখুন',
    category: 'financial',
    description: 'Access sales analytics, order performance trends, and reseller volume summaries.',
    defaultChecked: true,
  },

  // 4. Engagement & Notices
  {
    id: 'send_notifications',
    label: 'Send Notices & Push Notifications',
    labelBn: 'নোটিশ ও পুশ নোটিফিকেশন পাঠান',
    category: 'engagement',
    description: 'Dispatch urgent operational notices, general bulletins, and system alerts to resellers.',
    defaultChecked: true,
  },
  {
    id: 'manage_banners',
    label: 'Manage Promotional Banners',
    labelBn: 'ব্যানার ও অফার স্লাইডার পরিচালনা',
    category: 'engagement',
    description: 'Upload promotional banners, homepage sliders, and marketing graphics.',
    defaultChecked: true,
  },
];

export const FORBIDDEN_ADMIN_ACTIONS = [
  'Create, edit or delete Admin accounts (Super Admin exclusive)',
  'Modify company legal, tax, or banking credentials (Super Admin exclusive)',
  'Access, duplicate or modify Super Admin security settings (Super Admin exclusive)',
  'Delete core database audit logs or system backups (Super Admin exclusive)',
];

export interface CreateAdminPayload {
  fullName: string;
  email: string;
  mobile: string;
  password?: string;
  permissions: string[];
  profilePhotoUrl?: string;
  internalNote?: string;
}

export interface CreateAdminResponse {
  success: boolean;
  adminId: string;
  uid: string;
  email: string;
  fullName: string;
  message: string;
}

/**
 * Generates a cryptographically strong 14-character temporary password in the browser
 * (used only for client-side password strength helpers; admin creation passwords are
 * always generated on the server).
 */
export function generateSecurePassword(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnpqrstuvwxyz';
  const numbers = '23456789';
  const symbols = '!@#$%^&*()_+-=';
  const allChars = upper + lower + numbers + symbols;

  const getIndex = (max: number): number => {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    return arr[0] % max;
  };

  const pwd: string[] = [
    upper[getIndex(upper.length)],
    lower[getIndex(lower.length)],
    numbers[getIndex(numbers.length)],
    symbols[getIndex(symbols.length)],
  ];

  for (let i = 4; i < 14; i++) {
    pwd.push(allChars[getIndex(allChars.length)]);
  }

  for (let i = pwd.length - 1; i > 0; i--) {
    const j = getIndex(i + 1);
    const tmp = pwd[i];
    pwd[i] = pwd[j];
    pwd[j] = tmp;
  }

  return pwd.join('');
}

export interface PasswordStrengthResult {
  score: number; // 0 to 4
  label: string;
  color: string;
  hasUpper: boolean;
  hasLower: boolean;
  hasNumber: boolean;
  hasSymbol: boolean;
  hasMinLength: boolean;
  isValid: boolean;
}

export function evaluatePasswordStrength(password: string): PasswordStrengthResult {
  const hasMinLength = password.length >= 8;
  const hasUpper = /[A-Z]/.test(password);
  const hasLower = /[a-z]/.test(password);
  const hasNumber = /[0-9]/.test(password);
  const hasSymbol = /[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(password);

  let criteriaMet = 0;
  if (hasMinLength) criteriaMet++;
  if (hasUpper) criteriaMet++;
  if (hasLower) criteriaMet++;
  if (hasNumber) criteriaMet++;
  if (hasSymbol) criteriaMet++;

  const isValid = hasMinLength && hasUpper && hasLower && hasNumber && hasSymbol;

  if (criteriaMet <= 2) {
    return { score: 1, label: 'Weak (দুর্বল)', color: '#F43F5E', hasUpper, hasLower, hasNumber, hasSymbol, hasMinLength, isValid };
  }
  if (criteriaMet <= 4) {
    return { score: 2, label: 'Moderate (মাঝারি)', color: '#F59E0B', hasUpper, hasLower, hasNumber, hasSymbol, hasMinLength, isValid };
  }
  return { score: 4, label: 'Strong (শক্তিশালী)', color: '#3DD055', hasUpper, hasLower, hasNumber, hasSymbol, hasMinLength, isValid };
}

async function postAdminRoute<T = any>(
  endpoint: string,
  payload: Record<string, any>
): Promise<T> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Please sign in as Super Admin to continue.');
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
 * Creates a new admin account via POST /api/admin/create.
 * Temporary password is always generated on the server and emailed — never stored or returned.
 */
export async function createAdminCall(payload: CreateAdminPayload): Promise<CreateAdminResponse> {
  const cleanEmail = String(payload.email || '').trim().toLowerCase();
  const cleanName = String(payload.fullName || '').trim();
  const cleanMobile = String(payload.mobile || '').trim();

  const data = await postAdminRoute<{
    ok: true;
    uid: string;
    adminId: string;
    email: string;
    fullName: string;
    message: string;
  }>('/api/admin/create', {
    name: cleanName,
    fullName: cleanName,
    email: cleanEmail,
    mobile: cleanMobile,
    permissions: payload.permissions,
    ...(payload.profilePhotoUrl ? { profilePhotoUrl: payload.profilePhotoUrl.trim() } : {}),
    ...(payload.internalNote ? { internalNote: payload.internalNote.trim() } : {}),
  });

  return {
    success: true,
    adminId: data.adminId,
    uid: data.uid,
    email: data.email,
    fullName: data.fullName,
    message: data.message,
  };
}

/**
 * Generates a new temporary password on the server and resends the welcome email
 * via POST /api/admin/resend-welcome.
 */
export async function resendAdminWelcomeEmailCall(
  adminUid: string
): Promise<{ success: boolean; message: string }> {
  const data = await postAdminRoute<{ ok: true; message: string }>('/api/admin/resend-welcome', {
    uid: adminUid,
  });

  return {
    success: true,
    message: data.message || 'Welcome email sent successfully.',
  };
}

/**
 * Super Admin reset of an admin account password via POST /api/admin/change-password.
 * Revokes that admin's active sessions and sets mustChangePassword = true by default.
 */
export async function superAdminChangeAdminPasswordCall(
  adminUid: string,
  newPassword: string,
  mustChangePassword = true
): Promise<{ success: boolean; message: string }> {
  const data = await postAdminRoute<{ ok: true; message: string }>('/api/admin/change-password', {
    uid: adminUid,
    newPassword,
    mustChangePassword,
  });

  return {
    success: true,
    message: data.message || 'Admin password updated successfully.',
  };
}

/**
 * Self-service forced password change for a newly created admin or reseller on first login
 * using Firebase Auth directly (since POST /api/admin/change-password is Super Admin-only).
 */
export async function changeAdminPasswordCall(
  newPassword: string,
  currentPassword?: string
): Promise<{ success: boolean; message: string }> {
  const currentUser = auth.currentUser;
  if (!currentUser || !currentUser.email) {
    throw new Error('Please sign in again to change your password.');
  }

  try {
    if (currentPassword && currentPassword.trim()) {
      const cred = EmailAuthProvider.credential(currentUser.email, currentPassword);
      await reauthenticateWithCredential(currentUser, cred);
    }
    await updatePassword(currentUser, newPassword);
  } catch (authErr: any) {
    const code = String(authErr?.code || '');
    if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
      throw new Error('Your current or temporary password is incorrect.');
    }
    if (code === 'auth/requires-recent-login') {
      throw new Error('Please enter your temporary password above and submit again.');
    }
    throw new Error(authErr?.message || 'Could not update your password. Please try again.');
  }

  await updateDoc(doc(db, 'users', currentUser.uid), {
    mustChangePassword: false,
    passwordChangedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  await addDoc(collection(db, 'auditLogs'), {
    action: 'admin_first_login_password_changed',
    actorId: currentUser.uid,
    actorUid: currentUser.uid,
    actorEmail: currentUser.email,
    targetUid: currentUser.uid,
    timestamp: serverTimestamp(),
  }).catch(() => {});

  return {
    success: true,
    message: 'Password updated successfully.',
  };
}

/**
 * Suspends or activates an admin account via POST /api/admin/toggle-status.
 * Disabling also disables the Firebase Auth user and revokes refresh tokens.
 */
export async function toggleAdminStatusCall(
  adminUid: string,
  status: 'approved' | 'suspended',
  reason?: string
): Promise<{ success: boolean; message: string }> {
  const active = status === 'approved';
  const data = await postAdminRoute<{ ok: true; message: string }>('/api/admin/toggle-status', {
    uid: adminUid,
    active,
    ...(reason ? { reason } : {}),
  });

  return {
    success: true,
    message: data.message || (active ? 'Admin account activated.' : 'Admin account suspended.'),
  };
}

/**
 * Updates permissions for an existing admin account via POST /api/admin/update-permissions.
 */
export async function updateAdminPermissionsCall(
  adminUid: string,
  permissions: string[]
): Promise<{ success: boolean; message: string }> {
  const data = await postAdminRoute<{ ok: true; message: string }>('/api/admin/update-permissions', {
    uid: adminUid,
    permissions,
  });

  return {
    success: true,
    message: data.message || 'Admin permissions updated successfully.',
  };
}
