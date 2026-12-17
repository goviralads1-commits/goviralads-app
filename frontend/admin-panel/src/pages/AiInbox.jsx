import React, { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import Header from '../components/Header';
import api from '../services/api';
import { getPermissions, savePermissions } from '../services/authService';

const MAX_REPLY_CHARS = 2000;
// Slightly above the backend's 60s stale-approval recovery window so the button
// never appears before the server accepts the retry.
const STALE_APPROVED_RETRY_AFTER_MS = 65 * 1000;

const STATUS_OPTIONS = [
  { value: 'PENDING_REVIEW', label: 'Pending Review' },
  { value: 'DELIVERY_FAILED', label: 'Delivery Failed' },
  { value: 'DELIVERED', label: 'Delivered' },
  { value: 'EDITED_APPROVED', label: 'Edited & Approved' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'ALL', label: 'All Statuses' },
];

const STATUS_STYLES = {
  PENDING_REVIEW: { label: 'Pending Review', bg: '#fef3c7', color: '#92400e' },
  DELIVERY_FAILED: { label: 'Delivery Failed', bg: '#fee2e2', color: '#b91c1c' },
  DELIVERED: { label: 'Delivered', bg: '#dcfce7', color: '#166534' },
  EDITED_APPROVED: { label: 'Edited & Approved', bg: '#e0e7ff', color: '#3730a3' },
  APPROVED: { label: 'Approved', bg: '#e0e7ff', color: '#3730a3' },
  REJECTED: { label: 'Rejected', bg: '#f1f5f9', color: '#475569' },
  GENERATION_FAILED: { label: 'Generation Failed', bg: '#fee2e2', color: '#b91c1c' },
  BUDGET_SKIPPED: { label: 'Budget Skipped', bg: '#f1f5f9', color: '#475569' },
  SKIPPED: { label: 'Skipped', bg: '#f1f5f9', color: '#475569' },
  SUPERSEDED: { label: 'Superseded', bg: '#f1f5f9', color: '#475569' },
  PENDING_GENERATION: { label: 'Pending Generation', bg: '#f1f5f9', color: '#475569' },
  GENERATING: { label: 'Generating', bg: '#e0e7ff', color: '#3730a3' },
};

const AUDIT_LABELS = {
  APPROVED: 'Approved',
  EDITED_APPROVED: 'Edited & Approved',
  REJECTED: 'Rejected',
  DELIVERED: 'Delivered to client',
  DELIVERY_FAILED: 'Delivery failed',
  DELIVERY_RETRY_STARTED: 'Delivery retry started',
};

const LANGUAGE_LABELS = {
  en: 'English',
  hi: 'Hindi',
  hinglish: 'Hinglish',
};

function extractError(err, fallback = 'Something went wrong') {
  return err?.response?.data?.error || err?.message || fallback;
}

function formatDateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString();
}

function statusMeta(status) {
  return STATUS_STYLES[status] || { label: String(status || 'Unknown'), bg: '#f1f5f9', color: '#475569' };
}

function StatusBadge({ status }) {
  const meta = statusMeta(status);
  return (
    <span
      className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold"
      style={{ backgroundColor: meta.bg, color: meta.color }}
    >
      {meta.label}
    </span>
  );
}

function ChannelBadge({ channel }) {
  const isPlan = channel === 'PLAN_CHAT';
  return (
    <span
      className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold"
      style={{
        backgroundColor: isPlan ? '#ecfeff' : '#f5f3ff',
        color: isPlan ? '#0e7490' : '#6d28d9',
      }}
    >
      {isPlan ? 'Plan Chat' : 'Task Chat'}
    </span>
  );
}

function truncateStyle(lines) {
  return {
    display: '-webkit-box',
    WebkitLineClamp: lines,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  };
}

const AiInbox = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const draftIdParam = searchParams.get('draftId') || '';

  const [access, setAccess] = useState('checking'); // checking | allowed | denied | error
  const [accessError, setAccessError] = useState('');

  const [drafts, setDrafts] = useState([]);
  const [meta, setMeta] = useState(null);
  const [counts, setCounts] = useState({ pendingReview: 0, deliveryFailed: 0 });
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState('');

  const [searchInput, setSearchInput] = useState('');
  const [filters, setFilters] = useState({
    search: '',
    channel: 'ALL',
    status: 'PENDING_REVIEW',
    from: '',
    to: '',
    page: 1,
  });

  const [selectedId, setSelectedId] = useState(draftIdParam);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [audit, setAudit] = useState(null);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState('');

  const [actionMode, setActionMode] = useState(null); // approve | edit | reject | null
  const [actionNote, setActionNote] = useState('');
  const [editText, setEditText] = useState('');
  const [rejectReason, setRejectReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState('');
  const [actionResult, setActionResult] = useState('');

  // ---------------------------------------------------------------------------
  // Access check — frontend convenience only; the backend independently enforces
  // strict Main Admin-only access on every AI inbox endpoint.
  // ---------------------------------------------------------------------------
  const checkAccess = useCallback(async () => {
    setAccess('checking');
    setAccessError('');
    const cached = getPermissions();
    if (cached && cached.canAccessAiInbox === true) {
      setAccess('allowed');
      return;
    }
    try {
      const res = await api.get('/admin/me/permissions');
      savePermissions(res.data);
      setAccess(res.data?.canAccessAiInbox === true ? 'allowed' : 'denied');
    } catch (err) {
      if (err?.response?.status === 403) {
        setAccess('denied');
      } else {
        setAccess('error');
        setAccessError(extractError(err, 'Unable to verify access'));
      }
    }
  }, []);

  useEffect(() => {
    checkAccess();
  }, [checkAccess]);

  // ---------------------------------------------------------------------------
  // Search debounce
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const timer = setTimeout(() => {
      setFilters(prev => (prev.search === searchInput.trim() ? prev : { ...prev, search: searchInput.trim(), page: 1 }));
    }, 350);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // ---------------------------------------------------------------------------
  // Data fetching
  // ---------------------------------------------------------------------------
  const fetchCounts = useCallback(async () => {
    if (access !== 'allowed') return;
    try {
      const res = await api.get('/admin/ai-drafts/counts');
      setCounts({
        pendingReview: Number(res.data?.counts?.pendingReview) || 0,
        deliveryFailed: Number(res.data?.counts?.deliveryFailed) || 0,
      });
    } catch (err) {
      // Counts are non-critical; keep the inbox usable.
    }
  }, [access]);

  const fetchList = useCallback(async () => {
    if (access !== 'allowed') return;
    setListLoading(true);
    setListError('');
    try {
      const params = {
        status: filters.status,
        channel: filters.channel,
        page: filters.page,
        limit: 20,
      };
      if (filters.search) params.search = filters.search;
      if (filters.from) params.from = filters.from;
      if (filters.to) params.to = filters.to;
      const res = await api.get('/admin/ai-drafts', { params });
      setDrafts(Array.isArray(res.data?.drafts) ? res.data.drafts : []);
      setMeta(res.data?.meta || null);
    } catch (err) {
      setDrafts([]);
      setMeta(null);
      setListError(extractError(err, 'Failed to load AI drafts'));
    } finally {
      setListLoading(false);
    }
  }, [access, filters]);

  useEffect(() => {
    if (access !== 'allowed') return;
    fetchCounts();
  }, [access, fetchCounts]);

  useEffect(() => {
    if (access !== 'allowed') return;
    fetchList();
  }, [access, fetchList]);

  const fetchAudit = useCallback(async (draftId) => {
    if (!draftId) return;
    setAuditLoading(true);
    setAuditError('');
    try {
      const res = await api.get(`/admin/ai-drafts/${draftId}/audit`);
      setAudit(res.data?.audit || null);
    } catch (err) {
      setAudit(null);
      setAuditError(extractError(err, 'Failed to load audit history'));
    } finally {
      setAuditLoading(false);
    }
  }, []);

  // Deep-link draftId changes -> selection
  useEffect(() => {
    if (draftIdParam && draftIdParam !== selectedId) {
      setSelectedId(draftIdParam);
    }
  }, [draftIdParam, selectedId]);

  // Auto-select the first visible draft when nothing is selected
  useEffect(() => {
    if (!selectedId && !listLoading && drafts.length > 0) {
      const firstId = drafts[0].id;
      setSelectedId(firstId);
      setSearchParams({ draftId: firstId }, { replace: true });
    }
  }, [drafts, listLoading, selectedId, setSearchParams]);

  // Fetch detail + audit for selected draft
  useEffect(() => {
    if (access !== 'allowed' || !selectedId) {
      setDetail(null);
      setDetailError('');
      setAudit(null);
      setAuditError('');
      return undefined;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError('');
    setAudit(null);
    setActionMode(null);
    setActionNote('');
    setEditText('');
    setRejectReason('');
    setActionError('');
    setActionResult('');

    (async () => {
      try {
        const res = await api.get(`/admin/ai-drafts/${selectedId}`);
        if (!cancelled) setDetail(res.data?.draft || null);
      } catch (err) {
        if (!cancelled) {
          setDetail(null);
          setDetailError(extractError(err, 'Failed to load draft'));
        }
      } finally {
        if (!cancelled) setDetailLoading(false);
      }
    })();
    fetchAudit(selectedId);
    return () => { cancelled = true; };
  }, [access, selectedId, fetchAudit]);

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------
  const selectDraft = (id) => {
    setSelectedId(id);
    setSearchParams(id ? { draftId: id } : {}, { replace: true });
  };

  const applyFilters = (patch, { resetSelection = false } = {}) => {
    setFilters(prev => {
      const next = { ...prev, ...patch };
      if (next.from && next.to && next.from > next.to) {
        // Keep both values; the backend validates the range and returns an error.
      }
      return next;
    });
    if (resetSelection) {
      setSelectedId('');
      setSearchParams({}, { replace: true });
    }
  };

  const clearFilters = () => {
    setSearchInput('');
    setFilters({ search: '', channel: 'ALL', status: 'PENDING_REVIEW', from: '', to: '', page: 1 });
    setSelectedId('');
    setSearchParams({}, { replace: true });
  };

  const refreshAfterMutation = () => {
    fetchCounts();
    fetchList();
    if (selectedId) fetchAudit(selectedId);
    window.dispatchEvent(new Event('gva-ai-draft-updated'));
  };

  const handleActionError = (err) => {
    const status = err?.response?.status;
    setActionError(extractError(err, 'Review action failed'));
    if (status === 409) {
      // State changed elsewhere (e.g. concurrent approval): reload the true state.
      setActionMode(null);
      api.get(`/admin/ai-drafts/${selectedId}`)
        .then(res => { if (res.data?.draft) setDetail(res.data.draft); })
        .catch(() => {})
        .finally(() => refreshAfterMutation());
    }
  };

  const handleActionResponse = (data, mode) => {
    if (data?.draft) setDetail(data.draft);
    setActionMode(null);
    setActionNote('');
    setEditText('');
    setRejectReason('');
    setActionError('');

    if (mode === 'reject') {
      setActionResult('Draft rejected. Nothing was sent to the client.');
    } else if (data?.delivered === false) {
      const reason = data?.deliveryError?.message || data?.deliveryError?.code || 'delivery failed';
      setActionResult('');
      setActionError(`Reply was approved, but delivery failed: ${reason}. The draft and audit history were kept for safe retry.`);
    } else if (data?.alreadyDelivered) {
      setActionResult('This reply was already delivered. No duplicate message was sent.');
    } else {
      setActionResult('Reply approved and delivered to the client.');
    }
    refreshAfterMutation();
  };

  const submitApprove = async () => {
    if (!detail || submitting) return;
    const isEdit = actionMode === 'edit';
    const finalText = isEdit ? editText.trim() : String(detail.draftText || '').trim();
    if (!finalText) {
      setActionError(isEdit ? 'Reply text cannot be empty.' : 'This draft has no reply text to approve. Use Edit & Approve instead.');
      return;
    }
    if (finalText.length > MAX_REPLY_CHARS) {
      setActionError(`Reply text must be ${MAX_REPLY_CHARS} characters or fewer.`);
      return;
    }
    setSubmitting(true);
    setActionError('');
    try {
      const note = actionNote.trim() || undefined;
      const res = isEdit
        ? await api.post(`/admin/ai-drafts/${detail.id}/edit-approve`, { editedText: finalText, note })
        : await api.post(`/admin/ai-drafts/${detail.id}/approve`, { note });
      handleActionResponse(res.data, isEdit ? 'edit' : 'approve');
    } catch (err) {
      handleActionError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const submitReject = async () => {
    if (!detail || submitting) return;
    setSubmitting(true);
    setActionError('');
    try {
      const reason = rejectReason.trim() || undefined;
      const res = await api.post(`/admin/ai-drafts/${detail.id}/reject`, { reason });
      handleActionResponse(res.data, 'reject');
    } catch (err) {
      handleActionError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const submitRetry = async () => {
    if (!detail || submitting) return;
    setSubmitting(true);
    setActionError('');
    setActionResult('');
    try {
      const res = await api.post(`/admin/ai-drafts/${detail.id}/retry-delivery`);
      handleActionResponse(res.data, 'retry');
    } catch (err) {
      handleActionError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const startAction = (mode) => {
    setActionResult('');
    setActionError('');
    setActionNote('');
    setRejectReason('');
    setEditText(mode === 'edit' ? String(detail?.draftText || '') : '');
    setActionMode(mode);
  };

  // ---------------------------------------------------------------------------
  // Render: gate states
  // ---------------------------------------------------------------------------
  if (access === 'checking') {
    return (
      <div className="min-h-screen bg-slate-50">
        <Header />
        <div className="max-w-3xl mx-auto px-4 py-20 text-center">
          <div className="inline-block w-8 h-8 border-4 border-indigo-200 border-t-indigo-600 rounded-full animate-spin" />
          <p className="mt-4 text-sm text-slate-500">Verifying access…</p>
        </div>
      </div>
    );
  }

  if (access === 'denied') {
    return (
      <div className="min-h-screen bg-slate-50">
        <Header />
        <div className="max-w-3xl mx-auto px-4 py-20">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-10 text-center">
            <div className="text-4xl mb-3">🔒</div>
            <h1 className="text-xl font-semibold text-slate-900">Main Admin only</h1>
            <p className="mt-2 text-sm text-slate-600">
              The AI Approval Inbox is restricted to the Main Admin account. No AI draft content is available here.
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (access === 'error') {
    return (
      <div className="min-h-screen bg-slate-50">
        <Header />
        <div className="max-w-3xl mx-auto px-4 py-20">
          <div className="bg-white rounded-2xl border border-red-200 shadow-sm p-10 text-center">
            <h1 className="text-lg font-semibold text-slate-900">Unable to verify access</h1>
            <p className="mt-2 text-sm text-red-600">{accessError}</p>
            <button
              type="button"
              onClick={checkAccess}
              className="mt-5 px-4 py-2 rounded-xl bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700"
            >
              Retry
            </button>
          </div>
        </div>
      </div>
    );
  }

  const totalPages = Math.max(1, Number(meta?.totalPages) || 1);
  const currentPage = Number(meta?.page) || filters.page;
  const historyMessages = Array.isArray(detail?.conversationHistory)
    ? detail.conversationHistory
    : (Array.isArray(detail?.context?.recentMessages) ? detail.context.recentMessages : []);
  const clientLabel = detail?.client?.name || 'Client';
  const approvePreviewText = detail ? String(detail.draftText || '').trim() : '';
  const editPreviewText = editText.trim();
  const canReviewPending = Boolean(detail)
    && detail.status === 'PENDING_REVIEW'
    && detail.conversationAccessible !== false
    && !detailLoading;
  const isStaleApproved = Boolean(detail)
    && (detail.status === 'APPROVED' || detail.status === 'EDITED_APPROVED')
    && detail.updatedAt
    && (Date.now() - new Date(detail.updatedAt).getTime() >= STALE_APPROVED_RETRY_AFTER_MS);

  return (
    <div className="min-h-screen bg-slate-50">
      <Header />
      <main style={{ maxWidth: '1400px', margin: '0 auto', padding: '24px 20px 96px' }}>
        {/* Page header */}
        <div className="flex flex-wrap items-start justify-between gap-4 mb-5">
          <div>
            <h1 className="text-2xl font-bold text-slate-900">AI Approval Inbox</h1>
            <p className="mt-1 text-sm text-slate-600">
              Review AI-drafted replies before anything is sent to clients. Only the Main Admin can approve.
            </p>
          </div>
          <button
            type="button"
            onClick={() => { fetchCounts(); fetchList(); if (selectedId) fetchAudit(selectedId); }}
            className="px-4 py-2 rounded-xl border border-slate-200 bg-white text-sm font-semibold text-slate-700 hover:bg-slate-50"
          >
            Refresh
          </button>
        </div>

        {/* Stat cards */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-5">
          <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Pending Review</p>
            <p className="mt-1 text-2xl font-bold text-amber-700">{counts.pendingReview}</p>
          </div>
          <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Delivery Failed</p>
            <p className="mt-1 text-2xl font-bold text-red-700">{counts.deliveryFailed}</p>
          </div>
          <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Matching Filter</p>
            <p className="mt-1 text-2xl font-bold text-slate-800">{meta?.total ?? drafts.length}</p>
          </div>
        </div>

        {/* Filters */}
        <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm mb-5">
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-6 gap-3">
            <div className="xl:col-span-2">
              <label htmlFor="ai-search" className="block text-xs font-semibold text-slate-500 mb-1">Search</label>
              <input
                id="ai-search"
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Client, client message or reply…"
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>
            <div>
              <label htmlFor="ai-channel" className="block text-xs font-semibold text-slate-500 mb-1">Chat Type</label>
              <select
                id="ai-channel"
                value={filters.channel}
                onChange={(e) => applyFilters({ channel: e.target.value, page: 1 }, { resetSelection: true })}
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm text-slate-800 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              >
                <option value="ALL">All Chats</option>
                <option value="PLAN_CHAT">Plan Chat</option>
                <option value="TASK_CHAT">Task Chat</option>
              </select>
            </div>
            <div>
              <label htmlFor="ai-status" className="block text-xs font-semibold text-slate-500 mb-1">Status</label>
              <select
                id="ai-status"
                value={filters.status}
                onChange={(e) => applyFilters({ status: e.target.value, page: 1 }, { resetSelection: true })}
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm text-slate-800 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              >
                {STATUS_OPTIONS.map(option => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="ai-from" className="block text-xs font-semibold text-slate-500 mb-1">From</label>
              <input
                id="ai-from"
                type="date"
                value={filters.from}
                onChange={(e) => applyFilters({ from: e.target.value, page: 1 }, { resetSelection: true })}
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>
            <div>
              <label htmlFor="ai-to" className="block text-xs font-semibold text-slate-500 mb-1">To</label>
              <div className="flex gap-2">
                <input
                  id="ai-to"
                  type="date"
                  value={filters.to}
                  onChange={(e) => applyFilters({ to: e.target.value, page: 1 }, { resetSelection: true })}
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                <button
                  type="button"
                  onClick={clearFilters}
                  title="Clear filters"
                  className="px-3 py-2 rounded-xl border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 whitespace-nowrap"
                >
                  Clear
                </button>
              </div>
            </div>
          </div>
          {filters.from && filters.to && filters.from > filters.to && (
            <p className="mt-2 text-xs text-red-600">The From date must be on or before the To date.</p>
          )}
        </div>

        {/* Master / detail */}
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[380px_minmax(0,1fr)] items-start">
          {/* Draft list */}
          <section className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-800">AI Drafts</h2>
              <span className="text-xs text-slate-500">{meta?.total ?? drafts.length} total</span>
            </div>

            {listLoading && drafts.length === 0 ? (
              <div className="p-8 text-center">
                <div className="inline-block w-6 h-6 border-4 border-indigo-200 border-t-indigo-600 rounded-full animate-spin" />
                <p className="mt-3 text-sm text-slate-500">Loading drafts…</p>
              </div>
            ) : listError ? (
              <div className="p-6 text-center">
                <p className="text-sm text-red-600">{listError}</p>
                <button
                  type="button"
                  onClick={fetchList}
                  className="mt-3 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700"
                >
                  Retry
                </button>
              </div>
            ) : drafts.length === 0 ? (
              <div className="p-8 text-center">
                <div className="text-3xl mb-2">📭</div>
                <p className="text-sm font-semibold text-slate-700">No AI drafts found</p>
                <p className="mt-1 text-xs text-slate-500">Try adjusting the filters or status.</p>
              </div>
            ) : (
              <>
                <div className="max-h-[70vh] overflow-y-auto divide-y divide-slate-100">
                  {drafts.map(draft => {
                    const isSelected = draft.id === selectedId;
                    const clientMessage = draft.latestClientMessageText || draft.sourceMessageText || '';
                    return (
                      <button
                        key={draft.id}
                        type="button"
                        onClick={() => selectDraft(draft.id)}
                        className={`w-full text-left px-4 py-3 transition-colors ${isSelected ? 'bg-indigo-50' : 'hover:bg-slate-50'}`}
                        style={isSelected ? { borderLeft: '3px solid #4f46e5' } : { borderLeft: '3px solid transparent' }}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-semibold text-slate-900 truncate">
                            {draft.client?.name || 'Unknown client'}
                          </span>
                          <StatusBadge status={draft.status} />
                        </div>
                        <div className="mt-1 flex items-center gap-2 flex-wrap">
                          <ChannelBadge channel={draft.channel} />
                          {draft.language && (
                            <span className="text-[11px] font-medium text-slate-500">
                              {LANGUAGE_LABELS[draft.language] || draft.language}
                            </span>
                          )}
                          {draft.conversationRef?.title && (
                            <span className="text-[11px] text-slate-500 truncate max-w-[160px]">
                              {draft.conversationRef.title}
                            </span>
                          )}
                        </div>
                        {clientMessage && (
                          <p className="mt-2 text-xs text-slate-600" style={truncateStyle(2)}>
                            <span className="font-semibold text-slate-500">Client: </span>{clientMessage}
                          </p>
                        )}
                        {draft.draftText && (
                          <p className="mt-1 text-xs text-indigo-700" style={truncateStyle(2)}>
                            <span className="font-semibold text-indigo-500">AI: </span>{draft.draftText}
                          </p>
                        )}
                        <p className="mt-2 text-[11px] text-slate-400">{formatDateTime(draft.createdAt)}</p>
                      </button>
                    );
                  })}
                </div>
                <div className="px-4 py-3 border-t border-slate-100 flex items-center justify-between">
                  <button
                    type="button"
                    disabled={currentPage <= 1}
                    onClick={() => applyFilters({ page: Math.max(1, currentPage - 1) })}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 disabled:opacity-40"
                  >
                    ← Prev
                  </button>
                  <span className="text-xs text-slate-500">Page {currentPage} of {totalPages}</span>
                  <button
                    type="button"
                    disabled={currentPage >= totalPages}
                    onClick={() => applyFilters({ page: Math.min(totalPages, currentPage + 1) })}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 disabled:opacity-40"
                  >
                    Next →
                  </button>
                </div>
              </>
            )}
          </section>

          {/* Draft detail */}
          <section className="bg-white rounded-2xl border border-slate-200 shadow-sm min-h-[400px]">
            {!selectedId ? (
              <div className="p-12 text-center">
                <div className="text-3xl mb-2">🤖</div>
                <p className="text-sm font-semibold text-slate-700">Select a draft to review</p>
                <p className="mt-1 text-xs text-slate-500">The exact reply text is shown before anything is sent.</p>
              </div>
            ) : detailLoading && !detail ? (
              <div className="p-12 text-center">
                <div className="inline-block w-6 h-6 border-4 border-indigo-200 border-t-indigo-600 rounded-full animate-spin" />
                <p className="mt-3 text-sm text-slate-500">Loading draft…</p>
              </div>
            ) : detailError ? (
              <div className="p-8 text-center">
                <p className="text-sm text-red-600">{detailError}</p>
                <button
                  type="button"
                  onClick={() => selectDraft(selectedId)}
                  className="mt-3 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700"
                >
                  Retry
                </button>
              </div>
            ) : !detail ? (
              <div className="p-12 text-center text-sm text-slate-500">Draft not available.</div>
            ) : (
              <div className="p-5 space-y-5">
                {/* Detail header */}
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <h2 className="text-lg font-bold text-slate-900">{clientLabel}</h2>
                      <ChannelBadge channel={detail.channel} />
                      <StatusBadge status={detail.status} />
                    </div>
                    <p className="mt-1 text-xs text-slate-500">
                      {detail.client?.identifier ? `${detail.client.identifier} · ` : ''}
                      Created {formatDateTime(detail.createdAt)}
                      {detail.lastClientMessageAt ? ` · Last client message ${formatDateTime(detail.lastClientMessageAt)}` : ''}
                    </p>
                    <p className="mt-1 text-xs text-slate-600">
                      {detail.channelLabel}
                      {detail.conversationRef?.title ? ` · ${detail.conversationRef.title}` : ''}
                      {detail.conversationRef?.conversationId ? ` · Ref ${detail.conversationRef.conversationId}` : ''}
                    </p>
                  </div>
                  <div className="text-right">
                    {detail.language && (
                      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold bg-slate-100 text-slate-700">
                        {LANGUAGE_LABELS[detail.language] || detail.language}
                      </span>
                    )}
                    {detail.needsHuman && (
                      <p className="mt-1 text-[11px] font-semibold text-amber-700">Flagged for human review</p>
                    )}
                  </div>
                </div>

                {/* Action feedback */}
                {actionResult && (
                  <div className="rounded-xl border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
                    {actionResult}
                  </div>
                )}
                {actionError && (
                  <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                    {actionError}
                  </div>
                )}

                {detail.conversationAccessible === false && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
                    This draft&apos;s conversation could not be matched to this client. Conversation context is hidden and review actions are disabled.
                  </div>
                )}

                {/* Original client message */}
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-2">Original Client Message</h3>
                  <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
                    <p className="text-sm text-slate-800 whitespace-pre-wrap break-words">
                      {detail.latestClientMessageText || detail.sourceMessageText || '(No client message text available)'}
                    </p>
                    {detail.sourceMessageText
                      && detail.latestClientMessageText
                      && detail.sourceMessageText !== detail.latestClientMessageText && (
                        <div className="mt-3 pt-3 border-t border-slate-200">
                          <p className="text-[11px] font-semibold text-slate-500 mb-1">Triggering message</p>
                          <p className="text-xs text-slate-700 whitespace-pre-wrap break-words">{detail.sourceMessageText}</p>
                        </div>
                      )}
                    <p className="mt-2 text-[11px] text-slate-400">
                      {detail.clientMessageCount ? `${detail.clientMessageCount} client message(s) coalesced` : ''}
                    </p>
                  </div>
                </div>

                {/* Conversation history */}
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-2">Relevant Conversation History</h3>
                  {historyMessages.length === 0 ? (
                    <p className="text-xs text-slate-500">
                      {detail.conversationAccessible === false ? 'Conversation history is unavailable.' : 'No earlier messages in this conversation.'}
                    </p>
                  ) : (
                    <div className="rounded-xl border border-slate-200 bg-white p-3 max-h-72 overflow-y-auto space-y-2">
                      {historyMessages.map((message, index) => {
                        const isAdmin = message.sender === 'ADMIN';
                        return (
                          <div key={index} className={`flex ${isAdmin ? 'justify-end' : 'justify-start'}`}>
                            <div
                              className={`max-w-[85%] rounded-xl px-3 py-2 text-sm ${
                                isAdmin ? 'bg-indigo-50 text-indigo-900' : 'bg-slate-100 text-slate-800'
                              }`}
                            >
                              <p className="text-[10px] font-bold uppercase tracking-wide mb-1 opacity-60">
                                {isAdmin ? 'Admin' : 'Client'}
                                {message.createdAt ? ` · ${formatDateTime(message.createdAt)}` : ''}
                              </p>
                              <p className="whitespace-pre-wrap break-words">{message.text}</p>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* AI suggested reply */}
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-2">AI Suggested Reply</h3>
                  {detail.draftText ? (
                    <div className="rounded-xl border border-indigo-200 bg-indigo-50 p-4">
                      <p className="text-sm text-indigo-950 whitespace-pre-wrap break-words">{detail.draftText}</p>
                    </div>
                  ) : (
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-500">
                      The AI did not produce reply text for this draft.
                    </div>
                  )}
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                    {detail.language && <span>Language: {LANGUAGE_LABELS[detail.language] || detail.language}</span>}
                    {typeof detail.confidence === 'number' && (
                      <span>Confidence: {Math.round(detail.confidence * 100)}%</span>
                    )}
                    {Array.isArray(detail.flags) && detail.flags.length > 0 && (
                      <span>Flags: {detail.flags.join(', ')}</span>
                    )}
                    <span>Characters: {detail.draftText.length}/{MAX_REPLY_CHARS}</span>
                  </div>
                </div>

                {/* Scoped context metadata (allowlisted backend output only) */}
                {detail.context?.conversation && (
                  <div>
                    <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-2">Scoped Context</h3>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700 space-y-1">
                      {detail.context.conversation.plan?.title && (
                        <p><span className="font-semibold">Plan:</span> {detail.context.conversation.plan.title}</p>
                      )}
                      {detail.context.conversation.task?.title && (
                        <p><span className="font-semibold">Task:</span> {detail.context.conversation.task.title}</p>
                      )}
                      {detail.context.conversation.latestOrder?.status && (
                        <p><span className="font-semibold">Latest order:</span> {detail.context.conversation.latestOrder.status}</p>
                      )}
                      {detail.context.client?.preferredLanguage && (
                        <p><span className="font-semibold">Client preferred language:</span> {detail.context.client.preferredLanguage}</p>
                      )}
                    </div>
                  </div>
                )}

                {/* Review actions */}
                {detail.status === 'PENDING_REVIEW' && (
                  <div className="border-t border-slate-100 pt-4">
                    <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-3">Review Action</h3>

                    {!actionMode && (
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={!canReviewPending}
                          onClick={() => startAction('approve')}
                          className="px-4 py-2 rounded-xl bg-green-600 text-white text-sm font-semibold hover:bg-green-700 disabled:opacity-40"
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          disabled={!canReviewPending}
                          onClick={() => startAction('edit')}
                          className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700 disabled:opacity-40"
                        >
                          Edit &amp; Approve
                        </button>
                        <button
                          type="button"
                          disabled={!canReviewPending}
                          onClick={() => startAction('reject')}
                          className="px-4 py-2 rounded-xl border border-red-200 bg-white text-red-700 text-sm font-semibold hover:bg-red-50 disabled:opacity-40"
                        >
                          Reject
                        </button>
                      </div>
                    )}

                    {actionMode === 'approve' && (
                      <div className="rounded-xl border border-green-200 bg-green-50 p-4 space-y-3">
                        <p className="text-xs font-semibold text-green-900">
                          Confirm: this exact text will be sent to {clientLabel}:
                        </p>
                        <div className="rounded-lg border border-green-200 bg-white p-3">
                          <p className="text-sm text-slate-900 whitespace-pre-wrap break-words">
                            {approvePreviewText || '(empty)'}
                          </p>
                        </div>
                        <div>
                          <label htmlFor="ai-approve-note" className="block text-xs font-semibold text-green-900 mb-1">
                            Review note (optional)
                          </label>
                          <input
                            id="ai-approve-note"
                            type="text"
                            value={actionNote}
                            onChange={(e) => setActionNote(e.target.value)}
                            maxLength={MAX_REPLY_CHARS}
                            placeholder="Optional note for audit history"
                            className="w-full rounded-lg border border-green-200 px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-green-500"
                          />
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={submitting || !approvePreviewText}
                            onClick={submitApprove}
                            className="px-4 py-2 rounded-xl bg-green-600 text-white text-sm font-semibold hover:bg-green-700 disabled:opacity-40"
                          >
                            {submitting ? 'Sending…' : 'Confirm & Send to Client'}
                          </button>
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => setActionMode(null)}
                            className="px-4 py-2 rounded-xl border border-slate-200 bg-white text-slate-700 text-sm font-semibold hover:bg-slate-50"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {actionMode === 'edit' && (
                      <div className="rounded-xl border border-indigo-200 bg-indigo-50 p-4 space-y-3">
                        <div>
                          <label htmlFor="ai-edit-text" className="block text-xs font-semibold text-indigo-900 mb-1">
                            Edit reply before sending
                          </label>
                          <textarea
                            id="ai-edit-text"
                            rows={6}
                            value={editText}
                            onChange={(e) => setEditText(e.target.value)}
                            className="w-full rounded-lg border border-indigo-200 px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                          />
                          <p className={`mt-1 text-[11px] ${editPreviewText.length > MAX_REPLY_CHARS ? 'text-red-600' : 'text-slate-500'}`}>
                            {editPreviewText.length}/{MAX_REPLY_CHARS} characters
                          </p>
                        </div>
                        <div className="rounded-lg border border-indigo-200 bg-white p-3">
                          <p className="text-[11px] font-semibold text-indigo-700 mb-1">
                            Exact text that will be sent to {clientLabel}:
                          </p>
                          <p className="text-sm text-slate-900 whitespace-pre-wrap break-words">
                            {editPreviewText || '(empty)'}
                          </p>
                        </div>
                        <div>
                          <label htmlFor="ai-edit-note" className="block text-xs font-semibold text-indigo-900 mb-1">
                            Review note (optional)
                          </label>
                          <input
                            id="ai-edit-note"
                            type="text"
                            value={actionNote}
                            onChange={(e) => setActionNote(e.target.value)}
                            maxLength={MAX_REPLY_CHARS}
                            placeholder="Optional note for audit history"
                            className="w-full rounded-lg border border-indigo-200 px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                          />
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={submitting || !editPreviewText || editPreviewText.length > MAX_REPLY_CHARS}
                            onClick={submitApprove}
                            className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700 disabled:opacity-40"
                          >
                            {submitting ? 'Sending…' : 'Confirm Edit & Send to Client'}
                          </button>
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => setActionMode(null)}
                            className="px-4 py-2 rounded-xl border border-slate-200 bg-white text-slate-700 text-sm font-semibold hover:bg-slate-50"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {actionMode === 'reject' && (
                      <div className="rounded-xl border border-red-200 bg-red-50 p-4 space-y-3">
                        <p className="text-xs font-semibold text-red-900">
                          Rejecting discards this draft without sending anything to {clientLabel}.
                        </p>
                        <div>
                          <label htmlFor="ai-reject-reason" className="block text-xs font-semibold text-red-900 mb-1">
                            Reason (optional)
                          </label>
                          <input
                            id="ai-reject-reason"
                            type="text"
                            value={rejectReason}
                            onChange={(e) => setRejectReason(e.target.value)}
                            maxLength={MAX_REPLY_CHARS}
                            placeholder="Why is this draft being rejected?"
                            className="w-full rounded-lg border border-red-200 px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-red-500"
                          />
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={submitReject}
                            className="px-4 py-2 rounded-xl bg-red-600 text-white text-sm font-semibold hover:bg-red-700 disabled:opacity-40"
                          >
                            {submitting ? 'Rejecting…' : 'Confirm Reject'}
                          </button>
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => setActionMode(null)}
                            className="px-4 py-2 rounded-xl border border-slate-200 bg-white text-slate-700 text-sm font-semibold hover:bg-slate-50"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Delivery failure recovery */}
                {detail.status === 'DELIVERY_FAILED' && (
                  <div className="border-t border-slate-100 pt-4">
                    <div className="rounded-xl border border-red-200 bg-red-50 p-4">
                      <p className="text-sm font-semibold text-red-900">Delivery failed — approved reply was not delivered</p>
                      {detail.error?.message && (
                        <p className="mt-1 text-xs text-red-700">
                          {detail.error.code ? `${detail.error.code}: ` : ''}{detail.error.message}
                        </p>
                      )}
                      {detail.deliveredText && (
                        <div className="mt-3 rounded-lg border border-red-200 bg-white p-3">
                          <p className="text-[11px] font-semibold text-slate-500 mb-1">Approved text preserved for retry</p>
                          <p className="text-sm text-slate-900 whitespace-pre-wrap break-words">{detail.deliveredText}</p>
                        </div>
                      )}
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={submitRetry}
                        className="mt-3 px-4 py-2 rounded-xl bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700 disabled:opacity-40"
                      >
                        {submitting ? 'Retrying…' : 'Retry Delivery'}
                      </button>
                    </div>
                  </div>
                )}

                {/* Review / delivery summary for reviewed drafts */}
                {detail.status !== 'PENDING_REVIEW' && detail.status !== 'DELIVERY_FAILED' && (
                  <div className="border-t border-slate-100 pt-4">
                    <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-2">Review &amp; Delivery</h3>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700 space-y-1">
                      <p><span className="font-semibold">Decision:</span> {detail.review?.decision || '—'}</p>
                      <p><span className="font-semibold">Reviewed by:</span> {detail.review?.reviewer?.name || '—'}</p>
                      <p><span className="font-semibold">Reviewed at:</span> {formatDateTime(detail.review?.reviewedAt)}</p>
                      {detail.review?.note && <p><span className="font-semibold">Note:</span> {detail.review.note}</p>}
                      {detail.deliveredText && (
                        <div className="pt-2">
                          <p className="font-semibold mb-1">Sent text</p>
                          <p className="rounded-lg bg-white border border-slate-200 p-2 text-slate-800 whitespace-pre-wrap break-words">
                            {detail.deliveredText}
                          </p>
                        </div>
                      )}
                      {detail.delivery?.deliveredAt && (
                        <>
                          <p><span className="font-semibold">Delivered at:</span> {formatDateTime(detail.delivery.deliveredAt)}</p>
                          <p><span className="font-semibold">Delivered by:</span> {detail.delivery.deliveredByActor?.name || '—'}</p>
                          {detail.delivery.channelMessageId && (
                            <p className="break-all"><span className="font-semibold">Message ref:</span> {detail.delivery.channelMessageId}</p>
                          )}
                        </>
                      )}
                    </div>
                    {isStaleApproved && (
                      <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3">
                        <p className="text-xs text-amber-800">
                          This reply was approved but delivery was not recorded. Retrying is safe and will not duplicate the client message.
                        </p>
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={submitRetry}
                          className="mt-2 px-4 py-2 rounded-xl bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700 disabled:opacity-40"
                        >
                          {submitting ? 'Retrying…' : 'Retry Delivery'}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* Saved edits */}
                {Array.isArray(detail.edits) && detail.edits.length > 0 && (
                  <div>
                    <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-2">Saved Edited Versions</h3>
                    <div className="space-y-2">
                      {detail.edits.map((edit, index) => (
                        <div key={index} className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                          <p className="text-[11px] text-slate-500 mb-1">
                            {formatDateTime(edit.editedAt)} · {edit.editedByActor?.name || 'Main Admin'}
                          </p>
                          <p className="text-sm text-slate-800 whitespace-pre-wrap break-words">{edit.text}</p>
                        </div>
                      ))}
                    </div>
                    <p className="mt-2 text-[11px] text-slate-400">The original AI-generated text is preserved above.</p>
                  </div>
                )}

                {/* Audit history */}
                <div className="border-t border-slate-100 pt-4">
                  <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500 mb-2">Audit History</h3>
                  {auditLoading ? (
                    <p className="text-xs text-slate-500">Loading audit history…</p>
                  ) : auditError ? (
                    <div className="text-xs text-red-600">
                      {auditError}
                      <button
                        type="button"
                        onClick={() => fetchAudit(detail.id)}
                        className="ml-2 underline font-semibold"
                      >
                        Retry
                      </button>
                    </div>
                  ) : !audit || !Array.isArray(audit.events) || audit.events.length === 0 ? (
                    <p className="text-xs text-slate-500">No audit events recorded yet.</p>
                  ) : (
                    <ol className="space-y-2">
                      {audit.events.map((event, index) => (
                        <li key={index} className="rounded-xl border border-slate-200 bg-white p-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-slate-800">
                              {AUDIT_LABELS[event.type] || event.type}
                            </span>
                            <span className="text-slate-400">{formatDateTime(event.at)}</span>
                          </div>
                          <p className="mt-1 text-slate-500">
                            {event.actor?.name || 'System'}
                            {event.actor?.identifier ? ` (${event.actor.identifier})` : ''}
                          </p>
                          {event.meta?.note && <p className="mt-1 text-slate-700">Note: {event.meta.note}</p>}
                          {event.meta?.reason && <p className="mt-1 text-slate-700">Reason: {event.meta.reason}</p>}
                          {event.meta?.code && (
                            <p className="mt-1 text-red-600">{event.meta.code}{event.meta.message ? `: ${event.meta.message}` : ''}</p>
                          )}
                          {event.meta?.channelMessageId && (
                            <p className="mt-1 text-slate-500 break-all">Message ref: {event.meta.channelMessageId}</p>
                          )}
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              </div>
            )}
          </section>
        </div>
      </main>
    </div>
  );
};

export default AiInbox;
