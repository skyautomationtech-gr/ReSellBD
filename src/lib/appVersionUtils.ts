import { Capacitor } from '@capacitor/core';
import { Device } from '@capacitor/device';
import { Network } from '@capacitor/network';
import { AppVersionConfig, ChangelogEntry, ReleaseType } from '../types';
import { compareSemver } from './versionService';
import { parseUserAgentFriendly } from './deviceSecurity';

export type ChangeItemTag = 'New' | 'Improved' | 'Fixed';

export interface ParsedChangeItem {
  tag: ChangeItemTag;
  text: string;
}

export interface DeviceDiagnostics {
  deviceModel: string;
  manufacturer: string;
  osAndVersion: string;
  appVersion: string;
  screenSize: string;
  language: string;
  networkType: string;
  storageFree: string | null;
}

export interface CacheClearResult {
  cachesDeleted: number;
  storageItemsRemoved: number;
  bytesFreed: number;
  formattedFreed: string;
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Classifies a changelog line into New / Improved / Fixed and removes leading bullets/prefixes.
 */
export function classifyChangelogLine(
  rawLine: string,
  releaseType: ReleaseType = 'minor'
): ParsedChangeItem {
  const cleaned = rawLine
    .trim()
    .replace(/^[•\-*]\s*/, '')
    .trim();

  const tagPrefixMatch = cleaned.match(/^\[(new|improved|fixed|fix)\]\s*:?\s*(.+)$/i);
  if (tagPrefixMatch) {
    const keyword = tagPrefixMatch[1].toLowerCase();
    const text = tagPrefixMatch[2].trim();
    if (keyword === 'new') return { tag: 'New', text };
    if (keyword === 'fix' || keyword === 'fixed') return { tag: 'Fixed', text };
    return { tag: 'Improved', text };
  }

  const colonPrefixMatch = cleaned.match(/^(new|added|improved|updated|fixed|fix)\s*:\s*(.+)$/i);
  if (colonPrefixMatch) {
    const keyword = colonPrefixMatch[1].toLowerCase();
    const text = colonPrefixMatch[2].trim();
    if (keyword === 'new' || keyword === 'added') return { tag: 'New', text };
    if (keyword === 'fix' || keyword === 'fixed') return { tag: 'Fixed', text };
    return { tag: 'Improved', text };
  }

  const lower = cleaned.toLowerCase();
  if (
    releaseType === 'hotfix' ||
    /\b(fix|fixed|bug|patch|resolve|resolved|crash|prevent|security|hotfix|error)\b/i.test(lower)
  ) {
    return { tag: 'Fixed', text: cleaned };
  }
  if (
    releaseType === 'major' ||
    /^(add|added|introduce|introduced|new|launch|launched|support|enable|enabled|create|created)\b/i.test(
      lower
    )
  ) {
    return { tag: 'New', text: cleaned };
  }
  return { tag: 'Improved', text: cleaned };
}

export function parseChangelogItems(
  description?: string | null,
  releaseType: ReleaseType = 'minor'
): ParsedChangeItem[] {
  if (!description || !description.trim()) return [];
  return description
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => classifyChangelogLine(line, releaseType));
}

export function extractWhatsNewBullets(
  latestChangelog: ChangelogEntry | null,
  appVersionConfig: AppVersionConfig | null
): ParsedChangeItem[] {
  const fromChangelog = parseChangelogItems(
    latestChangelog?.description,
    latestChangelog?.releaseType || 'minor'
  );
  const fromConfig = parseChangelogItems(appVersionConfig?.releaseNotes, 'minor');

  const configIsNewer =
    Boolean(appVersionConfig?.version) &&
    (!latestChangelog?.version ||
      compareSemver(appVersionConfig?.version, latestChangelog.version) > 0);

  if (configIsNewer && fromConfig.length > 0) {
    return fromConfig.slice(0, 5);
  }
  if (fromChangelog.length > 0) {
    return fromChangelog.slice(0, 5);
  }
  if (fromConfig.length > 0) {
    return fromConfig.slice(0, 5);
  }

  return [];
}

/**
 * Copies text cleanly in both standard browsers and Capacitor/Android WebViews.
 */
export async function copyTextSafely(value: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // fall through to legacy copy
    }
  }

  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function inferBrowserManufacturer(ua: string): string {
  if (/samsung/i.test(ua)) return 'Samsung';
  if (/xiaomi|redmi|poco/i.test(ua)) return 'Xiaomi';
  if (/iphone|ipad|macintosh|mac os/i.test(ua)) return 'Apple';
  if (/pixel/i.test(ua)) return 'Google';
  if (/oneplus/i.test(ua)) return 'OnePlus';
  if (/oppo/i.test(ua)) return 'Oppo';
  if (/vivo/i.test(ua)) return 'Vivo';
  if (/realme/i.test(ua)) return 'Realme';
  if (/huawei/i.test(ua)) return 'Huawei';
  if (/windows/i.test(ua)) return 'PC / Windows';
  if (/linux/i.test(ua)) return 'Linux';
  return 'Web Browser';
}

export function formatConnectionType(connectionType?: string, connected?: boolean): string {
  if (
    connected === false ||
    connectionType === 'none' ||
    (typeof navigator !== 'undefined' && !navigator.onLine)
  ) {
    return 'Offline';
  }
  if (connectionType === 'wifi') return 'Wi-Fi';
  if (connectionType === 'cellular') {
    const eff = (navigator as { connection?: { effectiveType?: string } })?.connection?.effectiveType;
    return eff ? `Mobile (${String(eff).toUpperCase()})` : 'Mobile Data';
  }
  const conn = (navigator as { connection?: { effectiveType?: string; type?: string } })?.connection;
  const eff = conn?.effectiveType;
  const netType = conn?.type;
  if (netType === 'wifi') return 'Wi-Fi';
  if (netType === 'cellular') return eff ? `Mobile (${String(eff).toUpperCase()})` : 'Mobile Data';
  if (eff) return `Online (${String(eff).toUpperCase()})`;
  return 'Online';
}

/**
 * Collects safe device diagnostics using Capacitor plugins with web fallbacks.
 * Explicitly excludes IMEI, deviceId, UUID, or personal user identifiers.
 */
export async function getDeviceDiagnostics(
  installedVersion: string,
  installedBuild: string
): Promise<DeviceDiagnostics> {
  const rawUa = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const parsed = parseUserAgentFriendly(rawUa);

  let deviceModel = parsed.model || 'Web Client';
  let manufacturer = inferBrowserManufacturer(rawUa);
  let osAndVersion = parsed.osVersion ? `${parsed.os} ${parsed.osVersion}` : parsed.os;
  let language = typeof navigator !== 'undefined' ? navigator.language || 'en-US' : 'en-US';
  let networkType = formatConnectionType();
  let storageFree: string | null = null;

  if (Capacitor.isNativePlatform()) {
    try {
      const info = await Device.getInfo();
      if (info.model) deviceModel = info.model.trim();
      if (info.manufacturer) manufacturer = info.manufacturer.trim();
      const osLabel =
        info.operatingSystem === 'android'
          ? 'Android'
          : info.operatingSystem === 'ios'
            ? 'iOS'
            : info.operatingSystem || parsed.os;
      osAndVersion = info.osVersion ? `${osLabel} ${info.osVersion}` : osLabel;

      const diskFree = (info as { realDiskFree?: number; diskFree?: number }).realDiskFree ??
        (info as { diskFree?: number }).diskFree;
      if (typeof diskFree === 'number' && diskFree > 0) {
        storageFree = `${formatBytesCompact(diskFree)} free`;
      }
    } catch {
      // fallback to parsed web values
    }

    try {
      const langRes = await Device.getLanguageCode();
      if (langRes?.value) {
        language = langRes.value;
      }
    } catch {
      // keep navigator.language
    }
  }

  try {
    const netStatus = await Network.getStatus();
    networkType = formatConnectionType(netStatus.connectionType, netStatus.connected);
  } catch {
    networkType = formatConnectionType();
  }

  if (!storageFree && typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      if (typeof est.quota === 'number' && est.quota > 0) {
        const used = typeof est.usage === 'number' ? est.usage : 0;
        const available = Math.max(0, est.quota - used);
        storageFree = `~${formatBytesCompact(available)} available`;
      }
    } catch {
      // storage estimate unavailable
    }
  }

  const screenSize =
    typeof window !== 'undefined' && window.screen
      ? `${window.screen.width} × ${window.screen.height} px`
      : 'Unavailable';

  return {
    deviceModel,
    manufacturer,
    osAndVersion,
    appVersion: `v${installedVersion} (${installedBuild})`,
    screenSize,
    language,
    networkType,
    storageFree,
  };
}

const PRESERVED_LOCAL_PREFIXES = [
  'firebase:',
  'sky_app_pin_',
  'sky_notification_prefs_',
  'sky_active_session_id_',
  'sky_session_login_time_',
  'resellbd_device_id_',
  'resellbd_app_version_history',
  'resellbd_update_pref_',
  'onboardingCompleted_',
  'app_display_density',
  'reseller_default_home_view',
  'app_reduce_motion',
  'sky_auto_refresh_interval',
  'sky_wallet_hide_balance',
];

const PRESERVED_LOCAL_EXACT = new Set([
  'push_permission_prompted',
  'fcm_token',
]);

const DIRECT_TRANSIENT_KEYS = new Set([
  'reseller_recent_searches',
  'product_filter_state',
  'category_cache',
]);

const TRANSIENT_PREFIXES = ['tmp_', 'cache_', 'img_cache_', 'image_cache_'];

const DRAFT_KEYS_OR_PREFIXES = [
  'cart_temp_draft',
  'custom_order_draft',
  'payout_form_draft',
  'new_order_draft_',
  'resellbd_reseller_registration_draft',
  'draft_',
];

const PRESERVED_SESSION_PREFIXES = [
  'sky_app_unlocked_',
  'sky_active_session_id_',
  'sky_session_auth_time_',
  'sky_super_admin_session_',
  'firebase:',
];

function isOlderThanSevenDays(rawValue: string, nowMs: number): boolean {
  try {
    const parsed = JSON.parse(rawValue);
    if (!parsed || typeof parsed !== 'object') return false;
    const candidate =
      parsed.updatedAt ??
      parsed.createdAt ??
      parsed.cachedAt ??
      parsed.timestamp ??
      parsed.savedAt;
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return nowMs - candidate > SEVEN_DAYS_MS;
    }
    if (typeof candidate === 'string') {
      const ts = Date.parse(candidate);
      if (Number.isFinite(ts)) {
        return nowMs - ts > SEVEN_DAYS_MS;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Clears Cache Storage (including Service Worker caches) and temporary cache/stale >7d drafts.
 * Strictly preserves Firebase Auth session, App Lock PIN, and Notification Preferences.
 */
export async function clearAppCachesSafely(): Promise<CacheClearResult> {
  let cachesDeleted = 0;
  let storageItemsRemoved = 0;
  let bytesFreed = 0;
  const nowMs = Date.now();

  // 1. Clear Cache Storage (including Workbox / Service Worker caches)
  if (typeof window !== 'undefined' && 'caches' in window) {
    try {
      const cacheNames = await window.caches.keys();
      for (const name of cacheNames) {
        try {
          const cache = await window.caches.open(name);
          const requests = await cache.keys();
          for (const req of requests.slice(0, 60)) {
            const resp = await cache.match(req);
            if (resp) {
              const contentLen = resp.headers.get('content-length');
              if (contentLen && /^\d+$/.test(contentLen)) {
                bytesFreed += Number(contentLen);
              } else {
                const cloned = resp.clone();
                const buf = await cloned.arrayBuffer().catch(() => null);
                bytesFreed += buf ? buf.byteLength : 1024;
              }
            }
          }
          if (requests.length > 60) {
            bytesFreed += (requests.length - 60) * 4096;
          }
        } catch {
          // ignore size estimation errors for opaque responses
        }

        const deleted = await window.caches.delete(name);
        if (deleted) {
          cachesDeleted += 1;
        }
      }
    } catch (err) {
      console.warn('Error clearing Cache Storage:', err);
    }
  }

  // 2. Clear temporary cache keys & stale (>7 days) image/draft entries in localStorage
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const keysToRemove: Array<{ key: string; size: number }> = [];
      for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (!key) continue;

        if (
          PRESERVED_LOCAL_EXACT.has(key) ||
          PRESERVED_LOCAL_PREFIXES.some((prefix) => key.startsWith(prefix))
        ) {
          continue;
        }

        const rawVal = window.localStorage.getItem(key) || '';
        const approxBytes = (key.length + rawVal.length) * 2;

        const isDirectTransient =
          DIRECT_TRANSIENT_KEYS.has(key) ||
          TRANSIENT_PREFIXES.some((prefix) => key.startsWith(prefix));

        const isDraftOrImageEntry =
          DRAFT_KEYS_OR_PREFIXES.some((prefix) => key === prefix || key.startsWith(prefix)) ||
          key.includes('_draft') ||
          key.includes('image_cache') ||
          key.includes('img_tmp');

        if (isDirectTransient) {
          keysToRemove.push({ key, size: approxBytes });
        } else if (isDraftOrImageEntry && isOlderThanSevenDays(rawVal, nowMs)) {
          keysToRemove.push({ key, size: approxBytes });
        }
      }

      for (const item of keysToRemove) {
        window.localStorage.removeItem(item.key);
        storageItemsRemoved += 1;
        bytesFreed += item.size;
      }
    } catch (err) {
      console.warn('Error clearing localStorage cache:', err);
    }
  }

  // 3. Clear non-auth transient sessionStorage items (preserve unlock/session flags)
  if (typeof window !== 'undefined' && window.sessionStorage) {
    try {
      const sessionKeysToRemove: Array<{ key: string; size: number }> = [];
      for (let i = 0; i < window.sessionStorage.length; i++) {
        const key = window.sessionStorage.key(i);
        if (!key) continue;
        if (PRESERVED_SESSION_PREFIXES.some((prefix) => key.startsWith(prefix))) {
          continue;
        }
        if (
          key.startsWith('tmp_') ||
          key.startsWith('cache_') ||
          key.startsWith('resellbd_chat_draft_') ||
          key.includes('draft')
        ) {
          const val = window.sessionStorage.getItem(key) || '';
          if (key.includes('draft') && !isOlderThanSevenDays(val, nowMs)) {
            continue;
          }
          sessionKeysToRemove.push({ key, size: (key.length + val.length) * 2 });
        }
      }
      for (const item of sessionKeysToRemove) {
        window.sessionStorage.removeItem(item.key);
        storageItemsRemoved += 1;
        bytesFreed += item.size;
      }
    } catch (err) {
      console.warn('Error clearing sessionStorage cache:', err);
    }
  }

  return {
    cachesDeleted,
    storageItemsRemoved,
    bytesFreed,
    formattedFreed: formatBytesCompact(bytesFreed),
  };
}
