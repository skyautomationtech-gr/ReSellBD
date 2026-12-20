import React, { useState, useEffect, useMemo } from 'react';
import { collection, getDocs, doc, setDoc, serverTimestamp, query, where } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { UserProfile, Notice, NoticeType, UserNotificationPrefs } from '../../types';
import { getResellerNoticeQueries } from '../../lib/notificationHelper';
import {
  getResolvedNotificationPrefs,
  NOTIFICATION_PREFS_EVENT,
  shouldDisplayNotificationForUser,
} from '../../lib/notificationPrefs';
import { Bell, CheckCircle2, Loader2 } from 'lucide-react';

interface ResellerNoticeListProps {
  user: UserProfile;
}

const TYPE_CONFIG: Partial<Record<NoticeType, { label: string; bg: string; text: string; border: string }>> = {
  new_product: { label: 'New Product', bg: 'bg-blue-50', text: 'text-blue-700', border: 'border-blue-200' },
  product_availability: { label: 'Product Stock', bg: 'bg-cyan-50', text: 'text-cyan-700', border: 'border-cyan-200' },
  offer: { label: 'Promotional', bg: 'bg-emerald-50', text: 'text-emerald-700', border: 'border-emerald-200' },
  promotional: { label: 'Promotional', bg: 'bg-emerald-50', text: 'text-emerald-700', border: 'border-emerald-200' },
  holiday_notice: { label: 'Holiday Notice', bg: 'bg-purple-50', text: 'text-purple-700', border: 'border-purple-200' },
  maintenance: { label: 'System Maintenance', bg: 'bg-slate-100', text: 'text-slate-700', border: 'border-slate-200' },
  important_notice: { label: 'Important Notice', bg: 'bg-rose-50', text: 'text-rose-700', border: 'border-rose-200' },
  announcement: { label: 'Announcement', bg: 'bg-teal-50', text: 'text-teal-700', border: 'border-teal-200' },
  app_update: { label: 'App Update', bg: 'bg-indigo-50', text: 'text-indigo-700', border: 'border-indigo-200' },
  payment_notice: { label: 'Wallet Notice', bg: 'bg-indigo-50', text: 'text-indigo-700', border: 'border-indigo-200' },
  wallet: { label: 'Wallet Activity', bg: 'bg-indigo-50', text: 'text-indigo-700', border: 'border-indigo-200' },
  commission: { label: 'Commission Credit', bg: 'bg-emerald-50', text: 'text-emerald-700', border: 'border-emerald-200' },
  payout: { label: 'Withdrawal', bg: 'bg-teal-50', text: 'text-teal-700', border: 'border-teal-200' },
  withdrawal: { label: 'Withdrawal', bg: 'bg-teal-50', text: 'text-teal-700', border: 'border-teal-200' },
  new_order: { label: 'New Order', bg: 'bg-blue-50', text: 'text-blue-700', border: 'border-blue-200' },
  order_status: { label: 'Order Status', bg: 'bg-indigo-50', text: 'text-indigo-700', border: 'border-indigo-200' },
  security_alert: { label: 'Mandatory Security', bg: 'bg-rose-50', text: 'text-rose-700', border: 'border-rose-200' },
  system: { label: 'System Notice', bg: 'bg-slate-100', text: 'text-slate-700', border: 'border-slate-200' },
  general: { label: 'Announcement', bg: 'bg-slate-50', text: 'text-slate-700', border: 'border-slate-200' },
};

export const ResellerNoticeList: React.FC<ResellerNoticeListProps> = ({ user }) => {
  const [notices, setNotices] = useState<Notice[]>([]);
  const [readNoticeIds, setReadNoticeIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [livePrefs, setLivePrefs] = useState<UserNotificationPrefs>(() =>
    getResolvedNotificationPrefs(user)
  );

  useEffect(() => {
    setLivePrefs(getResolvedNotificationPrefs(user));
  }, [user]);

  useEffect(() => {
    const handlePrefsUpdate = (event: Event) => {
      const detail = (event as CustomEvent<{ uid?: string; prefs?: UserNotificationPrefs }>).detail;
      if (detail?.uid === user.uid && detail.prefs) {
        setLivePrefs(detail.prefs);
      }
    };
    window.addEventListener(NOTIFICATION_PREFS_EVENT, handlePrefsUpdate);
    return () => {
      window.removeEventListener(NOTIFICATION_PREFS_EVENT, handlePrefsUpdate);
    };
  }, [user.uid]);

  useEffect(() => {
    fetchNoticesAndReads();
  }, [user.uid]);

  const fetchNoticesAndReads = async () => {
    setLoading(true);
    try {
      const { publicQuery, targetedQuery } = getResellerNoticeQueries(user.uid);
      const [publicSnap, targetedSnap, readsSnap] = await Promise.all([
        getDocs(publicQuery),
        getDocs(targetedQuery),
        getDocs(query(collection(db, 'noticeReads'), where('resellerId', '==', user.uid))),
      ]);

      const reads = new Set<string>();
      readsSnap.forEach((d) => {
        const data = d.data();
        if (data.resellerId === user.uid) {
          reads.add(data.noticeId);
        }
      });
      setReadNoticeIds(reads);

      const mergedMap = new Map<string, Notice>();
      publicSnap.forEach((d) => {
        mergedMap.set(d.id, Object.assign({ id: d.id }, d.data()) as unknown as Notice);
      });
      targetedSnap.forEach((d) => {
        mergedMap.set(d.id, Object.assign({ id: d.id }, d.data()) as unknown as Notice);
      });

      const nList: Notice[] = [];
      mergedMap.forEach((n) => {
        const isTargetReseller = n.targetResellerId === user.uid;
        const isAudienceAll = n.targetAudience === 'all' || !n.targetAudience;
        const isAudienceReseller = n.targetAudience === 'reseller' && (!n.targetResellerId || isTargetReseller);

        if (isAudienceAll || isAudienceReseller || isTargetReseller) {
          nList.push(n);
        }
      });

      nList.sort((a, b) => {
        const timeA = a.createdAt?.toDate ? a.createdAt.toDate().getTime() : new Date(a.createdAt || 0).getTime();
        const timeB = b.createdAt?.toDate ? b.createdAt.toDate().getTime() : new Date(b.createdAt || 0).getTime();
        return timeB - timeA;
      });

      setNotices(nList);
    } catch (err) {
      console.error('Error fetching reseller notices:', err);
    } finally {
      setLoading(false);
    }
  };

  const visibleNotices = useMemo(() => {
    return notices.filter((n) =>
      shouldDisplayNotificationForUser(n.type, livePrefs, n.metadata, (n as any).priority)
    );
  }, [notices, livePrefs]);

  const markAsRead = async (noticeId: string) => {
    if (readNoticeIds.has(noticeId)) return;

    try {
      const readDocId = `${user.uid}_${noticeId}`;
      await setDoc(doc(db, 'noticeReads', readDocId), {
        noticeId,
        resellerId: user.uid,
        readAt: serverTimestamp(),
      });

      setReadNoticeIds((prev) => new Set(prev).add(noticeId));
    } catch (err) {
      console.error('Error marking notice as read:', err);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header Banner */}
      <div className="flex items-center justify-between bg-white/90 backdrop-blur-md p-4 rounded-[12px] border border-slate-200/80 shadow-xs">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 bg-[#04203F] rounded-[10px] flex items-center justify-center text-white shrink-0">
            <Bell className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h2 className="text-[16px] font-bold text-[#04203F] truncate">Notifications & Announcements</h2>
            <p className="text-[11px] text-slate-500 mt-0.5 truncate">
              Filtered according to your notification preferences
            </p>
          </div>
        </div>
      </div>

      {/* Notice Feed */}
      <div className="bg-white/90 backdrop-blur-md rounded-[12px] border border-slate-200/80 shadow-xs overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100 font-bold text-[12px] text-slate-800 uppercase tracking-wider flex items-center justify-between gap-2">
          <span>Notice Board ({visibleNotices.length})</span>
          <span className="text-slate-400 font-normal normal-case text-[11px]">Tap a notice to mark read</span>
        </div>

        {loading ? (
          <div className="flex flex-col items-center justify-center py-12 text-slate-400 space-y-2">
            <Loader2 className="w-6 h-6 animate-spin text-[#0E9AA7]" />
            <p className="text-xs font-medium">Loading notifications...</p>
          </div>
        ) : visibleNotices.length === 0 ? (
          <div className="p-10 text-center text-slate-400 text-xs">
            No notices match your active notification settings right now.
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {visibleNotices.map((n) => {
              const conf = TYPE_CONFIG[n.type] || {
                label: n.type ? n.type.replace(/_/g, ' ').toUpperCase() : 'Notification',
                bg: 'bg-indigo-50',
                text: 'text-indigo-700',
                border: 'border-indigo-200',
              };
              const isRead = readNoticeIds.has(n.id);
              const dateObj = n.createdAt?.toDate ? n.createdAt.toDate() : new Date(n.createdAt || 0);
              const formattedDate = dateObj.toLocaleDateString('en-GB', {
                day: '2-digit',
                month: 'short',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
              });

              return (
                <div
                  key={n.id}
                  onClick={() => markAsRead(n.id)}
                  className={`p-4 transition-colors cursor-pointer ${
                    isRead ? 'bg-white hover:bg-slate-50/80' : 'bg-teal-50/40 hover:bg-teal-50/70 border-l-4 border-[#0E9AA7]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1.5 flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase ${conf.bg} ${conf.text} border ${conf.border}`}>
                          {conf.label}
                        </span>
                        {!isRead && (
                          <span className="px-1.5 py-0.5 bg-[#0E9AA7] text-white rounded-md text-[9px] font-extrabold uppercase tracking-wider">
                            NEW
                          </span>
                        )}
                        <span className="text-[10px] text-slate-400 font-mono ml-auto">
                          {formattedDate}
                        </span>
                      </div>

                      <h4 className="font-semibold text-slate-900 text-[14px] leading-snug">{n.title}</h4>
                      <p className="text-[12px] text-slate-700 leading-relaxed whitespace-pre-line bg-slate-50/80 p-3 rounded-[10px] border border-slate-200/80">
                        {n.message}
                      </p>
                    </div>

                    <div className="pt-1 shrink-0">
                      {isRead ? (
                        <span title="Read">
                          <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                        </span>
                      ) : (
                        <span title="Unread">
                          <div className="w-2.5 h-2.5 bg-[#0E9AA7] rounded-full" />
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
