import React, { useState, useEffect, useRef, useCallback } from 'react';
import api from '../services/api';

/**
 * PlanChatModal — authenticated Plan Support Chat for a single marketplace plan.
 *
 * Backed by the existing Ticket collection (category PLAN_INQUIRY). The client
 * endpoints always scope to the logged-in user's clientId, so a conversation can
 * never leak across accounts. This component only reads/writes through:
 *   GET  /client/plan-inquiries/:planId   (load + poll existing conversation)
 *   POST /client/plan-inquiries           (find-or-create + append a message)
 *
 * It intentionally does NOT touch task-embedded chat or the Task Support feed.
 */
const PlanChatModal = ({
  plan,
  open,
  onClose,
  // Bumped by the host on every "Chat Now" click. Re-requesting the plan whose
  // chat is already minimized re-surfaces that conversation in place instead of
  // leaving the floating bar behind (and never mounts a second modal).
  openNonce = 0,
  // Clearance for the minimized bar. Defaults to sitting just above the 64px
  // mobile bottom nav; Plan View passes extra room for its sticky action bar.
  minimizedBottomOffset = 'calc(76px + env(safe-area-inset-bottom))',
}) => {
  const planId = plan?._id || plan?.id;
  const planTitle = plan?.title || 'this plan';

  const [inquiry, setInquiry] = useState(null);
  // Which plan the loaded `inquiry` belongs to. A conversation is only rendered
  // for its own plan, so Plan A's messages can never appear under Plan B.
  const [inquiryPlanId, setInquiryPlanId] = useState(null);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  // Minimize and maximize only change how the same mounted sheet is presented;
  // they never unmount it, so conversation, draft and scroll state are kept.
  const [minimized, setMinimized] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const scrollRef = useRef(null);
  const inputRef = useRef(null);
  // One session per plan (draft, sheet size, scroll offset), keyed by planId.
  // A minimized chat only ever belongs to its own plan and cannot block another.
  const sessionsRef = useRef(new Map());
  // The plan currently rendered in the sheet.
  const activePlanRef = useRef(planId || null);
  // Offset waiting to be re-applied once the owning plan's messages are rendered.
  const pendingScrollRef = useRef(null);
  // Last "Chat Now" request handled, so a plan switch is not mistaken for a
  // second request for the same plan.
  const lastNonceRef = useRef(0);
  // Mirror of `inquiry` for the poll callback. Reading it through a ref keeps
  // `loadConversation` stable so the 8s interval is not torn down and recreated
  // on every message update (which reset the timer and caused needless churn).
  const inquiryRef = useRef(null);
  useEffect(() => { inquiryRef.current = inquiry; }, [inquiry]);
  // Mobile keyboard handling: the sheet is pinned to the *visual* viewport, so
  // an open soft keyboard shrinks the panel instead of pushing its header off
  // screen. Only the messages area consumes that shrink; the header and the
  // composer stay put. Closing the keyboard grows the visual viewport back, so
  // the sheet returns to its normal dimensions with no extra state to reset.
  const [visualViewport, setVisualViewport] = useState(null);
  useEffect(() => {
    if (!open || typeof window === 'undefined' || !window.visualViewport) {
      setVisualViewport(null);
      return undefined;
    }
    const vv = window.visualViewport;
    let frame = null;
    // rAF-coalesced: resize/scroll fire rapidly while the keyboard animates.
    const sync = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        setVisualViewport({ height: vv.height, offsetTop: vv.offsetTop });
      });
    };
    sync();
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      vv.removeEventListener('resize', sync);
      vv.removeEventListener('scroll', sync);
    };
  }, [open]);

  const rememberSession = useCallback((id, patch) => {
    if (!id) return;
    sessionsRef.current.set(id, { ...(sessionsRef.current.get(id) || {}), ...patch });
  }, []);

  // Switching plans saves the outgoing session and restores the incoming one.
  // The selected plan always gets a visible sheet, so a minimized Plan A can
  // never swallow (or show its messages inside) a newly opened Plan B.
  useEffect(() => {
    if (!planId || activePlanRef.current === planId) return;

    const previousPlanId = activePlanRef.current;
    if (previousPlanId) {
      // While minimized (or closed) the sheet is not laid out, so its live
      // scrollTop is not trustworthy - keep the offset saved with the session.
      const liveScroll = scrollRef.current?.scrollTop;
      rememberSession(previousPlanId, {
        text,
        maximized,
        scrollTop: (minimized || liveScroll == null)
          ? (sessionsRef.current.get(previousPlanId)?.scrollTop || 0)
          : liveScroll,
      });
    }
    activePlanRef.current = planId;
    // This switch has already surfaced the incoming plan's sheet.
    lastNonceRef.current = openNonce;

    const saved = sessionsRef.current.get(planId);
    // Drop the previous plan's conversation until this plan's own load lands.
    setInquiry(null);
    setInquiryPlanId(null);
    setError('');
    setText(saved?.text || '');
    setMaximized(Boolean(saved?.maximized));
    setMinimized(false);
    pendingScrollRef.current = saved ? { planId, scrollTop: saved.scrollTop || 0 } : null;
    // text/maximized above intentionally describe the plan being left behind.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planId]);

  // Close is its own action: it ends the session but keeps this plan's draft and
  // scroll in `sessionsRef`, so reopening the same plan resumes where it left off.
  const handleClose = () => {
    rememberSession(planId, {
      text,
      maximized,
      scrollTop: scrollRef.current?.scrollTop
        ?? sessionsRef.current.get(planId)?.scrollTop
        ?? 0,
    });
    onClose();
  };

  // Closing resets only the presentation. The plan's session stays in
  // `sessionsRef`, so its draft and scroll survive until it is opened again.
  useEffect(() => {
    if (!open) {
      setMinimized(false);
      setMaximized(false);
      pendingScrollRef.current = null;
    }
  }, [open]);

  const handleMinimize = () => {
    rememberSession(planId, {
      text,
      maximized,
      scrollTop: scrollRef.current?.scrollTop || 0,
    });
    setMinimized(true);
  };

  const handleRestore = () => {
    const saved = sessionsRef.current.get(planId);
    pendingScrollRef.current = { planId, scrollTop: saved?.scrollTop || 0 };
    setMinimized(false);
  };

  const loadConversation = useCallback(async () => {
    if (!planId) return;
    const requestedPlanId = planId;
    try {
      const res = await api.get(`/client/plan-inquiries/${requestedPlanId}`);
      // Ignore a response that lands after the user switched plans.
      if (activePlanRef.current !== requestedPlanId) return;
      setInquiry(res.data?.inquiry || null);
      setInquiryPlanId(requestedPlanId);
    } catch (err) {
      if (activePlanRef.current !== requestedPlanId) return;
      // A failed poll should not disrupt an ongoing conversation.
      if (!inquiryRef.current) setError('Could not load the conversation. Please try again.');
    }
  }, [planId]);

  // Initial load when the modal opens (and whenever the plan changes).
  useEffect(() => {
    if (!open) return;
    const requestedPlanId = planId;
    setLoading(true);
    setError('');
    api.get(`/client/plan-inquiries/${requestedPlanId}`)
      .then((res) => {
        if (activePlanRef.current !== requestedPlanId) return;
        setInquiry(res.data?.inquiry || null);
        setInquiryPlanId(requestedPlanId);
      })
      .catch(() => {
        if (activePlanRef.current !== requestedPlanId) return;
        setError('Could not load the conversation. Please try again.');
        // Nothing to position against, so do not hold future auto-scroll back.
        pendingScrollRef.current = null;
      })
      .finally(() => {
        if (activePlanRef.current === requestedPlanId) setLoading(false);
      });
  }, [open, planId]);

  // Poll for admin replies while open (light 8s interval).
  useEffect(() => {
    if (!open) return undefined;
    const timer = setInterval(() => { loadConversation(); }, 8000);
    return () => clearInterval(timer);
  }, [open, loadConversation]);

  // Keep the newest message in view, unless a saved offset is about to be
  // restored for this plan.
  useEffect(() => {
    if (pendingScrollRef.current) return;
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [inquiry, loading]);

  // Restore the saved offset once this plan's own messages are in the sheet.
  // While minimized the sheet is display:none, so the offset waits for restore.
  useEffect(() => {
    const pending = pendingScrollRef.current;
    if (!pending || pending.planId !== planId) return;
    if (minimized || loading || inquiryPlanId !== planId) return;
    pendingScrollRef.current = null;
    if (scrollRef.current) scrollRef.current.scrollTop = pending.scrollTop;
  }, [planId, minimized, loading, inquiryPlanId, inquiry]);

  useEffect(() => {
    if (open && inputRef.current) {
      const t = setTimeout(() => inputRef.current?.focus(), 150);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [open]);

  // Clicking "Chat Now" again for the plan already on screen restores its
  // minimized conversation. A click for a different plan is handled by the
  // plan-switch effect above (which consumes the nonce), so the paths never overlap.
  useEffect(() => {
    if (!openNonce || openNonce === lastNonceRef.current) return;
    lastNonceRef.current = openNonce;
    if (!open || !planId || planId !== activePlanRef.current || !minimized) return;
    handleRestore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openNonce]);

  if (!open) return null;

  // Only ever render the conversation that belongs to the plan on screen.
  const messages = inquiryPlanId === planId ? (inquiry?.messages || []) : [];

  const handleSend = async () => {
    const message = text.trim();
    if (!message || sending) return;
    // Pin the send to the plan it was typed for, even if the sheet is switched
    // or closed while the request is in flight.
    const sendPlanId = planId;
    setSending(true);
    setError('');
    // Optimistic echo so the client sees their message immediately.
    const optimistic = {
      id: `tmp-${Date.now()}`,
      senderRole: 'CLIENT',
      message,
      createdAt: new Date().toISOString(),
    };
    setInquiry((prev) => ({
      id: prev?.id || null,
      plan: prev?.plan || { id: sendPlanId, title: planTitle },
      messages: [...(prev?.messages || []), optimistic],
    }));
    setInquiryPlanId(sendPlanId);
    setText('');
    try {
      const res = await api.post('/client/plan-inquiries', { planId: sendPlanId, message });
      if (activePlanRef.current === sendPlanId) {
        setInquiry(res.data?.inquiry || null);
        setInquiryPlanId(sendPlanId);
      }
    } catch (err) {
      // Never roll back into another plan's sheet or overwrite its draft.
      if (activePlanRef.current !== sendPlanId) return;
      setError(err.response?.data?.error || 'Failed to send message. Please try again.');
      // Roll back the optimistic message on failure.
      setInquiry((prev) => prev ? {
        ...prev,
        messages: (prev.messages || []).filter((m) => m.id !== optimistic.id),
      } : prev);
      setText(message);
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const formatTime = (iso) => {
    try {
      return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  };

  // Share one style across the maximize/minimize/close header controls.
  const headerIconBtn = {
    background: 'rgba(255,255,255,0.2)', border: 'none', color: '#fff',
    width: '34px', height: '34px', borderRadius: '50%', cursor: 'pointer',
    lineHeight: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
    flexShrink: 0,
  };

  const lastMessage = messages.length
    ? String(messages[messages.length - 1].message || '').trim()
    : '';
  const minibarPreview = lastMessage
    ? (lastMessage.length > 60 ? `${lastMessage.slice(0, 60)}…` : lastMessage)
    : 'Tap to reopen your conversation';

  // A visual viewport noticeably shorter than the window means the soft keyboard
  // is open. The sheet then fills the remaining height so its composer sits
  // directly above the keyboard; the messages area is the only part that
  // shrinks and scrolls.
  const keyboardOpen = Boolean(visualViewport) && typeof window !== 'undefined'
    && window.innerHeight - visualViewport.height > 120;
  const overlayViewport = visualViewport
    ? {
        top: `${Math.max(0, visualViewport.offsetTop)}px`,
        left: 0, right: 0,
        height: `${Math.max(0, visualViewport.height)}px`,
        bottom: 'auto',
      }
    : { inset: 0 };

  return (
    <>
      {/* Minimized floating bar. The offset is supplied by the host page so it
          always clears the fixed bottom layers (mobile nav, and on Plan View the
          sticky Chat Now / Book Now bar) instead of covering them. */}
      {minimized && (
        <button
          type="button"
          onClick={handleRestore}
          aria-label={`Restore Plan Support chat about ${planTitle}`}
          title="Restore chat"
          style={{
            position: 'fixed', left: '50%', transform: 'translateX(-50%)',
            bottom: minimizedBottomOffset,
            zIndex: 1500, width: 'min(92vw, 420px)',
            display: 'flex', alignItems: 'center', gap: '10px',
            padding: '10px 14px', textAlign: 'left', cursor: 'pointer',
            backgroundColor: '#fff', border: '1px solid rgba(102,126,234,0.35)',
            borderRadius: '16px', boxShadow: '0 12px 32px rgba(15,23,42,0.22)',
          }}
        >
          <span style={{
            width: '34px', height: '34px', borderRadius: '50%', flexShrink: 0,
            background: 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="#fff" aria-hidden="true">
              <path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z" />
            </svg>
          </span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: 'block', fontSize: '10px', fontWeight: '800', letterSpacing: '0.06em', textTransform: 'uppercase', color: '#667eea' }}>
              Plan Support
            </span>
            <span style={{ display: 'block', fontSize: '13px', color: '#1a1a2e', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {minibarPreview}
            </span>
          </span>
          <span style={{ fontSize: '11px', fontWeight: '700', color: '#667eea', flexShrink: 0 }}>Restore</span>
        </button>
      )}

      {/* The sheet stays mounted while minimized (display: none) so the draft,
          scroll offset, polling and conversation are all preserved. */}
      <div
        onClick={handleClose}
        style={{
          position: 'fixed', ...overlayViewport,
          backgroundColor: 'rgba(0,0,0,0.5)',
          zIndex: 2000, display: minimized ? 'none' : 'flex',
          alignItems: 'flex-end', justifyContent: 'center',
        }}
      >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: '100%', maxWidth: '520px',
          // 100% of the visual-viewport overlay: full height when maximized or
          // while the keyboard is open, otherwise the usual 80vh sheet.
          height: (maximized || keyboardOpen) ? '100%' : '80%',
          maxHeight: (maximized || keyboardOpen) ? '100%' : '720px',
          backgroundColor: '#fff', borderRadius: maximized ? 0 : '20px 20px 0 0',
          display: 'flex', flexDirection: 'column', overflow: 'hidden',
          boxShadow: '0 -8px 40px rgba(0,0,0,0.25)',
        }}
      >
        {/* Header */}
        <div style={{
          padding: '16px 18px', paddingTop: maximized ? 'calc(16px + env(safe-area-inset-top))' : '16px',
          borderBottom: '1px solid #eef0f2',
          display: 'flex', alignItems: 'center', gap: '12px', flexShrink: 0,
          background: 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)', color: '#fff',
        }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: '16px', fontWeight: '700' }}>Plan Support</div>
            <div style={{
              fontSize: '13px', opacity: 0.9, whiteSpace: 'nowrap',
              overflow: 'hidden', textOverflow: 'ellipsis',
            }}>
              {planTitle}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
            {/* Maximize / Restore — expands the same sheet to the full viewport. */}
            <button
              type="button"
              onClick={() => setMaximized((prev) => !prev)}
              aria-label={maximized ? 'Restore chat size' : 'Maximize chat'}
              title={maximized ? 'Restore' : 'Maximize'}
              style={headerIconBtn}
            >
              {maximized ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M8 3v3a2 2 0 01-2 2H3m18 0h-3a2 2 0 01-2-2V3M3 16h3a2 2 0 012 2v3m8 0v-3a2 2 0 012-2h3" />
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M8 3H5a2 2 0 00-2 2v3m18 0V5a2 2 0 00-2-2h-3M3 16v3a2 2 0 002 2h3m8 0h3a2 2 0 002-2v-3" />
                </svg>
              )}
            </button>
            {/* Minimize — collapses to the floating bar; chat stays mounted. */}
            <button
              type="button"
              onClick={handleMinimize}
              aria-label="Minimize chat"
              title="Minimize"
              style={headerIconBtn}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
                <path d="M5 12h14" />
              </svg>
            </button>
            {/* Close ends the session via onClose; this plan's draft and scroll
                stay in its session for a later reopen. */}
            <button
              type="button"
              onClick={handleClose}
              aria-label="Close chat"
              title="Close"
              style={headerIconBtn}
            >
              ×
            </button>
          </div>
        </div>

        {/* Messages */}
        <div
          ref={scrollRef}
          style={{
            flex: 1, minHeight: 0, overflowY: 'auto', padding: '16px',
            backgroundColor: '#f7f8fa', overscrollBehavior: 'contain',
            WebkitOverflowScrolling: 'touch',
          }}
        >
          {loading ? (
            <div style={{ textAlign: 'center', color: '#6c757d', fontSize: '14px', marginTop: '24px' }}>Loading conversation…</div>
          ) : messages.length === 0 ? (
            <div style={{ textAlign: 'center', color: '#6c757d', fontSize: '14px', marginTop: '24px', lineHeight: 1.6 }}>
              <div style={{ fontSize: '32px', marginBottom: '8px' }}>💬</div>
              Ask us anything about <strong>{planTitle}</strong>.
              <br />Our team will reply right here.
            </div>
          ) : (
            messages.map((m) => {
              const isClient = m.senderRole === 'CLIENT';
              return (
                <div key={m.id} style={{
                  display: 'flex', justifyContent: isClient ? 'flex-end' : 'flex-start', marginBottom: '10px',
                }}>
                  <div style={{
                    maxWidth: '78%', padding: '10px 14px', borderRadius: '16px',
                    backgroundColor: isClient ? '#667eea' : '#fff',
                    color: isClient ? '#fff' : '#212529',
                    border: isClient ? 'none' : '1px solid #e9ecef',
                    boxShadow: isClient ? 'none' : '0 1px 2px rgba(0,0,0,0.04)',
                  }}>
                    <div style={{ fontSize: '14px', lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                      {m.message}
                    </div>
                    {(m.attachments || []).map((url, i) => (
                      <img key={i} src={url} alt="attachment" style={{
                        maxWidth: '100%', borderRadius: '10px', marginTop: '6px', display: 'block',
                      }} />
                    ))}
                    <div style={{
                      fontSize: '10px', marginTop: '4px', textAlign: 'right',
                      opacity: 0.7, color: isClient ? '#fff' : '#6c757d',
                    }}>
                      {formatTime(m.createdAt)}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Error */}
        {error && (
          <div style={{ padding: '8px 16px', backgroundColor: '#fdecea', color: '#b71c1c', fontSize: '13px' }}>
            {error}
          </div>
        )}

        {/* Composer */}
        <div style={{
          padding: '12px 14px',
          paddingBottom: maximized ? 'calc(12px + env(safe-area-inset-bottom))' : '12px',
          borderTop: '1px solid #eef0f2', display: 'flex', flexShrink: 0,
          alignItems: 'flex-end', gap: '10px', backgroundColor: '#fff',
        }}>
          <textarea
            ref={inputRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Type your question…"
            rows={1}
            maxLength={2000}
            style={{
              flex: 1, resize: 'none', maxHeight: '100px', padding: '10px 14px',
              borderRadius: '20px', border: '1px solid #dfe2e6', fontSize: '14px',
              outline: 'none', lineHeight: 1.4, fontFamily: 'inherit',
            }}
          />
          <button
            onClick={handleSend}
            disabled={sending || !text.trim()}
            aria-label="Send message"
            style={{
              width: '42px', height: '42px', borderRadius: '50%', border: 'none',
              backgroundColor: (sending || !text.trim()) ? '#c7cbd1' : '#667eea',
              color: '#fff', cursor: (sending || !text.trim()) ? 'not-allowed' : 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
            }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" />
            </svg>
          </button>
        </div>
      </div>
    </div>
    </>
  );
};

export default PlanChatModal;
