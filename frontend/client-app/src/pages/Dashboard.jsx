import React, { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import api from '../services/api';
import Header from '../components/Header';
import WorkflowTimeline from '../components/WorkflowTimeline';
import PendingPaymentReminder from '../components/PendingPaymentReminder';
import { useOrderNotifications } from '../context/OrderNotificationsContext';
import { getCurrentUser, isAuthenticated } from '../services/authService';
import { readCache, cachedFetch } from '../services/smartCache';

// Smart Data Persistence key for the Office/Dashboard composite payload. Private
// (client-scoped) keys are automatically namespaced per authenticated identity by
// the cache service, and guests fall into a separate anonymous namespace.
const DASHBOARD_CACHE_KEY = 'client::dashboard::v1';

// Helper: Extract video thumbnail URL
const getVideoThumbnail = (url) => {
  if (!url) return null;
  
  // YouTube: youtube.com/watch?v= or youtu.be/
  const ytMatch = url.match(/(?:youtube\.com\/(?:watch\?v=|embed\/)|youtu\.be\/)([\w-]{11})/);
  if (ytMatch) {
    return `https://img.youtube.com/vi/${ytMatch[1]}/hqdefault.jpg`;
  }
  
  // Cloudinary video: /video/upload/ → convert to thumbnail
  if (url.includes('/video/upload/')) {
    // Insert so_0 (first frame) and change extension to .jpg
    return url.replace('/video/upload/', '/video/upload/so_0/').replace(/\.(mp4|webm|mov|avi)$/i, '.jpg');
  }
  
  // Vimeo: Extract ID and use vumbnail service
  const vimeoMatch = url.match(/vimeo\.com\/(\d+)/);
  if (vimeoMatch) {
    return `https://vumbnail.com/${vimeoMatch[1]}.jpg`;
  }
  
  // Direct video file - no thumbnail available
  return null;
};

// Helper: Get display URL for media (thumbnail for video, direct URL for image)
const getMediaDisplayUrl = (media) => {
  if (!media?.url) return null;
  if (media.type === 'video') {
    return getVideoThumbnail(media.url);
  }
  return media.url;
};

const Dashboard = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const noticeId = new URLSearchParams(location.search).get('noticeId');
  const [attentionNotices, setAttentionNotices] = useState([]);
  const [noticeLoading, setNoticeLoading] = useState(false);
  const shownNotices = useRef(new Set());
  const noticeRequest = useRef(0);
  const attentionPaused = useRef(false);
  const [config, setConfig] = useState(null);
  const [featuredPlans, setFeaturedPlans] = useState([]);
  const [notices, setNotices] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [commissionData, setCommissionData] = useState({ overallTotal: 0, overallTaskCount: 0, logs: [] });
  const [walletData, setWalletData] = useState(null);
  const [walletError, setWalletError] = useState(false); // distinguishes a FAILED wallet fetch from a genuine zero balance
  const { orders, error: orderLoadError, ready: ordersReady, identity: orderIdentity,
    refreshOrders, pausePopups } = useOrderNotifications();
  const ordersError = Boolean(orderIdentity && (!ordersReady || orderLoadError));
  const [dashStats, setDashStats] = useState(null);
  const [dashStatsError, setDashStatsError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [currentBanner, setCurrentBanner] = useState(0);
  const [selectedNotice, setSelectedNotice] = useState(null);
  const [responding, setResponding] = useState(false);
  const [responseValue, setResponseValue] = useState('');
  const [toast, setToast] = useState(null);

  useEffect(() => {
    pausePopups('office-notice', Boolean(selectedNotice || noticeLoading || attentionNotices.length));
    return () => pausePopups('office-notice', false);
  }, [selectedNotice, noticeLoading, attentionNotices.length, pausePopups]);

  // Assemble the dashboard payload from the existing endpoints. Guest vs signed-in
  // branching and per-section ok/error tracking are preserved EXACTLY as before;
  // the result is a plain, JSON-serializable object so it can be cached.
  const buildDashboardPayload = async () => {
    const signedIn = isAuthenticated();
    const guestEmpty = (value) => Promise.resolve({ data: value });
    const [configRes, noticesRes, tasksRes, commRes, walletRes, dashRes] = await Promise.all([
      api.get(signedIn ? '/client/office-config' : '/public/office-config').catch(() => ({ data: { config: null, featuredPlans: [] } })),
      signedIn
        ? api.get('/client/notices', { params: { includeAttention: true } }).catch(() => ({ data: { notices: [] } }))
        : guestEmpty({ notices: [] }),
      signedIn
        ? api.get('/client/tasks').catch(() => ({ data: { tasks: [] } }))
        : guestEmpty({ tasks: [] }),
      signedIn
        ? api.get('/client/my-commissions').catch(() => ({ data: { overallTotal: 0, overallTaskCount: 0, logs: [] } }))
        : guestEmpty({ overallTotal: 0, overallTaskCount: 0, logs: [] }),
      // Wallet is tracked separately so a failed request is never shown as "0 credits".
      // limit=1 uses the endpoint's existing pagination param — the dashboard never reads transactions.
      signedIn
        ? api.get('/client/wallet?limit=1').then((res) => ({ ok: true, data: res.data })).catch(() => ({ ok: false }))
        : Promise.resolve({ ok: false }),
      // Orders are owned by the app-level source; never duplicate its request.
      signedIn
        ? api.get('/client/dashboard').then((res) => ({ ok: true, data: res.data })).catch(() => ({ ok: false }))
        : Promise.resolve({ ok: true, data: null })
    ]);
    return {
      config: configRes.data.config,
      featuredPlans: configRes.data.featuredPlans || [],
      notices: noticesRes.data.notices || [],
      attentionNotices: noticesRes.data.attentionNotices || [],
      tasks: tasksRes.data.tasks || [],
      commissionData: {
        overallTotal: commRes.data?.overallTotal || 0,
        overallTaskCount: commRes.data?.overallTaskCount || 0,
        logs: (commRes.data?.logs || []).slice(0, 5)
      },
      wallet: walletRes.ok ? { ok: true, data: walletRes.data || null } : { ok: false },
      dashStats: dashRes.ok ? { ok: true, data: dashRes.data || null } : { ok: false },
    };
  };

  // Push a payload into the existing per-section state. Mirrors the previous inline
  // setState calls one-for-one, so rendering behaviour is unchanged.
  const applyDashboardPayload = (p) => {
    if (!p) return;
    setConfig(p.config);
    setFeaturedPlans(p.featuredPlans || []);
    setNotices(p.notices || []);
    setAttentionNotices(p.attentionNotices || []);
    setTasks(p.tasks || []);
    setCommissionData(p.commissionData || { overallTotal: 0, overallTaskCount: 0, logs: [] });
    if (p.wallet?.ok) { setWalletData(p.wallet.data || null); setWalletError(false); }
    else { setWalletData(null); setWalletError(true); }
    if (p.dashStats?.ok) { setDashStats(p.dashStats.data || null); setDashStatsError(false); }
    else { setDashStats(null); setDashStatsError(true); }
  };

  const fetchData = useCallback(async () => {
    // Guests may browse the marketplace, but notices/tasks/commissions/wallet are
    // client-scoped endpoints with no public variant. Calling them logged out
    // only produces guaranteed 401s, so guests resolve straight to the same
    // states the .catch() handlers produce — including the wallet card's
    // failure state, which IS the guest "Sign in to see your balance" card.
    //
    // Smart Data Persistence: show the last saved payload immediately (so no
    // full-page skeleton appears on revisit), then revalidate in the background.
    const cached = readCache(DASHBOARD_CACHE_KEY);
    if (cached) { applyDashboardPayload(cached); setLoading(false); }
    try {
      const fresh = await cachedFetch(DASHBOARD_CACHE_KEY, buildDashboardPayload);
      applyDashboardPayload(fresh);
    } catch (err) {
      // Retain whatever is already on screen. When cached data was shown, surface
      // a subtle notice; with no cache the existing silent empty-state behaviour
      // is preserved exactly (nothing is applied, loading just stops below).
      if (cached) {
        setToast({ type: 'error', message: 'Showing saved data — could not refresh.' });
        setTimeout(() => setToast(null), 3000);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  // useLayoutEffect hydrates the cached payload synchronously BEFORE the browser
  // paints, so a revisit shows the last saved dashboard immediately instead of
  // flashing a skeleton. The background revalidation still runs exactly as before.
  useLayoutEffect(() => {
    fetchData();
  }, [fetchData]);

  // Auto-rotate banners
  useEffect(() => {
    if (!config?.banners?.length || !config.bannerAutoRotate) return;
    const interval = setInterval(() => {
      setCurrentBanner(prev => (prev + 1) % config.banners.length);
    }, config.bannerRotateInterval || 5000);
    return () => clearInterval(interval);
  }, [config?.banners?.length, config?.bannerAutoRotate, config?.bannerRotateInterval]);

  const showToast = (type, message) => {
    setToast({ type, message });
    setTimeout(() => setToast(null), 3000);
  };

  // Retry ONLY the wallet fetch on failure (user-triggered; never re-hits the other endpoints).
  // Logged-out visitors can never load a wallet here (401 by design) — route them to the
  // Wallet page (sign-in flow) instead of looping a request that will always fail.
  const retryWallet = async () => {
    if (!isAuthenticated()) {
      navigate('/wallet');
      return;
    }
    try {
      const res = await api.get('/client/wallet?limit=1');
      setWalletData(res.data || null);
      setWalletError(false);
    } catch (e) {
      setWalletError(true);
    }
  };

  // Retry ONLY the analytics endpoints (orders + dashboard summary) — user-triggered;
  // never re-fetches banners/notices/plans/tasks.
  const retryAnalytics = async () => {
    const [, dashRes] = await Promise.all([
      refreshOrders({ force: true }).catch(() => {}),
      api.get('/client/dashboard').then((res) => ({ ok: true, data: res.data })).catch(() => ({ ok: false }))
    ]);
    if (dashRes.ok) { setDashStats(dashRes.data || null); setDashStatsError(false); }
    else { setDashStats(null); setDashStatsError(true); }
  };

  const handleViewNotice = useCallback(async (notice) => {
    const request = ++noticeRequest.current;
    shownNotices.current.add(notice.id);
    setNoticeLoading(true);
    try {
      const res = await api.get(`/client/notices/${encodeURIComponent(notice.id)}`);
      if (request !== noticeRequest.current) return;
      if (res.data.notice?.expiresAt && new Date(res.data.notice.expiresAt) <= new Date()) throw new Error('Notice expired');
      setSelectedNotice(res.data.notice);
      setResponseValue('');
    } catch (err) {
      if (request === noticeRequest.current) {
        attentionPaused.current = true;
        setToast({ type: 'error', message: 'This notice could not be opened. Please try again from Notifications.' });
      }
    } finally {
      if (request === noticeRequest.current) setNoticeLoading(false);
    }
  }, []);

  useEffect(() => {
    if (noticeId) void handleViewNotice({ id: noticeId });
    return () => { noticeRequest.current += 1; };
  }, [noticeId, location.key, handleViewNotice]);

  useEffect(() => {
    if (loading || noticeLoading || selectedNotice || noticeId || attentionPaused.current) return;
    const next = attentionNotices.find(notice => !shownNotices.current.has(notice.id) && !notice.hasResponded);
    if (next) void handleViewNotice(next);
  }, [loading, noticeLoading, selectedNotice, noticeId, attentionNotices, handleViewNotice]);

  const closeNotice = () => {
    setSelectedNotice(null);
    if (noticeId) {
      const params = new URLSearchParams(location.search);
      params.delete('noticeId');
      navigate({ pathname: location.pathname, search: params.toString() }, { replace: true });
    }
  };

  const handleSubmitResponse = async (responseType, value) => {
    if (!selectedNotice) return;
    setResponding(true);
    try {
      const res = await api.post(`/client/notices/${selectedNotice.id}/respond`, {
        responseType,
        value
      });
      const handledId = selectedNotice.id;
      setNotices(previous => previous.map(notice => notice.id === handledId ? { ...notice, hasResponded: true, myResponse: res.data.response } : notice));
      setAttentionNotices(previous => previous.filter(notice => notice.id !== handledId));
      showToast('success', 'Response submitted!');
      closeNotice();
      const refreshed = await api.get('/client/notices', { params: { includeAttention: true } }).catch(() => null);
      if (refreshed) {
        setNotices(refreshed.data.notices || []);
        setAttentionNotices(refreshed.data.attentionNotices || []);
      }
    } catch (err) {
      showToast('error', err.response?.data?.error || 'Failed to submit response');
    } finally {
      setResponding(false);
    }
  };

  const updates = notices.filter(n => n.type === 'UPDATE').sort((a, b) => (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0));
  const requirements = notices.filter(n => n.type === 'REQUIREMENT').sort((a, b) => (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0));
  const promotions = notices.filter(n => n.type === 'PROMOTION').sort((a, b) => (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0));

  // Filter tasks by status (backend semantics: PENDING = scheduled — the backend auto-starts
  // a PENDING task to ACTIVE once its startDate passes; ACTIVE = in progress).
  const pendingTasks = tasks.filter(t => t.status === 'PENDING_APPROVAL');
  const scheduledTasks = tasks.filter(t => t.status === 'PENDING');
  const activeTasks = tasks.filter(t => ['ACTIVE', 'IN_PROGRESS', 'SCHEDULED'].includes(t.status));
  // NOTE (audit): Task has NO completedAt field and updatedAt is bumped by unrelated
  // post-completion edits (chat messages, approvals, admin edits) — so no period-based
  // "completed on/within date" metric is rendered. Only the honest all-time count is shown.
  const completedTasks = tasks.filter(t => t.status === 'COMPLETED').slice(0, 3); // Show only recent 3
  const user = getCurrentUser();

  // Derive display name: prefer stored name fields, fallback to email parsing
  const getDisplayName = () => {
    if (user?.displayName) return user.displayName;
    if (user?.fullName) return user.fullName;
    if (user?.name) return user.name;
    const identifier = user?.identifier;
    if (!identifier) return 'User';
    const namePart = identifier.split('@')[0];
    return namePart
      .replace(/[._-]/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase())
      .trim() || 'User';
  };

  // Banners come ONLY from the admin-managed OfficeConfig — no hardcoded replacement.
  // If the admin disables/removes every banner, the section is hidden entirely.
  const banners = config?.banners || [];

  // Order metrics from the existing /client/orders endpoint.
  // Audit: only statuses actually written by the backend are shown. PENDING_APPROVAL is
  // the real pending status (default at order creation). COMPLETED is never set by any
  // code path today, so no "Orders Completed" metric is rendered (never a fake/always-0 card).
  const pendingOrders = orders.filter(o => o.orderStatus === 'PENDING_APPROVAL');

  // Get sections config
  const getSectionConfig = (type) => config?.sections?.find(s => s.type === type) || { isEnabled: true, title: type };
  const featuredSection = getSectionConfig('FEATURED_PLANS');
  const seeMoreSection = getSectionConfig('SEE_MORE_BUTTON');
  const updatesSection = getSectionConfig('UPDATES');
  const requirementsSection = getSectionConfig('REQUIREMENTS');
  const promotionsSection = getSectionConfig('PROMOTIONS');
  
  // Get specific section configs
  const updatesSectionConfig = config?.updatesSectionConfig || { title: 'Updates', icon: '🔄', emptyText: 'No updates at the moment', emptyIcon: '📭' };
  const requirementsSectionConfig = config?.requirementsSectionConfig || { title: 'Requirements', icon: '📋', emptyText: 'All caught up! No requirements pending.', emptyIcon: '✅' };
  const promotionsSectionConfig = config?.promotionsSectionConfig || { title: 'Promotions', icon: '🎁', emptyText: 'No promotions available', emptyIcon: '🎉' };

  // Handle CTA clicks
  const handleCtaClick = (banner) => {
    if (banner.ctaLinkType === 'external' && banner.ctaLink) {
      window.open(banner.ctaLink, '_blank');
    } else {
      navigate(banner.ctaLink || '/plans');
    }
  };

  // Skeleton Loader
  if (loading) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#f8fafc' }}>
        <Header />
        <div style={{ maxWidth: '960px', margin: '0 auto', padding: '20px 20px 100px' }}>
          {/* Placeholder blocks mirror the real page rhythm: hero, timeline card, summary strip, list rows. */}
          <div style={{ height: '148px', background: 'linear-gradient(90deg, #e2e8f0 25%, #edf2f7 50%, #e2e8f0 75%)', backgroundSize: '200% 100%', borderRadius: '20px', marginBottom: '24px', animation: 'shimmer 1.8s ease-in-out infinite' }} />
          <div style={{ height: '208px', background: 'linear-gradient(90deg, #e2e8f0 25%, #edf2f7 50%, #e2e8f0 75%)', backgroundSize: '200% 100%', borderRadius: '16px', marginBottom: '24px', animation: 'shimmer 1.8s ease-in-out infinite' }} />
          <div style={{ height: '68px', background: 'linear-gradient(90deg, #e2e8f0 25%, #edf2f7 50%, #e2e8f0 75%)', backgroundSize: '200% 100%', borderRadius: '16px', marginBottom: '24px', animation: 'shimmer 1.8s ease-in-out infinite' }} />
          {[1,2].map(i => (
            <div key={i} style={{ height: '92px', background: 'linear-gradient(90deg, #e2e8f0 25%, #edf2f7 50%, #e2e8f0 75%)', backgroundSize: '200% 100%', borderRadius: '14px', marginBottom: '12px', animation: 'shimmer 1.8s ease-in-out infinite' }} />
          ))}
        </div>
        <style>{`@keyframes shimmer { 0% { background-position: 200% 0; } 100% { background-position: -200% 0; } } @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }`}</style>
      </div>
    );
  }

  return (
    <div style={{ minHeight: '100vh', backgroundColor: '#f8fafc', fontFamily: "'Inter', -apple-system, BlinkMacSystemFont, sans-serif", overflowX: 'hidden' }}>
      <Header />
      
      {/* Toast */}
      {toast && (
        <div style={{ position: 'fixed', top: '76px', left: '50%', transform: 'translateX(-50%)', background: toast.type === 'error' ? '#ef4444' : '#16a34a', color: '#fff', padding: '12px 24px', borderRadius: '12px', fontSize: '13px', fontWeight: '600', boxShadow: '0 4px 16px rgba(0,0,0,0.15)', zIndex: 1000, whiteSpace: 'nowrap', maxWidth: 'calc(100vw - 40px)' }}>
          {toast.message}
        </div>
      )}

      <div style={{ maxWidth: '960px', margin: '0 auto', padding: '0 20px 100px' }}>
        
        {/* HERO SECTION — Compact gradient card (no oversized hero). The balance
            is summarised in the compact Credits strip after the Workflow Timeline,
            so the hero only carries the greeting. */}
        <div style={{ background: 'linear-gradient(135deg, #1e1b4b 0%, #312e81 50%, #4338ca 100%)', borderRadius: '20px', padding: '20px', marginTop: '20px', marginBottom: '24px', position: 'relative', overflow: 'hidden', boxShadow: '0 8px 24px rgba(49,46,129,0.18)' }}>
          <div style={{ position: 'absolute', top: '-40px', right: '-40px', width: '160px', height: '160px', borderRadius: '50%', background: 'rgba(99,102,241,0.2)' }} />
          <div style={{ position: 'absolute', bottom: '-20px', left: '-20px', width: '100px', height: '100px', borderRadius: '50%', background: 'rgba(139,92,246,0.15)' }} />
          {/* Office is publicly viewable. A guest is neither "back" nor a named client,
              so the same card greets them as a visitor instead of showing a placeholder name. */}
          <p style={{ fontSize: '12.5px', color: 'rgba(255,255,255,0.7)', margin: '0 0 2px 0', position: 'relative', zIndex: 1 }}>{isAuthenticated() ? 'Welcome back,' : 'Welcome to Go Viral Ads'}</p>
          <h1 style={{ fontSize: '20px', fontWeight: '800', color: '#fff', margin: 0, letterSpacing: '-0.3px', position: 'relative', zIndex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{isAuthenticated() ? `${getDisplayName()} 👋` : 'Explore our campaigns'}</h1>
        </div>

        {/* OLD STATS STRIP REMOVED (presentation only): its Total/Active/Done/Pending numbers are
            already represented by the Work Summary cards, the Active Tasks section and the
            Recently Completed section. Underlying task data/navigation is untouched. */}

        {/* WORK SUMMARY REPLACED BY WORKFLOW TIMELINE (approved): the timeline is now the
            primary workflow-insight block at this position; the old Pending Orders /
            Scheduled / Active cards were removed to avoid duplicating the same information.
            AUDIT-ENFORCED (still applies): no period-based completion metrics are rendered —
            the Task model has no completedAt field and updatedAt is mutated by unrelated
            post-completion edits, so no existing source can honestly answer "completed within
            period". Commission Generated is deliberately NOT a card here — the existing
            Earnings strip remains the single place that displays the client's earned commission. */}
        {/* WORKFLOW TIMELINE — replaces the former Work Summary block at exactly its
            position, as the primary workflow-insight block (approved placement).
            Client-scoped rising-bar graph; data is strictly the authenticated
            client's own (server uses req.user.id; no clientId from the frontend is
            ever trusted). Hidden for guests. */}
        {isAuthenticated() && <WorkflowTimeline />}

        {/* COMPACT CREDITS SUMMARY — a small reference only. The full balance,
            credit split and history stay in the Credits tab, which keeps the
            Workflow Timeline the primary focus of the Office page. */}
        <div style={{ marginBottom: '24px', backgroundColor: '#fff', borderRadius: '14px', border: '1px solid #e2e8f0', boxShadow: '0 1px 2px rgba(15,23,42,0.04)', padding: '10px 14px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
            <div style={{ width: '30px', height: '30px', borderRadius: '9px', background: 'linear-gradient(135deg, #6366f1, #8b5cf6)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <span style={{ fontSize: '14px' }}>💳</span>
            </div>
            <div style={{ minWidth: 0 }}>
              <p style={{ fontSize: '10.5px', color: '#64748b', margin: 0, fontWeight: '600', textTransform: 'uppercase', letterSpacing: '0.4px' }}>Available Credits</p>
              {walletError ? (
                isAuthenticated() ? (
                  <p style={{ fontSize: '13px', fontWeight: '600', color: '#b91c1c', margin: 0 }}>Couldn't load your credits</p>
                ) : (
                  // A guest has no wallet to load — that is not an error, so it must not read as one.
                  <p style={{ fontSize: '13px', fontWeight: '600', color: '#475569', margin: 0 }}>Sign in to view</p>
                )
              ) : (
                <p style={{ fontSize: '18px', fontWeight: '800', color: '#0f172a', margin: 0, letterSpacing: '-0.3px', lineHeight: 1.2 }}>
                  {/* Authoritative computed pools; the legacy balance mirror is never shown. */}
                  {walletData ? (walletData.totalCredits ?? ((walletData.walletCredits || 0) + (walletData.subscriptionCredits || 0))).toLocaleString() : '…'} <span style={{ fontSize: '11px', fontWeight: '600', color: '#64748b' }}>credits</span>
                </p>
              )}
              {!walletError && walletData && (walletData.subscriptionCredits > 0 || walletData.walletCredits > 0) && (
                <p style={{ fontSize: '11px', color: '#64748b', margin: '1px 0 0 0' }}>
                  {walletData.subscriptionCredits > 0 && (
                    <>Plan <span style={{ fontWeight: '700', color: '#4f46e5' }}>{walletData.subscriptionCredits.toLocaleString()}</span>{' · '}</>
                  )}
                  Wallet <span style={{ fontWeight: '700', color: '#15803d' }}>{(walletData.walletCredits || 0).toLocaleString()}</span>
                  {walletData.subscriptionExpiresAt && ` · valid until ${new Date(walletData.subscriptionExpiresAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`}
                </p>
              )}
              {walletError && isAuthenticated() && (
                <p style={{ fontSize: '11px', color: '#94a3b8', margin: '1px 0 0 0' }}>Check your connection and try again.</p>
              )}
            </div>
          </div>
          {walletError ? (
            <button onClick={retryWallet} style={{ padding: '7px 12px', background: '#eef2ff', border: '1px solid #e0e7ff', borderRadius: '9px', color: '#3730a3', fontSize: '11.5px', fontWeight: '700', cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0 }}>
              {isAuthenticated() ? '↻ Retry' : 'Sign in'}
            </button>
          ) : (
            <button onClick={() => navigate('/wallet')} style={{ padding: '7px 12px', background: '#eef2ff', border: '1px solid #e0e7ff', borderRadius: '9px', color: '#3730a3', fontSize: '11.5px', fontWeight: '700', cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0 }}>
              Recharge Credits
            </button>
          )}
        </div>

        {/* Office and the global popup share database-backed per-order dismissals. */}
        {isAuthenticated() && (
          <PendingPaymentReminder />
        )}

        {/* COMMISSION GENERATED — the existing Earnings strip, repositioned to its place in the
            approved sequence (after work metrics, before the banner). Same real client data from
            /client/my-commissions (req.user.id-scoped); no duplicate commission value is created.
            Hidden when the client has no commission history (never a fake zero). */}
        {commissionData.overallTaskCount > 0 && (
        <div onClick={() => navigate('/earnings-ledger')} className="gva-card-hover" style={{ marginBottom: '24px', background: 'linear-gradient(135deg, #ecfdf5 0%, #f0fdf4 100%)', borderRadius: '16px', padding: '16px 18px', border: '1px solid #bbf7d0', boxShadow: '0 1px 2px rgba(15,23,42,0.04)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', cursor: 'pointer' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <div style={{ width: '40px', height: '40px', borderRadius: '12px', background: 'linear-gradient(135deg, #22c55e, #16a34a)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <span style={{ fontSize: '18px' }}>💰</span>
            </div>
            <div>
              <p style={{ fontSize: '13px', color: '#15803d', margin: '0 0 2px 0', fontWeight: '600' }}>Commission Generated</p>
              <p style={{ fontSize: '21px', fontWeight: '800', color: '#166534', margin: 0, letterSpacing: '-0.3px' }}>{(commissionData.overallTotal || 0).toLocaleString()} credits</p>
            </div>
          </div>
          <div style={{ textAlign: 'right', flexShrink: 0 }}>
            <p style={{ fontSize: '11px', color: '#16a34a', margin: '0 0 2px 0', fontWeight: '600' }}>{commissionData.overallTaskCount} entries</p>
            <p style={{ fontSize: '12px', color: '#15803d', margin: 0, fontWeight: '700' }}>earned</p>
          </div>
        </div>
        )}

        {/* BANNER CAROUSEL */}
        {banners.length > 0 && (
        <div style={{ position: 'relative', marginBottom: '24px' }}>
          <div 
            className="banner-container"
            style={{ 
              background: banners[currentBanner]?.imageUrl ? `url(${banners[currentBanner].imageUrl})` : (banners[currentBanner]?.gradient || 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)'),
              borderRadius: '16px',
              padding: '26px 22px',
              aspectRatio: '16 / 6',
              minHeight: '140px',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'center',
              transition: 'background 0.4s ease',
              overflow: 'hidden',
              position: 'relative',
              backgroundSize: 'cover',
              backgroundPosition: 'center',
              backgroundRepeat: 'no-repeat',
              boxShadow: '0 4px 16px rgba(15,23,42,0.08)'
            }}
          >
            <style>{`
              @media (max-width: 768px) {
                .banner-container {
                  aspect-ratio: 16 / 8 !important;
                  background-size: cover !important;
                  background-position: center center !important;
                }
              }
            `}</style>
            <div style={{ position: 'absolute', top: '-30px', right: '-30px', width: '130px', height: '130px', borderRadius: '50%', backgroundColor: 'rgba(255,255,255,0.08)' }} />
            {banners[currentBanner]?.title && (
              <h2 style={{ fontSize: '22px', fontWeight: '800', color: '#fff', margin: '0 0 6px', position: 'relative', zIndex: 1, lineHeight: 1.2 }}>
                {banners[currentBanner].title}
              </h2>
            )}
            {banners[currentBanner]?.subtitle && (
              <p style={{ fontSize: '14px', color: 'rgba(255,255,255,0.85)', margin: '0 0 16px', position: 'relative', zIndex: 1, lineHeight: 1.4 }}>
                {banners[currentBanner].subtitle}
              </p>
            )}
            {(banners[currentBanner]?.ctaText && banners[currentBanner]?.ctaLink) && (
              <button 
                onClick={() => handleCtaClick(banners[currentBanner])}
                style={{ alignSelf: 'flex-start', padding: '10px 20px', backgroundColor: '#fff', color: '#0f172a', fontSize: '13px', fontWeight: '700', borderRadius: '10px', border: 'none', cursor: 'pointer', position: 'relative', zIndex: 1, boxShadow: '0 2px 8px rgba(0,0,0,0.12)', transition: 'box-shadow 0.2s ease' }}
              >
                {banners[currentBanner].ctaText}
              </button>
            )}
          </div>
          {banners.length > 1 && (
          <div style={{ display: 'flex', justifyContent: 'center', gap: '6px', marginTop: '10px' }}>
            {banners.map((_, idx) => (
              <button key={idx} onClick={() => setCurrentBanner(idx)} style={{ width: idx === currentBanner ? '20px' : '7px', height: '7px', borderRadius: '4px', border: 'none', cursor: 'pointer', backgroundColor: idx === currentBanner ? '#6366f1' : '#d1d5db', transition: 'all 0.3s ease' }} />
            ))}
          </div>
          )}
        </div>
        )}

        {/* RECENT ACTIVITY — real client-owned data from the existing /client/dashboard
            reporting endpoint (req.user.id-scoped). Shown only when the data genuinely exists;
            on failure the section simply stays hidden, never inventing values. */}
        {isAuthenticated() && dashStats?.recentActivity?.last7Days && (
        <div style={{ marginBottom: '24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '12px' }}>
            <div style={{ width: '28px', height: '28px', borderRadius: '8px', background: 'linear-gradient(135deg, #f59e0b, #f97316)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <span style={{ fontSize: '14px' }}>🕒</span>
            </div>
            <h3 style={{ fontSize: '17px', fontWeight: '700', color: '#0f172a', margin: 0, letterSpacing: '-0.2px' }}>Recent Activity</h3>
            <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: '600' }}>last 7 days</span>
          </div>
          <div style={{ backgroundColor: '#fff', borderRadius: '16px', border: '1px solid #f1f5f9', padding: '14px 16px', display: 'flex', gap: '20px', flexWrap: 'wrap', fontSize: '13px', color: '#475569' }}>
            <span><b style={{ color: '#0f172a' }}>{(dashStats.recentActivity.last7Days.spending || 0).toLocaleString()}</b> credits spent</span>
            <span><b style={{ color: '#0f172a' }}>{dashStats.recentActivity.last7Days.tasksCreated || 0}</b> new tasks created</span>
          </div>
        </div>
        )}

        {/* ACTIVE TASKS */}
        {activeTasks.length > 0 && (
        <div style={{ marginBottom: '24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <div style={{ width: '28px', height: '28px', borderRadius: '8px', background: 'linear-gradient(135deg, #22c55e, #16a34a)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <span style={{ fontSize: '14px' }}>⚡</span>
              </div>
              <h3 style={{ fontSize: '17px', fontWeight: '700', color: '#0f172a', margin: 0, letterSpacing: '-0.2px' }}>Active Tasks</h3>
              <span style={{ backgroundColor: '#dcfce7', color: '#16a34a', padding: '2px 8px', borderRadius: '8px', fontSize: '11px', fontWeight: '700' }}>{activeTasks.length}</span>
            </div>
            <button onClick={() => navigate('/tasks')} className="gva-link" style={{ fontSize: '13px', color: '#6366f1', fontWeight: '600', background: 'none', border: 'none', cursor: 'pointer', whiteSpace: 'nowrap' }}>
              View All →
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {activeTasks.slice(0, 3).map(task => (
              <div 
                key={task.id || task._id} 
                onClick={() => navigate(`/tasks/${task.id || task._id}`)}
                className="gva-row"
                style={{ backgroundColor: '#fff', borderRadius: '14px', padding: '14px 16px', boxShadow: '0 1px 2px rgba(15,23,42,0.04)', border: '1px solid #f1f5f9', cursor: 'pointer' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <span style={{ width: '40px', height: '40px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: '12px', fontSize: '20px', background: 'linear-gradient(135deg, #dcfce7, #bbf7d0)', flexShrink: 0 }}>{task.icon || '📝'}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <p style={{ fontWeight: '700', color: '#0f172a', fontSize: '14px', margin: '0 0 6px 0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{task.title}</p>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <div style={{ flex: 1, height: '6px', backgroundColor: '#e2e8f0', borderRadius: '3px', overflow: 'hidden' }}>
                        <div style={{ width: `${task.progress || 0}%`, height: '100%', background: 'linear-gradient(90deg, #22c55e, #16a34a)', borderRadius: '3px', transition: 'width 0.3s ease' }} />
                      </div>
                      <span style={{ fontSize: '12px', fontWeight: '700', color: '#16a34a', minWidth: '32px', textAlign: 'right' }}>{task.progress || 0}%</span>
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
        )}

        {/* PENDING ADMIN REVIEW TASKS */}
        {pendingTasks.length > 0 && (
        <div style={{ marginBottom: '24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '12px' }}>
            <div style={{ width: '28px', height: '28px', borderRadius: '8px', background: 'linear-gradient(135deg, #fbbf24, #f59e0b)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <span style={{ fontSize: '14px' }}>⏳</span>
            </div>
            <h3 style={{ fontSize: '17px', fontWeight: '700', color: '#0f172a', margin: 0, letterSpacing: '-0.2px' }}>Pending Review</h3>
            <span style={{ backgroundColor: '#fef3c7', color: '#d97706', padding: '2px 8px', borderRadius: '8px', fontSize: '11px', fontWeight: '700' }}>{pendingTasks.length}</span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {pendingTasks.map(task => (
              <div 
                key={task.id || task._id} 
                onClick={() => navigate(`/tasks/${task.id || task._id}`)}
                className="gva-row"
                style={{ backgroundColor: '#fffbeb', borderRadius: '14px', padding: '14px 16px', boxShadow: '0 1px 2px rgba(15,23,42,0.04)', border: '1px solid #fde68a', borderLeft: '3px solid #f59e0b', cursor: 'pointer' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <span style={{ width: '40px', height: '40px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: '12px', fontSize: '20px', background: 'linear-gradient(135deg, #fef3c7, #fde68a)', flexShrink: 0 }}>{task.icon || '📝'}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <p style={{ fontWeight: '700', color: '#0f172a', fontSize: '14px', margin: '0 0 2px 0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{task.title}</p>
                    <p style={{ fontSize: '12px', color: '#d97706', margin: 0 }}>Waiting for admin approval</p>
                  </div>
                  <span style={{ fontSize: '12px', fontWeight: '700', color: '#92400e', backgroundColor: '#fef3c7', padding: '4px 10px', borderRadius: '8px', flexShrink: 0 }}>{task.creditsUsed || task.creditCost || 0} credits</span>
                </div>
              </div>
            ))}
          </div>
        </div>
        )}

        {/* EARNINGS STRIP moved above the banner (position 8 in the approved sequence) —
            relabeled "Commission Generated"; same single source of truth, no duplicate. */}

        {/* RECENTLY COMPLETED TASKS (position 12 — before Featured Plans per approved sequence) */}
        {completedTasks.length > 0 && (
        <div style={{ marginBottom: '24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <div style={{ width: '28px', height: '28px', borderRadius: '8px', background: 'linear-gradient(135deg, #94a3b8, #64748b)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <span style={{ fontSize: '14px' }}>✅</span>
              </div>
              <h3 style={{ fontSize: '17px', fontWeight: '700', color: '#0f172a', margin: 0, letterSpacing: '-0.2px' }}>Recently Completed</h3>
            </div>
            <button onClick={() => navigate('/tasks')} className="gva-link" style={{ fontSize: '13px', color: '#6366f1', fontWeight: '600', background: 'none', border: 'none', cursor: 'pointer', whiteSpace: 'nowrap' }}>
              View All →
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {completedTasks.map(task => (
              <div 
                key={task.id || task._id} 
                onClick={() => navigate(`/tasks/${task.id || task._id}`)}
                className="gva-row"
                style={{ backgroundColor: '#fff', borderRadius: '14px', padding: '12px 16px', boxShadow: '0 1px 2px rgba(15,23,42,0.04)', border: '1px solid #f1f5f9', cursor: 'pointer' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <span style={{ width: '36px', height: '36px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: '10px', fontSize: '18px', background: '#f1f5f9', flexShrink: 0 }}>{task.icon || '📝'}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <p style={{ fontWeight: '700', color: '#0f172a', fontSize: '14px', margin: '0 0 2px 0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{task.title}</p>
                    {/* Audit: no date shown — Task has no completedAt field and updatedAt is
                        mutated by unrelated post-completion edits (messages/approvals/admin edits). */}
                    <p style={{ fontSize: '12px', color: '#64748b', margin: 0 }}>Completed</p>
                  </div>
                  <span style={{ fontSize: '11px', fontWeight: '700', color: '#16a34a', backgroundColor: '#dcfce7', padding: '4px 10px', borderRadius: '8px' }}>Done</span>
                </div>
              </div>
            ))}
          </div>
        </div>
        )}

        {/* FEATURED PLANS — hidden when there is nothing to show, so a guest never
            lands on an empty section header. */}
        {featuredSection.isEnabled && featuredPlans.length > 0 && (
        <div style={{ marginBottom: '24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <div style={{ width: '28px', height: '28px', borderRadius: '8px', background: 'linear-gradient(135deg, #6366f1, #4f46e5)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <span style={{ fontSize: '14px' }}>{featuredSection.icon || '⭐'}</span>
              </div>
              <h3 style={{ fontSize: '17px', fontWeight: '700', color: '#0f172a', margin: 0, letterSpacing: '-0.2px' }}>{featuredSection.title || 'Featured Plans'}</h3>
            </div>
            {config?.featuredPlansConfig?.showSeeAllButton !== false && (
            <button onClick={() => navigate('/plans')} className="gva-link" style={{ fontSize: '13px', color: '#6366f1', fontWeight: '600', background: 'none', border: 'none', cursor: 'pointer', whiteSpace: 'nowrap' }}>
              {config?.featuredPlansConfig?.seeAllButtonText || 'See All'} →
            </button>
            )}
          </div>
          <div className="gva-plans-grid">
            {featuredPlans.slice(0, config?.featuredPlansConfig?.displayCount || 4).map((plan, idx) => {
              const coverMedia = plan.planMedia?.[0];
              const displayUrl = coverMedia ? getMediaDisplayUrl(coverMedia) : (plan.featureImage || null);
              const isVideo = coverMedia?.type === 'video';
              
              return (
                <div 
                  key={plan.id || idx} 
                  onClick={() => navigate(`/plans/${plan.id}`)}
                  className="gva-card-hover"
                  style={{ backgroundColor: '#fff', borderRadius: '14px', overflow: 'hidden', boxShadow: '0 1px 2px rgba(15,23,42,0.04)', border: '1px solid #f1f5f9', cursor: 'pointer' }}
                >
                  {/* 1:1 Aspect Ratio Container */}
                  <div style={{ position: 'relative', width: '100%', paddingBottom: '100%', backgroundColor: '#f4f6fa', overflow: 'hidden' }}>
                    {displayUrl ? (
                      <>
                        <img 
                          src={displayUrl} 
                          alt="" 
                          style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', objectFit: 'cover' }} 
                          onError={(e) => { e.target.style.display = 'none'; e.target.nextSibling && (e.target.nextSibling.style.display = 'flex'); }}
                        />
                        {/* Fallback if image fails */}
                        <div style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', display: 'none', alignItems: 'center', justifyContent: 'center', background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)' }}>
                          <span style={{ fontSize: '32px' }}>{isVideo ? '🎬' : '📦'}</span>
                        </div>
                        {/* Play icon overlay for videos */}
                        {isVideo && (
                          <div style={{ position: 'absolute', top: '8px', right: '8px', width: '26px', height: '26px', borderRadius: '50%', backgroundColor: 'rgba(0,0,0,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="#fff">
                              <polygon points="5,3 19,12 5,21" />
                            </svg>
                          </div>
                        )}
                      </>
                    ) : (
                      <div style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)' }}>
                        <span style={{ fontSize: '32px', opacity: 0.8 }}>📦</span>
                      </div>
                    )}
                  </div>
                  <div style={{ padding: '10px 12px 12px' }}>
                    <p style={{ fontSize: '13px', fontWeight: '600', color: '#1e293b', margin: '0 0 4px 0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{plan.title}</p>
                    <p style={{ fontSize: '15px', fontWeight: '800', color: '#16a34a', margin: 0 }}>{plan.offerPrice || plan.creditCost || 0} credits</p>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        )}

        {/* SEE MORE BUTTON */}
        {seeMoreSection.isEnabled && config?.seeMoreButtonConfig?.isEnabled !== false && (
        <div style={{ marginBottom: '24px' }}>
          <button 
            onClick={() => {
              if (config?.seeMoreButtonConfig?.linkType === 'external') {
                window.open(config.seeMoreButtonConfig.link, '_blank');
              } else {
                navigate(config?.seeMoreButtonConfig?.link || '/plans');
              }
            }}
            className="gva-primary-btn"
            style={{ width: '100%', padding: '16px 20px', background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)', color: '#fff', fontSize: '15px', fontWeight: '700', borderRadius: '12px', border: 'none', cursor: 'pointer', boxShadow: '0 4px 16px rgba(99,102,241,0.22)', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px' }}
          >
            {config?.seeMoreButtonConfig?.text || 'See More Plans'}
          </button>
        </div>
        )}

        {/* RECENTLY COMPLETED moved above Featured Plans (position 12 in the approved sequence). */}

        {/* UPDATES SECTION — client-scoped notices. A guest has no notices, so the
            section is hidden rather than showing "no updates" for content they can
            never receive. */}
        {updatesSection.isEnabled && isAuthenticated() && (
        <div style={{ marginBottom: '24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '12px' }}>
            <div style={{ width: '28px', height: '28px', borderRadius: '8px', background: 'linear-gradient(135deg, #3b82f6, #2563eb)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <span style={{ fontSize: '14px' }}>{config?.updatesSectionConfig?.icon || '🔄'}</span>
            </div>
            <h3 style={{ fontSize: '17px', fontWeight: '700', color: '#0f172a', margin: 0, letterSpacing: '-0.2px' }}>{config?.updatesSectionConfig?.title || 'Updates'}</h3>
            <span style={{ backgroundColor: '#e0f2fe', color: '#0369a1', padding: '2px 8px', borderRadius: '8px', fontSize: '11px', fontWeight: '700' }}>{updates.length}</span>
          </div>
          {updates.length === 0 ? (
            <div style={{ backgroundColor: '#fff', borderRadius: '16px', padding: '28px', textAlign: 'center', border: '1px solid #f1f5f9' }}>
              <div style={{ fontSize: '30px', marginBottom: '10px', opacity: 0.5 }}>{config?.updatesSectionConfig?.emptyIcon || '📭'}</div>
              <p style={{ color: '#64748b', margin: 0, fontSize: '14px' }}>{config?.updatesSectionConfig?.emptyText || 'No updates at the moment'}</p>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {updates.map(notice => (
                <div 
                  key={notice.id} 
                  onClick={() => handleViewNotice(notice)}
                  className="gva-row"
                  style={{ backgroundColor: '#fff', borderRadius: '14px', padding: '16px', boxShadow: '0 1px 2px rgba(15,23,42,0.04)', border: '1px solid #f1f5f9', borderLeft: '3px solid #3b82f6', cursor: 'pointer' }}
                >
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px' }}>
                    {notice.imageUrl ? (
                      <img src={notice.imageUrl} alt="" style={{ width: '44px', height: '44px', borderRadius: '10px', objectFit: 'cover' }} />
                    ) : (
                      <div style={{ width: '44px', height: '44px', borderRadius: '10px', backgroundColor: '#e0f2fe', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <span style={{ fontSize: '20px' }}>🔄</span>
                      </div>
                    )}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '4px' }}>
                        <span style={{ fontWeight: '700', color: '#0f172a', fontSize: '15px' }}>{notice.title}</span>
                        {notice.isPinned && <span style={{ fontSize: '11px', backgroundColor: '#fef3c7', color: '#d97706', padding: '2px 8px', borderRadius: '8px' }}>📌 Pinned</span>}
                      </div>
                      <p style={{ fontSize: '14px', color: '#64748b', margin: '0 0 6px 0', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{notice.content}</p>
                      <span style={{ fontSize: '12px', color: '#94a3b8' }}>{new Date(notice.createdAt).toLocaleDateString()}</span>
                    </div>
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#cbd5e1" strokeWidth="2">
                      <path d="M9 18l6-6-6-6" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        )}

        {/* REQUIREMENTS SECTION */}
        {requirementsSection.isEnabled && isAuthenticated() && (
        <div style={{ marginBottom: '24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '12px' }}>
            <div style={{ width: '28px', height: '28px', borderRadius: '8px', background: 'linear-gradient(135deg, #f59e0b, #ea580c)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <span style={{ fontSize: '14px' }}>{config?.requirementsSectionConfig?.icon || '📋'}</span>
            </div>
            <h3 style={{ fontSize: '17px', fontWeight: '700', color: '#0f172a', margin: 0, letterSpacing: '-0.2px' }}>{config?.requirementsSectionConfig?.title || 'Requirements'}</h3>
            <span style={{ backgroundColor: '#ffedd5', color: '#c2410c', padding: '2px 8px', borderRadius: '8px', fontSize: '11px', fontWeight: '700' }}>{requirements.length}</span>
          </div>
          {requirements.length === 0 ? (
            <div style={{ backgroundColor: '#fff', borderRadius: '16px', padding: '28px', textAlign: 'center', border: '1px solid #f1f5f9' }}>
              <div style={{ fontSize: '30px', marginBottom: '10px', opacity: 0.5 }}>{config?.requirementsSectionConfig?.emptyIcon || '✅'}</div>
              <p style={{ color: '#64748b', margin: 0, fontSize: '14px' }}>{config?.requirementsSectionConfig?.emptyText || 'All caught up! No requirements pending.'}</p>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {requirements.map(notice => (
                <div 
                  key={notice.id} 
                  onClick={() => handleViewNotice(notice)}
                  className="gva-row"
                  style={{ backgroundColor: '#fff', borderRadius: '14px', padding: '16px', boxShadow: '0 1px 2px rgba(15,23,42,0.04)', border: '1px solid #f1f5f9', borderLeft: `3px solid ${notice.priority === 'URGENT' ? '#ef4444' : notice.priority === 'HIGH' ? '#f59e0b' : '#22c55e'}`, cursor: 'pointer' }}
                >
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px' }}>
                    <div style={{ width: '44px', height: '44px', borderRadius: '10px', backgroundColor: notice.responseRequired && !notice.hasResponded ? '#fee2e2' : '#f0fdf4', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <span style={{ fontSize: '20px' }}>{notice.hasResponded ? '✅' : '📋'}</span>
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '4px' }}>
                        <span style={{ fontWeight: '700', color: '#0f172a', fontSize: '15px' }}>{notice.title}</span>
                        {notice.isPinned && <span style={{ fontSize: '11px', backgroundColor: '#fef3c7', color: '#d97706', padding: '2px 8px', borderRadius: '8px' }}>📌</span>}
                        {notice.responseRequired && !notice.hasResponded && (
                          <span style={{ fontSize: '11px', backgroundColor: '#fee2e2', color: '#dc2626', padding: '2px 8px', borderRadius: '8px' }}>Action Required</span>
                        )}
                        {notice.hasResponded && (
                          <span style={{ fontSize: '11px', backgroundColor: '#dcfce7', color: '#16a34a', padding: '2px 8px', borderRadius: '8px' }}>Responded</span>
                        )}
                      </div>
                      <p style={{ fontSize: '14px', color: '#64748b', margin: '0 0 6px 0', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{notice.content}</p>
                      <span style={{ fontSize: '12px', color: '#94a3b8' }}>{new Date(notice.createdAt).toLocaleDateString()}</span>
                    </div>
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#cbd5e1" strokeWidth="2">
                      <path d="M9 18l6-6-6-6" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        )}

        {/* PROMOTIONS SECTION */}
        {promotionsSection.isEnabled && isAuthenticated() && (
        <div style={{ marginBottom: '24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '12px' }}>
            <div style={{ width: '28px', height: '28px', borderRadius: '8px', background: 'linear-gradient(135deg, #ec4899, #db2777)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <span style={{ fontSize: '14px' }}>{promotionsSectionConfig.icon}</span>
            </div>
            <h3 style={{ fontSize: '17px', fontWeight: '700', color: '#0f172a', margin: 0, letterSpacing: '-0.2px' }}>{promotionsSectionConfig.title}</h3>
            <span style={{ backgroundColor: '#fed7aa', color: '#c2410c', padding: '2px 8px', borderRadius: '8px', fontSize: '11px', fontWeight: '700' }}>{promotions.length}</span>
          </div>
          {promotions.length === 0 ? (
            <div style={{ backgroundColor: '#fff', borderRadius: '16px', padding: '28px', textAlign: 'center', border: '1px solid #f1f5f9' }}>
              <div style={{ fontSize: '30px', marginBottom: '10px', opacity: 0.5 }}>{promotionsSectionConfig.emptyIcon}</div>
              <p style={{ color: '#64748b', margin: 0, fontSize: '14px' }}>{promotionsSectionConfig.emptyText}</p>
            </div>
          ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {promotions.map(notice => (
              <div 
                key={notice.id} 
                onClick={() => handleViewNotice(notice)}
                className="gva-row"
                style={{ backgroundColor: '#fff', borderRadius: '14px', padding: '16px', boxShadow: '0 1px 2px rgba(15,23,42,0.04)', border: '1px solid #f1f5f9', borderLeft: '3px solid #f97316', cursor: 'pointer' }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px' }}>
                  <div style={{ width: '44px', height: '44px', borderRadius: '10px', backgroundColor: '#ffedd5', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <span style={{ fontSize: '20px' }}>{notice.hasResponded ? '✅' : '🎁'}</span>
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '4px' }}>
                      <span style={{ fontWeight: '700', color: '#0f172a', fontSize: '15px' }}>{notice.title}</span>
                      {notice.isPinned && <span style={{ fontSize: '11px', backgroundColor: '#fef3c7', color: '#d97706', padding: '2px 8px', borderRadius: '8px' }}>📌</span>}
                      {notice.responseRequired && !notice.hasResponded && (
                        <span style={{ fontSize: '11px', backgroundColor: '#fee2e2', color: '#dc2626', padding: '2px 8px', borderRadius: '8px' }}>Action Required</span>
                      )}
                      {notice.hasResponded && (
                        <span style={{ fontSize: '11px', backgroundColor: '#dcfce7', color: '#16a34a', padding: '2px 8px', borderRadius: '8px' }}>Responded</span>
                      )}
                    </div>
                    <p style={{ fontSize: '14px', color: '#64748b', margin: '0 0 6px 0', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{notice.content}</p>
                    <span style={{ fontSize: '12px', color: '#94a3b8' }}>{new Date(notice.createdAt).toLocaleDateString()}</span>
                  </div>
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#cbd5e1" strokeWidth="2">
                    <path d="M9 18l6-6-6-6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </div>
              </div>
            ))}
          </div>
          )}
        </div>
        )}
      </div>

      {/* NOTICE DETAIL MODAL */}
      {selectedNotice && (
        <div style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(15,23,42,0.55)', zIndex: 1000, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
          <div style={{ backgroundColor: '#fff', borderRadius: '20px 20px 0 0', width: '100%', maxWidth: '600px', maxHeight: '90vh', overflow: 'hidden', boxShadow: '0 -8px 32px rgba(15,23,42,0.18)' }}>
            <div style={{ padding: '20px', borderBottom: '1px solid #eef2f7', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <h3 style={{ fontSize: '18px', fontWeight: '700', margin: 0 }}>{selectedNotice.type === 'REQUIREMENT' ? '📋 Requirement' : selectedNotice.type === 'PROMOTION' ? '🎁 Promotion' : '🔄 Update'}</h3>
              <button 
                onClick={closeNotice} disabled={responding}
                style={{ width: '44px', height: '44px', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f8fafc', border: '1px solid #eef2f7', borderRadius: '10px', cursor: 'pointer', fontSize: '18px', color: '#64748b' }}
              >
                ✕
              </button>
            </div>
            <div style={{ padding: '20px', maxHeight: 'calc(90vh - 160px)', overflowY: 'auto' }}>
              <h4 style={{ fontSize: '20px', fontWeight: '700', color: '#0f172a', margin: '0 0 12px 0' }}>{selectedNotice.title}</h4>
              
              {selectedNotice.imageUrl && (
                <img src={selectedNotice.imageUrl} alt="" style={{ width: '100%', borderRadius: '14px', marginBottom: '16px' }} />
              )}
              
              <p style={{ fontSize: '15px', color: '#374151', lineHeight: 1.7, margin: '0 0 20px 0', whiteSpace: 'pre-wrap' }}>{selectedNotice.content}</p>
              
              {selectedNotice.linkUrl && (
                <a href={selectedNotice.linkUrl} target="_blank" rel="noopener noreferrer" style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '12px 20px', backgroundColor: '#eef2ff', color: '#6366f1', borderRadius: '12px', border: '1px solid #e0e7ff', fontSize: '14px', fontWeight: '600', textDecoration: 'none', marginBottom: '20px' }}>
                  {selectedNotice.linkText || 'Learn More'} →
                </a>
              )}
              
              {/* Response Section */}
              {selectedNotice.responseType && selectedNotice.responseType !== 'NONE' && !selectedNotice.hasResponded && (
                <div style={{ marginTop: '20px', padding: '20px', backgroundColor: '#fef3c7', borderRadius: '14px' }}>
                  <p style={{ fontSize: '14px', fontWeight: '700', color: '#92400e', margin: '0 0 16px 0' }}>⚠️ Your response is required</p>
                  
                  {selectedNotice.responseType === 'YES_NO' && (
                    <div style={{ display: 'flex', gap: '12px' }}>
                      <button onClick={() => handleSubmitResponse('YES', 'Yes')} disabled={responding} style={{ flex: 1, padding: '14px', backgroundColor: '#22c55e', color: '#fff', borderRadius: '12px', border: 'none', fontSize: '15px', fontWeight: '700', cursor: responding ? 'not-allowed' : 'pointer', opacity: responding ? 0.7 : 1 }}>
                        ✅ Yes
                      </button>
                      <button onClick={() => handleSubmitResponse('NO', 'No')} disabled={responding} style={{ flex: 1, padding: '14px', backgroundColor: '#ef4444', color: '#fff', borderRadius: '12px', border: 'none', fontSize: '15px', fontWeight: '700', cursor: responding ? 'not-allowed' : 'pointer', opacity: responding ? 0.7 : 1 }}>
                        ❌ No
                      </button>
                    </div>
                  )}
                  
                  {selectedNotice.responseType === 'RATING' && (
                    <div>
                      <div style={{ display: 'flex', gap: '8px', marginBottom: '16px', justifyContent: 'center' }}>
                        {[1,2,3,4,5].map(star => (
                          <button key={star} onClick={() => setResponseValue(String(star))} style={{ width: '48px', height: '48px', fontSize: '24px', backgroundColor: responseValue >= String(star) ? '#fef3c7' : '#fff', border: '2px solid #f59e0b', borderRadius: '12px', cursor: 'pointer' }}>
                            {responseValue >= String(star) ? '⭐' : '☆'}
                          </button>
                        ))}
                      </div>
                      <button onClick={() => handleSubmitResponse('RATING', responseValue)} disabled={responding || !responseValue} style={{ width: '100%', padding: '14px', backgroundColor: '#6366f1', color: '#fff', borderRadius: '12px', border: 'none', fontSize: '15px', fontWeight: '700', cursor: (responding || !responseValue) ? 'not-allowed' : 'pointer', opacity: (responding || !responseValue) ? 0.7 : 1 }}>
                        Submit Rating
                      </button>
                    </div>
                  )}
                  
                  {selectedNotice.responseType === 'TEXT' && (
                    <div>
                      <textarea value={responseValue} onChange={(e) => setResponseValue(e.target.value)} placeholder="Type your response..." rows={4} style={{ width: '100%', padding: '14px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '14px', resize: 'none', marginBottom: '12px', boxSizing: 'border-box' }} />
                      <button onClick={() => handleSubmitResponse('TEXT', responseValue)} disabled={responding || !responseValue.trim()} style={{ width: '100%', padding: '14px', backgroundColor: '#6366f1', color: '#fff', borderRadius: '12px', border: 'none', fontSize: '15px', fontWeight: '700', cursor: (responding || !responseValue.trim()) ? 'not-allowed' : 'pointer', opacity: (responding || !responseValue.trim()) ? 0.7 : 1 }}>
                        Submit Response
                      </button>
                    </div>
                  )}
                  
                  {selectedNotice.responseType === 'FILE' && (
                    <div>
                      <label style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '24px', border: '2px dashed #d97706', borderRadius: '12px', backgroundColor: '#fffbeb', cursor: 'pointer', marginBottom: '12px' }}>
                        <span style={{ fontSize: '32px', marginBottom: '8px' }}>📎</span>
                        <span style={{ fontSize: '14px', fontWeight: '600', color: '#92400e' }}>
                          {responseValue ? responseValue : 'Click to upload file'}
                        </span>
                        <input
                          type="file"
                          style={{ display: 'none' }}
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            if (file) setResponseValue(file.name);
                          }}
                        />
                      </label>
                      <button onClick={() => handleSubmitResponse('FILE', responseValue)} disabled={responding || !responseValue} style={{ width: '100%', padding: '14px', backgroundColor: '#6366f1', color: '#fff', borderRadius: '12px', border: 'none', fontSize: '15px', fontWeight: '700', cursor: (responding || !responseValue) ? 'not-allowed' : 'pointer', opacity: (responding || !responseValue) ? 0.7 : 1 }}>
                        Upload File
                      </button>
                    </div>
                  )}
                </div>
              )}
              
              {selectedNotice.hasResponded && (
                <div style={{ marginTop: '20px', padding: '16px', backgroundColor: '#dcfce7', borderRadius: '12px', textAlign: 'center' }}>
                  <span style={{ fontSize: '14px', fontWeight: '600', color: '#16a34a' }}>✅ You have already responded to this</span>
                </div>
              )}
            </div>
            <div style={{ padding: '16px 20px calc(16px + env(safe-area-inset-bottom))', borderTop: '1px solid #eef2f7' }}>
              <button onClick={closeNotice} disabled={responding} style={{ width: '100%', padding: '16px', backgroundColor: '#f1f5f9', color: '#64748b', borderRadius: '14px', border: 'none', fontSize: '15px', fontWeight: '600', cursor: 'pointer' }}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      <style>{`
        /* Responsive grids: mobile-first 2 columns, expanding on wider screens.
           Featured plans go 4-up on desktop so cards don't consume excessive vertical space. */
        .gva-plans-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
        @media (min-width: 768px) {
          .gva-plans-grid { grid-template-columns: repeat(4, 1fr); gap: 14px; }
        }
        /* Shared interaction states for clickable cards and section links (visual only). */
        .gva-row, .gva-card-hover { transition: box-shadow 0.18s ease, border-color 0.18s ease; }
        .gva-row:hover { box-shadow: 0 4px 14px rgba(15,23,42,0.07); border-color: #e2e8f0; }
        .gva-card-hover:hover { box-shadow: 0 6px 18px rgba(15,23,42,0.08); border-color: #e2e8f0; }
        .gva-link { transition: color 0.15s ease; }
        .gva-link:hover { color: #4f46e5; }
        .gva-primary-btn { transition: box-shadow 0.18s ease; }
        .gva-primary-btn:hover { box-shadow: 0 6px 20px rgba(99,102,241,0.3); }
        @media (max-width: 480px) {
          .gva-hero-cta { width: 100%; }
        }
        @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
      `}</style>
    </div>
  );
};

export default Dashboard;
