import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import Header from '../components/Header';
import api from '../services/api';
import { getPermissions, savePermissions } from '../services/authService';

const MAX_REPLY_CHARS = 2000;
// Slightly above the backend's 60s stale-approval recovery window so the button
// never appears before the server accepts the retry.
const STALE_APPROVED_RETRY_AFTER_MS = 65 * 1000;

const PAGE_BG = {
  backgroundColor: '#f6f7fb',
  backgroundImage:
    'radial-gradient(1100px 520px at 8% -12%, rgba(224, 231, 255, 0.75) 0%, rgba(224, 231, 255, 0) 60%), radial-gradient(900px 480px at 100% 0%, rgba(207, 250, 254, 0.55) 0%, rgba(207, 250, 254, 0) 55%)',
};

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
  PENDING_REVIEW: { label: 'Pending Review', bg: '#fef3c7', color: '#b45309', dot: '#f59e0b', icon: 'clock' },
  DELIVERY_FAILED: { label: 'Delivery Failed', bg: '#ffe4e6', color: '#be123c', dot: '#f43f5e', icon: 'alert' },
  DELIVERED: { label: 'Delivered', bg: '#dcfce7', color: '#15803d', dot: '#22c55e', icon: 'checkCircle' },
  EDITED_APPROVED: { label: 'Edited & Approved', bg: '#e0e7ff', color: '#4338ca', dot: '#6366f1', icon: 'pencil' },
  APPROVED: { label: 'Approved', bg: '#e0e7ff', color: '#4338ca', dot: '#6366f1', icon: 'check' },
  REJECTED: { label: 'Rejected', bg: '#f1f5f9', color: '#475569', dot: '#94a3b8', icon: 'ban' },
  GENERATION_FAILED: { label: 'Generation Failed', bg: '#ffe4e6', color: '#be123c', dot: '#f43f5e', icon: 'alert' },
  BUDGET_SKIPPED: { label: 'Budget Skipped', bg: '#f1f5f9', color: '#475569', dot: '#94a3b8', icon: 'ban' },
  SKIPPED: { label: 'Skipped', bg: '#f1f5f9', color: '#475569', dot: '#94a3b8', icon: 'ban' },
  SUPERSEDED: { label: 'Superseded', bg: '#f1f5f9', color: '#475569', dot: '#94a3b8', icon: 'ban' },
  PENDING_GENERATION: { label: 'Pending Generation', bg: '#f1f5f9', color: '#475569', dot: '#94a3b8', icon: 'clock' },
  GENERATING: { label: 'Generating', bg: '#e0e7ff', color: '#4338ca', dot: '#6366f1', icon: 'sparkles' },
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

const ICON_PATHS = {
  sparkles: (
    <>
      <path d="M12 3l1.7 4.8L18.5 9.5l-4.8 1.7L12 16l-1.7-4.8L5.5 9.5l4.8-1.7L12 3z" />
      <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  alert: (
    <>
      <path d="M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </>
  ),
  checkCircle: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M8.5 12.5l2.5 2.5 4.5-5" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6l7-3z" />
      <path d="M9 12l2 2 4-4" />
    </>
  ),
  refresh: (
    <>
      <path d="M21 12a9 9 0 01-15.5 6.2L3 16" />
      <path d="M3 12a9 9 0 0115.5-6.2L21 8" />
      <path d="M3 21v-5h5" />
      <path d="M21 3v5h-5" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M21 21l-4.3-4.3" />
    </>
  ),
  pencil: (
    <>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4L16.5 3.5z" />
    </>
  ),
  send: (
    <>
      <path d="M22 2L11 13" />
      <path d="M22 2l-7 20-4-9-9-4 20-7z" />
    </>
  ),
  x: (
    <>
      <path d="M18 6L6 18" />
      <path d="M6 6l12 12" />
    </>
  ),
  lock: (
    <>
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 018 0v4" />
    </>
  ),
  inbox: (
    <>
      <path d="M22 12h-6l-2 3h-4l-2-3H2" />
      <path d="M5.5 5.1L2 12v6a2 2 0 002 2h16a2 2 0 002-2v-6l-3.5-6.9A2 2 0 0016.8 4H7.2a2 2 0 00-1.7 1.1z" />
    </>
  ),
  chat: <path d="M21 12a8 8 0 01-8 8H4l2-3a8 8 0 1115-5z" />,
  user: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0116 0" />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3a14 14 0 010 18a14 14 0 010-18z" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5" />
      <path d="M12 8h.01" />
    </>
  ),
  chevronDown: <path d="M6 9l6 6 6-6" />,
  chevronLeft: <path d="M15 18l-6-6 6-6" />,
  chevronRight: <path d="M9 6l6 6-6 6" />,
  arrowLeft: (
    <>
      <path d="M19 12H5" />
      <path d="M12 19l-7-7 7-7" />
    </>
  ),
  history: (
    <>
      <path d="M3 12a9 9 0 109-9 9 9 0 00-6.4 2.6L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  plan: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 10h18" />
      <path d="M8 4v16" />
    </>
  ),
  task: (
    <>
      <path d="M9 11l3 3L22 4" />
      <path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11" />
    </>
  ),
  ban: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M15 9l-6 6" />
      <path d="M9 9l6 6" />
    </>
  ),
  flag: (
    <>
      <path d="M4 22V4" />
      <path d="M4 5c4-2 7 2 11 0v9c-4 2-7-2-11 0" />
    </>
  ),
  eye: (
    <>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  calendar: (
    <>
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M3 10h18" />
      <path d="M8 3v4" />
      <path d="M16 3v4" />
    </>
  ),
  check: <path d="M20 6L9 17l-5-5" />,
  filter: (
    <>
      <path d="M3 5h18" />
      <path d="M6 12h12" />
      <path d="M10 19h4" />
    </>
  ),
  message: (
    <>
      <path d="M21 11.5a8.5 8.5 0 01-8.5 8.5H4l2-3.6A8.5 8.5 0 1121 11.5z" />
      <path d="M8 10h8" />
      <path d="M8 14h5" />
    </>
  ),
};

function Icon({ name, size = 18, className = '', strokeWidth = 1.8 }) {
  const paths = ICON_PATHS[name];
  if (!paths) return null;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {paths}
    </svg>
  );
}

function extractError(err, fallback = 'Something went wrong') {
  return err?.response?.data?.error || err?.message || fallback;
}

function formatDateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatRelativeTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const diffMs = Date.now() - date.getTime();
  if (diffMs <= 0) return 'Just now';
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function statusMeta(status) {
  return STATUS_STYLES[status] || { label: String(status || 'Unknown'), bg: '#f1f5f9', color: '#475569', dot: '#94a3b8', icon: 'info' };
}

function listTitleForStatus(status) {
  if (status === 'PENDING_REVIEW') return 'Waiting for review';
  if (status === 'DELIVERY_FAILED') return 'Delivery issues';
  if (status === 'DELIVERED') return 'Delivered replies';
  if (status === 'REJECTED') return 'Rejected drafts';
  if (status === 'ALL') return 'All drafts';
  return statusMeta(status).label;
}

function clientInitials(name) {
  const clean = String(name || '').trim();
  if (!clean) return '?';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function conversationTitle(draft) {
  const ref = draft?.conversationRef || {};
  if (draft?.channel === 'PLAN_CHAT') return ref.planTitle || ref.title || '';
  if (draft?.channel === 'TASK_CHAT') return ref.taskTitle || ref.title || '';
  return ref.title || ref.planTitle || ref.taskTitle || '';
}

function humanizeToken(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const lower = text.replace(/_/g, ' ').toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function auditDotColor(type) {
  if (type === 'DELIVERED' || type === 'APPROVED' || type === 'EDITED_APPROVED') return '#22c55e';
  if (type === 'REJECTED' || type === 'DELIVERY_FAILED') return '#f43f5e';
  return '#818cf8';
}

function truncateStyle(lines) {
  return {
    display: '-webkit-box',
    WebkitLineClamp: lines,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  };
}

function StatusBadge({ status }) {
  const meta = statusMeta(status);
  return (
    <span
      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-bold"
      style={{ backgroundColor: meta.bg, color: meta.color }}
    >
      <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: meta.dot }} aria-hidden="true" />
      {meta.label}
    </span>
  );
}

function ChannelBadge({ channel }) {
  const isPlan = channel === 'PLAN_CHAT';
  return (
    <span
      className="inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold"
      style={{
        backgroundColor: isPlan ? '#ecfeff' : '#f5f3ff',
        color: isPlan ? '#0e7490' : '#6d28d9',
      }}
    >
      <Icon name={isPlan ? 'plan' : 'task'} size={12} />
      {isPlan ? 'Plan Chat' : 'Task Chat'}
    </span>
  );
}

function LanguageBadge({ language }) {
  if (!language) return null;
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-slate-200 bg-white/80 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
      <Icon name="globe" size={12} className="text-slate-400" />
      {LANGUAGE_LABELS[language] || language}
    </span>
  );
}

function ClientAvatar({ name, size = 'md' }) {
  const sizeClass = size === 'lg' ? 'h-11 w-11 text-sm' : 'h-9 w-9 text-[11px]';
  return (
    <div
      className={`flex shrink-0 items-center justify-center rounded-full font-bold text-white shadow-sm ${sizeClass}`}
      style={{ background: 'linear-gradient(135deg, #818cf8 0%, #4f46e5 100%)' }}
      aria-hidden="true"
    >
      {clientInitials(name)}
    </div>
  );
}

function Spinner({ className = '' }) {
  return (
    <span
      className={`inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent ${className}`}
      aria-hidden="true"
    />
  );
}

const PAGE_STYLES = `
  .gva-ai-msg {
    font-family: 'Inter', 'Noto Sans Devanagari', 'Nirmala UI', 'Segoe UI', Roboto, sans-serif;
  }
  @keyframes gvaAiRise {
    from { opacity: 0; transform: translateY(6px); }
    to { opacity: 1; transform: translateY(0); }
  }
  .gva-ai-rise { animation: gvaAiRise 0.26s ease both; }
  @keyframes gvaAiShimmer {
    0% { background-position: -480px 0; }
    100% { background-position: 480px 0; }
  }
  .gva-ai-skeleton {
    background: linear-gradient(90deg, #eef2f7 0px, #f8fafc 140px, #eef2f7 280px);
    background-size: 560px 100%;
    animation: gvaAiShimmer 1.4s linear infinite;
  }
  .gva-ai-scroll { scrollbar-width: thin; scrollbar-color: #cbd5e1 transparent; }
  .gva-ai-scroll::-webkit-scrollbar { width: 6px; height: 6px; }
  .gva-ai-scroll::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 999px; }
`;

const AiInbox = ({ embedded = false } = {}) => {
  const [searchParams, setSearchParams] = useSearchParams();
  const draftIdParam = searchParams.get('draftId') || '';
  // Embedded inside Support: keep the AI tab query so selecting, filtering or
  // clearing drafts never drops the Admin back to another Support tab.
  const updateSearchParams = useCallback(({ draftId } = {}) => {
    const next = {};
    if (embedded) next.tab = 'ai';
    if (draftId) next.draftId = draftId;
    setSearchParams(next, { replace: true });
  }, [embedded, setSearchParams]);

  const [access, setAccess] = useState('checking'); // checking | allowed | denied | error
  const [accessError, setAccessError] = useState('');

  const [drafts, setDrafts] = useState([]);
  const [meta, setMeta] = useState(null);
  const [counts, setCounts] = useState({ pendingReview: 0, deliveryFailed: 0 });
  const [deliveredCount, setDeliveredCount] = useState(0);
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

  // UI-only helpers (no API/behaviour impact)
  const [showDateFilters, setShowDateFilters] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showAudit, setShowAudit] = useState(false);
  const [showEdits, setShowEdits] = useState(false);
  const [showSafetyInfo, setShowSafetyInfo] = useState(false);
  const [mobileShowDetail, setMobileShowDetail] = useState(Boolean(draftIdParam));
  // Track auto-select generated draftId to prevent deep-link effect from showing detail on mobile
  const autoSelectedDraftIdRef = useRef(null);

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

  // Summary card "Approved / Delivered" — read-only reuse of the existing list
  // endpoint's meta.total with the DELIVERED status filter (limit 1, no content).
  const fetchDeliveredCount = useCallback(async () => {
    if (access !== 'allowed') return;
    try {
      const res = await api.get('/admin/ai-drafts', {
        params: { status: 'DELIVERED', page: 1, limit: 1 },
      });
      setDeliveredCount(Number(res.data?.meta?.total) || 0);
    } catch (err) {
      // Non-critical; keep the inbox usable.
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
    fetchDeliveredCount();
  }, [access, fetchDeliveredCount]);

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
      // Only show detail on mobile if this was NOT triggered by auto-select
      if (draftIdParam !== autoSelectedDraftIdRef.current) {
        setMobileShowDetail(true);
      }
      autoSelectedDraftIdRef.current = null; // Clear after use
    }
  }, [draftIdParam, selectedId]);

  // Auto-select the first visible draft when nothing is selected
  useEffect(() => {
    if (!selectedId && !listLoading && drafts.length > 0) {
      const firstId = drafts[0].id;
      autoSelectedDraftIdRef.current = firstId; // Mark as auto-select
      setSelectedId(firstId);
      updateSearchParams({ draftId: firstId });
    }
  }, [drafts, listLoading, selectedId, updateSearchParams]);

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
    setShowHistory(false);
    setShowAudit(false);
    setShowEdits(false);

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
    updateSearchParams({ draftId: id });
    if (id) setMobileShowDetail(true);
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
      updateSearchParams({});
      setMobileShowDetail(false);
    }
  };

  const clearFilters = () => {
    setSearchInput('');
    setFilters({ search: '', channel: 'ALL', status: 'PENDING_REVIEW', from: '', to: '', page: 1 });
    setSelectedId('');
    updateSearchParams({});
    setMobileShowDetail(false);
    setShowDateFilters(false);
  };

  const refreshAfterMutation = () => {
    fetchCounts();
    fetchDeliveredCount();
    fetchList();
    if (selectedId) fetchAudit(selectedId);
    window.dispatchEvent(new Event('gva-ai-draft-updated'));
  };

  const handleManualRefresh = () => {
    fetchCounts();
    fetchDeliveredCount();
    fetchList();
    if (selectedId) fetchAudit(selectedId);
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
      setActionResult('Already delivered. No duplicate message was sent.');
    } else {
      const name = data?.draft?.client?.name || detail?.client?.name || 'the client';
      setActionResult(`Delivered — your reply was approved and sent to ${name}.`);
    }
    refreshAfterMutation();
  };

  const submitApprove = async () => {
    if (!detail || submitting) return;
    const isEdit = actionMode === 'edit';
    const finalText = isEdit ? editText.trim() : String(detail.draftText || '').trim();
    if (!finalText) {
      setActionError(isEdit ? 'Reply text cannot be empty.' : 'This draft has no reply text to approve. Use Edit Reply instead.');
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
      <div className={embedded ? '' : 'min-h-screen'} style={embedded ? undefined : PAGE_BG}>
        {!embedded && <Header />}
        <div className="mx-auto flex max-w-xl flex-col items-center px-4 py-14 text-center sm:py-20">
          <div
            className="flex h-14 w-14 items-center justify-center rounded-2xl text-white shadow-lg shadow-indigo-200"
            style={{ background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)' }}
          >
            <Icon name="sparkles" size={26} />
          </div>
          <div className="mt-6 h-8 w-8 animate-spin rounded-full border-[3px] border-indigo-200 border-t-indigo-600" aria-hidden="true" />
          <p className="mt-4 text-sm font-semibold text-slate-700">Loading AI Inbox…</p>
          <p className="mt-1 text-xs text-slate-400">Checking your access</p>
        </div>
      </div>
    );
  }

  if (access === 'denied') {
    return (
      <div className={embedded ? '' : 'min-h-screen'} style={embedded ? undefined : PAGE_BG}>
        {!embedded && <Header />}
        <div className="mx-auto max-w-xl px-4 py-12 sm:py-16">
          <div className="rounded-3xl border border-slate-200/80 bg-white p-8 text-center shadow-sm sm:p-10">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100 text-slate-600">
              <Icon name="lock" size={26} />
            </div>
            <h1 className="mt-4 text-xl font-bold text-slate-900">Main Admin only</h1>
            <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-slate-600">
              The AI Inbox is restricted to the Main Admin account. AI drafts are private and are not available to other roles.
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (access === 'error') {
    return (
      <div className={embedded ? '' : 'min-h-screen'} style={embedded ? undefined : PAGE_BG}>
        {!embedded && <Header />}
        <div className="mx-auto max-w-xl px-4 py-12 sm:py-16">
          <div className="rounded-3xl border border-rose-200 bg-white p-8 text-center shadow-sm sm:p-10">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-rose-50 text-rose-600">
              <Icon name="alert" size={26} />
            </div>
            <h1 className="mt-4 text-xl font-bold text-slate-900">Unable to verify access</h1>
            <p className="mt-2 text-sm text-rose-600">{accessError}</p>
            <button
              type="button"
              onClick={checkAccess}
              className="mt-6 inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-700"
            >
              <Icon name="refresh" size={16} />
              Try again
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

  const detailPlanOrTask = detail
    ? (conversationTitle(detail)
      || detail.context?.conversation?.plan?.title
      || detail.context?.conversation?.task?.title
      || '')
    : '';
  const detailClientQuestion = detail
    ? (detail.latestClientMessageText || detail.sourceMessageText || '')
    : '';
  const questionTime = detail?.lastClientMessageAt || detail?.createdAt;
  const latestOrderStatus = detail?.context?.conversation?.latestOrder?.status || '';
  const clientPreferredLanguage = detail?.context?.client?.preferredLanguage || '';
  const filtersActive = Boolean(
    filters.search
    || filters.channel !== 'ALL'
    || filters.status !== 'PENDING_REVIEW'
    || filters.from
    || filters.to
  );
  const dateFilterActive = Boolean(filters.from || filters.to);
  const summaryCards = [
    {
      key: 'pending',
      label: 'Pending AI Replies',
      value: counts.pendingReview,
      hint: 'Waiting for your approval',
      icon: 'clock',
      color: '#b45309',
      soft: '#fef3c7',
      ring: '#f59e0b',
      status: 'PENDING_REVIEW',
    },
    {
      key: 'failed',
      label: 'Delivery Failed',
      value: counts.deliveryFailed,
      hint: 'Approved, not delivered',
      icon: 'alert',
      color: '#be123c',
      soft: '#ffe4e6',
      ring: '#fb7185',
      status: 'DELIVERY_FAILED',
    },
    {
      key: 'delivered',
      label: 'Approved / Delivered',
      value: deliveredCount,
      hint: 'Sent to clients',
      icon: 'checkCircle',
      color: '#15803d',
      soft: '#dcfce7',
      ring: '#22c55e',
      status: 'DELIVERED',
    },
  ];

  return (
    <div className={embedded ? '' : 'min-h-screen'} style={embedded ? undefined : PAGE_BG}>
      <style>{PAGE_STYLES}</style>
      {!embedded && <Header />}
      <main className={embedded ? 'mx-auto w-full px-0 pb-6 pt-0' : 'mx-auto w-full px-3 pb-28 pt-5 sm:px-5 sm:pt-7 lg:px-8'} style={{ maxWidth: embedded ? '100%' : '1400px' }}>
        {/* Page header */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <div
              className={`flex shrink-0 items-center justify-center text-white shadow-sm ${embedded ? 'h-8 w-8 rounded-xl' : 'h-11 w-11 rounded-2xl shadow-lg shadow-indigo-200/80'}`}
              style={{ background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)' }}
            >
              <Icon name="sparkles" size={embedded ? 16 : 22} />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className={`font-bold tracking-tight text-slate-900 ${embedded ? 'text-lg' : 'text-2xl sm:text-[28px]'}`}>AI Inbox</h1>
                <span className="inline-flex items-center gap-1 rounded-full border border-indigo-100 bg-indigo-50 px-2 py-0.5 text-[11px] font-bold text-indigo-700">
                  <Icon name="lock" size={11} />
                  Main Admin
                </span>
              </div>
              {!embedded && (
                <p className="mt-1 text-sm text-slate-600">Review AI-drafted replies and approve what gets sent to your clients.</p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={handleManualRefresh}
            disabled={listLoading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50 disabled:opacity-60"
          >
            <Icon name="refresh" size={14} className={listLoading ? 'animate-spin' : ''} />
            Refresh
          </button>
        </div>

        {/* Compact safety hint with (i) details */}
        <div className="relative mt-3 flex items-center gap-2 rounded-xl border border-indigo-100 bg-white/85 px-3 py-1.5 shadow-sm backdrop-blur">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-emerald-50 text-emerald-600">
            <Icon name="shield" size={14} />
          </span>
          <p className="min-w-0 flex-1 truncate text-xs text-slate-600">
            <span className="font-bold text-slate-900">Nothing is sent automatically.</span>{' '}
            Drafts reach clients only after you approve.
          </p>
          <button
            type="button"
            onClick={() => setShowSafetyInfo(v => !v)}
            aria-label="About draft approval safety"
            aria-expanded={showSafetyInfo}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-slate-200 bg-slate-50 text-[11px] font-bold text-slate-500 transition hover:border-indigo-200 hover:text-indigo-600"
          >
            i
          </button>
          {showSafetyInfo && (
            <div className="gva-ai-rise absolute left-0 top-full z-20 mt-1.5 w-72 max-w-[85vw] rounded-xl border border-slate-200 bg-white p-3 text-xs leading-relaxed text-slate-600 shadow-lg">
              The AI only prepares a draft. Your client receives a reply only after you review it and click{' '}
              <span className="inline-flex items-center gap-1 align-middle font-semibold text-emerald-700">
                <Icon name="send" size={12} />
                Approve &amp; Send
              </span>
              .
            </div>
          )}
        </div>

        {/* Compact status filters */}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {summaryCards.map(card => {
            const active = filters.status === card.status;
            return (
              <button
                key={card.key}
                type="button"
                onClick={() => applyFilters({ status: card.status, page: 1 }, { resetSelection: true })}
                aria-pressed={active}
                title={card.hint}
                className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-xs font-semibold transition hover:shadow-sm"
                style={{
                  borderColor: active ? card.ring : 'rgba(226, 232, 240, 0.9)',
                  backgroundColor: active ? card.soft : '#ffffff',
                  color: card.color,
                }}
              >
                <Icon name={card.icon} size={13} />
                <span className="text-slate-700">{card.label}</span>
                <span className="rounded-full bg-white/85 px-1.5 py-0.5 text-[11px] font-bold" style={{ color: card.color }}>
                  {card.value}
                </span>
                <span className="hidden text-[11px] font-normal text-slate-400 lg:inline">{card.hint}</span>
              </button>
            );
          })}
        </div>

        {/* Search + filters */}
        <section className="mt-3 rounded-2xl border border-slate-200/80 bg-white p-2.5 shadow-sm sm:p-3">
          <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center">
            <div className="relative min-w-0 flex-1">
              <label htmlFor="ai-search" className="sr-only">Search drafts</label>
              <Icon name="search" size={17} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                id="ai-search"
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search client, message or reply…"
                className="w-full rounded-xl border border-slate-200 bg-slate-50/70 py-2.5 pl-10 pr-9 text-sm text-slate-800 placeholder:text-slate-400 focus:border-indigo-300 focus:bg-white focus:outline-none focus:ring-4 focus:ring-indigo-100"
              />
              {searchInput && (
                <button
                  type="button"
                  onClick={() => setSearchInput('')}
                  aria-label="Clear search"
                  className="absolute right-2.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
                >
                  <Icon name="x" size={14} />
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {/* Embedded inside Support the row is narrower, so the controls size to
                  their content and wrap instead of stretching and clipping labels. */}
              <div className={`flex min-w-0 rounded-xl bg-slate-100 p-1 ${embedded ? 'flex-none' : 'flex-1 sm:flex-none'}`} role="group" aria-label="Filter by chat type">
                {[{ value: 'ALL', label: 'All chats' }, { value: 'PLAN_CHAT', label: 'Plan Chat' }, { value: 'TASK_CHAT', label: 'Task Chat' }].map(option => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => applyFilters({ channel: option.value, page: 1 }, { resetSelection: true })}
                    aria-pressed={filters.channel === option.value}
                    className={`flex-1 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition sm:flex-none sm:px-3 sm:text-xs ${
                      filters.channel === option.value
                        ? 'bg-white text-indigo-700 shadow-sm'
                        : 'text-slate-500 hover:text-slate-700'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <label htmlFor="ai-status" className="sr-only">Status</label>
              <select
                id="ai-status"
                value={filters.status}
                onChange={(e) => applyFilters({ status: e.target.value, page: 1 }, { resetSelection: true })}
                className={`min-w-0 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-xs font-semibold text-slate-700 focus:border-indigo-300 focus:outline-none focus:ring-4 focus:ring-indigo-100 ${embedded ? 'flex-none' : 'flex-1 sm:flex-none'}`}
              >
                {STATUS_OPTIONS.map(option => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setShowDateFilters(v => !v)}
                aria-expanded={showDateFilters}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3 py-2.5 text-xs font-semibold transition ${
                  dateFilterActive
                    ? 'border-indigo-200 bg-indigo-50 text-indigo-700'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                }`}
              >
                <Icon name="calendar" size={15} />
                Dates
                {dateFilterActive && <span className="h-1.5 w-1.5 rounded-full bg-indigo-500" aria-hidden="true" />}
                <Icon name="chevronDown" size={14} className={`transition ${showDateFilters ? 'rotate-180' : ''}`} />
              </button>
            </div>
          </div>

          {showDateFilters && (
            <div className="gva-ai-rise mt-3 grid grid-cols-1 gap-3 rounded-xl border border-slate-100 bg-slate-50/70 p-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
              <div>
                <label htmlFor="ai-from" className="mb-1 block text-[11px] font-bold uppercase tracking-wide text-slate-500">From date</label>
                <input
                  id="ai-from"
                  type="date"
                  value={filters.from}
                  onChange={(e) => applyFilters({ from: e.target.value, page: 1 }, { resetSelection: true })}
                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 focus:border-indigo-300 focus:outline-none focus:ring-4 focus:ring-indigo-100"
                />
              </div>
              <div>
                <label htmlFor="ai-to" className="mb-1 block text-[11px] font-bold uppercase tracking-wide text-slate-500">To date</label>
                <input
                  id="ai-to"
                  type="date"
                  value={filters.to}
                  onChange={(e) => applyFilters({ to: e.target.value, page: 1 }, { resetSelection: true })}
                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 focus:border-indigo-300 focus:outline-none focus:ring-4 focus:ring-indigo-100"
                />
              </div>
              <button
                type="button"
                onClick={() => applyFilters({ from: '', to: '', page: 1 }, { resetSelection: true })}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50"
              >
                Clear dates
              </button>
            </div>
          )}

          {filters.from && filters.to && filters.from > filters.to && (
            <p className="mt-2 text-xs font-medium text-rose-600">The From date must be on or before the To date.</p>
          )}

          {filtersActive && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
              <p className="text-xs text-slate-500">
                Showing{' '}
                <strong className="font-semibold text-slate-700">{meta?.total ?? drafts.length}</strong>{' '}
                {(meta?.total ?? drafts.length) === 1 ? 'result' : 'results'}
              </p>
              <button
                type="button"
                onClick={clearFilters}
                className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:text-indigo-700"
              >
                <Icon name="x" size={13} />
                Clear filters
              </button>
            </div>
          )}
        </section>

        {/* Master / detail */}
        <div className="mt-3 grid grid-cols-1 items-start gap-3 sm:gap-4 lg:grid-cols-[minmax(300px,360px)_minmax(0,1fr)]">
          {/* Draft list */}
          <section className={`${mobileShowDetail ? 'hidden lg:block' : 'block'} overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-sm`}>
            <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-3 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <h2 className="truncate text-sm font-bold text-slate-900">{listTitleForStatus(filters.status)}</h2>
                <span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-600">
                  {meta?.total ?? drafts.length}
                </span>
              </div>
              {listLoading && drafts.length > 0 && <Spinner className="h-3.5 w-3.5 text-indigo-500" />}
            </div>

            {listLoading && drafts.length === 0 ? (
              <div className="space-y-3 p-3.5">
                {[0, 1, 2, 3].map(index => (
                  <div key={index} className="rounded-xl border border-slate-100 p-3">
                    <div className="flex items-center gap-3">
                      <div className="gva-ai-skeleton h-9 w-9 rounded-full" />
                      <div className="flex-1 space-y-2">
                        <div className="gva-ai-skeleton h-3 w-1/2 rounded-full" />
                        <div className="gva-ai-skeleton h-2.5 w-3/4 rounded-full" />
                      </div>
                    </div>
                    <div className="mt-3 space-y-2">
                      <div className="gva-ai-skeleton h-2.5 w-full rounded-full" />
                      <div className="gva-ai-skeleton h-2.5 w-2/3 rounded-full" />
                    </div>
                  </div>
                ))}
              </div>
            ) : listError ? (
              <div className="px-5 py-10 text-center">
                <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-rose-50 text-rose-500">
                  <Icon name="alert" size={22} />
                </div>
                <p className="mt-3 text-sm font-bold text-slate-800">Couldn&apos;t load drafts</p>
                <p className="mt-1 text-xs text-rose-600">{listError}</p>
                <button
                  type="button"
                  onClick={fetchList}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
                >
                  <Icon name="refresh" size={14} />
                  Try again
                </button>
              </div>
            ) : drafts.length === 0 ? (
              <div className="px-5 py-10 text-center">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-500">
                  <Icon name={filtersActive ? 'search' : 'inbox'} size={24} />
                </div>
                <p className="mt-3 text-sm font-bold text-slate-800">
                  {filtersActive ? 'No drafts match your filters' : 'You are all caught up'}
                </p>
                <p className="mx-auto mt-1 max-w-[240px] text-xs leading-relaxed text-slate-500">
                  {filtersActive
                    ? 'Try a different search, chat type or status.'
                    : 'There are no drafts waiting for review right now. New AI drafts will appear here automatically.'}
                </p>
                {filtersActive && (
                  <button
                    type="button"
                    onClick={clearFilters}
                    className="mt-4 inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <Icon name="x" size={14} />
                    Clear filters
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="gva-ai-scroll max-h-[58vh] overflow-y-auto p-2 sm:max-h-[62vh] lg:max-h-[70vh]">
                  <div className="space-y-1.5">
                    {drafts.map(draft => {
                      const isSelected = draft.id === selectedId;
                      const clientMessage = draft.latestClientMessageText || draft.sourceMessageText || '';
                      const title = conversationTitle(draft);
                      const when = draft.lastClientMessageAt || draft.createdAt;
                      return (
                        <button
                          key={draft.id}
                          type="button"
                          onClick={() => selectDraft(draft.id)}
                          aria-current={isSelected ? 'true' : undefined}
                          className={`group w-full rounded-xl border p-2.5 text-left transition ${
                            isSelected
                              ? 'border-indigo-200 bg-indigo-50/70 shadow-sm'
                              : 'border-transparent bg-white hover:border-slate-200 hover:bg-slate-50'
                          }`}
                        >
                          <div className="flex items-start gap-2.5">
                            <ClientAvatar name={draft.client?.name} />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-start justify-between gap-2">
                                <p className="truncate text-sm font-semibold text-slate-900">
                                  {draft.client?.name || 'Unknown client'}
                                </p>
                                <span className="shrink-0 pt-0.5 text-[11px] font-medium text-slate-400" title={formatDateTime(when)}>
                                  {formatRelativeTime(when)}
                                </span>
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                <ChannelBadge channel={draft.channel} />
                                {title && (
                                  <span className="inline-flex min-w-0 items-center gap-1 text-[11px] font-medium text-slate-500">
                                    <Icon name={draft.channel === 'TASK_CHAT' ? 'task' : 'plan'} size={12} className="shrink-0" />
                                    <span className="max-w-[150px] truncate">{title}</span>
                                  </span>
                                )}
                              </div>
                              {clientMessage && (
                                <p className="gva-ai-msg mt-2 text-xs leading-relaxed text-slate-600" style={truncateStyle(2)} dir="auto">
                                  {clientMessage}
                                </p>
                              )}
                              <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5">
                                <StatusBadge status={draft.status} />
                                <LanguageBadge language={draft.language} />
                              </div>
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 border-t border-slate-100 px-3 py-3">
                  <button
                    type="button"
                    disabled={currentPage <= 1}
                    onClick={() => applyFilters({ page: Math.max(1, currentPage - 1) })}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-600 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Icon name="chevronLeft" size={14} />
                    Prev
                  </button>
                  <span className="text-xs font-medium text-slate-500">Page {currentPage} of {totalPages}</span>
                  <button
                    type="button"
                    disabled={currentPage >= totalPages}
                    onClick={() => applyFilters({ page: Math.min(totalPages, currentPage + 1) })}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-600 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Next
                    <Icon name="chevronRight" size={14} />
                  </button>
                </div>
              </>
            )}
          </section>

          {/* Draft detail */}
          <section className={`${mobileShowDetail ? 'block' : 'hidden lg:block'} min-h-[420px] overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-sm`}>
            {!selectedId ? (
              <div className="flex min-h-[420px] flex-col items-center justify-center px-6 py-14 text-center">
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-500">
                  <Icon name="message" size={26} />
                </div>
                <p className="mt-4 text-sm font-bold text-slate-800">Select a draft to review</p>
                <p className="mx-auto mt-1 max-w-xs text-xs leading-relaxed text-slate-500">
                  Open any draft from the list to read the client&apos;s question and the AI reply. Nothing is sent until you approve it.
                </p>
              </div>
            ) : (
              <>
                {mobileShowDetail && (
                  <div className="border-b border-slate-100 px-4 py-3 lg:hidden">
                    <button
                      type="button"
                      onClick={() => setMobileShowDetail(false)}
                      className="inline-flex items-center gap-1.5 text-sm font-semibold text-indigo-600"
                    >
                      <Icon name="arrowLeft" size={16} />
                      Back to inbox
                    </button>
                  </div>
                )}

                {detailLoading && !detail ? (
                  <div className="space-y-4 p-4 sm:p-6" aria-label="Loading draft">
                    <div className="flex items-center gap-3">
                      <div className="gva-ai-skeleton h-11 w-11 rounded-full" />
                      <div className="flex-1 space-y-2">
                        <div className="gva-ai-skeleton h-4 w-40 rounded-full" />
                        <div className="gva-ai-skeleton h-2.5 w-56 rounded-full" />
                      </div>
                    </div>
                    <div className="gva-ai-skeleton h-28 w-full rounded-2xl" />
                    <div className="gva-ai-skeleton h-36 w-full rounded-2xl" />
                    <div className="gva-ai-skeleton h-11 w-full rounded-xl" />
                  </div>
                ) : detailError ? (
                  <div className="px-5 py-12 text-center">
                    <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-rose-50 text-rose-500">
                      <Icon name="alert" size={22} />
                    </div>
                    <p className="mt-3 text-sm font-bold text-slate-800">Couldn&apos;t load this draft</p>
                    <p className="mt-1 text-xs text-rose-600">{detailError}</p>
                    <button
                      type="button"
                      onClick={() => selectDraft(selectedId)}
                      className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
                    >
                      <Icon name="refresh" size={14} />
                      Try again
                    </button>
                  </div>
                ) : !detail ? (
                  <div className="px-6 py-16 text-center text-sm text-slate-500">Draft not available.</div>
                ) : (
                  <div className="gva-ai-rise space-y-3 p-3 sm:space-y-4 sm:p-4">
                    {/* Detail header */}
                    <header className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex min-w-0 items-start gap-3">
                        <ClientAvatar name={detail.client?.name} size="lg" />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h2 className="truncate text-lg font-bold text-slate-900 sm:text-xl">{clientLabel}</h2>
                            <StatusBadge status={detail.status} />
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                            {detail.client?.identifier && (
                              <span className="inline-flex items-center gap-1">
                                <Icon name="user" size={12} className="text-slate-400" />
                                {detail.client.identifier}
                              </span>
                            )}
                            {detail.client?.identifier && <span className="text-slate-300" aria-hidden="true">•</span>}
                            <span className="inline-flex items-center gap-1" title={formatDateTime(questionTime)}>
                              <Icon name="clock" size={12} className="text-slate-400" />
                              Received {formatRelativeTime(questionTime)}
                            </span>
                          </div>
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            <ChannelBadge channel={detail.channel} />
                            {detailPlanOrTask && (
                              <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                                <Icon name={detail.channel === 'TASK_CHAT' ? 'task' : 'plan'} size={12} className="shrink-0" />
                                <span className="max-w-[220px] truncate">{detailPlanOrTask}</span>
                              </span>
                            )}
                            <LanguageBadge language={detail.language} />
                            {detail.needsHuman && (
                              <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-700">
                                <Icon name="flag" size={12} />
                                Needs careful review
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    </header>

                    {/* Action feedback */}
                    {actionResult && (
                      <div
                        role="status"
                        className="gva-ai-rise flex items-start gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800"
                      >
                        <Icon name="checkCircle" size={18} className="mt-0.5 shrink-0 text-emerald-600" />
                        <p className="font-medium leading-relaxed">{actionResult}</p>
                      </div>
                    )}
                    {actionError && (
                      <div
                        role="alert"
                        className="gva-ai-rise flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
                      >
                        <Icon name="alert" size={18} className="mt-0.5 shrink-0 text-rose-600" />
                        <p className="font-medium leading-relaxed">{actionError}</p>
                      </div>
                    )}
                    {detail.conversationAccessible === false && (
                      <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                        <Icon name="lock" size={18} className="mt-0.5 shrink-0 text-amber-600" />
                        <p className="leading-relaxed">
                          This draft&apos;s conversation could not be matched to this client. Conversation context is hidden and review actions are disabled.
                        </p>
                      </div>
                    )}

                    {/* Client message */}
                    <section
                      aria-labelledby="ai-client-message-heading"
                      className="rounded-2xl border border-slate-200 bg-slate-50/70 p-3 sm:p-4"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <h3
                          id="ai-client-message-heading"
                          className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wide text-slate-500"
                        >
                          <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-white text-slate-500 shadow-sm">
                            <Icon name="chat" size={14} />
                          </span>
                          Client&apos;s message
                        </h3>
                        <span className="text-[11px] font-medium text-slate-400" title={formatDateTime(questionTime)}>
                          {formatRelativeTime(questionTime)}
                        </span>
                      </div>
                      <p
                        className="gva-ai-msg mt-3 whitespace-pre-wrap break-words text-[15px] leading-relaxed text-slate-800"
                        dir="auto"
                        lang={detail.language === 'hi' ? 'hi' : undefined}
                      >
                        {detailClientQuestion || '(No client message text available)'}
                      </p>
                      {detail.sourceMessageText
                        && detail.latestClientMessageText
                        && detail.sourceMessageText !== detail.latestClientMessageText && (
                          <div className="mt-3 rounded-xl border border-slate-200 bg-white p-3">
                            <p className="text-[11px] font-semibold text-slate-500">Earlier message in this batch</p>
                            <p
                              className="gva-ai-msg mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-700"
                              dir="auto"
                            >
                              {detail.sourceMessageText}
                            </p>
                          </div>
                        )}

                      {(latestOrderStatus || clientPreferredLanguage || historyMessages.length > 0) && (
                        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-200/70 pt-3">
                          {latestOrderStatus && (
                            <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600">
                              Order status: <strong className="font-semibold text-slate-800">{humanizeToken(latestOrderStatus)}</strong>
                            </span>
                          )}
                          {clientPreferredLanguage && (
                            <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600">
                              Prefers: <strong className="font-semibold text-slate-800">{LANGUAGE_LABELS[clientPreferredLanguage] || clientPreferredLanguage}</strong>
                            </span>
                          )}
                          {historyMessages.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setShowHistory(v => !v)}
                              aria-expanded={showHistory}
                              className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-[11px] font-semibold text-slate-600 transition hover:border-indigo-200 hover:text-indigo-700"
                            >
                              <Icon name="history" size={13} />
                              {showHistory ? 'Hide' : 'View'} earlier conversation ({historyMessages.length})
                              <Icon name="chevronDown" size={13} className={`transition ${showHistory ? 'rotate-180' : ''}`} />
                            </button>
                          )}
                        </div>
                      )}

                      {showHistory && historyMessages.length > 0 && (
                        <div className="gva-ai-rise gva-ai-scroll mt-3 max-h-72 space-y-2 overflow-y-auto rounded-xl border border-slate-200 bg-white p-3">
                          {historyMessages.map((message, index) => {
                            const isAdmin = message.sender === 'ADMIN';
                            return (
                              <div key={index} className={`flex ${isAdmin ? 'justify-end' : 'justify-start'}`}>
                                <div
                                  className={`max-w-[85%] rounded-2xl px-3 py-2 text-sm ${
                                    isAdmin ? 'bg-indigo-50 text-indigo-950' : 'bg-slate-100 text-slate-800'
                                  }`}
                                >
                                  <p className="mb-1 text-[10px] font-bold uppercase tracking-wide opacity-60">
                                    {isAdmin ? 'Admin' : 'Client'}
                                    {message.createdAt ? ` · ${formatDateTime(message.createdAt)}` : ''}
                                  </p>
                                  <p className="gva-ai-msg whitespace-pre-wrap break-words leading-relaxed" dir="auto">
                                    {message.text}
                                  </p>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {historyMessages.length === 0 && (
                        <p className="mt-3 border-t border-slate-200/70 pt-3 text-[11px] text-slate-400">
                          {detail.conversationAccessible === false
                            ? 'Conversation history is unavailable.'
                            : 'No earlier messages in this conversation.'}
                        </p>
                      )}
                    </section>

                    {/* AI suggested reply */}
                    <section
                      aria-labelledby="ai-reply-heading"
                      className="relative overflow-hidden rounded-2xl border border-indigo-200/80 bg-gradient-to-br from-indigo-50 via-white to-white p-3 shadow-sm sm:p-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3
                          id="ai-reply-heading"
                          className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wide text-indigo-700"
                        >
                          <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-indigo-100 text-indigo-600">
                            <Icon name="sparkles" size={14} />
                          </span>
                          AI suggested reply
                        </h3>
                        <span className="inline-flex items-center gap-1 rounded-full border border-indigo-100 bg-white px-2.5 py-0.5 text-[11px] font-bold text-indigo-600">
                          <Icon name="lock" size={11} />
                          Draft only
                        </span>
                      </div>
                      {detail.draftText ? (
                        <p
                          className="gva-ai-msg mt-3 whitespace-pre-wrap break-words text-[15px] leading-relaxed text-slate-900"
                          dir="auto"
                          lang={detail.language === 'hi' ? 'hi' : undefined}
                        >
                          {detail.draftText}
                        </p>
                      ) : (
                        <div className="mt-3 rounded-xl border border-dashed border-slate-300 bg-white/70 p-4 text-sm leading-relaxed text-slate-500">
                          The AI did not produce reply text for this draft. Use{' '}
                          <span className="font-semibold text-slate-700">Edit Reply</span> to write and send a reply yourself.
                        </div>
                      )}
                      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-indigo-100 pt-3">
                        {detail.language && (
                          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
                            <Icon name="globe" size={13} className="text-slate-400" />
                            Reply language:&nbsp;
                            <strong className="font-semibold text-slate-700">
                              {LANGUAGE_LABELS[detail.language] || detail.language}
                            </strong>
                          </span>
                        )}
                        {detail.status === 'PENDING_REVIEW' && detail.conversationAccessible !== false && (
                          <span className="ml-auto inline-flex items-center gap-1 text-[11px] font-bold text-amber-700">
                            <Icon name="eye" size={13} />
                            Not sent to client yet
                          </span>
                        )}
                      </div>
                    </section>

                    {/* Review actions (pending review only) */}
                    {detail.status === 'PENDING_REVIEW' && (
                      <section className="rounded-2xl border border-slate-200 bg-white p-3 shadow-sm sm:p-4">
                        {!actionMode && (
                          <>
                            <div className="grid grid-cols-2 gap-2 sm:grid-cols-[1.6fr_1fr_auto]">
                              <button
                                type="button"
                                disabled={!canReviewPending}
                                onClick={() => startAction('approve')}
                                className="col-span-2 inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-bold text-white shadow-sm shadow-emerald-200 transition hover:bg-emerald-700 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50 sm:col-span-1 sm:py-2.5"
                              >
                                <Icon name="send" size={16} />
                                Approve &amp; Send
                              </button>
                              <button
                                type="button"
                                disabled={!canReviewPending}
                                onClick={() => startAction('edit')}
                                className="inline-flex items-center justify-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2.5 text-sm font-bold text-indigo-700 transition hover:bg-indigo-100 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50 sm:px-4"
                              >
                                <Icon name="pencil" size={16} />
                                Edit Reply
                              </button>
                              <button
                                type="button"
                                disabled={!canReviewPending}
                                onClick={() => startAction('reject')}
                                className="inline-flex items-center justify-center gap-2 rounded-xl border border-rose-200 bg-white px-3 py-2.5 text-sm font-bold text-rose-600 transition hover:bg-rose-50 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50 sm:px-4"
                              >
                                <Icon name="x" size={16} />
                                Reject
                              </button>
                            </div>
                            <p className="mt-3 flex items-start gap-1.5 text-xs leading-relaxed text-slate-500">
                              <Icon name="shield" size={14} className="mt-0.5 shrink-0 text-emerald-500" />
                              <span>
                                <strong className="font-semibold text-slate-700">Approve &amp; Send</strong> delivers the AI reply
                                above to {clientLabel} exactly as written. Until you approve, nothing reaches the client.
                              </span>
                            </p>
                          </>
                        )}

                        {actionMode === 'approve' && (
                          <div className="gva-ai-rise space-y-4">
                            <div className="flex items-start gap-3">
                              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-100 text-emerald-600">
                                <Icon name="send" size={18} />
                              </span>
                              <div>
                                <h4 className="text-sm font-bold text-slate-900">Send this reply to {clientLabel}?</h4>
                                <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
                                  This exact message will be delivered to the client straight away.
                                </p>
                              </div>
                            </div>
                            <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-4">
                              <p className="text-[11px] font-bold uppercase tracking-wide text-emerald-700">Message to send</p>
                              <p
                                className="gva-ai-msg mt-2 whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-900"
                                dir="auto"
                                lang={detail.language === 'hi' ? 'hi' : undefined}
                              >
                                {approvePreviewText || '(empty)'}
                              </p>
                            </div>
                            <div>
                              <label htmlFor="ai-approve-note" className="mb-1.5 block text-xs font-semibold text-slate-600">
                                Internal note <span className="font-normal text-slate-400">(optional, for audit history)</span>
                              </label>
                              <input
                                id="ai-approve-note"
                                type="text"
                                value={actionNote}
                                onChange={(e) => setActionNote(e.target.value)}
                                maxLength={MAX_REPLY_CHARS}
                                placeholder="Optional note for audit history"
                                className="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-800 placeholder:text-slate-400 focus:border-emerald-300 focus:outline-none focus:ring-4 focus:ring-emerald-100"
                              />
                            </div>
                            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                              <button
                                type="button"
                                disabled={submitting}
                                onClick={() => setActionMode(null)}
                                className="inline-flex items-center justify-center rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                disabled={submitting || !approvePreviewText}
                                onClick={submitApprove}
                                className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-bold text-white shadow-sm shadow-emerald-200 transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {submitting ? <Spinner /> : <Icon name="send" size={15} />}
                                {submitting ? 'Sending…' : 'Confirm & Send to Client'}
                              </button>
                            </div>
                          </div>
                        )}

                        {actionMode === 'edit' && (
                          <div className="gva-ai-rise space-y-4">
                            <div className="flex items-start gap-3">
                              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-100 text-indigo-600">
                                <Icon name="pencil" size={18} />
                              </span>
                              <div>
                                <h4 className="text-sm font-bold text-slate-900">Edit reply before sending</h4>
                                <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
                                  Improve the AI draft below. Your edited version will be sent to {clientLabel}.
                                </p>
                              </div>
                            </div>
                            <div>
                              <div className="mb-1.5 flex items-center justify-between gap-2">
                                <label htmlFor="ai-edit-text" className="text-xs font-semibold text-slate-600">
                                  Your reply
                                </label>
                                <button
                                  type="button"
                                  onClick={() => setEditText(String(detail.draftText || ''))}
                                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-600 hover:text-indigo-700"
                                >
                                  <Icon name="refresh" size={12} />
                                  Reset to AI text
                                </button>
                              </div>
                              <textarea
                                id="ai-edit-text"
                                rows={7}
                                value={editText}
                                onChange={(e) => setEditText(e.target.value)}
                                className="gva-ai-msg w-full rounded-xl border border-indigo-200 bg-white px-3.5 py-3 text-sm leading-relaxed text-slate-900 focus:border-indigo-400 focus:outline-none focus:ring-4 focus:ring-indigo-100"
                                dir="auto"
                                lang={detail.language === 'hi' ? 'hi' : undefined}
                              />
                              <div className="mt-1 flex items-center justify-between gap-2 text-[11px]">
                                <span className={editPreviewText.length > MAX_REPLY_CHARS ? 'font-semibold text-rose-600' : 'text-slate-500'}>
                                  {editPreviewText.length}/{MAX_REPLY_CHARS} characters
                                </span>
                                {editPreviewText.length > MAX_REPLY_CHARS && (
                                  <span className="font-semibold text-rose-600">Reply is too long</span>
                                )}
                              </div>
                            </div>
                            <div className="rounded-xl border border-indigo-100 bg-indigo-50/60 p-3.5">
                              <p className="text-[11px] font-bold uppercase tracking-wide text-indigo-700">
                                Preview — message to send
                              </p>
                              <p
                                className="gva-ai-msg mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-900"
                                dir="auto"
                                lang={detail.language === 'hi' ? 'hi' : undefined}
                              >
                                {editPreviewText || '(empty)'}
                              </p>
                            </div>
                            <div>
                              <label htmlFor="ai-edit-note" className="mb-1.5 block text-xs font-semibold text-slate-600">
                                Internal note <span className="font-normal text-slate-400">(optional, for audit history)</span>
                              </label>
                              <input
                                id="ai-edit-note"
                                type="text"
                                value={actionNote}
                                onChange={(e) => setActionNote(e.target.value)}
                                maxLength={MAX_REPLY_CHARS}
                                placeholder="Optional note for audit history"
                                className="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-800 placeholder:text-slate-400 focus:border-indigo-300 focus:outline-none focus:ring-4 focus:ring-indigo-100"
                              />
                            </div>
                            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                              <button
                                type="button"
                                disabled={submitting}
                                onClick={() => setActionMode(null)}
                                className="inline-flex items-center justify-center rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                disabled={submitting || !editPreviewText || editPreviewText.length > MAX_REPLY_CHARS}
                                onClick={submitApprove}
                                className="inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-bold text-white shadow-sm shadow-indigo-200 transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {submitting ? <Spinner /> : <Icon name="send" size={15} />}
                                {submitting ? 'Sending…' : 'Confirm Edit & Send to Client'}
                              </button>
                            </div>
                          </div>
                        )}

                        {actionMode === 'reject' && (
                          <div className="gva-ai-rise space-y-4 rounded-2xl border border-rose-200 bg-rose-50/60 p-4">
                            <div className="flex items-start gap-3">
                              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-100 text-rose-600">
                                <Icon name="ban" size={18} />
                              </span>
                              <div>
                                <h4 className="text-sm font-bold text-slate-900">Reject this draft?</h4>
                                <p className="mt-0.5 text-xs leading-relaxed text-rose-900/80">
                                  Nothing will be sent to {clientLabel}. The draft will be marked as rejected and kept in the
                                  audit history.
                                </p>
                              </div>
                            </div>
                            <div>
                              <label htmlFor="ai-reject-reason" className="mb-1.5 block text-xs font-semibold text-rose-900">
                                Reason <span className="font-normal text-rose-700/70">(optional)</span>
                              </label>
                              <input
                                id="ai-reject-reason"
                                type="text"
                                value={rejectReason}
                                onChange={(e) => setRejectReason(e.target.value)}
                                maxLength={MAX_REPLY_CHARS}
                                placeholder="Why is this draft being rejected?"
                                className="w-full rounded-xl border border-rose-200 bg-white px-3.5 py-2.5 text-sm text-slate-800 placeholder:text-slate-400 focus:border-rose-300 focus:outline-none focus:ring-4 focus:ring-rose-100"
                              />
                            </div>
                            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                              <button
                                type="button"
                                disabled={submitting}
                                onClick={() => setActionMode(null)}
                                className="inline-flex items-center justify-center rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
                              >
                                Keep Draft
                              </button>
                              <button
                                type="button"
                                disabled={submitting}
                                onClick={submitReject}
                                className="inline-flex items-center justify-center gap-2 rounded-xl bg-rose-600 px-4 py-2.5 text-sm font-bold text-white shadow-sm shadow-rose-200 transition hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {submitting ? <Spinner /> : <Icon name="x" size={15} />}
                                {submitting ? 'Rejecting…' : 'Yes, Reject Draft'}
                              </button>
                            </div>
                          </div>
                        )}
                      </section>
                    )}

                    {/* Delivery failure recovery */}
                    {detail.status === 'DELIVERY_FAILED' && (
                      <section className="rounded-2xl border border-rose-200 bg-rose-50/70 p-3 sm:p-4">
                        <div className="flex items-start gap-3">
                          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-100 text-rose-600">
                            <Icon name="alert" size={20} />
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-bold text-rose-900">Delivery failed — the approved reply was not delivered</p>
                            <p className="mt-0.5 text-xs leading-relaxed text-rose-800/90">
                              The reply was approved, but it couldn&apos;t be delivered to {clientLabel}. Retrying is safe and
                              will not send a duplicate message.
                            </p>
                            {detail.error?.message && (
                              <p className="mt-1.5 text-xs font-medium text-rose-700">
                                {detail.error.code ? `${detail.error.code}: ` : ''}{detail.error.message}
                              </p>
                            )}
                          </div>
                        </div>
                        {detail.deliveredText && (
                          <div className="mt-4 rounded-xl border border-rose-200 bg-white p-3.5">
                            <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
                              Approved text preserved for retry
                            </p>
                            <p
                              className="gva-ai-msg mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-900"
                              dir="auto"
                              lang={detail.language === 'hi' ? 'hi' : undefined}
                            >
                              {detail.deliveredText}
                            </p>
                          </div>
                        )}
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={submitRetry}
                          className="mt-4 inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-bold text-white shadow-sm shadow-indigo-200 transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {submitting ? <Spinner /> : <Icon name="refresh" size={15} />}
                          {submitting ? 'Retrying…' : 'Retry Delivery'}
                        </button>
                      </section>
                    )}

                    {/* Delivered */}
                    {detail.status === 'DELIVERED' && (
                      <section className="rounded-2xl border border-emerald-200 bg-gradient-to-br from-emerald-50 via-emerald-50/40 to-white p-3 sm:p-4">
                        <div className="flex items-start gap-3">
                          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-100 text-emerald-600">
                            <Icon name="checkCircle" size={22} />
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-bold text-emerald-900">Delivered to {clientLabel}</p>
                            <p className="mt-0.5 text-xs leading-relaxed text-emerald-700">
                              {(() => {
                                const approver = detail.delivery?.deliveredByActor?.name
                                  || detail.review?.reviewer?.name
                                  || '';
                                const when = detail.delivery?.deliveredAt || detail.review?.reviewedAt;
                                return `Approved${approver ? ` by ${approver}` : ''}${when ? ` and sent ${formatDateTime(when)}` : ''}. The client has received this reply.`;
                              })()}
                            </p>
                          </div>
                        </div>
                        {detail.deliveredText && (
                          <div className="mt-4 rounded-xl border border-emerald-100 bg-white p-3.5">
                            <p className="text-[11px] font-bold uppercase tracking-wide text-emerald-700">
                              Message sent to client
                            </p>
                            <p
                              className="gva-ai-msg mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-800"
                              dir="auto"
                              lang={detail.language === 'hi' ? 'hi' : undefined}
                            >
                              {detail.deliveredText}
                            </p>
                          </div>
                        )}
                        {(detail.review?.note || detail.review?.reviewedAt) && (
                          <div className="mt-3 space-y-1 text-[11px] text-slate-500">
                            {detail.review?.reviewedAt && (
                              <p>
                                Reviewed{detail.review?.reviewer?.name ? ` by ${detail.review.reviewer.name}` : ''} on{' '}
                                {formatDateTime(detail.review.reviewedAt)}
                              </p>
                            )}
                            {detail.review?.note && <p>Internal note: {detail.review.note}</p>}
                          </div>
                        )}
                      </section>
                    )}

                    {/* Rejected */}
                    {detail.status === 'REJECTED' && (
                      <section className="rounded-2xl border border-slate-200 bg-slate-50/80 p-3 sm:p-4">
                        <div className="flex items-start gap-3">
                          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-200 text-slate-600">
                            <Icon name="ban" size={20} />
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-bold text-slate-900">Draft rejected</p>
                            <p className="mt-0.5 text-xs leading-relaxed text-slate-600">
                              Nothing was sent to {clientLabel}. This draft is kept in the audit history for reference.
                            </p>
                            <div className="mt-2 space-y-1 text-[11px] text-slate-500">
                              {detail.review?.reviewedAt && (
                                <p>
                                  Reviewed{detail.review?.reviewer?.name ? ` by ${detail.review.reviewer.name}` : ''} on{' '}
                                  {formatDateTime(detail.review.reviewedAt)}
                                </p>
                              )}
                              {detail.review?.note && <p>Reason: {detail.review.note}</p>}
                            </div>
                          </div>
                        </div>
                      </section>
                    )}

                    {/* Approved, awaiting delivery confirmation */}
                    {(detail.status === 'APPROVED' || detail.status === 'EDITED_APPROVED') && (
                      isStaleApproved ? (
                        <section className="rounded-2xl border border-amber-200 bg-amber-50 p-3 sm:p-4">
                          <div className="flex items-start gap-3">
                            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-600">
                              <Icon name="alert" size={20} />
                            </span>
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-bold text-amber-900">Approved — delivery not confirmed</p>
                              <p className="mt-0.5 text-xs leading-relaxed text-amber-800">
                                This reply was approved but delivery was not recorded. Retrying is safe and will not duplicate
                                the client message.
                              </p>
                              <button
                                type="button"
                                disabled={submitting}
                                onClick={submitRetry}
                                className="mt-3 inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-bold text-white shadow-sm transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {submitting ? <Spinner /> : <Icon name="refresh" size={15} />}
                                {submitting ? 'Retrying…' : 'Retry Delivery'}
                              </button>
                            </div>
                          </div>
                          {detail.deliveredText && (
                            <div className="mt-4 rounded-xl border border-amber-200 bg-white p-3.5">
                              <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Approved text</p>
                              <p
                                className="gva-ai-msg mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-900"
                                dir="auto"
                                lang={detail.language === 'hi' ? 'hi' : undefined}
                              >
                                {detail.deliveredText}
                              </p>
                            </div>
                          )}
                        </section>
                      ) : (
                        <section className="rounded-2xl border border-indigo-200 bg-indigo-50/70 p-3 sm:p-4">
                          <div className="flex items-start gap-3">
                            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-100 text-indigo-600">
                              <Icon name="check" size={20} />
                            </span>
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-bold text-indigo-900">Approved — finalizing delivery</p>
                              <p className="mt-0.5 text-xs leading-relaxed text-indigo-800/90">
                                This reply has been approved and delivery to {clientLabel} is being finalized.
                              </p>
                            </div>
                          </div>
                        </section>
                      )
                    )}

                    {/* Any other non-actionable status */}
                    {['GENERATION_FAILED', 'BUDGET_SKIPPED', 'SKIPPED', 'SUPERSEDED', 'PENDING_GENERATION', 'GENERATING'].includes(detail.status) && (
                      <section className="rounded-2xl border border-slate-200 bg-slate-50/80 p-3 sm:p-4">
                        <div className="flex items-start gap-3">
                          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white text-slate-500 shadow-sm">
                            <Icon name={statusMeta(detail.status).icon} size={18} />
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-bold text-slate-800">{statusMeta(detail.status).label}</p>
                            <p className="mt-0.5 text-xs leading-relaxed text-slate-600">
                              This draft was not delivered to {clientLabel}.
                            </p>
                            {detail.error?.message && (
                              <p className="mt-1.5 text-xs font-medium text-rose-600">
                                {detail.error.code ? `${detail.error.code}: ` : ''}{detail.error.message}
                              </p>
                            )}
                          </div>
                        </div>
                      </section>
                    )}

                    {/* Saved edits */}
                    {Array.isArray(detail.edits) && detail.edits.length > 0 && (
                      <section className="rounded-2xl border border-slate-200 bg-white p-3 sm:p-4">
                        <button
                          type="button"
                          onClick={() => setShowEdits(v => !v)}
                          aria-expanded={showEdits}
                          className="flex w-full items-center justify-between gap-2 text-left"
                        >
                          <span className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wide text-slate-500">
                            <Icon name="pencil" size={14} />
                            Saved edited versions
                            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-600">
                              {detail.edits.length}
                            </span>
                          </span>
                          <Icon name="chevronDown" size={16} className={`shrink-0 text-slate-400 transition ${showEdits ? 'rotate-180' : ''}`} />
                        </button>
                        {showEdits && (
                          <div className="gva-ai-rise mt-3 space-y-2">
                            {detail.edits.map((edit, index) => (
                              <div key={index} className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                                <p className="mb-1 text-[11px] text-slate-500">
                                  {formatDateTime(edit.editedAt)} · {edit.editedByActor?.name || 'Main Admin'}
                                </p>
                                <p className="gva-ai-msg whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-800" dir="auto">
                                  {edit.text}
                                </p>
                              </div>
                            ))}
                            <p className="text-[11px] text-slate-400">The original AI-generated text is preserved above.</p>
                          </div>
                        )}
                      </section>
                    )}

                    {/* Audit history */}
                    <section className="rounded-2xl border border-slate-200 bg-white p-3 sm:p-4">
                      <button
                        type="button"
                        onClick={() => setShowAudit(v => !v)}
                        aria-expanded={showAudit}
                        className="flex w-full items-center justify-between gap-2 text-left"
                      >
                        <span className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wide text-slate-500">
                          <Icon name="history" size={14} />
                          Activity &amp; audit history
                          {Array.isArray(audit?.events) && audit.events.length > 0 && (
                            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-600">
                              {audit.events.length}
                            </span>
                          )}
                        </span>
                        <Icon name="chevronDown" size={16} className={`shrink-0 text-slate-400 transition ${showAudit ? 'rotate-180' : ''}`} />
                      </button>
                      {showAudit && (
                        <div className="gva-ai-rise mt-3">
                          {auditLoading ? (
                            <div className="space-y-2">
                              <div className="gva-ai-skeleton h-12 w-full rounded-xl" />
                              <div className="gva-ai-skeleton h-12 w-full rounded-xl" />
                            </div>
                          ) : auditError ? (
                            <p className="text-xs text-rose-600">
                              {auditError}
                              <button
                                type="button"
                                onClick={() => fetchAudit(detail.id)}
                                className="ml-2 font-semibold underline"
                              >
                                Retry
                              </button>
                            </p>
                          ) : !audit || !Array.isArray(audit.events) || audit.events.length === 0 ? (
                            <p className="text-xs text-slate-500">No audit events recorded yet.</p>
                          ) : (
                            <ol className="relative space-y-3 border-l border-slate-200 pl-4">
                              {audit.events.map((event, index) => (
                                <li key={index} className="relative">
                                  <span
                                    className="absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full border-2 border-white shadow"
                                    style={{ backgroundColor: auditDotColor(event.type) }}
                                    aria-hidden="true"
                                  />
                                  <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <span className="text-xs font-bold text-slate-800">
                                        {AUDIT_LABELS[event.type] || event.type}
                                      </span>
                                      <span className="text-[11px] text-slate-400" title={formatDateTime(event.at)}>
                                        {formatRelativeTime(event.at)}
                                      </span>
                                    </div>
                                    <p className="mt-1 text-[11px] text-slate-500">
                                      {event.actor?.name || 'System'}
                                      {event.actor?.identifier ? ` · ${event.actor.identifier}` : ''}
                                    </p>
                                    {event.meta?.note && <p className="mt-1 text-xs text-slate-700">Note: {event.meta.note}</p>}
                                    {event.meta?.reason && <p className="mt-1 text-xs text-slate-700">Reason: {event.meta.reason}</p>}
                                    {event.meta?.code && (
                                      <p className="mt-1 text-xs text-rose-600">
                                        {event.meta.code}{event.meta.message ? `: ${event.meta.message}` : ''}
                                      </p>
                                    )}
                                    {event.meta?.channelMessageId && (
                                      <p className="mt-1 break-all text-[11px] text-slate-400">
                                        Message ref: {event.meta.channelMessageId}
                                      </p>
                                    )}
                                  </div>
                                </li>
                              ))}
                            </ol>
                          )}
                        </div>
                      )}
                    </section>
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      </main>
    </div>
  );
};

export default AiInbox;
