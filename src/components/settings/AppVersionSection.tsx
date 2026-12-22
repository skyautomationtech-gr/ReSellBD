import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { doc, getDoc } from 'firebase/firestore';
import { Capacitor } from '@capacitor/core';
import { Network } from '@capacitor/network';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Compass,
  Copy,
  ExternalLink,
  FileText,
  History,
  Info,
  Loader2,
  Mail,
  Phone,
  RefreshCw,
  Share2,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { db } from '../../lib/firebase';
import {
  AppVersionConfig,
  AppVersionHistoryItem,
  ChangelogEntry,
  CompanySettings,
  UpdatePreference,
  UserProfile,
} from '../../types';
import {
  evaluateUpdateStatus,
  getAppVersionStrict,
  getChangelogsStrict,
  getLocalAppVersionHistory,
  getLocalUpdatePreference,
  recordAppVersionHistory,
  saveUpdatePreference,
} from '../../lib/versionService';
import {
  CacheClearResult,
  ChangeItemTag,
  clearAppCachesSafely,
  copyTextSafely,
  DeviceDiagnostics,
  extractWhatsNewBullets,
  formatConnectionType,
  getDeviceDiagnostics,
  parseChangelogItems,
} from '../../lib/appVersionUtils';
import { triggerHaptic } from '../../lib/nativeFeedback';
import { triggerOnboardingReplay } from '../../lib/onboardingService';
import { useScrollToTop } from '../../utils/scrollToTop';

interface AppVersionSectionProps {
  user: UserProfile;
  canAccessFullApp?: boolean;
  hideHeader?: boolean;
  onRefreshUser?: () => void;
  onBack?: () => void;
}

export const INSTALLED_VERSION = '1.0.0';
export const INSTALLED_BUILD_NUMBER = '100';
const APP_NAME = 'ReSellBD';
const COMPANY_NAME = 'Sky Automation Tech';
const PACKAGE_ID = 'com.skyautomationtech.reseller';
const DEFAULT_RELEASE_CHANNEL = 'Production';
const DEFAULT_BUILD_DATE = 'Dec 2026';

const UPDATE_PREF_OPTIONS: Array<{ value: UpdatePreference; label: string }> = [
  { value: 'notify', label: 'Notify me' },
  { value: 'remind_later', label: 'Remind me later' },
  { value: 'required_only', label: 'Only required updates' },
];

function formatShortDate(input: unknown): string {
  if (!input) return 'Recent';
  try {
    const maybeTs = input as { toDate?: () => Date };
    const date = typeof maybeTs?.toDate === 'function' ? maybeTs.toDate() : new Date(String(input));
    if (Number.isNaN(date.getTime())) return 'Recent';
    return date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  } catch {
    return 'Recent';
  }
}

function getTagClasses(tag: ChangeItemTag): string {
  switch (tag) {
    case 'New':
      return 'bg-teal-50 text-[#0E9AA7]';
    case 'Fixed':
      return 'bg-rose-50 text-rose-700';
    case 'Improved':
    default:
      return 'bg-sky-50 text-sky-700';
  }
}

export const AppVersionSection: React.FC<AppVersionSectionProps> = ({
  user,
  hideHeader: _hideHeader = false,
  onRefreshUser,
}) => {
  const [appVersionInfo, setAppVersionInfo] = useState<AppVersionConfig | null>(null);
  const [changelogs, setChangelogs] = useState<ChangelogEntry[]>([]);
  const [companySettings, setCompanySettings] = useState<CompanySettings | null>(null);
  const [versionHistory, setVersionHistory] = useState<AppVersionHistoryItem[]>(() =>
    getLocalAppVersionHistory()
  );
  const [deviceInfo, setDeviceInfo] = useState<DeviceDiagnostics | null>(null);

  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);
  const [lastCheckedTime, setLastCheckedTime] = useState<string | null>(null);
  const [hasCheckedExplicitly, setHasCheckedExplicitly] = useState(false);

  const [copiedField, setCopiedField] = useState<'version' | 'build' | 'support' | null>(null);
  const [expandedChangelogIds, setExpandedChangelogIds] = useState<Record<string, boolean>>({});
  const [selectedReleaseNote, setSelectedReleaseNote] = useState<ChangelogEntry | null>(null);

  const [updatePref, setUpdatePref] = useState<UpdatePreference>(() => {
    const remote = user?.preferences?.updatePref;
    if (remote === 'notify' || remote === 'remind_later' || remote === 'required_only') {
      return remote;
    }
    return getLocalUpdatePreference(user?.uid) || 'notify';
  });
  const [savingUpdatePref, setSavingUpdatePref] = useState(false);

  const [isClearCacheSheetOpen, setIsClearCacheSheetOpen] = useState(false);
  const [isClearingCache, setIsClearingCache] = useState(false);
  const [lastCacheResult, setLastCacheResult] = useState<CacheClearResult | null>(null);

  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return (
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ||
      document.documentElement.classList.contains('reduce-motion')
    );
  });

  const [toastMessage, setToastMessage] = useState<{
    text: string;
    type: 'success' | 'info' | 'error';
  } | null>(null);

  useScrollToTop([selectedReleaseNote?.id ?? null]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const updateMotion = () => {
      setPrefersReducedMotion(
        Boolean(mq?.matches) || document.documentElement.classList.contains('reduce-motion')
      );
    };
    updateMotion();
    mq?.addEventListener?.('change', updateMotion);
    return () => mq?.removeEventListener?.('change', updateMotion);
  }, []);

  useEffect(() => {
    const remote = user?.preferences?.updatePref;
    if (remote === 'notify' || remote === 'remind_later' || remote === 'required_only') {
      setUpdatePref(remote);
    }
  }, [user?.preferences?.updatePref]);

  useEffect(() => {
    if (!isClearCacheSheetOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isClearingCache) {
        setIsClearCacheSheetOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isClearCacheSheetOpen, isClearingCache]);

  const showToast = useCallback(
    (text: string, type: 'success' | 'info' | 'error' = 'success') => {
      setToastMessage({ text, type });
      window.setTimeout(() => {
        setToastMessage((prev) => (prev?.text === text ? null : prev));
      }, 3200);
    },
    []
  );

  const loadAllData = useCallback(async () => {
    setLoading(true);
    setFetchError(null);

    const platformLabel = Capacitor.isNativePlatform() ? Capacitor.getPlatform() : 'web';

    const [versionRes, changelogsRes, companyRes, diagnosticsRes, historyRes] =
      await Promise.allSettled([
        getAppVersionStrict(),
        getChangelogsStrict(),
        getDoc(doc(db, 'settings', 'general')),
        getDeviceDiagnostics(INSTALLED_VERSION, INSTALLED_BUILD_NUMBER),
        recordAppVersionHistory(
          user?.uid,
          INSTALLED_VERSION,
          INSTALLED_BUILD_NUMBER,
          user?.appVersionHistory,
          platformLabel
        ),
      ]);

    if (versionRes.status === 'fulfilled') {
      setAppVersionInfo(versionRes.value);
    }
    if (changelogsRes.status === 'fulfilled') {
      setChangelogs(changelogsRes.value);
    }
    if (companyRes.status === 'fulfilled' && companyRes.value.exists()) {
      setCompanySettings(companyRes.value.data() as CompanySettings);
    }
    if (diagnosticsRes.status === 'fulfilled') {
      setDeviceInfo(diagnosticsRes.value);
    }
    if (historyRes.status === 'fulfilled') {
      setVersionHistory(historyRes.value);
    }

    if (versionRes.status === 'rejected' || changelogsRes.status === 'rejected') {
      setFetchError(
        typeof navigator !== 'undefined' && !navigator.onLine
          ? 'You appear to be offline. Showing cached device and version details.'
          : 'Unable to reach the update server. Please check your connection and retry.'
      );
    } else {
      setLastCheckedTime(
        new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      );
    }

    setLoading(false);
  }, [user?.uid, user?.appVersionHistory]);

  useEffect(() => {
    loadAllData();
  }, [loadAllData]);

  useEffect(() => {
    let active = true;
    let removeNativeListener: (() => Promise<void>) | null = null;

    Network.addListener('networkStatusChange', (status) => {
      if (!active) return;
      const nextNet = formatConnectionType(status.connectionType, status.connected);
      setDeviceInfo((prev) => (prev ? { ...prev, networkType: nextNet } : prev));
    })
      .then((handle) => {
        if (active) {
          removeNativeListener = () => handle.remove();
        } else {
          handle.remove().catch(() => {});
        }
      })
      .catch(() => {});

    const syncBrowserNetwork = () => {
      if (!active) return;
      const nextNet = formatConnectionType();
      setDeviceInfo((prev) => (prev ? { ...prev, networkType: nextNet } : prev));
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('online', syncBrowserNetwork);
      window.addEventListener('offline', syncBrowserNetwork);
    }

    return () => {
      active = false;
      removeNativeListener?.().catch(() => {});
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', syncBrowserNetwork);
        window.removeEventListener('offline', syncBrowserNetwork);
      }
    };
  }, []);

  const updateState = useMemo(
    () => evaluateUpdateStatus(INSTALLED_VERSION, appVersionInfo),
    [appVersionInfo]
  );

  const latestChangelog = changelogs[0] || null;

  const whatsNewBullets = useMemo(
    () => extractWhatsNewBullets(latestChangelog, appVersionInfo),
    [latestChangelog, appVersionInfo]
  );

  const copyToClipboard = async (
    value: string,
    field: 'version' | 'build' | 'support',
    label: string
  ) => {
    triggerHaptic('light');
    const copied = await copyTextSafely(value);
    if (copied) {
      setCopiedField(field);
      showToast(`${label} copied`, 'success');
      window.setTimeout(() => {
        setCopiedField((prev) => (prev === field ? null : prev));
      }, 2000);
    } else {
      showToast('Could not copy to clipboard', 'error');
    }
  };

  const handleCheckForUpdates = async () => {
    triggerHaptic('medium');
    setIsCheckingUpdate(true);
    setFetchError(null);

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setIsCheckingUpdate(false);
      showToast('You are offline. Connect to the internet to check updates.', 'error');
      return;
    }

    try {
      const [latestConfig, logs] = await Promise.all([
        getAppVersionStrict(),
        getChangelogsStrict().catch(() => changelogs),
      ]);
      setAppVersionInfo(latestConfig);
      if (logs.length > 0) setChangelogs(logs);
      setLastCheckedTime(
        new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      );
      setHasCheckedExplicitly(true);

      const evaluated = evaluateUpdateStatus(INSTALLED_VERSION, latestConfig);
      if (evaluated.hasUpdate) {
        showToast(
          evaluated.isRequired
            ? `Required update v${evaluated.targetVersion} available`
            : `Update v${evaluated.targetVersion} available`,
          'info'
        );
      } else {
        showToast('You are up to date', 'success');
      }
    } catch (err) {
      console.error('Error checking for updates:', err);
      setFetchError('Failed to check for updates. Please try again.');
      showToast('Failed to check for updates', 'error');
    } finally {
      setIsCheckingUpdate(false);
    }
  };

  const handleSelectUpdatePreference = async (pref: UpdatePreference) => {
    if (pref === updatePref || savingUpdatePref) return;
    triggerHaptic('light');
    const previous = updatePref;
    setUpdatePref(pref);
    setSavingUpdatePref(true);
    try {
      await saveUpdatePreference(user?.uid, pref, user?.preferences);
      showToast('Update preference saved', 'success');
      onRefreshUser?.();
    } catch (err) {
      console.error('Error saving update preference:', err);
      setUpdatePref(previous);
      showToast('Could not save preference to your account', 'error');
    } finally {
      setSavingUpdatePref(false);
    }
  };

  const handleCopyForSupport = async () => {
    if (!deviceInfo) return;
    const summaryLines = [
      `${APP_NAME} Support Diagnostics`,
      `Company: ${COMPANY_NAME}`,
      `Package ID: ${PACKAGE_ID}`,
      `App Version: ${deviceInfo.appVersion}`,
      `Device Model: ${deviceInfo.deviceModel}`,
      `Manufacturer: ${deviceInfo.manufacturer}`,
      `OS & Version: ${deviceInfo.osAndVersion}`,
      `Screen Size: ${deviceInfo.screenSize}`,
      `Language: ${deviceInfo.language}`,
      `Network Type: ${deviceInfo.networkType}`,
      `Free Storage: ${deviceInfo.storageFree || 'Not available'}`,
    ].join('\n');

    await copyToClipboard(summaryLines, 'support', 'Diagnostics');
  };

  const handleConfirmClearCache = async () => {
    triggerHaptic('medium');
    setIsClearingCache(true);
    try {
      const result = await clearAppCachesSafely();
      setLastCacheResult(result);
      setIsClearCacheSheetOpen(false);
      const totalItems = result.cachesDeleted + result.storageItemsRemoved;
      showToast(
        totalItems > 0
          ? `Cleared ${result.formattedFreed} (${totalItems} items)`
          : '0 KB cleared (cache already clean)',
        'success'
      );
    } catch (err) {
      console.error('Error clearing app cache:', err);
      setIsClearCacheSheetOpen(false);
      showToast('Could not clear all cache entries', 'error');
    } finally {
      setIsClearingCache(false);
    }
  };

  const handleShareApp = async () => {
    triggerHaptic('light');
    const shareUrl =
      updateState.downloadUrl ||
      (typeof window !== 'undefined' ? window.location.origin : '');
    const shareData = {
      title: `${APP_NAME} — ${COMPANY_NAME}`,
      text: 'Download ReSellBD for wholesale reseller & dropshipping management.',
      url: shareUrl,
    };

    if (typeof navigator !== 'undefined' && navigator.share) {
      try {
        await navigator.share(shareData);
      } catch {
        // user dismissed share sheet
      }
    } else if (shareUrl) {
      const copied = await copyTextSafely(shareUrl);
      if (copied) {
        showToast('Download link copied', 'success');
      } else {
        showToast('Could not share link', 'error');
      }
    }
  };

  const toggleChangelog = (id: string) => {
    triggerHaptic('light');
    setExpandedChangelogIds((prev) => ({
      ...prev,
      [id]: !prev[id],
    }));
  };

  const supportEmail = companySettings?.email?.trim() || 'skyautomationtech@gmail.com';
  const supportPhone = companySettings?.phoneNumbers
    ? companySettings.phoneNumbers.split(',')[0].trim()
    : '+8801722063777';
  const buildDateDisplay =
    appVersionInfo?.buildDate ||
    (appVersionInfo?.releasedAt ? formatShortDate(appVersionInfo.releasedAt) : DEFAULT_BUILD_DATE);
  const releaseChannelDisplay = appVersionInfo?.releaseChannel || DEFAULT_RELEASE_CHANNEL;

  // ==========================================
  // DEDICATED RELEASE NOTES DETAIL SUB-VIEW
  // ==========================================
  if (selectedReleaseNote) {
    const items = parseChangelogItems(
      selectedReleaseNote.description,
      selectedReleaseNote.releaseType
    );
    const isTargetNewer =
      updateState.hasUpdate && selectedReleaseNote.version === updateState.targetVersion;

    return (
      <div className="space-y-4 max-w-2xl mx-auto">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              triggerHaptic('light');
              setSelectedReleaseNote(null);
            }}
            className="h-[36px] px-3 rounded-[12px] bg-white/85 hover:bg-white text-[#04203F] border border-slate-200/80 text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors motion-reduce:transition-none"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back</span>
          </button>

          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            {selectedReleaseNote.releaseType || 'Release'}
          </span>
        </div>

        <div className="space-y-1">
          <h2 className="text-[16px] font-bold text-[#04203F] leading-tight">
            Release Notes • v{selectedReleaseNote.version}
          </h2>
          <p className="text-[12px] text-slate-500">
            {selectedReleaseNote.title} • {formatShortDate(selectedReleaseNote.publishedAt)}
          </p>
        </div>

        <div className="bg-white/80 backdrop-blur-xl border border-slate-200/80 rounded-[12px] divide-y divide-slate-100 shadow-[0_2px_10px_rgba(4,32,63,0.03)]">
          {items.length === 0 ? (
            <div className="px-3.5 py-5 text-center text-[12px] text-slate-500">
              No release notes yet
            </div>
          ) : (
            items.map((item, idx) => (
              <div
                key={`${selectedReleaseNote.id}-${idx}`}
                className="min-h-[52px] px-3.5 py-3 flex items-start gap-2.5"
              >
                <span
                  className={`text-[10px] font-bold px-2 py-0.5 rounded-[6px] shrink-0 mt-0.5 ${getTagClasses(
                    item.tag
                  )}`}
                >
                  {item.tag}
                </span>
                <span className="text-[13px] text-slate-700 leading-snug">{item.text}</span>
              </div>
            ))
          )}
        </div>

        {isTargetNewer && updateState.downloadUrl && (
          <a
            href={updateState.downloadUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="w-full h-[40px] rounded-[12px] bg-[#04203F] hover:bg-[#0E9AA7] text-white text-[13px] font-bold inline-flex items-center justify-center gap-1.5 transition-colors motion-reduce:transition-none"
          >
            <span>Update now (v{updateState.targetVersion})</span>
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        )}
      </div>
    );
  }

  // ==========================================
  // LOADING SKELETON VIEW
  // ==========================================
  if (loading) {
    return (
      <div className="space-y-4 max-w-2xl mx-auto" aria-busy="true" aria-label="Loading App & Version">
        <div className="space-y-1.5">
          <div className="h-3.5 w-20 bg-slate-200/80 rounded animate-pulse motion-reduce:animate-none" />
          <div className="bg-white/80 backdrop-blur-xl border border-slate-200/80 rounded-[12px] divide-y divide-slate-100">
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="min-h-[54px] px-3.5 py-2.5 flex items-center justify-between gap-3"
              >
                <div className="space-y-1.5 flex-1">
                  <div className="h-3.5 w-32 bg-slate-200/80 rounded animate-pulse motion-reduce:animate-none" />
                  <div className="h-3 w-24 bg-slate-100 rounded animate-pulse motion-reduce:animate-none" />
                </div>
                <div className="h-[36px] w-20 bg-slate-200/70 rounded-[12px] animate-pulse motion-reduce:animate-none" />
              </div>
            ))}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="h-3.5 w-28 bg-slate-200/80 rounded animate-pulse motion-reduce:animate-none" />
          <div className="bg-white/80 backdrop-blur-xl border border-slate-200/80 rounded-[12px] divide-y divide-slate-100">
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="min-h-[52px] px-3.5 py-3 space-y-2">
                <div className="h-3.5 w-44 bg-slate-200/80 rounded animate-pulse motion-reduce:animate-none" />
                <div className="h-3 w-full bg-slate-100 rounded animate-pulse motion-reduce:animate-none" />
              </div>
            ))}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="h-3.5 w-36 bg-slate-200/80 rounded animate-pulse motion-reduce:animate-none" />
          <div className="bg-white/80 backdrop-blur-xl border border-slate-200/80 rounded-[12px] divide-y divide-slate-100">
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="min-h-[52px] px-3.5 py-2.5 flex items-center justify-between"
              >
                <div className="h-3.5 w-28 bg-slate-200/80 rounded animate-pulse motion-reduce:animate-none" />
                <div className="h-3 w-24 bg-slate-100 rounded animate-pulse motion-reduce:animate-none" />
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4 max-w-2xl mx-auto">
      {/* Toast Notification */}
      <AnimatePresence>
        {toastMessage && (
          <motion.div
            initial={prefersReducedMotion ? false : { opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: -10 }}
            transition={{ duration: prefersReducedMotion ? 0 : 0.16 }}
            className={`fixed top-4 left-1/2 -translate-x-1/2 z-[60] px-3.5 py-2 rounded-[12px] text-[12px] font-semibold shadow-lg flex items-center gap-1.5 max-w-[90vw] ${
              toastMessage.type === 'error'
                ? 'bg-rose-600 text-white'
                : 'bg-[#04203F] text-white border border-slate-700'
            }`}
          >
            {toastMessage.type === 'error' ? (
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-200" />
            ) : (
              <CheckCircle2 className="w-4 h-4 shrink-0 text-[#3DD055]" />
            )}
            <span className="truncate">{toastMessage.text}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Error State Banner */}
      {fetchError && (
        <div
          role="alert"
          className="bg-rose-50/90 border border-rose-200/90 rounded-[12px] px-3.5 py-2.5 flex items-center justify-between gap-2.5"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <p className="text-[12px] text-rose-800 leading-snug">{fetchError}</p>
          </div>
          <button
            type="button"
            onClick={loadAllData}
            className="h-[36px] px-3 rounded-[12px] bg-white hover:bg-rose-100 text-rose-700 text-[12px] font-semibold shrink-0 cursor-pointer transition-colors motion-reduce:transition-none"
          >
            Retry
          </button>
        </div>
      )}

      {/* ==========================================
          SECTION A — VERSION
         ========================================== */}
      <section aria-labelledby="section-version-heading" className="space-y-1.5">
        <h2
          id="section-version-heading"
          className="text-[13px] font-bold text-[#04203F] px-0.5 tracking-tight"
        >
          Version
        </h2>

        <div className="bg-white/80 backdrop-blur-xl border border-slate-200/80 rounded-[12px] divide-y divide-slate-100 shadow-[0_2px_10px_rgba(4,32,63,0.03)]">
          {/* App Identity & Update Availability Status Chip */}
          <div className="min-h-[54px] px-3.5 py-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <div className="w-9 h-9 rounded-[12px] bg-teal-50 text-[#0E9AA7] flex items-center justify-center shrink-0">
                <Smartphone className="w-4 h-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-bold text-[#04203F] leading-tight truncate">
                  {APP_NAME}
                </div>
                <div className="text-[11px] text-slate-500 truncate mt-0.5">
                  {COMPANY_NAME}
                </div>
              </div>
            </div>

            {updateState.status === 'required_update' ? (
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-rose-700 bg-rose-50 px-2.5 py-1 rounded-[12px] shrink-0">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>Required update</span>
              </span>
            ) : updateState.status === 'update_available' ? (
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-800 bg-amber-50 px-2.5 py-1 rounded-[12px] shrink-0">
                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                <span>Update available</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 bg-emerald-50 px-2.5 py-1 rounded-[12px] shrink-0">
                <Check className="w-3.5 h-3.5 shrink-0" />
                <span>Up to date</span>
              </span>
            )}
          </div>

          {/* Row 1: Current App Version */}
          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2.5">
            <div className="min-w-0">
              <div className="text-[14px] font-semibold text-[#04203F] leading-tight">
                Current App Version
              </div>
              <div className="text-[12px] font-mono text-slate-500 mt-0.5">
                v{INSTALLED_VERSION}
              </div>
            </div>
            <button
              type="button"
              onClick={() => copyToClipboard(INSTALLED_VERSION, 'version', 'Version')}
              className="h-[36px] px-3 rounded-[12px] bg-slate-100 hover:bg-slate-200/80 text-[#04203F] text-[12px] font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors motion-reduce:transition-none"
              aria-label="Copy current app version"
            >
              {copiedField === 'version' ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 text-slate-500" />
                  <span>Copy</span>
                </>
              )}
            </button>
          </div>

          {/* Row 2: App Build Number */}
          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2.5">
            <div className="min-w-0">
              <div className="text-[14px] font-semibold text-[#04203F] leading-tight">
                App Build Number
              </div>
              <div className="text-[12px] font-mono text-slate-500 mt-0.5">
                Build {INSTALLED_BUILD_NUMBER}
              </div>
            </div>
            <button
              type="button"
              onClick={() => copyToClipboard(INSTALLED_BUILD_NUMBER, 'build', 'Build number')}
              className="h-[36px] px-3 rounded-[12px] bg-slate-100 hover:bg-slate-200/80 text-[#04203F] text-[12px] font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors motion-reduce:transition-none"
              aria-label="Copy app build number"
            >
              {copiedField === 'build' ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 text-slate-500" />
                  <span>Copy</span>
                </>
              )}
            </button>
          </div>

          {/* Row 3: Check for Updates */}
          <div className="min-h-[56px] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
            <div className="min-w-0">
              <div className="text-[14px] font-semibold text-[#04203F] leading-tight">
                {updateState.hasUpdate
                  ? `v${updateState.targetVersion} available`
                  : 'You are up to date'}
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                {hasCheckedExplicitly || lastCheckedTime
                  ? `Last checked ${lastCheckedTime || 'just now'}`
                  : 'Check server for newer builds'}
              </div>
            </div>

            <button
              type="button"
              onClick={handleCheckForUpdates}
              disabled={isCheckingUpdate}
              className="h-[38px] px-3.5 rounded-[12px] bg-slate-100 hover:bg-slate-200/80 text-[#04203F] text-[12px] font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-60 transition-colors motion-reduce:transition-none"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 text-[#0E9AA7] ${
                  isCheckingUpdate ? 'animate-spin motion-reduce:animate-none' : ''
                }`}
              />
              <span>{isCheckingUpdate ? 'Checking...' : 'Check for Updates'}</span>
            </button>
          </div>

          {/* Row 4 (Conditional): Update Available Details & Update Now */}
          {updateState.hasUpdate && (
            <div
              className={`min-h-[56px] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 ${
                updateState.isRequired ? 'bg-rose-50/70' : 'bg-amber-50/60'
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-semibold text-[#04203F] leading-tight">
                  v{updateState.targetVersion}
                  {updateState.sizeLabel ? ` • ${updateState.sizeLabel}` : ''}
                </div>
                <p className="text-[11px] text-slate-600 mt-0.5 line-clamp-2">
                  {appVersionInfo?.releaseNotes ||
                    (updateState.isRequired
                      ? 'Required security and stability update.'
                      : 'New improvements and bug fixes are ready to install.')}
                </p>
              </div>

              {updateState.downloadUrl ? (
                <a
                  href={updateState.downloadUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`h-[38px] px-3.5 rounded-[12px] text-white text-[12px] font-semibold inline-flex items-center gap-1.5 shrink-0 transition-colors motion-reduce:transition-none ${
                    updateState.isRequired
                      ? 'bg-rose-600 hover:bg-rose-700'
                      : 'bg-[#04203F] hover:bg-[#0E9AA7]'
                  }`}
                >
                  <span>Update now</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              ) : (
                <button
                  type="button"
                  onClick={() =>
                    showToast('Download link is not published yet. Contact support.', 'info')
                  }
                  className="h-[38px] px-3.5 rounded-[12px] bg-[#04203F] hover:bg-[#0E9AA7] text-white text-[12px] font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors motion-reduce:transition-none"
                >
                  <span>Update now</span>
                </button>
              )}
            </div>
          )}
        </div>
      </section>

      {/* ==========================================
          SECTION B — WHAT CHANGED
         ========================================== */}
      <section aria-labelledby="section-changed-heading" className="space-y-2.5">
        <h2
          id="section-changed-heading"
          className="text-[13px] font-bold text-[#04203F] px-0.5 tracking-tight"
        >
          What Changed
        </h2>

        {/* 1. What's New (latest version highlights, 3-5 bullets) */}
        <div className="bg-white/80 backdrop-blur-xl border border-slate-200/80 rounded-[12px] divide-y divide-slate-100 shadow-[0_2px_10px_rgba(4,32,63,0.03)]">
          <div className="min-h-[52px] px-3.5 py-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Sparkles className="w-4 h-4 text-[#0E9AA7] shrink-0" />
              <div className="min-w-0">
                <div className="text-[14px] font-semibold text-[#04203F] leading-tight">
                  What&apos;s New
                </div>
                <div className="text-[11px] text-slate-500 truncate mt-0.5">
                  {latestChangelog
                    ? `v${latestChangelog.version} • ${latestChangelog.title}`
                    : `Highlights for v${appVersionInfo?.version || INSTALLED_VERSION}`}
                </div>
              </div>
            </div>

            {latestChangelog && (
              <button
                type="button"
                onClick={() => {
                  triggerHaptic('light');
                  setSelectedReleaseNote(latestChangelog);
                }}
                className="h-[36px] px-3 rounded-[12px] bg-slate-100 hover:bg-slate-200/80 text-[#04203F] text-[12px] font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer transition-colors motion-reduce:transition-none"
              >
                <span>Release notes</span>
                <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
              </button>
            )}
          </div>

          <div className="px-3.5 py-3">
            {whatsNewBullets.length === 0 ? (
              <p className="text-[12px] text-slate-500">No release notes yet</p>
            ) : (
              <ul className="space-y-2">
                {whatsNewBullets.map((item, idx) => (
                  <li
                    key={idx}
                    className="flex items-start gap-2 text-[12px] text-slate-700 leading-snug"
                  >
                    <span
                      className={`text-[10px] font-bold px-1.5 py-0.5 rounded-[6px] shrink-0 mt-0.5 ${getTagClasses(
                        item.tag
                      )}`}
                    >
                      {item.tag}
                    </span>
                    <span>{item.text}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* 2. Changelog (full list, newest first, collapsible per version, New/Improved/Fixed tags) */}
        <div className="bg-white/80 backdrop-blur-xl border border-slate-200/80 rounded-[12px] divide-y divide-slate-100 shadow-[0_2px_10px_rgba(4,32,63,0.03)]">
          <div className="min-h-[52px] px-3.5 py-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <FileText className="w-4 h-4 text-[#0E9AA7] shrink-0" />
              <div className="min-w-0">
                <div className="text-[14px] font-semibold text-[#04203F] leading-tight">
                  Changelog
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  All versions, newest first
                </div>
              </div>
            </div>
            <span className="text-[11px] font-semibold text-slate-500 shrink-0">
              {changelogs.length} {changelogs.length === 1 ? 'release' : 'releases'}
            </span>
          </div>

          {changelogs.length === 0 ? (
            <div className="min-h-[52px] px-3.5 py-3 flex items-center text-[12px] text-slate-500">
              No release notes yet
            </div>
          ) : (
            changelogs.map((log) => {
              const isExpanded = !!expandedChangelogIds[log.id];
              const parsedItems = parseChangelogItems(log.description, log.releaseType);

              return (
                <div key={log.id}>
                  <button
                    type="button"
                    onClick={() => toggleChangelog(log.id)}
                    aria-expanded={isExpanded}
                    className="w-full min-h-[54px] px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-50/80 active:bg-slate-100/70 cursor-pointer transition-colors motion-reduce:transition-none"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-[14px] font-semibold text-[#04203F] font-mono">
                          v{log.version}
                        </span>
                        <span className="text-[11px] font-semibold uppercase text-slate-500">
                          {log.releaseType || 'minor'}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-500 truncate mt-0.5">
                        {log.title} • {formatShortDate(log.publishedAt)}
                      </p>
                    </div>
                    <ChevronDown
                      className={`w-4 h-4 text-slate-400 shrink-0 transition-transform motion-reduce:transition-none ${
                        isExpanded ? 'rotate-180 text-[#0E9AA7]' : ''
                      }`}
                    />
                  </button>

                  {isExpanded && (
                    <div className="px-3.5 py-3 bg-slate-50/70 border-t border-slate-100 space-y-2.5">
                      {parsedItems.length === 0 ? (
                        <p className="text-[12px] text-slate-500">No release notes yet</p>
                      ) : (
                        <ul className="space-y-1.5">
                          {parsedItems.map((item, idx) => (
                            <li
                              key={`${log.id}-pt-${idx}`}
                              className="flex items-start gap-2 text-[12px] text-slate-700 leading-snug"
                            >
                              <span
                                className={`text-[10px] font-bold px-1.5 py-0.5 rounded-[6px] shrink-0 mt-0.5 ${getTagClasses(
                                  item.tag
                                )}`}
                              >
                                {item.tag}
                              </span>
                              <span>{item.text}</span>
                            </li>
                          ))}
                        </ul>
                      )}

                      <div className="pt-1">
                        <button
                          type="button"
                          onClick={() => {
                            triggerHaptic('light');
                            setSelectedReleaseNote(log);
                          }}
                          className="h-[36px] px-3 rounded-[12px] bg-white hover:bg-slate-100 text-[#04203F] text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors motion-reduce:transition-none"
                        >
                          <span>Open release notes</span>
                          <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* 3. Update History (installed versions with dates seen on this device) */}
        <div className="bg-white/80 backdrop-blur-xl border border-slate-200/80 rounded-[12px] divide-y divide-slate-100 shadow-[0_2px_10px_rgba(4,32,63,0.03)]">
          <div className="min-h-[52px] px-3.5 py-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <History className="w-4 h-4 text-[#0E9AA7] shrink-0" />
              <div className="min-w-0">
                <div className="text-[14px] font-semibold text-[#04203F] leading-tight">
                  Update History
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  Installed versions seen on this device
                </div>
              </div>
            </div>
          </div>

          {versionHistory.length === 0 ? (
            <div className="min-h-[52px] px-3.5 py-3 flex items-center text-[12px] text-slate-500">
              No install history recorded yet
            </div>
          ) : (
            versionHistory.map((entry, idx) => {
              const isCurrent =
                entry.version === INSTALLED_VERSION &&
                (entry.buildNumber || INSTALLED_BUILD_NUMBER) === INSTALLED_BUILD_NUMBER;
              return (
                <div
                  key={`${entry.version}-${entry.buildNumber || idx}`}
                  className="min-h-[52px] px-3.5 py-2.5 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="text-[14px] font-semibold text-[#04203F] leading-tight">
                      v{entry.version}
                      {entry.buildNumber ? ` (Build ${entry.buildNumber})` : ''}
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      First seen {formatShortDate(entry.firstSeenAt)} • Last seen{' '}
                      {formatShortDate(entry.lastSeenAt)}
                    </div>
                  </div>
                  {isCurrent && (
                    <span className="text-[11px] font-semibold text-[#0E9AA7] shrink-0">
                      Current
                    </span>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* ==========================================
          SECTION C — PREFERENCES AND INFO
         ========================================== */}
      <section aria-labelledby="section-prefs-heading" className="space-y-2.5">
        <h2
          id="section-prefs-heading"
          className="text-[13px] font-bold text-[#04203F] px-0.5 tracking-tight"
        >
          Preferences &amp; Info
        </h2>

        {/* 4. Automatic Update Preference */}
        <div className="bg-white/80 backdrop-blur-xl border border-slate-200/80 rounded-[12px] p-3.5 space-y-2.5 shadow-[0_2px_10px_rgba(4,32,63,0.03)]">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[14px] font-semibold text-[#04203F] leading-tight">
                Automatic Update Preference
              </div>
              <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">
                APK builds cannot update themselves; choose how update alerts appear.
              </p>
            </div>
            {savingUpdatePref && (
              <Loader2 className="w-4 h-4 text-[#0E9AA7] animate-spin motion-reduce:animate-none shrink-0" />
            )}
          </div>

          <div
            role="radiogroup"
            aria-label="Automatic Update Preference"
            className="grid grid-cols-3 gap-1 bg-slate-100 p-1 rounded-[12px]"
          >
            {UPDATE_PREF_OPTIONS.map((option) => {
              const active = updatePref === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => handleSelectUpdatePreference(option.value)}
                  disabled={savingUpdatePref}
                  className={`min-h-[38px] min-w-0 px-1.5 py-1.5 rounded-[10px] text-[11px] font-semibold leading-tight text-center transition-all motion-reduce:transition-none cursor-pointer ${
                    active
                      ? 'bg-white text-[#04203F] shadow-xs'
                      : 'text-slate-600 hover:text-[#04203F]'
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* 5. App Information */}
        <div className="bg-white/80 backdrop-blur-xl border border-slate-200/80 rounded-[12px] divide-y divide-slate-100 shadow-[0_2px_10px_rgba(4,32,63,0.03)]">
          <div className="min-h-[52px] px-3.5 py-2.5 flex items-center gap-2">
            <Info className="w-4 h-4 text-[#0E9AA7] shrink-0" />
            <span className="text-[14px] font-semibold text-[#04203F]">App Information</span>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[#04203F] shrink-0">App Name</span>
            <span className="min-w-0 flex-1 text-[12px] text-slate-600 font-medium truncate text-right">
              {APP_NAME}
            </span>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[#04203F] shrink-0">Version</span>
            <span className="min-w-0 flex-1 text-[12px] font-mono text-slate-600 truncate text-right">
              v{INSTALLED_VERSION}
            </span>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[#04203F] shrink-0">Build</span>
            <span className="min-w-0 flex-1 text-[12px] font-mono text-slate-600 truncate text-right">
              {INSTALLED_BUILD_NUMBER}
            </span>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[#04203F] shrink-0">Package ID</span>
            <span className="min-w-0 flex-1 text-[12px] font-mono text-slate-600 truncate text-right">
              {PACKAGE_ID}
            </span>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[#04203F] shrink-0">Release Channel</span>
            <span className="min-w-0 flex-1 text-[12px] text-slate-600 truncate text-right">
              {releaseChannelDisplay}
            </span>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[#04203F] shrink-0">Build Date</span>
            <span className="min-w-0 flex-1 text-[12px] text-slate-600 truncate text-right">
              {buildDateDisplay}
            </span>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[#04203F] shrink-0">Company</span>
            <span className="min-w-0 flex-1 text-[12px] text-slate-600 font-medium truncate text-right">
              {COMPANY_NAME}
            </span>
          </div>

          <a
            href={`mailto:${supportEmail}`}
            className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2 hover:bg-slate-50/70 transition-colors motion-reduce:transition-none"
          >
            <span className="text-[14px] font-medium text-[#04203F] inline-flex items-center gap-1.5 shrink-0">
              <Mail className="w-3.5 h-3.5 text-slate-400" />
              <span>Support Email</span>
            </span>
            <span className="min-w-0 flex-1 text-[12px] text-[#0E9AA7] font-medium truncate text-right">
              {supportEmail}
            </span>
          </a>

          <a
            href={`tel:${supportPhone}`}
            className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2 hover:bg-slate-50/70 transition-colors motion-reduce:transition-none"
          >
            <span className="text-[14px] font-medium text-[#04203F] inline-flex items-center gap-1.5 shrink-0">
              <Phone className="w-3.5 h-3.5 text-slate-400" />
              <span>Support Contact</span>
            </span>
            <span className="min-w-0 flex-1 text-[12px] font-mono text-[#0E9AA7] font-medium truncate text-right">
              {supportPhone}
            </span>
          </a>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[14px] font-medium text-[#04203F] leading-tight">App Tour</div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                Replay the 5-step walkthrough
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                triggerHaptic('medium');
                triggerOnboardingReplay();
              }}
              className="h-[36px] px-3 rounded-[12px] bg-slate-100 hover:bg-slate-200/80 text-[#04203F] text-[12px] font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors motion-reduce:transition-none"
            >
              <Compass className="w-3.5 h-3.5 text-[#0E9AA7]" />
              <span>Replay</span>
            </button>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[14px] font-medium text-[#04203F] leading-tight">
                Share {APP_NAME}
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                Share download link with resellers
              </div>
            </div>
            <button
              type="button"
              onClick={handleShareApp}
              className="h-[36px] px-3 rounded-[12px] bg-slate-100 hover:bg-slate-200/80 text-[#04203F] text-[12px] font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors motion-reduce:transition-none"
            >
              <Share2 className="w-3.5 h-3.5 text-[#0E9AA7]" />
              <span>Share</span>
            </button>
          </div>
        </div>

        {/* 6. Device Information */}
        <div className="bg-white/80 backdrop-blur-xl border border-slate-200/80 rounded-[12px] divide-y divide-slate-100 shadow-[0_2px_10px_rgba(4,32,63,0.03)]">
          <div className="min-h-[56px] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[14px] font-semibold text-[#04203F] leading-tight">
                Device Information
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                Runtime diagnostics (personal IDs hidden)
              </div>
            </div>

            <button
              type="button"
              onClick={handleCopyForSupport}
              disabled={!deviceInfo}
              className="h-[36px] px-3 rounded-[12px] bg-slate-100 hover:bg-slate-200/80 text-[#04203F] text-[12px] font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50 transition-colors motion-reduce:transition-none"
            >
              {copiedField === 'support' ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 text-[#0E9AA7]" />
                  <span>Copy for support</span>
                </>
              )}
            </button>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[#04203F] shrink-0">Device Model</span>
            <span className="min-w-0 flex-1 text-[12px] text-slate-600 truncate text-right">
              {deviceInfo?.deviceModel || 'Unavailable'}
            </span>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[#04203F] shrink-0">Manufacturer</span>
            <span className="min-w-0 flex-1 text-[12px] text-slate-600 truncate text-right">
              {deviceInfo?.manufacturer || 'Unavailable'}
            </span>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[#04203F] shrink-0">OS &amp; Version</span>
            <span className="min-w-0 flex-1 text-[12px] text-slate-600 truncate text-right">
              {deviceInfo?.osAndVersion || 'Unavailable'}
            </span>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[#04203F] shrink-0">App Version</span>
            <span className="min-w-0 flex-1 text-[12px] font-mono text-slate-600 truncate text-right">
              {deviceInfo?.appVersion || `v${INSTALLED_VERSION} (${INSTALLED_BUILD_NUMBER})`}
            </span>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[#04203F] shrink-0">Screen Size</span>
            <span className="min-w-0 flex-1 text-[12px] font-mono text-slate-600 truncate text-right">
              {deviceInfo?.screenSize || 'Unavailable'}
            </span>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[#04203F] shrink-0">Language</span>
            <span className="min-w-0 flex-1 text-[12px] text-slate-600 truncate text-right">
              {deviceInfo?.language || 'en-US'}
            </span>
          </div>

          <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
            <span className="text-[14px] font-medium text-[#04203F] shrink-0">Network Type</span>
            <span className="min-w-0 flex-1 text-[12px] text-slate-600 truncate text-right">
              {deviceInfo?.networkType || 'Online'}
            </span>
          </div>

          {deviceInfo?.storageFree && (
            <div className="min-h-[52px] px-3.5 py-2 flex items-center justify-between gap-2">
              <span className="text-[14px] font-medium text-[#04203F] shrink-0">Storage Free</span>
              <span className="min-w-0 flex-1 text-[12px] text-slate-600 truncate text-right">
                {deviceInfo.storageFree}
              </span>
            </div>
          )}
        </div>

        {/* 7. Clear App Cache */}
        <div className="bg-white/80 backdrop-blur-xl border border-slate-200/80 rounded-[12px] px-3.5 py-2.5 min-h-[56px] flex flex-wrap items-center justify-between gap-2.5 shadow-[0_2px_10px_rgba(4,32,63,0.03)]">
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold text-[#04203F] leading-tight">
              Clear App Cache
            </div>
            <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">
              {lastCacheResult
                ? lastCacheResult.cachesDeleted + lastCacheResult.storageItemsRemoved > 0
                  ? `Cleared ${lastCacheResult.formattedFreed} (${
                      lastCacheResult.cachesDeleted + lastCacheResult.storageItemsRemoved
                    } items removed)`
                  : '0 KB cleared (cache already clean)'
                : 'Removes cached assets and temp drafts older than 7 days.'}
            </p>
          </div>

          <button
            type="button"
            onClick={() => {
              triggerHaptic('light');
              setIsClearCacheSheetOpen(true);
            }}
            className="h-[38px] px-3.5 rounded-[12px] bg-amber-50 hover:bg-amber-100 text-amber-800 text-[12px] font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors motion-reduce:transition-none"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Clear Cache</span>
          </button>
        </div>
      </section>

      {/* ==========================================
          CLEAR APP CACHE CONFIRM SHEET
         ========================================== */}
      <AnimatePresence>
        {isClearCacheSheetOpen && (
          <div
            className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center bg-slate-900/50 backdrop-blur-xs p-0 sm:p-4"
            onClick={(e) => {
              if (e.target === e.currentTarget && !isClearingCache) {
                setIsClearCacheSheetOpen(false);
              }
            }}
          >
            <motion.div
              role="dialog"
              aria-modal="true"
              aria-labelledby="clear-cache-sheet-title"
              initial={prefersReducedMotion ? false : { y: 24, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={prefersReducedMotion ? { opacity: 0 } : { y: 24, opacity: 0 }}
              transition={{ duration: prefersReducedMotion ? 0 : 0.18 }}
              className="w-full sm:max-w-md bg-white rounded-t-[12px] sm:rounded-[12px] border border-slate-200 p-4 pb-[calc(env(safe-area-inset-bottom,0px)+1rem)] shadow-2xl space-y-3.5"
            >
              <div className="w-10 h-1 bg-slate-200 rounded-full mx-auto sm:hidden" />

              <div className="flex items-start justify-between gap-2.5">
                <div className="flex items-start gap-2.5">
                  <div className="w-9 h-9 rounded-[12px] bg-amber-50 text-amber-700 flex items-center justify-center shrink-0">
                    <Trash2 className="w-4 h-4" />
                  </div>
                  <div>
                    <h3
                      id="clear-cache-sheet-title"
                      className="text-[16px] font-bold text-[#04203F] leading-tight"
                    >
                      Clear App Cache?
                    </h3>
                    <p className="text-[12px] text-slate-600 mt-1 leading-snug">
                      This clears offline browser/service-worker caches and temporary image or draft
                      data older than 7 days.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => !isClearingCache && setIsClearCacheSheetOpen(false)}
                  className="w-9 h-9 rounded-[12px] text-slate-400 hover:text-slate-700 hover:bg-slate-100 flex items-center justify-center shrink-0 cursor-pointer"
                  aria-label="Close confirm sheet"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="bg-slate-50 rounded-[12px] px-3 py-2.5 flex items-start gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                <p className="text-[11px] text-slate-600 leading-snug">
                  Preserved safely: your login session, App Lock PIN, and notification preferences
                  will not be removed.
                </p>
              </div>

              <div className="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  disabled={isClearingCache}
                  onClick={() => setIsClearCacheSheetOpen(false)}
                  className="h-[40px] px-3 rounded-[12px] bg-slate-100 hover:bg-slate-200 text-[#04203F] text-[13px] font-semibold cursor-pointer transition-colors motion-reduce:transition-none"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isClearingCache}
                  onClick={handleConfirmClearCache}
                  className="h-[40px] px-3 rounded-[12px] bg-amber-600 hover:bg-amber-700 text-white text-[13px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60 transition-colors motion-reduce:transition-none"
                >
                  {isClearingCache && (
                    <Loader2 className="w-4 h-4 animate-spin motion-reduce:animate-none" />
                  )}
                  <span>{isClearingCache ? 'Clearing...' : 'Clear Cache'}</span>
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
};
