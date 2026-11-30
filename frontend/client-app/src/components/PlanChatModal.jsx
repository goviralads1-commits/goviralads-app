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
const PlanChatModal = ({ plan, open, onClose }) => {
  const planId = plan?._id || plan?.id;
  const planTitle = plan?.title || 'this plan';

  const [inquiry, setInquiry] = useState(null);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const scrollRef = useRef(null);
  const inputRef = useRef(null);
  // Mirror of `inquiry` for the poll callback. Reading it through a ref keeps
  // `loadConversation` stable so the 8s interval is not torn down and recreated
  // on every message update (which reset the timer and caused needless churn).
  const inquiryRef = useRef(null);
  useEffect(() => { inquiryRef.current = inquiry; }, [inquiry]);

  const loadConversation = useCallback(async () => {
    if (!planId) return;
    try {
      const res = await api.get(`/client/plan-inquiries/${planId}`);
      setInquiry(res.data?.inquiry || null);
    } catch (err) {
      // A failed poll should not disrupt an ongoing conversation.
      if (!inquiryRef.current) setError('Could not load the conversation. Please try again.');
    }
  }, [planId]);

  // Initial load when the modal opens.
  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setError('');
    api.get(`/client/plan-inquiries/${planId}`)
      .then((res) => setInquiry(res.data?.inquiry || null))
      .catch(() => setError('Could not load the conversation. Please try again.'))
      .finally(() => setLoading(false));
  }, [open, planId]);

  // Poll for admin replies while open (light 8s interval).
  useEffect(() => {
    if (!open) return undefined;
    const timer = setInterval(() => { loadConversation(); }, 8000);
    return () => clearInterval(timer);
  }, [open, loadConversation]);

  // Keep the newest message in view.
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [inquiry, loading]);

  useEffect(() => {
    if (open && inputRef.current) {
      const t = setTimeout(() => inputRef.current?.focus(), 150);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [open]);

  if (!open) return null;

  const messages = inquiry?.messages || [];

  const handleSend = async () => {
    const message = text.trim();
    if (!message || sending) return;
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
      plan: prev?.plan || { id: planId, title: planTitle },
      messages: [...(prev?.messages || []), optimistic],
    }));
    setText('');
    try {
      const res = await api.post('/client/plan-inquiries', { planId, message });
      setInquiry(res.data?.inquiry || null);
    } catch (err) {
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

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.5)',
        zIndex: 2000, display: 'flex', alignItems: 'flex-end', justifyContent: 'center',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: '100%', maxWidth: '520px', height: '80vh', maxHeight: '720px',
          backgroundColor: '#fff', borderRadius: '20px 20px 0 0',
          display: 'flex', flexDirection: 'column', overflow: 'hidden',
          boxShadow: '0 -8px 40px rgba(0,0,0,0.25)',
        }}
      >
        {/* Header */}
        <div style={{
          padding: '16px 18px', borderBottom: '1px solid #eef0f2',
          display: 'flex', alignItems: 'center', gap: '12px',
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
          <button
            onClick={onClose}
            aria-label="Close chat"
            style={{
              background: 'rgba(255,255,255,0.2)', border: 'none', color: '#fff',
              width: '34px', height: '34px', borderRadius: '50%', cursor: 'pointer',
              fontSize: '18px', lineHeight: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          >
            ×
          </button>
        </div>

        {/* Messages */}
        <div ref={scrollRef} style={{ flex: 1, overflowY: 'auto', padding: '16px', backgroundColor: '#f7f8fa' }}>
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
          padding: '12px 14px', borderTop: '1px solid #eef0f2', display: 'flex',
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
  );
};

export default PlanChatModal;
