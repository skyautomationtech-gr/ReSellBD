import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { collection, getDocs } from 'firebase/firestore';
import {
  Calendar,
  CheckCircle2,
  Clock,
  CreditCard,
  ExternalLink,
  FileText,
  Filter,
  Lock,
  Mail,
  Search,
  Shield,
  ShieldAlert,
  Store,
  Tag,
  UserCheck,
  X,
  XCircle,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { db } from '../../lib/firebase';
import { formatResellerId } from '../../lib/resellerIdHelper';
import { CHANGE_REQUEST_FIELD_LABELS, reviewChangeRequestCall } from '../../lib/lockedFieldsService';
import { ChangeRequest, ChangeRequestFieldKey, PayoutChangeRequest, UserProfile } from '../../types';
import { ResellerRegistrationsView } from './approvals/ResellerRegistrationsView';
import { useResolvedPrivateImage } from '../common/PrivateImage';

interface ChangeRequestDocItem {
  label: string;
  imageId?: string;
  url?: string;
}

const ChangeRequestDocThumb: React.FC<{
  img: ChangeRequestDocItem;
  onZoom: (resolvedUrl: string) => void;
}> = ({ img, onZoom }) => {
  const { src, loading, error } = useResolvedPrivateImage(img.imageId, img.url);

  if (loading) {
    return (
      <div className="rounded-xl border border-slate-200 bg-slate-100 flex items-center gap-2 pr-2.5">
        <div className="w-11 h-11 bg-slate-200 animate-pulse" />
        <span className="text-[10.5px] font-bold text-slate-500">{img.label}</span>
      </div>
    );
  }

  if (error || !src) {
    return (
      <div className="rounded-xl border border-slate-200 bg-slate-100 flex items-center gap-2 px-2.5 py-2 text-[10.5px] font-medium text-slate-400">
        <span>{img.label}: Image not available</span>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onZoom(src)}
      className="group relative rounded-xl overflow-hidden border border-slate-200 bg-slate-100 flex items-center gap-2 pr-2.5 cursor-pointer hover:border-[#0E9AA7]"
    >
      <img
        src={src}
        alt={img.label}
        className="w-11 h-11 object-cover"
      />
      <span className="text-[10.5px] font-bold text-slate-700 flex items-center gap-1">
        <span>{img.label}</span>
        <ExternalLink className="w-3 h-3 text-[#0E9AA7]" />
      </span>
    </button>
  );
};

interface ApprovalListProps {
  user?: UserProfile;
}

interface UnifiedChangeRequestItem {
  id: string;
  requestId: string;
  collectionName: 'changeRequests' | 'payoutChangeRequests';
  uid: string;
  resellerName: string;
  resellerCode: string;
  shopName: string;
  mobile: string;
  fieldKey: ChangeRequestFieldKey;
  fieldLabel: string;
  currentValueSummary: string;
  requestedValueSummary: string;
  requestedData: Record<string, any>;
  reason: string;
  proofUrl?: string;
  proofImageId?: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  decisionNote?: string | null;
  decidedBy?: string | null;
  decidedAtLabel?: string | null;
  createdAtMs: number;
  createdAtLabel: string;
}

function getCreatedAtMs(val: any): number {
  if (!val) return 0;
  if (typeof val.toMillis === 'function') return val.toMillis();
  if (typeof val.toDate === 'function') return val.toDate().getTime();
  if (val.seconds) return val.seconds * 1000;
  const parsed = new Date(val).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

export const ApprovalList: React.FC<ApprovalListProps> = ({ user: currentUser }) => {
  const isSuperAdmin = currentUser?.role === 'super_admin';
  const hasApprovalAccess =
    isSuperAdmin ||
    (currentUser?.role === 'admin' &&
      Array.isArray(currentUser.permissions) &&
      currentUser.permissions.includes('approve_resellers'));

  const [activeTab, setActiveTab] = useState<'registrations' | 'changes'>('registrations');
  const [pendingRegistrationsCount, setPendingRegistrationsCount] = useState<number>(0);

  const [allChanges, setAllChanges] = useState<UnifiedChangeRequestItem[]>([]);
  const [changesLoading, setChangesLoading] = useState<boolean>(false);
  const [statusFilter, setStatusFilter] = useState<'pending' | 'all' | 'approved' | 'rejected' | 'cancelled'>('pending');
  const [fieldFilter, setFieldFilter] = useState<string>('all');
  const [dateFilter, setDateFilter] = useState<'all' | '7d' | '30d'>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');

  const [rejectingItem, setRejectingItem] = useState<UnifiedChangeRequestItem | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectError, setRejectError] = useState<string | null>(null);
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [zoomScale, setZoomScale] = useState<number>(1);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const showFeedback = (type: 'success' | 'error', message: string) => {
    setFeedback({ type, message });
    setTimeout(() => {
      setFeedback((prev) => (prev?.message === message ? null : prev));
    }, 5000);
  };

  const fetchAllChanges = useCallback(async () => {
    if (!hasApprovalAccess) return;
    setChangesLoading(true);
    try {
      const [crSnap, legacyPayoutSnap] = await Promise.all([
        getDocs(collection(db, 'changeRequests')),
        getDocs(collection(db, 'payoutChangeRequests')),
      ]);

      const merged: UnifiedChangeRequestItem[] = [];

      crSnap.forEach((docSnap) => {
        const data = docSnap.data() as ChangeRequest;
        const ms = getCreatedAtMs(data.createdAt);
        const decidedMs = getCreatedAtMs(data.decidedAt || data.reviewedAt || data.cancelledAt);
        merged.push({
          id: docSnap.id,
          requestId: data.requestId || `CR-${docSnap.id.slice(0, 6).toUpperCase()}`,
          collectionName: 'changeRequests',
          uid: data.uid || data.resellerUid || data.resellerId || '',
          resellerName: data.resellerName || 'Reseller',
          resellerCode: formatResellerId(data.resellerCode || data.uid || ''),
          shopName: data.shopName || 'Reseller Shop',
          mobile: data.mobile || '',
          fieldKey: data.fieldKey || 'shopName',
          fieldLabel:
            CHANGE_REQUEST_FIELD_LABELS[data.fieldKey]?.en ||
            data.fieldLabel ||
            'Verified Info',
          currentValueSummary: data.oldValueMasked || data.currentValueSummary || 'Existing info on file',
          requestedValueSummary: data.newValue || data.requestedValueSummary || 'Updated details',
          requestedData: data.requestedData || {},
          reason: data.reason || '',
          proofUrl: data.newDocumentUrl || data.proofUrl,
          proofImageId: (data as any).proofImageId || (data as any).newDocumentImageId,
          status: data.status || 'pending',
          decisionNote: data.decisionNote || data.rejectionReason || data.adminNote || null,
          decidedBy: data.decidedBy || data.reviewedByName || null,
          decidedAtLabel: decidedMs ? new Date(decidedMs).toLocaleString('en-GB') : null,
          createdAtMs: ms,
          createdAtLabel: ms ? new Date(ms).toLocaleString('en-GB') : 'Just now',
        });
      });

      legacyPayoutSnap.forEach((docSnap) => {
        const data = docSnap.data() as PayoutChangeRequest & { userId?: string };
        const ms = getCreatedAtMs(data.createdAt);
        const method = (data.payoutMethod || 'bkash').toUpperCase();
        const acct =
          data.payoutMethod === 'bkash'
            ? data.bkashNumber
            : data.payoutMethod === 'nagad'
            ? data.nagadNumber
            : data.payoutMethod === 'rocket'
            ? data.rocketNumber
            : `${data.bankName || 'Bank'} • ${data.accountNumber || ''}`;

        merged.push({
          id: docSnap.id,
          requestId: `PCR-${docSnap.id.slice(0, 6).toUpperCase()}`,
          collectionName: 'payoutChangeRequests',
          uid: data.resellerId || data.userId || '',
          resellerName: data.resellerName || 'Reseller',
          resellerCode: formatResellerId(data.resellerId || data.userId || ''),
          shopName: data.shopName || 'Reseller Shop',
          mobile: data.mobile || '',
          fieldKey: 'payout',
          fieldLabel: 'Payout Account Details',
          currentValueSummary: 'Existing payout on file',
          requestedValueSummary: `${method}: ${acct || 'N/A'}`,
          requestedData: {
            payoutMethod: data.payoutMethod,
            bkashNumber: data.bkashNumber,
            nagadNumber: data.nagadNumber,
            rocketNumber: data.rocketNumber,
            bankName: data.bankName,
            accountNumber: data.accountNumber,
            accountHolderName: data.accountHolderName,
            branchName: data.branchName,
          },
          reason: 'Payout account update request',
          status: (data.status as any) || 'pending',
          decisionNote: data.rejectionReason || null,
          decidedBy: data.approvedBy || null,
          decidedAtLabel: data.approvedAt ? new Date(getCreatedAtMs(data.approvedAt)).toLocaleString('en-GB') : null,
          createdAtMs: ms,
          createdAtLabel: ms ? new Date(ms).toLocaleString('en-GB') : 'Just now',
        });
      });

      merged.sort((a, b) => b.createdAtMs - a.createdAtMs);
      setAllChanges(merged);
    } catch (err) {
      console.error('Error fetching change requests:', err);
      showFeedback('error', 'Failed to load change requests.');
    } finally {
      setChangesLoading(false);
    }
  }, [hasApprovalAccess]);

  useEffect(() => {
    if (hasApprovalAccess) {
      fetchAllChanges();
    }
  }, [hasApprovalAccess, activeTab, fetchAllChanges]);

  const pendingChangesCount = useMemo(
    () => allChanges.filter((c) => c.status === 'pending').length,
    [allChanges]
  );

  const filteredChanges = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const qNormalized = q.replace(/^sgr-/i, '');
    const now = Date.now();
    const minMs =
      dateFilter === '7d'
        ? now - 7 * 24 * 60 * 60 * 1000
        : dateFilter === '30d'
        ? now - 30 * 24 * 60 * 60 * 1000
        : 0;

    return allChanges.filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (fieldFilter !== 'all' && item.fieldKey !== fieldFilter) return false;
      if (minMs > 0 && item.createdAtMs < minMs) return false;
      if (q) {
        const hay = `${item.resellerName} ${item.resellerCode} SGR-${item.resellerCode} ${item.shopName} ${item.requestId} ${item.fieldLabel} ${item.requestedValueSummary}`.toLowerCase();
        if (!hay.includes(q) && !hay.includes(qNormalized)) return false;
      }
      return true;
    });
  }, [allChanges, statusFilter, fieldFilter, dateFilter, searchQuery]);

  const handleApproveItem = async (item: UnifiedChangeRequestItem) => {
    if (!isSuperAdmin) return;
    setActionLoadingId(item.id);
    try {
      const res = await reviewChangeRequestCall({
        requestId: item.id,
        collectionName: item.collectionName,
        decision: 'approved',
      });
      await fetchAllChanges();
      showFeedback(
        'success',
        res.message || `Approved ${item.fieldLabel} update for ${item.resellerName}.`
      );
    } catch (err: any) {
      console.error('Error approving change request:', err);
      showFeedback('error', err?.message || 'Failed to approve change request.');
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleRejectConfirm = async () => {
    if (!rejectingItem || !isSuperAdmin) return;
    if (!rejectReason.trim()) {
      setRejectError('Please provide a reason for rejecting this change request.');
      return;
    }
    setRejectError(null);
    setActionLoadingId(rejectingItem.id);
    try {
      await reviewChangeRequestCall({
        requestId: rejectingItem.id,
        collectionName: rejectingItem.collectionName,
        decision: 'rejected',
        adminNote: rejectReason.trim(),
      });
      await fetchAllChanges();
      showFeedback(
        'success',
        `Rejected ${rejectingItem.fieldLabel} change request for ${rejectingItem.resellerName}.`
      );
      setRejectingItem(null);
      setRejectReason('');
    } catch (err: any) {
      console.error('Error rejecting change request:', err);
      setRejectError(err?.message || 'Failed to reject change request. Please try again.');
    } finally {
      setActionLoadingId(null);
    }
  };

  const getFieldIcon = (key: ChangeRequestFieldKey) => {
    switch (key) {
      case 'shopName':
        return <Store className="w-3 h-3 text-indigo-600" />;
      case 'email':
        return <Mail className="w-3 h-3 text-blue-600" />;
      case 'dob':
        return <Calendar className="w-3 h-3 text-[#0E9AA7]" />;
      case 'payout':
        return <CreditCard className="w-3 h-3 text-emerald-600" />;
      default:
        return <FileText className="w-3 h-3 text-amber-600" />;
    }
  };

  const renderStatusChip = (status: UnifiedChangeRequestItem['status']) => {
    switch (status) {
      case 'pending':
        return (
          <span className="px-2 py-0.5 rounded-md bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-bold uppercase">
            Pending
          </span>
        );
      case 'approved':
        return (
          <span className="px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold uppercase">
            Approved
          </span>
        );
      case 'rejected':
        return (
          <span className="px-2 py-0.5 rounded-md bg-rose-50 text-rose-700 border border-rose-200 text-[10px] font-bold uppercase">
            Rejected
          </span>
        );
      case 'cancelled':
        return (
          <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 border border-slate-200 text-[10px] font-bold uppercase">
            Cancelled
          </span>
        );
    }
  };

  if (!hasApprovalAccess) {
    return (
      <div className="bg-white/85 backdrop-blur-xl rounded-2xl border border-rose-200/80 p-8 sm:p-10 text-center shadow-[0_2px_12px_rgba(4,32,63,0.04)] max-w-xl mx-auto my-6">
        <div className="w-12 h-12 rounded-2xl bg-rose-50 border border-rose-200 text-rose-600 flex items-center justify-center mx-auto mb-3">
          <ShieldAlert className="w-6 h-6" />
        </div>
        <h2 className="text-[16px] font-bold text-[#04203F]">Access Restricted</h2>
        <p className="text-[12.5px] text-slate-500 mt-1 leading-relaxed">
          Only a Super Admin or an Admin with the{' '}
          <span className="font-mono font-semibold text-slate-700">approve_resellers</span>{' '}
          permission can open Reseller Registration Approvals.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Top Bar with Navigation Tabs */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 bg-white/85 backdrop-blur-xl px-4 py-3.5 rounded-2xl border border-slate-200/85 shadow-[0_2px_10px_rgba(4,32,63,0.04)]">
        <div className="min-w-0">
          <h2 className="text-[16px] font-bold text-[#04203F] flex items-center gap-2 tracking-tight">
            <Shield className="w-4 h-4 text-[#0E9AA7] shrink-0" />
            <span>Admin Approval Center</span>
          </h2>
          <p className="text-[12px] text-slate-500 mt-0.5">
            {isSuperAdmin
              ? 'Inspect reseller applications and review verified info & payout change requests.'
              : 'Inspect reseller applications and view change requests (Super Admin decides approvals).'}
          </p>
        </div>

        {/* Tab Selector */}
        <div className="flex items-center gap-1.5 bg-slate-100/90 p-1 rounded-xl w-full sm:w-auto overflow-x-auto">
          <button
            type="button"
            onClick={() => setActiveTab('registrations')}
            className={`min-h-[36px] px-3 py-1.5 rounded-lg text-[12px] font-bold transition-all flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${
              activeTab === 'registrations'
                ? 'bg-white text-[#04203F] shadow-xs'
                : 'text-slate-600 hover:text-[#04203F]'
            }`}
          >
            <UserCheck className="w-3.5 h-3.5 text-[#0E9AA7]" />
            <span>Reseller Registrations</span>
            {pendingRegistrationsCount > 0 && (
              <span className="bg-amber-500 text-white text-[10px] font-extrabold px-1.5 py-0.5 rounded-full font-mono tabular-nums">
                {pendingRegistrationsCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('changes')}
            className={`min-h-[36px] px-3 py-1.5 rounded-lg text-[12px] font-bold transition-all flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${
              activeTab === 'changes'
                ? 'bg-white text-[#04203F] shadow-xs'
                : 'text-slate-600 hover:text-[#04203F]'
            }`}
          >
            <Lock className="w-3.5 h-3.5 text-amber-600" />
            <span>Change Requests</span>
            {pendingChangesCount > 0 && (
              <span className="bg-emerald-600 text-white text-[10px] font-extrabold px-1.5 py-0.5 rounded-full font-mono tabular-nums">
                {pendingChangesCount}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* --- TAB 1: RESELLER REGISTRATIONS --- */}
      {activeTab === 'registrations' && (
        <ResellerRegistrationsView
          currentUser={currentUser}
          onPendingCountChange={setPendingRegistrationsCount}
        />
      )}

      {/* --- TAB 2: CHANGE REQUESTS --- */}
      {activeTab === 'changes' && (
        <div className="space-y-3.5">
          {!isSuperAdmin && (
            <div className="px-3.5 py-2.5 rounded-xl bg-slate-100 border border-slate-200 text-slate-700 text-[12px] font-semibold flex items-center gap-2">
              <Lock className="w-4 h-4 text-slate-500 shrink-0" />
              <span>View-only mode: Only the Super Admin can approve or reject change requests.</span>
            </div>
          )}

          {feedback && (
            <div
              className={`px-3.5 py-2.5 rounded-xl border text-[12px] font-semibold flex items-center justify-between gap-2 ${
                feedback.type === 'success'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-rose-50 border-rose-200 text-rose-800'
              }`}
            >
              <span className="min-w-0">{feedback.message}</span>
              <button
                type="button"
                onClick={() => setFeedback(null)}
                className="text-current opacity-70 hover:opacity-100 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* Filter & Search Bar */}
          <div className="bg-white/90 rounded-2xl border border-slate-200/85 p-3 space-y-2.5 shadow-2xs">
            <div className="flex flex-col sm:flex-row gap-2">
              <div className="relative flex-1 min-w-0">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search reseller name, short ID (RSB-...), or CR ID..."
                  className="w-full h-10 pl-9 pr-8 rounded-xl border border-slate-200 text-[12.5px] focus:outline-none focus:ring-2 focus:ring-[#0E9AA7]/25"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <div className="flex items-center gap-1 text-[11px] font-bold text-slate-500">
                  <Filter className="w-3.5 h-3.5" />
                </div>
                <select
                  value={fieldFilter}
                  onChange={(e) => setFieldFilter(e.target.value)}
                  className="h-10 px-2.5 rounded-xl border border-slate-200 bg-white text-[12px] font-semibold text-slate-700"
                >
                  <option value="all">All Fields</option>
                  <option value="shopName">Shop Name</option>
                  <option value="email">Email</option>
                  <option value="nid">NID Number</option>
                  <option value="nid_image">NID Image</option>
                  <option value="birth_certificate">Birth Certificate</option>
                  <option value="dob">Date of Birth</option>
                  <option value="payout">Payout Method</option>
                </select>

                <select
                  value={dateFilter}
                  onChange={(e) => setDateFilter(e.target.value as any)}
                  className="h-10 px-2.5 rounded-xl border border-slate-200 bg-white text-[12px] font-semibold text-slate-700"
                >
                  <option value="all">Any Time</option>
                  <option value="7d">Last 7 days</option>
                  <option value="30d">Last 30 days</option>
                </select>
              </div>
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              {(
                [
                  { id: 'pending', label: `Pending (${pendingChangesCount})` },
                  { id: 'all', label: `All History (${allChanges.length})` },
                  { id: 'approved', label: 'Approved' },
                  { id: 'rejected', label: 'Rejected' },
                  { id: 'cancelled', label: 'Cancelled' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  className={`h-8 px-3 rounded-lg text-[11.5px] font-bold border transition cursor-pointer ${
                    statusFilter === tab.id
                      ? 'bg-[#04203F] border-[#04203F] text-white'
                      : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {changesLoading ? (
            <div className="bg-white/85 backdrop-blur-xl rounded-2xl border border-slate-200/85 p-10 flex items-center justify-center gap-2 text-slate-500 text-[12.5px]">
              <Clock className="w-4 h-4 animate-spin text-[#0E9AA7]" />
              <span>Loading change requests...</span>
            </div>
          ) : filteredChanges.length === 0 ? (
            <div className="bg-white/85 backdrop-blur-xl rounded-2xl border border-slate-200/85 p-10 text-center shadow-[0_2px_10px_rgba(4,32,63,0.04)]">
              <div className="w-12 h-12 bg-emerald-50 text-emerald-600 rounded-2xl flex items-center justify-center mx-auto mb-3">
                <Lock className="w-6 h-6" />
              </div>
              <h3 className="text-[15px] font-bold text-[#04203F] mb-1">
                No Matching Change Requests
              </h3>
              <p className="text-[12px] text-slate-500">
                Try clearing filters or switching between pending and history tabs.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {filteredChanges.map((item) => {
                const reqData = item.requestedData || {};
                const rawDocImages: Array<ChangeRequestDocItem | null> = [
                  reqData.nidFrontImageId || reqData.nidFrontUrl
                    ? {
                        label: 'NID Front',
                        imageId: reqData.nidFrontImageId,
                        url: reqData.nidFrontUrl,
                      }
                    : null,
                  reqData.nidBackImageId || reqData.nidBackUrl
                    ? {
                        label: 'NID Back',
                        imageId: reqData.nidBackImageId,
                        url: reqData.nidBackUrl,
                      }
                    : null,
                  reqData.birthCertificateImageId || reqData.birthCertificateUrl
                    ? {
                        label: 'Birth Cert',
                        imageId: reqData.birthCertificateImageId,
                        url: reqData.birthCertificateUrl,
                      }
                    : null,
                  item.proofImageId || item.proofUrl
                    ? { label: 'Proof Photo', imageId: item.proofImageId, url: item.proofUrl }
                    : null,
                ];
                const docImages = rawDocImages.filter(
                  (img, idx, arr): img is ChangeRequestDocItem => {
                    if (!img) return false;
                    const key = `${img.imageId || ''}::${img.url || ''}`;
                    return (
                      arr.findIndex(
                        (x) => x && `${x.imageId || ''}::${x.url || ''}` === key
                      ) === idx
                    );
                  }
                );

                return (
                  <div
                    key={`${item.collectionName}_${item.id}`}
                    className="bg-white/90 backdrop-blur-xl rounded-2xl border border-slate-200/90 shadow-[0_2px_10px_rgba(4,32,63,0.04)] overflow-hidden flex flex-col justify-between"
                  >
                    <div className="p-4 space-y-3">
                      {/* Header */}
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-mono text-[10.5px] font-bold text-[#0E9AA7] bg-teal-50 px-1.5 py-0.5 rounded border border-teal-200">
                              {item.requestId}
                            </span>
                            {renderStatusChip(item.status)}
                          </div>
                          <div className="flex items-center gap-2 flex-wrap mt-1">
                            <h3 className="font-bold text-[#04203F] text-[14.5px] truncate">
                              {item.resellerName}
                            </h3>
                            <span className="inline-flex items-center gap-1 font-mono tabular-nums text-[11px] font-bold bg-blue-50 text-blue-700 px-2 py-0.5 rounded-lg border border-blue-200">
                              <Tag className="w-3 h-3 text-blue-500" />
                              {item.resellerCode}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 text-[12px] text-[#0E9AA7] font-semibold mt-0.5">
                            <Store className="w-3.5 h-3.5" />
                            <span>{item.shopName}</span>
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5 font-mono tabular-nums">
                            {item.mobile ? `Mobile: ${item.mobile} • ` : ''}
                            Submitted: {item.createdAtLabel}
                          </div>
                        </div>

                        <span className="bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-bold px-2.5 py-1 rounded-lg uppercase tracking-wider flex items-center gap-1 shrink-0">
                          {getFieldIcon(item.fieldKey)}
                          <span>{item.fieldLabel}</span>
                        </span>
                      </div>

                      {/* Current vs Requested Comparison */}
                      <div className="bg-[#04203F] text-white rounded-xl p-3 space-y-2 text-[12px]">
                        <div className="flex items-start justify-between gap-2 border-b border-white/10 pb-2">
                          <span className="text-[10px] font-bold text-slate-300 uppercase shrink-0">
                            Old (Masked):
                          </span>
                          <span className="text-right text-slate-200 font-mono text-[11.5px] break-all">
                            {item.currentValueSummary}
                          </span>
                        </div>
                        <div className="flex items-start justify-between gap-2">
                          <span className="text-[10px] font-bold text-[#3DD055] uppercase shrink-0">
                            Requested:
                          </span>
                          <span className="text-right text-white font-bold font-mono text-[12px] break-all">
                            {item.requestedValueSummary}
                          </span>
                        </div>
                      </div>

                      {/* Reason */}
                      {item.reason && (
                        <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 text-[11.5px] text-slate-700">
                          <span className="font-bold text-slate-900">Reason: </span>
                          <span>{item.reason}</span>
                        </div>
                      )}

                      {/* Decision Audit Note */}
                      {item.status !== 'pending' && (item.decisionNote || item.decidedBy) && (
                        <div className="p-2.5 rounded-xl bg-slate-100 border border-slate-200 text-[11.5px] text-slate-700 space-y-0.5">
                          {item.decidedBy && (
                            <p className="font-bold text-slate-900">
                              Handled by {item.decidedBy}
                              {item.decidedAtLabel ? ` • ${item.decidedAtLabel}` : ''}
                            </p>
                          )}
                          {item.decisionNote && <p>Note: {item.decisionNote}</p>}
                        </div>
                      )}

                      {/* Attached Proof Documents (Tap to Zoom) */}
                      {docImages.length > 0 && (
                        <div className="flex flex-wrap gap-2">
                          {docImages.map((img) => (
                            <ChangeRequestDocThumb
                              key={`${img.label}_${img.imageId || img.url || ''}`}
                              img={img}
                              onZoom={(resolvedUrl) => {
                                setZoomScale(1);
                                setLightboxUrl(resolvedUrl);
                              }}
                            />
                          ))}
                        </div>
                      )}
                    </div>

                    {item.status === 'pending' && isSuperAdmin && (
                      <div className="border-t border-slate-100 bg-slate-50/70 p-3 flex gap-2.5">
                        <button
                          type="button"
                          onClick={() => {
                            setRejectError(null);
                            setRejectReason('');
                            setRejectingItem(item);
                          }}
                          disabled={actionLoadingId === item.id}
                          className="flex-1 min-h-[40px] bg-white border border-rose-200 text-rose-700 hover:bg-rose-50 font-semibold py-2 px-3 rounded-xl text-[12px] transition-colors flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer"
                        >
                          <XCircle className="w-4 h-4" />
                          <span>Reject</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleApproveItem(item)}
                          disabled={actionLoadingId === item.id}
                          className="flex-1 min-h-[40px] bg-emerald-600 hover:bg-emerald-700 text-white font-semibold py-2 px-3 rounded-xl text-[12px] transition-colors flex items-center justify-center gap-1.5 shadow-xs disabled:opacity-50 cursor-pointer"
                        >
                          <CheckCircle2 className="w-4 h-4" />
                          <span>
                            {actionLoadingId === item.id ? 'Applying...' : 'Approve & Apply'}
                          </span>
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Reject Change Request Modal */}
      {rejectingItem && (
        <div className="fixed inset-0 z-[75] flex items-center justify-center bg-[#04203F]/50 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-md w-full p-5 space-y-3.5">
            <h3 className="text-[16px] font-bold text-[#04203F]">
              Reject {rejectingItem.fieldLabel} Request
            </h3>
            <p className="text-[12px] text-slate-600">
              Provide a clear reason for rejecting the requested update for{' '}
              <span className="font-semibold text-[#04203F]">{rejectingItem.resellerName}</span>.
            </p>

            <div>
              <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                Rejection Reason *
              </label>
              <textarea
                rows={3}
                value={rejectReason}
                onChange={(e) => {
                  setRejectReason(e.target.value);
                  if (rejectError) setRejectError(null);
                }}
                placeholder="e.g., Document mismatch or invalid account number."
                className="w-full p-3 rounded-xl border border-slate-300 text-[13px] focus:outline-none focus:ring-2 focus:ring-rose-500/30 focus:border-rose-500 resize-none"
              />
            </div>

            {rejectError && (
              <div className="px-3 py-2 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-[12px] font-medium">
                {rejectError}
              </div>
            )}

            <div className="flex gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => {
                  setRejectingItem(null);
                  setRejectReason('');
                  setRejectError(null);
                }}
                className="flex-1 min-h-[40px] px-4 rounded-xl border border-slate-200 text-slate-700 text-[12.5px] font-semibold hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={actionLoadingId === rejectingItem.id}
                onClick={handleRejectConfirm}
                className="flex-1 min-h-[40px] px-4 rounded-xl bg-rose-600 text-white text-[12.5px] font-semibold hover:bg-rose-700 shadow-xs disabled:opacity-50 cursor-pointer"
              >
                {actionLoadingId === rejectingItem.id ? 'Rejecting...' : 'Confirm Rejection'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Proof Image Lightbox with Zoom Controls */}
      {lightboxUrl && (
        <div
          className="fixed inset-0 z-[85] bg-slate-950/90 backdrop-blur-xs flex flex-col items-center justify-center p-4"
          onClick={() => setLightboxUrl(null)}
        >
          <div
            className="flex items-center gap-2 mb-3 bg-white/10 backdrop-blur-md px-3 py-1.5 rounded-xl border border-white/20"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => setZoomScale((s) => Math.max(1, Number((s - 0.5).toFixed(1))))}
              className="p-1.5 text-white hover:bg-white/15 rounded-lg cursor-pointer"
              aria-label="Zoom out"
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <span className="text-[11px] font-mono font-bold text-white min-w-[44px] text-center">
              {Math.round(zoomScale * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setZoomScale((s) => Math.min(3, Number((s + 0.5).toFixed(1))))}
              className="p-1.5 text-white hover:bg-white/15 rounded-lg cursor-pointer"
              aria-label="Zoom in"
            >
              <ZoomIn className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setLightboxUrl(null)}
              className="p-1.5 text-white hover:bg-rose-500/80 rounded-lg cursor-pointer ml-1"
              aria-label="Close lightbox"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div
            className="relative max-w-4xl max-h-[82vh] overflow-auto rounded-2xl border border-white/20"
            onClick={(e) => e.stopPropagation()}
          >
            <img
              src={lightboxUrl}
              alt="Proof document"
              onClick={() => setZoomScale((s) => (s === 1 ? 2 : 1))}
              style={{ transform: `scale(${zoomScale})`, transformOrigin: 'center center' }}
              className="max-h-[80vh] max-w-full object-contain transition-transform duration-150 cursor-zoom-in"
            />
          </div>
        </div>
      )}
    </div>
  );
};
