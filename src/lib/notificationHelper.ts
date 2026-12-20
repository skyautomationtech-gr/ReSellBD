import { collection, addDoc, serverTimestamp, query, where, onSnapshot, orderBy, limit } from 'firebase/firestore';
import { auth, db } from './firebase';
import { NotificationSoundId, UserProfile } from '../types';
import {
  getResolvedNotificationPrefs,
  isMandatoryNotificationType,
  isWithinQuietHours,
  playNotificationTone,
  readCachedNotificationPrefs,
  shouldDisplayNotificationForUser,
} from './notificationPrefs';

export interface AppNotificationInput {
  title: string;
  message: string;
  type?:
    | 'new_order'
    | 'order_status'
    | 'commission'
    | 'wallet'
    | 'payout'
    | 'withdrawal'
    | 'new_product'
    | 'product_availability'
    | 'important_notice'
    | 'announcement'
    | 'app_update'
    | 'promotional'
    | 'change_request'
    | 'security_alert'
    | 'reseller_activity'
    | 'reseller_feedback'
    | 'reseller_review'
    | 'reseller_support'
    | 'general'
    | 'notice'
    | 'support';
  targetAudience?: 'all' | 'admin' | 'reseller';
  targetResellerId?: string | null;
  targetResellerName?: string | null;
  metadata?: Record<string, any>;
  priority?: 'low' | 'normal' | 'high' | 'mandatory';
}

export const PUBLIC_NOTICE_TYPES = [
  'new_product',
  'product_availability',
  'offer',
  'promotional',
  'holiday_notice',
  'maintenance',
  'payment_notice',
  'wallet',
  'new_order',
  'order_status',
  'commission',
  'payout',
  'withdrawal',
  'important_notice',
  'announcement',
  'app_update',
  'system',
  'general',
  'notice',
  'support',
] as const;

/**
 * Builds the two Firestore queries allowed for resellers under firestore.rules:
 * (a) public announcements (targetAudience == 'all', targetResellerId == null, public type allowlist)
 * (b) notices specifically targeted to this reseller (targetResellerId == uid)
 */
export function getResellerNoticeQueries(uid: string) {
  const noticesRef = collection(db, 'notices');
  const publicQuery = query(
    noticesRef,
    where('targetAudience', '==', 'all'),
    where('targetResellerId', '==', null),
    where('type', 'in', [...PUBLIC_NOTICE_TYPES])
  );
  const targetedQuery = query(noticesRef, where('targetResellerId', '==', uid));
  return { publicQuery, targetedQuery };
}

/**
 * Dispatches a notification to Firestore `notices` collection.
 * Handled in realtime by all active clients (admins, specific resellers, or all users).
 */
export async function createAppNotification(input: AppNotificationInput): Promise<string | null> {
  try {
    const docData: any = {
      title: input.title,
      message: input.message,
      content: input.message,
      type: input.type || 'general',
      targetAudience: input.targetAudience || 'all',
      targetResellerId: input.targetResellerId || null,
      targetResellerName: input.targetResellerName || null,
      metadata: input.metadata || {},
      priority: input.priority || 'normal',
      publishedBy: auth.currentUser?.uid || null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    const docRef = await addDoc(collection(db, 'notices'), docData);
    return docRef.id;
  } catch (error) {
    console.error('Failed to create app notification:', error);
    return null;
  }
}

/**
 * Plays a pleasant in-app chime sound using Web Audio API synthesis
 */
export function playNotificationChime(
  soundId: NotificationSoundId = 'chime',
  options?: { playAudio?: boolean; vibrate?: boolean }
) {
  playNotificationTone(soundId, {
    playAudio: options?.playAudio !== false,
    vibrate: options?.vibrate !== false,
  });
}

/**
 * Triggers a browser native / system notification if permission is granted
 */
export function showSystemNotification(title: string, body: string, data?: any) {
  try {
    if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
      new Notification(title, {
        body,
        icon: '/favicon.ico',
        badge: '/favicon.ico',
        tag: 'sky_alert_' + Date.now(),
        data,
      });
    }
  } catch (err) {
    console.debug('System notification error:', err);
  }
}

/**
 * Realtime listener for incoming user notifications.
 * Respects local & Firestore notificationPrefs (types, master switch, quiet hours, sound, vibration, preview).
 */
export function subscribeToRealtimeNotifications(
  user: UserProfile,
  onNewNotification: (notification: { id: string; title: string; body: string; data?: any }) => void
) {
  const sessionStartTime = Date.now() - 5000; // only alert on notifications from last 5s or fresh
  const seenIds = new Set<string>();
  const isSuperAdmin = user.role === 'super_admin';
  const isAdmin = user.role === 'admin' || isSuperAdmin;

  const handleSnapshot = (snapshot: any) => {
    const livePrefs = readCachedNotificationPrefs(user.uid) || getResolvedNotificationPrefs(user);

    snapshot.docChanges().forEach((change: any) => {
      if (change.type === 'added') {
        const data = change.doc.data();
        const id = change.doc.id;

        if (seenIds.has(id)) return;
        seenIds.add(id);

        // Check audience permission
        if (data.metadata?.targetRole === 'super_admin' && !isSuperAdmin) return;
        const isTargetReseller = data.targetResellerId === user.uid;
        const isAudienceAll = data.targetAudience === 'all' || !data.targetAudience;
        const isAudienceAdmin = data.targetAudience === 'admin' && isAdmin;
        const isAudienceReseller = data.targetAudience === 'reseller' && (!data.targetResellerId || isTargetReseller);

        const canView = isAudienceAll || isAudienceAdmin || isAudienceReseller || isTargetReseller;
        if (!canView) return;

        // Enforce user notification preferences (except mandatory security/system notices)
        if (!shouldDisplayNotificationForUser(data.type, livePrefs, data.metadata, data.priority)) {
          return;
        }

        // Check if created recently (avoid spamming on initial historical fetch)
        const createdAtTime = data.createdAt?.toDate
          ? data.createdAt.toDate().getTime()
          : data.createdAt
          ? new Date(data.createdAt).getTime()
          : Date.now();

        if (createdAtTime >= sessionStartTime) {
          const isMandatory = isMandatoryNotificationType(data.type, data.metadata, data.priority);
          const quietActive = !isMandatory && isWithinQuietHours(livePrefs);

          if (!quietActive && (livePrefs.sound || livePrefs.vibration)) {
            playNotificationTone(livePrefs.soundId, {
              playAudio: livePrefs.sound,
              vibrate: livePrefs.vibration,
            });
          }

          const title = data.title || 'ReSellBD Alert';
          const rawBody = data.message || data.content || '';
          const visibleBody =
            livePrefs.preview === false && !isMandatory
              ? 'Preview hidden — open ReSellBD to view details.'
              : rawBody;

          // Show in-app banner
          onNewNotification({
            id,
            title,
            body: visibleBody,
            data: {
              ...data.metadata,
              type: data.type,
              targetResellerId: data.targetResellerId,
            },
          });

          // Show system notification when push channel is enabled (or mandatory) and not silenced
          if ((livePrefs.push || isMandatory) && !quietActive) {
            showSystemNotification(title, visibleBody, data.metadata);
          }
        }
      }
    });
  };

  if (isAdmin) {
    const noticesQuery = query(collection(db, 'notices'), orderBy('createdAt', 'desc'), limit(15));
    return onSnapshot(noticesQuery, handleSnapshot, (err) => {
      console.warn('Realtime notices listener error:', err);
    });
  }

  const { publicQuery, targetedQuery } = getResellerNoticeQueries(user.uid);
  const unsubPublic = onSnapshot(publicQuery, handleSnapshot, (err) => {
    console.warn('Realtime public notices listener error:', err);
  });
  const unsubTargeted = onSnapshot(targetedQuery, handleSnapshot, (err) => {
    console.warn('Realtime targeted notices listener error:', err);
  });

  return () => {
    unsubPublic();
    unsubTargeted();
  };
}
