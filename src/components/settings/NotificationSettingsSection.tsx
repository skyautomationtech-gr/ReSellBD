import React, { useCallback, useEffect, useRef, useState } from 'react';
import { doc, serverTimestamp, updateDoc } from 'firebase/firestore';
import {
  AlertCircle,
  ArrowUpRight,
  Bell,
  BellOff,
  Check,
  CheckCircle2,
  Clock,
  Coins,
  DownloadCloud,
  Eye,
  Lock,
  Mail,
  Megaphone,
  Moon,
  PackageCheck,
  PackagePlus,
  Play,
  Radio,
  RefreshCw,
  Send,
  ShieldCheck,
  ShoppingBag,
  Smartphone,
  Sparkles,
  Vibrate,
  Volume2,
  Wallet,
  X,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { auth, db } from '../../lib/firebase';
import { getApiBaseUrl } from '../../lib/emailOtpService';
import {
  NotificationSoundId,
  UserNotificationPrefs,
  UserProfile,
} from '../../types';
import {
  checkPushNotificationPermission,
  requestAndRegisterPushNotifications,
} from '../../lib/pushNotifications';
import {
  BUNDLED_NOTIFICATION_SOUNDS,
  cacheNotificationPrefs,
  getResolvedNotificationPrefs,
  playNotificationTone,
  toLegacyNotificationPreferences,
} from '../../lib/notificationPrefs';
import { triggerHaptic } from '../../lib/nativeFeedback';
import { useScrollToTop } from '../../utils/scrollToTop';
import { PageHeader } from '../common/PageHeader';

export type NotificationFocusTarget =
  | 'master'
  | 'types'
  | 'channels'
  | 'sound'
  | 'quiet_hours'
  | 'test';

interface NotificationSettingsSectionProps {
  user: UserProfile;
  canAccessFullApp?: boolean;
  onOpenLockedModal?: (featureName?: string) => void;
  onRefreshUser?: () => void;
  onBack?: () => void;
  hideHeader?: boolean;
  initialFocusTarget?: NotificationFocusTarget | null;
  onConsumeFocusTarget?: () => void;
}

type TypeRowConfig = {
  key:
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
  title: string;
  subtitle: string;
  icon: React.ElementType;
  toneClass: string;
};

const NOTIFICATION_TYPE_ROWS: TypeRowConfig[] = [
  {
    key: 'newOrder',
    title: 'New Order',
    subtitle: 'Confirmation when a new order is placed',
    icon: ShoppingBag,
    toneClass: 'bg-teal-50 text-[#0E9AA7] border-teal-200/70',
  },
  {
    key: 'orderStatus',
    title: 'Order Status',
    subtitle: 'Packing, dispatch, delivery & return updates',
    icon: PackageCheck,
    toneClass: 'bg-indigo-50 text-indigo-600 border-indigo-200/70',
  },
  {
    key: 'commission',
    title: 'Commission',
    subtitle: 'Instant alert when profit is credited',
    icon: Coins,
    toneClass: 'bg-emerald-50 text-emerald-600 border-emerald-200/70',
  },
  {
    key: 'wallet',
    title: 'Wallet',
    subtitle: 'Deposits, balance adjustments & refunds',
    icon: Wallet,
    toneClass: 'bg-sky-50 text-sky-600 border-sky-200/70',
  },
  {
    key: 'withdrawal',
    title: 'Withdrawal',
    subtitle: 'Payout request approvals & transfers',
    icon: ArrowUpRight,
    toneClass: 'bg-teal-50 text-teal-700 border-teal-200/70',
  },
  {
    key: 'newProduct',
    title: 'New Product',
    subtitle: 'Fresh wholesale catalog arrivals',
    icon: PackagePlus,
    toneClass: 'bg-blue-50 text-blue-600 border-blue-200/70',
  },
  {
    key: 'productAvailability',
    title: 'Product Availability',
    subtitle: 'Restocks and low-stock item alerts',
    icon: RefreshCw,
    toneClass: 'bg-cyan-50 text-cyan-700 border-cyan-200/70',
  },
  {
    key: 'importantNotice',
    title: 'Important Notice',
    subtitle: 'Operational updates & policy alerts',
    icon: Megaphone,
    toneClass: 'bg-rose-50 text-rose-600 border-rose-200/70',
  },
  {
    key: 'announcement',
    title: 'Announcement',
    subtitle: 'General platform news & broadcasts',
    icon: Radio,
    toneClass: 'bg-violet-50 text-violet-600 border-violet-200/70',
  },
  {
    key: 'appUpdate',
    title: 'App Update',
    subtitle: 'New app releases & feature improvements',
    icon: DownloadCloud,
    toneClass: 'bg-slate-100 text-slate-700 border-slate-200/80',
  },
  {
    key: 'promotional',
    title: 'Promotional',
    subtitle: 'Seasonal campaigns, bonuses & special offers',
    icon: Sparkles,
    toneClass: 'bg-teal-50 text-[#0E9AA7] border-teal-200/70',
  },
];

export const NotificationSettingsSection: React.FC<NotificationSettingsSectionProps> = ({
  user,
  canAccessFullApp = true,
  onOpenLockedModal,
  onRefreshUser,
  onBack,
  hideHeader = false,
  initialFocusTarget = null,
  onConsumeFocusTarget,
}) => {
  const prefersReducedMotion = useReducedMotion();
  const isRestricted = !canAccessFullApp || user.status === 'pending';

  useScrollToTop([]);

  const [permissionStatus, setPermissionStatus] = useState<
    'granted' | 'denied' | 'prompt' | 'loading'
  >('loading');
  const [isInitialSync, setIsInitialSync] = useState(true);
  const [isRequestingPermission, setIsRequestingPermission] = useState(false);
  const [showPermissionHelp, setShowPermissionHelp] = useState(false);

  const [prefs, setPrefs] = useState<UserNotificationPrefs>(() => {
    const resolved = getResolvedNotificationPrefs(user);
    cacheNotificationPrefs(user.uid, resolved, false);
    return resolved;
  });

  const [showDisableAllConfirm, setShowDisableAllConfirm] = useState(false);
  const [saveError, setSaveError] = useState<{
    message: string;
    failedPrefs: UserNotificationPrefs;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<{
    text: string;
    type: 'success' | 'info' | 'error';
  } | null>(null);
  const [previewingSoundId, setPreviewingSoundId] = useState<NotificationSoundId | null>(null);
  const [isTestingPush, setIsTestingPush] = useState(false);
  const [localTestPreview, setLocalTestPreview] = useState<{
    id: number;
    title: string;
    body: string;
    soundName: string;
  } | null>(null);

  const masterRef = useRef<HTMLDivElement | null>(null);
  const typesRef = useRef<HTMLDivElement | null>(null);
  const channelsRef = useRef<HTMLDivElement | null>(null);
  const soundRef = useRef<HTMLDivElement | null>(null);
  const quietHoursRef = useRef<HTMLDivElement | null>(null);
  const testRef = useRef<HTMLDivElement | null>(null);

  // Sync from user prop updates
  useEffect(() => {
    const resolved = getResolvedNotificationPrefs(user);
    setPrefs(resolved);
    cacheNotificationPrefs(user.uid, resolved, false);
  }, [user]);

  // Initial permission check
  useEffect(() => {
    let active = true;
    const init = async () => {
      try {
        const perm = await checkPushNotificationPermission();
        if (active) setPermissionStatus(perm);
      } catch {
        if (active) setPermissionStatus('prompt');
      } finally {
        if (active) setIsInitialSync(false);
      }
    };
    init();
    return () => {
      active = false;
    };
  }, []);

  // Optional hub search focus scroll
  useEffect(() => {
    if (!initialFocusTarget) return;
    const map: Record<NotificationFocusTarget, React.RefObject<HTMLDivElement | null>> = {
      master: masterRef,
      types: typesRef,
      channels: channelsRef,
      sound: soundRef,
      quiet_hours: quietHoursRef,
      test: testRef,
    };
    const target = map[initialFocusTarget]?.current;
    if (target) {
      target.scrollIntoView({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'center',
      });
    }
    if (onConsumeFocusTarget) onConsumeFocusTarget();
  }, [initialFocusTarget, onConsumeFocusTarget, prefersReducedMotion]);

  const showToast = useCallback(
    (text: string, type: 'success' | 'info' | 'error' = 'success') => {
      setToast({ text, type });
      window.setTimeout(() => {
        setToast((prev) => (prev?.text === text ? null : prev));
      }, 2800);
    },
    []
  );

  const persistPrefs = useCallback(
    async (
      nextPrefs: UserNotificationPrefs,
      previousPrefs: UserNotificationPrefs,
      successText = 'Saved'
    ) => {
      setSaveError(null);
      setPrefs(nextPrefs);
      cacheNotificationPrefs(user.uid, nextPrefs, true);
      setSaving(true);

      try {
        await updateDoc(doc(db, 'users', user.uid), {
          notificationPrefs: {
            ...nextPrefs,
            updatedAt: serverTimestamp(),
          },
          notificationPreferences: toLegacyNotificationPreferences(nextPrefs),
        });
        showToast(successText, 'success');
        if (onRefreshUser) onRefreshUser();
      } catch (err) {
        console.error('Failed to save notificationPrefs:', err);
        setPrefs(previousPrefs);
        cacheNotificationPrefs(user.uid, previousPrefs, true);
        setSaveError({
          message: 'Could not sync preferences to server. Check your connection.',
          failedPrefs: nextPrefs,
        });
        showToast('Failed to save setting', 'error');
      } finally {
        setSaving(false);
      }
    },
    [user.uid, onRefreshUser, showToast]
  );

  const handleRetrySave = async () => {
    if (!saveError) return;
    const current = prefs;
    await persistPrefs(saveError.failedPrefs, current, 'Preferences synced');
  };

  const guardEditable = (): boolean => {
    if (isRestricted) {
      if (onOpenLockedModal) onOpenLockedModal('Notification Settings');
      return false;
    }
    return true;
  };

  // Master switch handler (confirm when turning off)
  const handleToggleMaster = () => {
    if (!guardEditable()) return;
    triggerHaptic('light');
    if (prefs.masterEnabled) {
      setShowDisableAllConfirm(true);
      return;
    }
    const nextPrefs: UserNotificationPrefs = { ...prefs, masterEnabled: true };
    persistPrefs(nextPrefs, prefs, 'All notifications enabled');
  };

  const handleConfirmDisableAll = () => {
    setShowDisableAllConfirm(false);
    triggerHaptic('medium');
    const nextPrefs: UserNotificationPrefs = { ...prefs, masterEnabled: false };
    persistPrefs(nextPrefs, prefs, 'Optional notifications paused');
  };

  const handleToggleBoolean = async (
    key: keyof UserNotificationPrefs,
    label?: string
  ) => {
    if (!guardEditable()) return;
    if (!prefs.masterEnabled) {
      showToast('Turn on notifications above to edit this option.', 'info');
      return;
    }

    triggerHaptic('light');
    const nextVal = !Boolean(prefs[key]);
    const nextPrefs: UserNotificationPrefs = {
      ...prefs,
      [key]: nextVal,
    };

    // When turning Push ON and permission isn't granted yet, prompt cleanly
    if (key === 'push' && nextVal && permissionStatus !== 'granted') {
      if (permissionStatus === 'denied') {
        setShowPermissionHelp(true);
      } else {
        setIsRequestingPermission(true);
        try {
          await requestAndRegisterPushNotifications(user.uid);
          const updatedPerm = await checkPushNotificationPermission();
          setPermissionStatus(updatedPerm);
          if (updatedPerm === 'denied') {
            setShowPermissionHelp(true);
          }
        } finally {
          setIsRequestingPermission(false);
        }
      }
    }

    if (key === 'vibration' && nextVal && typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      try {
        navigator.vibrate(60);
      } catch {}
    }

    await persistPrefs(
      nextPrefs,
      prefs,
      label ? `${label} ${nextVal ? 'enabled' : 'disabled'}` : 'Saved'
    );
  };

  const handleSelectSound = async (soundId: NotificationSoundId) => {
    if (!guardEditable()) return;
    if (!prefs.masterEnabled || !prefs.sound) return;

    triggerHaptic('light');
    setPreviewingSoundId(soundId);
    playNotificationTone(soundId, { playAudio: true, vibrate: false });
    window.setTimeout(() => {
      setPreviewingSoundId((curr) => (curr === soundId ? null : curr));
    }, 650);

    if (prefs.soundId === soundId) return;
    const nextPrefs: UserNotificationPrefs = { ...prefs, soundId };
    await persistPrefs(nextPrefs, prefs, 'Notification sound updated');
  };

  const handlePreviewSoundOnly = (
    e: React.MouseEvent,
    soundId: NotificationSoundId
  ) => {
    e.stopPropagation();
    triggerHaptic('light');
    setPreviewingSoundId(soundId);
    playNotificationTone(soundId, { playAudio: true, vibrate: false });
    window.setTimeout(() => {
      setPreviewingSoundId((curr) => (curr === soundId ? null : curr));
    }, 650);
  };

  const handleQuietTimeChange = async (
    field: 'quietHoursStart' | 'quietHoursEnd',
    value: string
  ) => {
    if (!guardEditable() || !prefs.masterEnabled) return;
    const nextPrefs: UserNotificationPrefs = { ...prefs, [field]: value };
    await persistPrefs(nextPrefs, prefs, 'Quiet hours updated');
  };

  const handleEnablePushPermission = async () => {
    if (!guardEditable()) return;
    triggerHaptic('medium');
    setIsRequestingPermission(true);
    try {
      const granted = await requestAndRegisterPushNotifications(user.uid);
      const updated = await checkPushNotificationPermission();
      setPermissionStatus(updated);
      if (granted || updated === 'granted') {
        setShowPermissionHelp(false);
        if (!prefs.push) {
          await persistPrefs({ ...prefs, push: true }, prefs, 'Push notifications enabled');
        } else {
          showToast('Push notifications enabled!', 'success');
          if (onRefreshUser) onRefreshUser();
        }
      } else if (updated === 'denied') {
        setShowPermissionHelp(true);
        showToast('Permission is blocked in browser/device settings.', 'info');
      }
    } catch (err) {
      console.error('Permission request failed:', err);
      showToast('Could not request push permission', 'error');
    } finally {
      setIsRequestingPermission(false);
    }
  };

  const handleSendTestNotification = async () => {
    if (!guardEditable()) return;
    triggerHaptic('medium');
    setIsTestingPush(true);

    const previewTitle = 'ReSellBD Test Alert';
    const fullBody = 'Notifications, sound, and lock screen preview are configured properly.';
    const displayBody = prefs.preview
      ? fullBody
      : 'Preview hidden — open ReSellBD to view details.';

    try {
      // Play selected local sound/vibration if enabled
      if (prefs.sound || prefs.vibration) {
        playNotificationTone(prefs.soundId, {
          playAudio: prefs.sound,
          vibrate: prefs.vibration,
        });
      }

      // Show native browser notification if allowed & push channel active
      if (
        prefs.push &&
        typeof window !== 'undefined' &&
        'Notification' in window &&
        Notification.permission === 'granted'
      ) {
        try {
          new Notification(previewTitle, {
            body: displayBody,
            icon: '/favicon.png',
          });
        } catch {}
      }

      // Send test push via authenticated server route
      try {
        const currentUser = auth.currentUser;
        if (!currentUser) {
          showToast('Please sign in again to send a test notification.', 'error');
          return;
        }

        const sendOnce = async (forceRefresh: boolean): Promise<Response> => {
          const idToken = await currentUser.getIdToken(forceRefresh);
          return fetch(`${getApiBaseUrl()}/api/notifications/test`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            credentials: 'same-origin',
            body: JSON.stringify({
              title: previewTitle,
              body: fullBody,
            }),
          });
        };

        let resp = await sendOnce(false);
        if (resp.status === 401) {
          resp = await sendOnce(true);
        }

        const data = await resp.json().catch(() => ({}));
        if (resp.ok && data?.ok) {
          const sentCount = Number(data.sent || 0);
          showToast(
            data.message || `Test notification sent to ${sentCount} device(s).`,
            sentCount > 0 ? 'success' : 'info'
          );
          return;
        }

        if (data?.code === 'no_token') {
          showToast(
            data.message || 'No device is registered for notifications yet.',
            'info'
          );
          return;
        }

        if (data?.message) {
          showToast(data.message, 'error');
          return;
        }
      } catch (apiErr) {
        console.debug('Test notification request fallback to local preview:', apiErr);
      }

      const activeSoundName =
        BUNDLED_NOTIFICATION_SOUNDS.find((s) => s.id === prefs.soundId)?.name || 'Sky Chime';

      setLocalTestPreview({
        id: Date.now(),
        title: previewTitle,
        body: displayBody,
        soundName: prefs.sound ? activeSoundName : 'Muted',
      });
      window.setTimeout(() => {
        setLocalTestPreview((curr) => (curr && Date.now() - curr.id >= 4800 ? null : curr));
      }, 5000);

      showToast(
        prefs.preview
          ? 'Local test notification displayed'
          : 'Local test displayed (lock-screen preview hidden)',
        'info'
      );
    } finally {
      setIsTestingPush(false);
    }
  };

  const controlsDimmed = !prefs.masterEnabled || isRestricted;

  if (isInitialSync) {
    return (
      <div className="space-y-3" aria-busy="true" aria-label="Loading notification settings">
        {!hideHeader && (
          <PageHeader title="Notification Settings" onBack={onBack} />
        )}
        <div className="bg-white/85 backdrop-blur-md border border-slate-200/80 rounded-[12px] p-3.5 space-y-2.5 animate-pulse">
          <div className="h-4 w-40 bg-slate-200 rounded" />
          <div className="h-3 w-56 bg-slate-100 rounded" />
        </div>
        <div className="bg-white/85 backdrop-blur-md border border-slate-200/80 rounded-[12px] divide-y divide-slate-100 animate-pulse">
          {[1, 2, 3, 4, 5].map((idx) => (
            <div key={idx} className="h-[50px] px-3.5 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-[10px] bg-slate-100" />
                <div className="space-y-1.5">
                  <div className="h-3.5 w-28 bg-slate-200 rounded" />
                  <div className="h-2.5 w-40 bg-slate-100 rounded" />
                </div>
              </div>
              <div className="w-10 h-6 rounded-full bg-slate-200" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3.5">
      {!hideHeader && (
        <PageHeader
          title="Notification Settings"
          subtitle="Manage alert types, channels, sound & quiet hours"
          onBack={onBack}
        />
      )}

      {/* Floating Feedback Toast */}
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: -10 }}
            transition={{ duration: 0.16 }}
            className={`fixed top-4 left-1/2 -translate-x-1/2 z-50 px-3.5 py-1.5 rounded-full text-[12px] font-semibold shadow-lg flex items-center gap-1.5 max-w-[calc(100vw-24px)] ${
              toast.type === 'error'
                ? 'bg-rose-600 text-white'
                : toast.type === 'info'
                ? 'bg-[#04203F] text-white border border-slate-700'
                : 'bg-[#04203F] text-white border border-teal-500/30'
            }`}
          >
            {toast.type === 'error' ? (
              <AlertCircle className="w-3.5 h-3.5 text-rose-200 shrink-0" />
            ) : (
              <CheckCircle2 className="w-3.5 h-3.5 text-[#3DD055] shrink-0" />
            )}
            <span className="truncate">{toast.text}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Pending / Restricted Info (Light Glass Neutral — No Yellow Banner) */}
      {isRestricted && (
        <div className="bg-slate-50/90 backdrop-blur-md border border-slate-200/90 rounded-[12px] p-3 flex items-start gap-2.5">
          <div className="w-9 h-9 rounded-[10px] bg-slate-200/70 text-slate-700 flex items-center justify-center shrink-0">
            <Lock className="w-4 h-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h4 className="text-[14px] font-semibold text-[#04203F] leading-tight">
              Notification Preferences Locked
            </h4>
            <p className="text-[11.5px] text-slate-500 mt-0.5 leading-snug">
              Default notifications stay active until your reseller account is approved.
            </p>
          </div>
        </div>
      )}

      {/* Save Error Banner with Retry */}
      {saveError && (
        <div className="bg-rose-50/90 backdrop-blur-md border border-rose-200 rounded-[12px] px-3.5 py-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <p className="text-[12px] font-medium text-rose-800 truncate">
              {saveError.message}
            </p>
          </div>
          <button
            type="button"
            onClick={handleRetrySave}
            disabled={saving}
            className="h-9 px-3 rounded-[10px] bg-rose-600 hover:bg-rose-700 text-white text-[12px] font-semibold shrink-0 cursor-pointer active:scale-95 transition-all"
          >
            Retry
          </button>
        </div>
      )}

      {/* SECTION A — MASTER SWITCH */}
      <div ref={masterRef} className="space-y-1.5">
        <div className="flex items-center justify-between px-0.5">
          <h3 className="text-[13px] font-semibold text-slate-600">
            All Notifications
          </h3>
          {saving && (
            <span className="text-[11px] font-medium text-[#0E9AA7]">Saving…</span>
          )}
        </div>
        <div className="bg-white/85 backdrop-blur-md border border-slate-200/80 rounded-[12px] shadow-2xs overflow-hidden">
          <CompactToggleRow
            title="Enable All Notifications"
            subtitle={
              prefs.masterEnabled
                ? 'Receive all selected alerts across channels'
                : 'Optional notifications are currently paused'
            }
            icon={prefs.masterEnabled ? Bell : BellOff}
            toneClass={
              prefs.masterEnabled
                ? 'bg-teal-50 text-[#0E9AA7] border-teal-200/70'
                : 'bg-slate-100 text-slate-500 border-slate-200/80'
            }
            checked={prefs.masterEnabled}
            disabled={isRestricted}
            onToggle={handleToggleMaster}
          />
          <div className="px-3.5 py-2 bg-slate-50/75 border-t border-slate-100 flex items-center gap-2">
            <ShieldCheck className="w-3.5 h-3.5 text-rose-600 shrink-0" />
            <p className="text-[11.5px] text-slate-600 leading-snug">
              Mandatory security &amp; system notices always arrive even when turned off.
            </p>
          </div>
        </div>
      </div>

      {/* SECTION B — TYPES */}
      <div
        ref={typesRef}
        className={`space-y-1.5 transition-opacity duration-200 ${
          controlsDimmed ? 'opacity-50 pointer-events-none' : ''
        }`}
      >
        <div className="flex items-center justify-between px-0.5">
          <h3 className="text-[13px] font-semibold text-slate-600">
            Notification Types
          </h3>
          <span className="text-[11px] font-medium text-slate-400">
            {NOTIFICATION_TYPE_ROWS.filter((r) => prefs[r.key]).length}/
            {NOTIFICATION_TYPE_ROWS.length} active
          </span>
        </div>
        <div className="bg-white/85 backdrop-blur-md border border-slate-200/80 rounded-[12px] shadow-2xs divide-y divide-slate-100 overflow-hidden">
          {NOTIFICATION_TYPE_ROWS.map((row) => (
            <CompactToggleRow
              key={row.key}
              title={row.title}
              subtitle={row.subtitle}
              icon={row.icon}
              toneClass={row.toneClass}
              checked={prefs[row.key]}
              disabled={controlsDimmed}
              onToggle={() => handleToggleBoolean(row.key, row.title)}
            />
          ))}
        </div>
      </div>

      {/* SECTION C — CHANNELS */}
      <div
        ref={channelsRef}
        className={`space-y-1.5 transition-opacity duration-200 ${
          controlsDimmed ? 'opacity-50 pointer-events-none' : ''
        }`}
      >
        <h3 className="text-[13px] font-semibold text-slate-600 px-0.5">
          Delivery Channels
        </h3>
        <div className="bg-white/85 backdrop-blur-md border border-slate-200/80 rounded-[12px] shadow-2xs divide-y divide-slate-100 overflow-hidden">
          {/* Push Notifications Row */}
          <div className="px-3.5 py-2 min-h-[52px] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <div className="w-9 h-9 rounded-[10px] bg-teal-50 text-[#0E9AA7] border border-teal-200/70 flex items-center justify-center shrink-0">
                <Smartphone className="w-[18px] h-[18px]" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[14px] font-medium text-[#04203F] leading-tight">
                    Push Notifications
                  </span>
                  <span
                    className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-md border ${
                      permissionStatus === 'granted'
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200/80'
                        : permissionStatus === 'denied'
                        ? 'bg-rose-50 text-rose-700 border-rose-200/80'
                        : 'bg-slate-100 text-slate-600 border-slate-200/80'
                    }`}
                  >
                    {permissionStatus === 'granted'
                      ? 'Allowed'
                      : permissionStatus === 'denied'
                      ? 'Blocked'
                      : 'Permission needed'}
                  </span>
                </div>
                <p className="text-[11.5px] text-slate-500 truncate mt-0.5">
                  {permissionStatus === 'granted'
                    ? 'Instant alerts delivered to this device'
                    : permissionStatus === 'denied'
                    ? 'Blocked by browser/OS — enable in settings'
                    : 'Allow device notifications to receive push alerts'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {permissionStatus !== 'granted' && (
                <button
                  type="button"
                  onClick={handleEnablePushPermission}
                  disabled={isRequestingPermission || controlsDimmed}
                  className="h-9 px-2.5 rounded-[10px] bg-[#04203F] hover:bg-[#0E9AA7] text-white text-[12px] font-semibold flex items-center gap-1 cursor-pointer active:scale-95 transition-all disabled:opacity-50"
                >
                  {isRequestingPermission ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Check className="w-3.5 h-3.5" />
                  )}
                  <span>Enable</span>
                </button>
              )}
              <ToggleSwitch
                checked={prefs.push}
                disabled={controlsDimmed}
                ariaLabel="Toggle Push Notifications"
                onClick={() => handleToggleBoolean('push', 'Push notifications')}
              />
            </div>
          </div>

          {showPermissionHelp && permissionStatus === 'denied' && (
            <div className="px-3.5 py-2.5 bg-slate-50/80 text-[11.5px] text-slate-600 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[#04203F]">
                  How to unblock browser/device notifications
                </span>
                <button
                  type="button"
                  onClick={() => setShowPermissionHelp(false)}
                  className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                  aria-label="Close permission help"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <p className="leading-snug">
                • Browser: Tap the lock/site-info icon beside the address bar and set Notifications to <strong>Allow</strong>.
              </p>
              <p className="leading-snug">
                • Android/Mobile: Open <strong>Phone Settings → Apps → ReSellBD → Notifications</strong> and turn ON.
              </p>
            </div>
          )}

          {/* Email Notifications Row */}
          <CompactToggleRow
            title="Email Notifications"
            subtitle={
              user.email
                ? `Sent to ${user.email}`
                : 'Uses your registered account email'
            }
            icon={Mail}
            toneClass="bg-blue-50 text-blue-600 border-blue-200/70"
            checked={prefs.email}
            disabled={controlsDimmed}
            onToggle={() => handleToggleBoolean('email', 'Email notifications')}
          />
        </div>
      </div>

      {/* SECTION D — SOUND AND FEEL */}
      <div
        ref={soundRef}
        className={`space-y-1.5 transition-opacity duration-200 ${
          controlsDimmed ? 'opacity-50 pointer-events-none' : ''
        }`}
      >
        <h3 className="text-[13px] font-semibold text-slate-600 px-0.5">
          Sound &amp; Feel
        </h3>
        <div className="bg-white/85 backdrop-blur-md border border-slate-200/80 rounded-[12px] shadow-2xs divide-y divide-slate-100 overflow-hidden">
          {/* Sound Switch */}
          <CompactToggleRow
            title="Sound"
            subtitle="Play alert tone for incoming notifications"
            icon={Volume2}
            toneClass="bg-teal-50 text-[#0E9AA7] border-teal-200/70"
            checked={prefs.sound}
            disabled={controlsDimmed}
            onToggle={() => handleToggleBoolean('sound', 'Notification sound')}
          />

          {/* Notification Sound Picker (5 bundled chimes + preview button) */}
          <div
            className={`px-3.5 py-2.5 space-y-2 transition-opacity ${
              !prefs.sound ? 'opacity-50 pointer-events-none' : ''
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] font-semibold text-[#04203F]">
                Notification Sound
              </span>
              <span className="text-[11px] font-medium text-slate-500">
                Tap tone to select, play to preview
              </span>
            </div>

            <div className="grid grid-cols-1 gap-1.5">
              {BUNDLED_NOTIFICATION_SOUNDS.map((tone) => {
                const isSelected = prefs.soundId === tone.id;
                const isPlaying = previewingSoundId === tone.id;
                return (
                  <div
                    key={tone.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => handleSelectSound(tone.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelectSound(tone.id);
                      }
                    }}
                    className={`min-h-[48px] px-2.5 py-1.5 rounded-[10px] border flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-teal-50/80 border-[#0E9AA7]/60 text-[#04203F]'
                        : 'bg-slate-50/70 hover:bg-slate-100/70 border-slate-200/70 text-slate-700'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <span
                        className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                          isSelected
                            ? 'border-[#0E9AA7] bg-[#0E9AA7] text-white'
                            : 'border-slate-300 bg-white'
                        }`}
                      >
                        {isSelected && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[13.5px] font-medium truncate">
                            {tone.name}
                          </span>
                          {tone.id === 'chime' && (
                            <span className="text-[10px] font-semibold px-1.5 py-0.2 rounded bg-slate-200/80 text-slate-600">
                              Default
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-500 truncate">
                          {tone.subtitle}
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={(e) => handlePreviewSoundOnly(e, tone.id)}
                      aria-label={`Play ${tone.name} preview`}
                      className={`h-9 w-9 rounded-[10px] border flex items-center justify-center shrink-0 transition-all cursor-pointer active:scale-95 ${
                        isPlaying
                          ? 'bg-[#0E9AA7] text-white border-[#0E9AA7]'
                          : 'bg-white text-[#04203F] border-slate-200 hover:border-[#0E9AA7] hover:text-[#0E9AA7]'
                      }`}
                    >
                      <Play className="w-3.5 h-3.5 fill-current" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Vibration */}
          <CompactToggleRow
            title="Vibration"
            subtitle="Vibrate device when alerts arrive"
            icon={Vibrate}
            toneClass="bg-indigo-50 text-indigo-600 border-indigo-200/70"
            checked={prefs.vibration}
            disabled={controlsDimmed}
            onToggle={() => handleToggleBoolean('vibration', 'Vibration')}
          />

          {/* Notification Preview */}
          <CompactToggleRow
            title="Notification Preview"
            subtitle="Hide message details on lock screen when off"
            icon={Eye}
            toneClass="bg-sky-50 text-sky-600 border-sky-200/70"
            checked={prefs.preview}
            disabled={controlsDimmed}
            onToggle={() =>
              handleToggleBoolean('preview', 'Notification preview')
            }
          />

          {/* Quiet Hours */}
          <div ref={quietHoursRef}>
            <CompactToggleRow
              title="Quiet Hours"
              subtitle="Silence non-urgent sound & vibration during set hours"
              icon={Moon}
              toneClass="bg-slate-100 text-slate-700 border-slate-200/80"
              checked={prefs.quietHoursEnabled}
              disabled={controlsDimmed}
              onToggle={() =>
                handleToggleBoolean('quietHoursEnabled', 'Quiet hours')
              }
            />
            {prefs.quietHoursEnabled && (
              <div className="px-3.5 py-2.5 bg-slate-50/75 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[12px] font-medium text-slate-600">
                  <Clock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span>Schedule</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    type="time"
                    value={prefs.quietHoursStart}
                    onChange={(e) =>
                      handleQuietTimeChange('quietHoursStart', e.target.value)
                    }
                    disabled={controlsDimmed}
                    aria-label="Quiet hours start time"
                    className="h-9 px-2 bg-white border border-slate-200 rounded-[10px] text-[12px] font-mono font-semibold text-[#04203F] outline-none focus:border-[#0E9AA7]"
                  />
                  <span className="text-[11px] font-semibold text-slate-400">
                    to
                  </span>
                  <input
                    type="time"
                    value={prefs.quietHoursEnd}
                    onChange={(e) =>
                      handleQuietTimeChange('quietHoursEnd', e.target.value)
                    }
                    disabled={controlsDimmed}
                    aria-label="Quiet hours end time"
                    className="h-9 px-2 bg-white border border-slate-200 rounded-[10px] text-[12px] font-mono font-semibold text-[#04203F] outline-none focus:border-[#0E9AA7]"
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* TEST NOTIFICATION ACTION */}
      <div ref={testRef} className="pt-0.5 space-y-1.5">
        <button
          type="button"
          onClick={handleSendTestNotification}
          disabled={isTestingPush || isRestricted}
          className="w-full h-10 rounded-[12px] bg-white/90 backdrop-blur-md hover:bg-white text-[#04203F] hover:text-[#0E9AA7] border border-slate-200/90 text-[13.5px] font-semibold shadow-2xs transition-all flex items-center justify-center gap-2 cursor-pointer active:scale-[0.98] disabled:opacity-50"
        >
          {isTestingPush ? (
            <RefreshCw className="w-4 h-4 animate-spin text-[#0E9AA7]" />
          ) : (
            <Send className="w-4 h-4 text-[#0E9AA7]" />
          )}
          <span>
            {isTestingPush ? 'Sending test notification…' : 'Send test notification'}
          </span>
        </button>
        <p className="text-[11px] text-center text-slate-400 px-2">
          Verifies push delivery, selected alert tone, vibration, and preview privacy.
        </p>

        <AnimatePresence>
          {localTestPreview && (
            <motion.div
              key={localTestPreview.id}
              initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: 6 }}
              transition={{ duration: 0.16 }}
              className="bg-[#04203F] text-white rounded-[12px] p-3 border border-teal-500/30 shadow-md flex items-start justify-between gap-2.5"
            >
              <div className="flex items-start gap-2.5 min-w-0 flex-1">
                <div className="w-8 h-8 rounded-[9px] bg-[#0E9AA7]/25 text-[#2AD5A5] flex items-center justify-center shrink-0">
                  <Bell className="w-4 h-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[12.5px] font-semibold leading-tight">
                      {localTestPreview.title}
                    </span>
                    <span className="text-[10px] text-teal-200/80 font-medium">
                      • {localTestPreview.soundName}
                    </span>
                  </div>
                  <p className="text-[11.5px] text-slate-200 mt-0.5 leading-snug break-words">
                    {localTestPreview.body}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setLocalTestPreview(null)}
                aria-label="Dismiss test preview"
                className="p-1 text-slate-300 hover:text-white rounded-lg cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* CONFIRMATION SHEET WHEN DISABLING ALL NOTIFICATIONS */}
      <AnimatePresence>
        {showDisableAllConfirm && (
          <div
            className="fixed inset-0 z-[75] flex items-end sm:items-center justify-center p-0 sm:p-4 bg-slate-900/45 backdrop-blur-xs"
            onClick={() => setShowDisableAllConfirm(false)}
          >
            <motion.div
              initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: 20 }}
              transition={{ duration: 0.16 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md bg-white rounded-t-[16px] sm:rounded-[16px] border border-slate-200 shadow-2xl p-4 pb-[calc(env(safe-area-inset-bottom,0px)+1rem)] space-y-3.5"
            >
              <div className="w-9 h-1 bg-slate-200 rounded-full mx-auto sm:hidden" />
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-[10px] bg-rose-50 text-rose-600 flex items-center justify-center shrink-0">
                  <BellOff className="w-4 h-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <h4 className="text-[15px] font-semibold text-[#04203F]">
                    Turn off optional notifications?
                  </h4>
                  <p className="text-[12px] text-slate-500 mt-1 leading-relaxed">
                    Order, commission, wallet, product, and promotional alerts will be paused. Mandatory security &amp; system notices will still be delivered.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowDisableAllConfirm(false)}
                  className="flex-1 h-10 rounded-[12px] border border-slate-200 bg-white hover:bg-slate-50 text-[13px] font-semibold text-slate-700 cursor-pointer"
                >
                  Keep On
                </button>
                <button
                  type="button"
                  onClick={handleConfirmDisableAll}
                  className="flex-1 h-10 rounded-[12px] bg-rose-600 hover:bg-rose-700 text-[13px] font-semibold text-white cursor-pointer"
                >
                  Turn Off
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
};

interface CompactToggleRowProps {
  title: string;
  subtitle: string;
  icon: React.ElementType;
  toneClass: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}

const CompactToggleRow: React.FC<CompactToggleRowProps> = ({
  title,
  subtitle,
  icon: Icon,
  toneClass,
  checked,
  disabled = false,
  onToggle,
}) => {
  return (
    <button
      type="button"
      onClick={disabled ? undefined : onToggle}
      disabled={disabled}
      role="switch"
      aria-checked={checked}
      className={`w-full min-h-[50px] px-3.5 py-2 flex items-center justify-between gap-2.5 text-left transition-colors ${
        disabled
          ? 'cursor-not-allowed'
          : 'hover:bg-slate-50/75 active:bg-slate-100/60 cursor-pointer'
      }`}
    >
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        <div
          className={`w-9 h-9 rounded-[10px] border flex items-center justify-center shrink-0 ${toneClass}`}
        >
          <Icon className="w-[18px] h-[18px]" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-medium text-[#04203F] leading-tight truncate">
            {title}
          </div>
          <p className="text-[11.5px] text-slate-500 leading-snug truncate mt-0.5">
            {subtitle}
          </p>
        </div>
      </div>

      <ToggleSwitch checked={checked} disabled={disabled} visualOnly />
    </button>
  );
};

interface ToggleSwitchProps {
  checked: boolean;
  disabled?: boolean;
  visualOnly?: boolean;
  ariaLabel?: string;
  onClick?: () => void;
}

const ToggleSwitch: React.FC<ToggleSwitchProps> = ({
  checked,
  disabled = false,
  visualOnly = false,
  ariaLabel,
  onClick,
}) => {
  const pill = (
    <span
      className={`inline-flex items-center w-[42px] h-[24px] rounded-full p-[3px] shrink-0 transition-colors ${
        checked ? 'bg-[#0E9AA7]' : 'bg-slate-300'
      }`}
    >
      <span
        className={`w-[18px] h-[18px] rounded-full bg-white shadow-xs transition-transform ${
          checked ? 'translate-x-[18px]' : 'translate-x-0'
        }`}
      />
    </span>
  );

  if (visualOnly) {
    return pill;
  }

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={disabled ? undefined : onClick}
      className="h-9 flex items-center justify-center px-0.5 cursor-pointer disabled:cursor-not-allowed shrink-0"
    >
      {pill}
    </button>
  );
};
