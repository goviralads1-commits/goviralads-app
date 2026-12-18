import React, { useState, useEffect, useRef, useCallback } from 'react';
import Header from '../components/Header';
import api from '../services/api';
import SupportShell from './SupportShell';
import { useAutoGrowTextarea } from './chat/composerGrow';
import useChatFullView from './chat/useChatFullView';
import FullViewToggle from './chat/FullViewToggle';

/**
 * PlanSupport — Admin view of authenticated Plan Support Chat conversations.
 *
 * Backed by the dedicated PlanInquiry collection — NOT Tickets and NOT the
 * task-embedded Task Support chat. This is a SEPARATE feed from Task Support and
 * the two never mix. Reads use /admin/plan-inquiries; replies and status changes
 * use the plan-inquiry endpoints /admin/plan-inquiries/:id/reply and
 * /admin/plan-inquiries/:id/status (no Ticket endpoints are involved).
 */

const STATUS_STYLES = {
  OPEN: { bg: '#dbeafe', color: '#1e40af', label: 'Open' },
  IN_PROGRESS: { bg: '#fef3c7', color: '#92400e', label: 'In Progress' },
  AWAITING_CLIENT: { bg: '#ede9fe', color: '#5b21b6', label: 'Awaiting Client' },
  RESOLVED: { bg: '#dcfce7', color: '#166534', label: 'Resolved' },
  CLOSED: { bg: '#e2e8f0', color: '#475569', label: 'Closed' },
};
const STATUS_ORDER = ['OPEN', 'IN_PROGRESS', 'AWAITING_CLIENT', 'RESOLVED', 'CLOSED'];

// Client marketplace base URL — derive from the admin host when possible so the
// "View Plan" link works across environments, else fall back to production.
const clientBaseUrl = () => {
  try {
    const host = window.location.hostname;
    if (host.startsWith('admin.')) return `${window.location.protocol}//${host.slice(6)}`;
    if (host === 'localhost' || host === '127.0.0.1') return 'http://localhost:5173';
  } catch { /* ignore */ }
  return 'https://goviralads.com';
};

const formatWhen = (iso) => {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    const now = new Date();
    const diffMs = now - d;
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days < 7) return `${days}d ago`;
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
};

const StatusPill = ({ status }) => {
  const s = STATUS_STYLES[status] || STATUS_STYLES.OPEN;
  return (
    <span style={{
      padding: '3px 9px', borderRadius: '999px', fontSize: '11px', fontWeight: '700',
      backgroundColor: s.bg, color: s.color, whiteSpace: 'nowrap',
    }}>
      {s.label}
    </span>
  );
};

const PlanSupport = ({ onSwitchTab, initialInquiryId, onConsumeInitialInquiry }) => {
  const [inquiries, setInquiries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);      // detail object
  const [detailLoading, setDetailLoading] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const scrollRef = useRef(null);
  const composerRef = useRef(null);
  const chatRootRef = useRef(null);
  const { fullView, setFullView, toggleFullView, className: fullViewClass } = useChatFullView(chatRootRef);
  // The composer grows with every typed line and collapses back to one row when
  // the reply is sent (replyText returns to ''), so nothing typed is ever hidden.
  useAutoGrowTextarea(composerRef, replyText);
  // One-shot guard so a deep-linked conversation is auto-opened only once per
  // mount (never re-triggered by list polling or a prop echo).
  const openedInitialRef = useRef(false);

  const unreadCount = inquiries.filter((i) => i.unread).length;

  const fetchList = useCallback(async () => {
    try {
      const res = await api.get('/admin/plan-inquiries');
      setInquiries(res.data?.inquiries || []);
      setError('');
    } catch (err) {
      setError('Failed to load plan conversations.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { fetchList(); }, [fetchList]);

  // Light polling of the list while no conversation is open.
  useEffect(() => {
    if (selected) return undefined;
    const t = setInterval(fetchList, 15000);
    return () => clearInterval(t);
  }, [selected, fetchList]);

  const openConversation = async (id) => {
    setDetailLoading(true);
    setSelected({ id, messages: [] });
    try {
      const res = await api.get(`/admin/plan-inquiries/${id}`);
      setSelected(res.data?.inquiry || null);
      // Opening marks it read locally (last reply was the client's).
      setInquiries((prev) => prev.map((i) => (i.id === id ? { ...i, unread: false } : i)));
    } catch (err) {
      setError('Failed to open the conversation.');
      setSelected(null);
    } finally {
      setDetailLoading(false);
    }
  };

  // Deep link: when opened from a plan-inquiry notification, select that exact
  // conversation automatically (one-shot), then release the pending id so a
  // later tab switch does not reopen it. Invalid/missing ids simply fall back to
  // the normal list (openConversation handles the not-found case).
  useEffect(() => {
    if (initialInquiryId && !openedInitialRef.current) {
      openedInitialRef.current = true;
      openConversation(initialInquiryId);
      if (onConsumeInitialInquiry) onConsumeInitialInquiry();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialInquiryId]);

  // Poll the open conversation for new client messages.
  useEffect(() => {
    if (!selected?.id) return undefined;
    const t = setInterval(async () => {
      try {
        const res = await api.get(`/admin/plan-inquiries/${selected.id}`);
        if (res.data?.inquiry) setSelected(res.data.inquiry);
      } catch { /* ignore transient poll errors */ }
    }, 8000);
    return () => clearInterval(t);
  }, [selected?.id]);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [selected?.messages?.length, detailLoading]);

  const handleReply = async () => {
    const message = replyText.trim();
    if (!message || sending || !selected?.id) return;
    setSending(true);
    try {
      const res = await api.post(`/admin/plan-inquiries/${selected.id}/reply`, { message });
      setReplyText('');
      if (res.data?.inquiry) setSelected(res.data.inquiry);
      fetchList();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to send reply.');
    } finally {
      setSending(false);
    }
  };

  const handleStatus = async (status) => {
    if (!selected?.id) return;
    try {
      const res = await api.patch(`/admin/plan-inquiries/${selected.id}/status`, { status });
      if (res.data?.inquiry) setSelected(res.data.inquiry);
      fetchList();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to update status.');
    }
  };

  const backToList = () => { setSelected(null); setReplyText(''); setError(''); setFullView(false); fetchList(); };

  // ==================== DETAIL VIEW ====================
  if (selected) {
    const messages = selected.messages || [];
    const planLink = selected.plan?.id ? `${clientBaseUrl()}/plans/${selected.plan.id}` : null;
    return (
      <div
        ref={chatRootRef}
        className={`gva-chat-root gva-chat-root--nav${fullViewClass}`}
        style={{ backgroundColor: '#f8fafc', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
      >
        <Header title="Plan Support" />
        {/* Conversation header */}
        <div style={{ backgroundColor: '#fff', borderBottom: '1px solid #e2e8f0', padding: '12px 16px' }}>
          <div className="gva-chat-col" style={{ '--gva-chat-col': '820px' }}>
            <button onClick={backToList} style={{
              background: 'none', border: 'none', color: '#3b82f6', cursor: 'pointer',
              fontSize: '13px', fontWeight: '600', padding: 0, marginBottom: '10px',
              display: 'flex', alignItems: 'center', gap: '4px',
            }}>
              ← Plan Support
            </button>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: '180px' }}>
                <div style={{ fontSize: '15px', fontWeight: '700', color: '#0f172a' }}>
                  {selected.client?.name || 'Client'}
                </div>
                <div style={{ fontSize: '13px', color: '#64748b', marginTop: '2px' }}>
                  {selected.plan?.title || selected.subject}
                </div>
              </div>
              <StatusPill status={selected.status} />
              {planLink && (
                <a href={planLink} target="_blank" rel="noopener noreferrer" style={{
                  fontSize: '12px', fontWeight: '600', color: '#3b82f6', textDecoration: 'none',
                  border: '1px solid #bfdbfe', padding: '6px 10px', borderRadius: '8px',
                }}>
                  View Plan ↗
                </a>
              )}
              {selected.convertedOrderId && (
                <span title="This conversation converted into a purchase" style={{
                  fontSize: '11px', fontWeight: '700', color: '#166534',
                  border: '1px solid #bbf7d0', backgroundColor: '#dcfce7',
                  padding: '6px 10px', borderRadius: '8px', whiteSpace: 'nowrap',
                }}>
                  ✓ Converted to Order
                </span>
              )}
              <FullViewToggle fullView={fullView} onToggle={toggleFullView} />
            </div>
            {/* Status control */}
            <div style={{ display: 'flex', gap: '6px', marginTop: '12px', flexWrap: 'wrap' }}>
              {STATUS_ORDER.map((st) => (
                <button key={st} onClick={() => handleStatus(st)} disabled={selected.status === st} style={{
                  padding: '5px 10px', borderRadius: '8px', fontSize: '11px', fontWeight: '600',
                  cursor: selected.status === st ? 'default' : 'pointer',
                  border: selected.status === st ? '1px solid #3b82f6' : '1px solid #e2e8f0',
                  backgroundColor: selected.status === st ? '#eff6ff' : '#fff',
                  color: selected.status === st ? '#1e40af' : '#64748b',
                }}>
                  {STATUS_STYLES[st].label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {error && (
          <div className="gva-chat-col" style={{ '--gva-chat-col': '820px', marginTop: '8px', padding: '0 16px' }}>
            <div style={{ backgroundColor: '#fdecea', color: '#b71c1c', fontSize: '12px', padding: '8px 12px', borderRadius: '8px' }}>{error}</div>
          </div>
        )}

        {/* Messages */}
        <div ref={scrollRef} style={{ flex: 1, overflowY: 'auto', padding: '16px' }}>
          <div className="gva-chat-col" style={{ '--gva-chat-col': '820px' }}>
            {detailLoading ? (
              <div style={{ textAlign: 'center', color: '#64748b', fontSize: '13px', padding: '40px 0' }}>Loading conversation…</div>
            ) : messages.length === 0 ? (
              <div style={{ textAlign: 'center', color: '#94a3b8', fontSize: '13px', padding: '40px 0' }}>No messages yet.</div>
            ) : (
              messages.map((m) => {
                const isAdmin = m.senderRole === 'ADMIN';
                return (
                  <div key={m.id} style={{ display: 'flex', justifyContent: isAdmin ? 'flex-end' : 'flex-start', marginBottom: '10px' }}>
                    <div style={{
                      maxWidth: '78%', padding: '10px 14px', borderRadius: '14px',
                      backgroundColor: isAdmin ? '#3b82f6' : '#fff',
                      color: isAdmin ? '#fff' : '#0f172a',
                      border: isAdmin ? 'none' : '1px solid #e2e8f0',
                    }}>
                      <div style={{ fontSize: '11px', fontWeight: '700', marginBottom: '3px', opacity: 0.75 }}>
                        {isAdmin ? 'Admin' : (selected.client?.name || 'Client')}
                      </div>
                      <div style={{ fontSize: '14px', lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{m.message}</div>
                      {(m.attachments || []).map((url, i) => (
                        <img key={i} src={url} alt="attachment" style={{ maxWidth: '100%', borderRadius: '10px', marginTop: '6px', display: 'block' }} />
                      ))}
                      <div style={{ fontSize: '10px', marginTop: '4px', textAlign: 'right', opacity: 0.7 }}>
                        {new Date(m.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Composer */}
        <div className="gva-composer-bar" style={{ backgroundColor: '#fff', borderTop: '1px solid #e2e8f0', padding: '12px 16px' }}>
          <div className="gva-chat-col" style={{ '--gva-chat-col': '820px', display: 'flex', gap: '10px', alignItems: 'flex-end' }}>
            <textarea
              ref={composerRef}
              className="gva-composer-grow"
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleReply(); } }}
              placeholder="Reply to the client…"
              rows={1}
              title="Enter sends the reply · Shift+Enter starts a new line"
              style={{
                flex: 1, resize: 'none', minHeight: '44px', maxHeight: '140px', padding: '10px 14px',
                borderRadius: '12px', border: '1px solid #dfe2e6', fontSize: '14px',
                outline: 'none', lineHeight: 1.4, fontFamily: 'inherit', boxSizing: 'border-box',
              }}
            />
            <button onClick={handleReply} disabled={sending || !replyText.trim()} style={{
              padding: '10px 18px', borderRadius: '12px', border: 'none',
              backgroundColor: (sending || !replyText.trim()) ? '#c7cbd1' : '#3b82f6',
              color: '#fff', fontSize: '14px', fontWeight: '600',
              cursor: (sending || !replyText.trim()) ? 'not-allowed' : 'pointer',
            }}>
              {sending ? 'Sending…' : 'Send'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ==================== LIST VIEW ====================
  return (
    <SupportShell tab="plan" onTabChange={onSwitchTab} unreadPlan={unreadCount}>
      <div style={{ maxWidth: '900px' }}>
        {error && (
          <div style={{ backgroundColor: '#fdecea', color: '#b71c1c', fontSize: '13px', padding: '9px 12px', borderRadius: '10px', marginBottom: '10px' }}>{error}</div>
        )}

        {loading ? (
          <div style={{ textAlign: 'center', padding: '44px 20px' }}>
            <div style={{ width: '34px', height: '34px', borderRadius: '50%', border: '3px solid #e2e8f0', borderTopColor: '#3b82f6', animation: 'spin 1s linear infinite', margin: '0 auto 12px' }} />
            <p style={{ fontSize: '13px', color: '#64748b', margin: 0 }}>Loading...</p>
            <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
          </div>
        ) : inquiries.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '44px 20px', backgroundColor: '#fff', borderRadius: '14px', border: '1px solid #e2e8f0' }}>
            <div style={{ fontSize: '36px', marginBottom: '10px' }}>💬</div>
            <h3 style={{ fontSize: '15px', fontWeight: '600', color: '#0f172a', margin: '0 0 4px 0' }}>No plan inquiries yet</h3>
            <p style={{ fontSize: '12.5px', color: '#64748b', margin: 0 }}>Pre-purchase plan conversations will appear here</p>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '7px' }}>
            {inquiries.map((inq) => (
              <div key={inq.id} onClick={() => openConversation(inq.id)} style={{
                backgroundColor: '#fff', borderRadius: '12px', padding: '11px 13px',
                border: inq.unread ? '1px solid #93c5fd' : '1px solid #e2e8f0',
                cursor: 'pointer', boxShadow: inq.unread ? '0 0 0 1px #dbeafe' : 'none',
              }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
                  <div style={{
                    width: '36px', height: '36px', borderRadius: '10px', flexShrink: 0,
                    background: 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                  }}>
                    <span style={{ color: '#fff', fontSize: '14px', fontWeight: '700' }}>
                      {(inq.client?.name || 'C').charAt(0).toUpperCase()}
                    </span>
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                      <h3 style={{ fontSize: '13.5px', fontWeight: '600', color: '#0f172a', margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {inq.client?.name || 'Client'}
                        {inq.unread && <span style={{ marginLeft: '6px', width: '7px', height: '7px', borderRadius: '50%', backgroundColor: '#ef4444', display: 'inline-block' }} />}
                      </h3>
                      <span style={{ fontSize: '11px', color: '#94a3b8', flexShrink: 0 }}>{formatWhen(inq.lastActivity)}</span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: '3px 0' }}>
                      <span style={{ fontSize: '12px', fontWeight: '600', color: '#667eea', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {inq.plan?.title || 'Plan'}
                      </span>
                      <StatusPill status={inq.status} />
                    </div>
                    <p style={{ fontSize: '12px', color: '#64748b', margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {inq.latestMessage ? `${inq.latestMessage.senderRole === 'ADMIN' ? 'You: ' : ''}${inq.latestMessage.message}` : 'No messages yet'}
                    </p>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </SupportShell>
  );
};

export default PlanSupport;
