import {
  NotificationPreferences,
  NotificationSoundId,
  UserNotificationPrefs,
  UserProfile,
} from '../types';

export type NotificationTypePrefKey =
  | 'newOrder'
  | 'orderStatus'
  | 'commission'
  | 'wallet'
  | 'withdrawal'
  | 'newProduct'
  | 'productAvailability'
  | 'importantNotice'
  | 'announcement'
  | 'appUpdate'
  | 'promotional';

export const NOTIFICATION_PREFS_CACHE_PREFIX = 'sky_notification_prefs_';
export const NOTIFICATION_PREFS_EVENT = 'sky_notification_prefs_updated';

export const BUNDLED_NOTIFICATION_SOUNDS: Array<{
  id: NotificationSoundId;
  name: string;
  subtitle: string;
}> = [
  { id: 'chime', name: 'Sky Chime', subtitle: 'Default balanced dual-tone alert' },
  { id: 'bell', name: 'Crystal Bell', subtitle: 'Bright harmonic bell ping' },
  { id: 'ping', name: 'Soft Ping', subtitle: 'Subtle single gentle tone' },
  { id: 'marimba', name: 'Warm Marimba', subtitle: 'Crisp rising wooden note' },
  { id: 'pulse', name: 'Triple Pulse', subtitle: 'Quick upbeat alert cadence' },
];

export const DEFAULT_NOTIFICATION_PREFS: UserNotificationPrefs = {
  masterEnabled: true,
  newOrder: true,
  orderStatus: true,
  commission: true,
  wallet: true,
  withdrawal: true,
  newProduct: true,
  productAvailability: true,
  importantNotice: true,
  announcement: true,
  appUpdate: true,
  promotional: false,
  push: true,
  email: true,
  sound: true,
  soundId: 'chime',
  vibration: true,
  preview: true,
  quietHoursEnabled: false,
  quietHoursStart: '22:00',
  quietHoursEnd: '07:00',
};

const VALID_SOUND_IDS = new Set<NotificationSoundId>([
  'chime',
  'bell',
  'ping',
  'marimba',
  'pulse',
]);

function normalizeBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function normalizeTimeStr(value: unknown, fallback: string): string {
  if (typeof value === 'string' && /^\d{2}:\d{2}$/.test(value.trim())) {
    return value.trim();
  }
  return fallback;
}

export function normalizeNotificationPrefs(
  raw?: Partial<UserNotificationPrefs> | null,
  legacy?: Partial<NotificationPreferences> | null
): UserNotificationPrefs {
  const src = raw || {};
  const leg = legacy || {};

  const soundId: NotificationSoundId =
    typeof src.soundId === 'string' && VALID_SOUND_IDS.has(src.soundId as NotificationSoundId)
      ? (src.soundId as NotificationSoundId)
      : 'chime';

  return {
    masterEnabled: normalizeBool(src.masterEnabled, DEFAULT_NOTIFICATION_PREFS.masterEnabled),
    newOrder: normalizeBool(
      src.newOrder,
      normalizeBool(leg.newOrder, normalizeBool(leg.orderUpdates, true))
    ),
    orderStatus: normalizeBool(
      src.orderStatus,
      normalizeBool(leg.orderUpdates, true)
    ),
    commission: normalizeBool(
      src.commission,
      normalizeBool(leg.commission, normalizeBool(leg.commissionCredited, true))
    ),
    wallet: normalizeBool(
      src.wallet,
      normalizeBool(leg.walletActivity, true)
    ),
    withdrawal: normalizeBool(
      src.withdrawal,
      normalizeBool(leg.payout, normalizeBool(leg.payoutUpdates, true))
    ),
    newProduct: normalizeBool(
      src.newProduct,
      normalizeBool(leg.newProducts, true)
    ),
    productAvailability: normalizeBool(src.productAvailability, true),
    importantNotice: normalizeBool(
      src.importantNotice,
      normalizeBool(leg.importantNotice, normalizeBool(leg.importantNotices, true))
    ),
    announcement: normalizeBool(
      src.announcement,
      normalizeBool(leg.importantNotices, true)
    ),
    appUpdate: normalizeBool(
      src.appUpdate,
      normalizeBool(leg.appUpdate, normalizeBool(leg.appUpdates, true))
    ),
    promotional: normalizeBool(
      src.promotional,
      normalizeBool(leg.promotional, normalizeBool(leg.promotions, false))
    ),
    push: normalizeBool(src.push, true),
    email: normalizeBool(src.email, true),
    sound: normalizeBool(src.sound, normalizeBool(leg.sound, true)),
    soundId,
    vibration: normalizeBool(src.vibration, normalizeBool(leg.vibration, true)),
    preview: normalizeBool(src.preview, true),
    quietHoursEnabled: normalizeBool(
      src.quietHoursEnabled,
      normalizeBool(leg.quietHoursEnabled, false)
    ),
    quietHoursStart: normalizeTimeStr(
      src.quietHoursStart ?? leg.quietHoursStart,
      DEFAULT_NOTIFICATION_PREFS.quietHoursStart
    ),
    quietHoursEnd: normalizeTimeStr(
      src.quietHoursEnd ?? leg.quietHoursEnd,
      DEFAULT_NOTIFICATION_PREFS.quietHoursEnd
    ),
  };
}

/**
 * Mirrors canonical UserNotificationPrefs back into legacy notificationPreferences shape
 * so any legacy reader stays synchronized without losing old keys.
 */
export function toLegacyNotificationPreferences(
  prefs: UserNotificationPrefs
): NotificationPreferences {
  return {
    orderUpdates: prefs.masterEnabled && (prefs.newOrder || prefs.orderStatus),
    walletActivity: prefs.masterEnabled && prefs.wallet,
    payoutUpdates: prefs.masterEnabled && prefs.withdrawal,
    commissionCredited: prefs.masterEnabled && prefs.commission,
    newProducts: prefs.masterEnabled && prefs.newProduct,
    importantNotices: prefs.masterEnabled && (prefs.importantNotice || prefs.announcement),
    appUpdates: prefs.masterEnabled && prefs.appUpdate,
    promotions: prefs.masterEnabled && prefs.promotional,
    securityAlerts: true,
    sound: prefs.sound,
    vibration: prefs.vibration,
    quietHoursEnabled: prefs.quietHoursEnabled,
    quietHoursStart: prefs.quietHoursStart,
    quietHoursEnd: prefs.quietHoursEnd,
    newOrder: prefs.masterEnabled && prefs.newOrder,
    payout: prefs.masterEnabled && prefs.withdrawal,
    commission: prefs.masterEnabled && prefs.commission,
    importantNotice: prefs.masterEnabled && prefs.importantNotice,
    appUpdate: prefs.masterEnabled && prefs.appUpdate,
    promotional: prefs.masterEnabled && prefs.promotional,
  };
}

export function readCachedNotificationPrefs(uid?: string | null): UserNotificationPrefs | null {
  if (!uid || typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(`${NOTIFICATION_PREFS_CACHE_PREFIX}${uid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return normalizeNotificationPrefs(parsed);
  } catch {
    return null;
  }
}

export function cacheNotificationPrefs(
  uid: string | undefined | null,
  prefs: UserNotificationPrefs,
  emitEvent = true
): void {
  if (!uid || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      `${NOTIFICATION_PREFS_CACHE_PREFIX}${uid}`,
      JSON.stringify(prefs)
    );
    if (emitEvent) {
      window.dispatchEvent(
        new CustomEvent(NOTIFICATION_PREFS_EVENT, {
          detail: { uid, prefs },
        })
      );
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function getResolvedNotificationPrefs(
  user?: Partial<UserProfile> | null
): UserNotificationPrefs {
  const uid = user?.uid;
  const cached = readCachedNotificationPrefs(uid);
  if (user?.notificationPrefs) {
    return normalizeNotificationPrefs(user.notificationPrefs, user.notificationPreferences);
  }
  if (cached) {
    return normalizeNotificationPrefs(cached, user?.notificationPreferences);
  }
  return normalizeNotificationPrefs(undefined, user?.notificationPreferences);
}

/**
 * Maps any Firestore notice / notification type string + metadata into either a
 * toggleable notification preference key or '__mandatory__' for security/system notices.
 */
export function mapNoticeTypeToPrefKey(
  rawType?: string | null,
  metadata?: Record<string, any> | null,
  priority?: string | null
): NotificationTypePrefKey | '__mandatory__' {
  if (
    metadata?.mandatory === true ||
    metadata?.isMandatory === true ||
    priority === 'mandatory'
  ) {
    return '__mandatory__';
  }

  const normalized = String(rawType || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');

  switch (normalized) {
    case 'security':
    case 'security_alert':
    case 'admin_security_alert':
    case 'force_logout':
    case 'password_change':
    case 'otp':
    case 'account_status':
    case 'suspension':
    case 'approval':
    case 'reseller_approval':
    case 'system_mandatory':
    case 'change_request':
    case 'change_request_decision':
    case 'system':
      return '__mandatory__';

    case 'new_order':
    case 'order_created':
      return 'newOrder';

    case 'order_status':
    case 'order_update':
    case 'order_updates':
      return 'orderStatus';

    case 'commission':
    case 'commission_credited':
      return 'commission';

    case 'wallet':
    case 'wallet_activity':
    case 'payment_notice':
    case 'deposit':
    case 'adjustment':
      return 'wallet';

    case 'payout':
    case 'withdrawal':
    case 'payout_update':
      return 'withdrawal';

    case 'new_product':
    case 'product_added':
      return 'newProduct';

    case 'product_availability':
    case 'low_stock':
    case 'restock':
    case 'stock_alert':
      return 'productAvailability';

    case 'important_notice':
    case 'notice':
    case 'holiday_notice':
    case 'maintenance':
    case 'urgent_notice':
      return 'importantNotice';

    case 'app_update':
    case 'app_updates':
    case 'version_update':
      return 'appUpdate';

    case 'offer':
    case 'promotional':
    case 'promotions':
    case 'promo':
    case 'marketing':
      return 'promotional';

    case 'announcement':
    case 'general':
    default:
      return 'announcement';
  }
}

export function isMandatoryNotificationType(
  rawType?: string | null,
  metadata?: Record<string, any> | null,
  priority?: string | null
): boolean {
  return mapNoticeTypeToPrefKey(rawType, metadata, priority) === '__mandatory__';
}

export function shouldDisplayNotificationForUser(
  rawType: string | null | undefined,
  userOrPrefs?: Partial<UserProfile> | UserNotificationPrefs | null,
  metadata?: Record<string, any> | null,
  priority?: string | null
): boolean {
  const key = mapNoticeTypeToPrefKey(rawType, metadata, priority);
  if (key === '__mandatory__') return true;

  const prefs: UserNotificationPrefs =
    userOrPrefs && 'masterEnabled' in userOrPrefs
      ? normalizeNotificationPrefs(userOrPrefs as UserNotificationPrefs)
      : getResolvedNotificationPrefs(userOrPrefs as Partial<UserProfile> | null);

  if (!prefs.masterEnabled) return false;
  return prefs[key] !== false;
}

export function isWithinQuietHours(prefs: UserNotificationPrefs, nowDate = new Date()): boolean {
  if (!prefs.quietHoursEnabled) return false;
  try {
    const startStr = normalizeTimeStr(prefs.quietHoursStart, '22:00');
    const endStr = normalizeTimeStr(prefs.quietHoursEnd, '07:00');
    const [sH, sM] = startStr.split(':').map(Number);
    const [eH, eM] = endStr.split(':').map(Number);

    const currentMinutes = nowDate.getHours() * 60 + nowDate.getMinutes();
    const startMinutes = (sH || 0) * 60 + (sM || 0);
    const endMinutes = (eH || 0) * 60 + (eM || 0);

    if (startMinutes <= endMinutes) {
      return currentMinutes >= startMinutes && currentMinutes <= endMinutes;
    }
    return currentMinutes >= startMinutes || currentMinutes <= endMinutes;
  } catch {
    return false;
  }
}

/**
 * Plays one of the 5 bundled Web Audio notification chimes (zero external assets).
 */
export function playNotificationTone(
  soundId: NotificationSoundId = 'chime',
  options?: { playAudio?: boolean; vibrate?: boolean }
): void {
  const shouldPlayAudio = options?.playAudio !== false;
  const shouldVibrate = options?.vibrate === true;

  if (shouldVibrate && typeof navigator !== 'undefined' && 'vibrate' in navigator) {
    try {
      navigator.vibrate(
        soundId === 'pulse' ? [60, 40, 60, 40, 90] : [75, 40, 75]
      );
    } catch {
      // Ignore vibration errors on unsupported browsers
    }
  }

  if (!shouldPlayAudio || typeof window === 'undefined') return;

  try {
    const AudioContextClass =
      window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return;

    const ctx = new AudioContextClass();
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }

    const now = ctx.currentTime;

    const scheduleNote = (
      freq: number,
      startOffset: number,
      duration: number,
      peakGain: number,
      wave: OscillatorType = 'sine'
    ) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = wave;
      osc.frequency.setValueAtTime(freq, now + startOffset);
      gain.gain.setValueAtTime(0.0001, now + startOffset);
      gain.gain.linearRampToValueAtTime(peakGain, now + startOffset + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + duration + 0.02);
    };

    switch (soundId) {
      case 'bell':
        scheduleNote(1046.5, 0, 0.42, 0.16, 'sine');
        scheduleNote(1567.98, 0.09, 0.48, 0.12, 'triangle');
        break;
      case 'ping':
        scheduleNote(987.77, 0, 0.28, 0.18, 'sine');
        break;
      case 'marimba':
        scheduleNote(523.25, 0, 0.22, 0.2, 'triangle');
        scheduleNote(659.25, 0.1, 0.26, 0.2, 'triangle');
        scheduleNote(783.99, 0.2, 0.34, 0.16, 'triangle');
        break;
      case 'pulse':
        scheduleNote(783.99, 0, 0.14, 0.16, 'sine');
        scheduleNote(783.99, 0.14, 0.14, 0.16, 'sine');
        scheduleNote(1046.5, 0.28, 0.28, 0.18, 'sine');
        break;
      case 'chime':
      default:
        scheduleNote(659.25, 0, 0.32, 0.17, 'sine');
        scheduleNote(880.0, 0.11, 0.46, 0.2, 'sine');
        break;
    }

    window.setTimeout(() => {
      try {
        ctx.close();
      } catch {
        // ignore close error
      }
    }, 1000);
  } catch {
    // Ignore audio blocked by autoplay policy
  }
}
