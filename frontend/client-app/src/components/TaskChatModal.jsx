import React, { useState, useEffect, useRef, useCallback } from 'react';
import api from '../services/api';
import MediaBubble from './chat/MediaBubble';

/**
 * TaskChatModal — direct access to a task's existing discussion from the task
 * list. It reuses the task chat endpoints and permissions as-is (there is no
 * new backend surface):
 *   GET  /client/tasks/:taskId/messages   (latest page + incremental poll)
 *   POST /client/tasks/:taskId/message    (same server-side authorization,
 *                                          notifications and push behaviour)
 *
 * Sessions are keyed by taskId, so two tasks can never share messages, a draft
 * or a scroll offset, and a minimized chat always restores its own task.
 */
const TaskChatModal = ({
  task,
  open,
  onClose,
  // Bumped by the host on every Chat click. Re-requesting the task whose chat is
  // already minimized re-surfaces that conversation instead of leaving the
  // floating bar behind (and never mounts a second chat).
  openNonce = 0,
  // Clearance for the minimized bar; defaults to sitting above the mobile nav.
  minimizedBottomOffset = 'calc(76px + env(safe-area-inset-bottom))',
}) => {
  const taskId = task?.id || task?._id;
  const taskTitle = task?.title || 'this task';

  const [messages, setMessages] = useState([]);
  // Which task the loaded `messages` belong to. A conversation is only rendered
  // for its own task, so two task chats can never mix.
  const [messagesTaskId, setMessagesTaskId] = useState(null);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  // Minimize/maximize only change how the same mounted sheet is presented, so
  // conversation, draft and scroll state are kept.
  const [minimized, setMinimized] = useState(false);
  const [maximized, setMaximized] = useState(false);

  const scrollRef = useRef(null);
  const inputRef = useRef(null);
  // One session per task (draft, sheet size, scroll offset), keyed by taskId.
  const sessionsRef = useRef(new Map());
  // The task currently rendered in the sheet.
  const activeTaskRef = useRef(taskId || null);
  // Offset waiting to be re-applied once the owning task's messages render.
  const pendingScrollRef = useRef(null);
  // Last Chat click handled, so a task switch is not mistaken for a re-request.
  const lastNonceRef = useRef(0);
  // Mirror of the message list for the poll callback (keeps the interval stable).
  const messagesRef = useRef([]);
  const messagesTaskIdRef = useRef(null);
  // Only follow new messages when the reader is already at the bottom, so a
  // background poll never yanks a user who scrolled up.
  const nearBottomRef = useRef(true);

  const [currentUserId, setCurrentUserId] = useState(null);
  useEffect(() => {
    try {
      const stored = localStorage.getItem('user');
      if (stored) {
        const user = JSON.parse(stored);
        setCurrentUserId(user.id || user._id || null);
      }
    } catch {
      // Ignore an unreadable cache; labels fall back to the server values.
    }
  }, []);

  useEffect(() => { messagesRef.current = messages; }, [messages]);

  const applyMessages = useCallback((id, list) => {
    messagesTaskIdRef.current = id;
    setMessagesTaskId(id);
    setMessages(list);
  }, []);

  const rememberSession = useCallback((id, patch) => {
    if (!id) return;
    sessionsRef.current.set(id, { ...(sessionsRef.current.get(id) || {}), ...patch });
  }, []);

  // Switching tasks saves the outgoing session and restores the incoming one.
  // The selected task always gets a visible sheet, so a minimized Task A can
  // never swallow (or show its messages inside) a newly opened Task B.
  useEffect(() => {
    if (!taskId || activeTaskRef.current === taskId) return;

    const previousTaskId = activeTaskRef.current;
    if (previousTaskId) {
      const liveScroll = scrollRef.current?.scrollTop;
      rememberSession(previousTaskId, {
        text,
        maximized,
        scrollTop: (minimized || liveScroll == null)
          ? (sessionsRef.current.get(previousTaskId)?.scrollTop || 0)
          : liveScroll,
      });
    }
    activeTaskRef.current = taskId;
    // This switch has already surfaced the incoming task's sheet.
    lastNonceRef.current = openNonce;

    const saved = sessionsRef.current.get(taskId);
    // Drop the previous task's conversation until this task's own load lands.
    applyMessages(null, []);
    setError('');
    setText(saved?.text || '');
    setMaximized(Boolean(saved?.maximized));
    setMinimized(false);
    nearBottomRef.current = true;
    pendingScrollRef.current = saved ? { taskId, scrollTop: saved.scrollTop || 0 } : null;
    // text/maximized above intentionally describe the task being left behind.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);

  // Close is its own action: it ends the session but keeps this task's draft and
  // scroll in `sessionsRef`, so reopening the same task resumes where it left off.
  const handleClose = () => {
    rememberSession(taskId, {
      text,
      maximized,
      scrollTop: scrollRef.current?.scrollTop
        ?? sessionsRef.current.get(taskId)?.scrollTop
        ?? 0,
    });
    onClose();
  };

  // Closing resets only the presentation; the task's session stays in
  // `sessionsRef` so its draft survives until it is opened again.
  useEffect(() => {
    if (!open) {
      setMinimized(false);
      setMaximized(false);
      pendingScrollRef.current = null;
    }
  }, [open]);

  const handleMinimize = () => {
    rememberSession(taskId, {
      text,
      maximized,
      scrollTop: scrollRef.current?.scrollTop || 0,
    });
    setMinimized(true);
  };

  const handleRestore = () => {
    const saved = sessionsRef.current.get(taskId);
    pendingScrollRef.current = { taskId, scrollTop: saved?.scrollTop || 0 };
    nearBottomRef.current = false;
    setMinimized(false);
  };

  const loadLatest = useCallback(async () => {
    if (!taskId) return;
    const requestedTaskId = taskId;
    try {
      const res = await api.get(`/client/tasks/${requestedTaskId}/messages?page=0&limit=50`);
      // Ignore a response that lands after the user switched tasks.
      if (activeTaskRef.current !== requestedTaskId) return;
      applyMessages(requestedTaskId, res.data?.messages || []);
    } catch (err) {
      if (activeTaskRef.current !== requestedTaskId) return;
      // A failed poll should not disrupt an ongoing conversation.
      if (!messagesRef.current.length) {
        setError(err.response?.data?.error || 'Could not load the conversation. Please try again.');
      }
    }
  }, [taskId, applyMessages]);

  // Initial load when the modal opens (and whenever the task changes).
  useEffect(() => {
    if (!open || !taskId) return;
    const requestedTaskId = taskId;
    setLoading(true);
    setError('');
    api.get(`/client/tasks/${requestedTaskId}/messages?page=0&limit=50`)
      .then((res) => {
        if (activeTaskRef.current !== requestedTaskId) return;
        applyMessages(requestedTaskId, res.data?.messages || []);
      })
      .catch((err) => {
        if (activeTaskRef.current !== requestedTaskId) return;
        setError(err.response?.data?.error || 'Could not load the conversation. Please try again.');
        // Nothing to position against, so do not hold future auto-scroll back.
        pendingScrollRef.current = null;
      })
      .finally(() => {
        if (activeTaskRef.current === requestedTaskId) setLoading(false);
      });
  }, [open, taskId, applyMessages]);

  // Poll for team replies while open (light 8s interval, incremental by date).
  useEffect(() => {
    if (!open) return undefined;
    const timer = setInterval(async () => {
      if (!taskId || activeTaskRef.current !== taskId) return;
      if (messagesTaskIdRef.current !== taskId) return;
      const requestedTaskId = taskId;
      const list = messagesRef.current;
      const since = list.length ? list[list.length - 1]?.createdAt : null;
      try {
        const res = await api.get(
          since
            ? `/client/tasks/${requestedTaskId}/messages?since=${encodeURIComponent(since)}`
            : `/client/tasks/${requestedTaskId}/messages?page=0&limit=50`
        );
        if (activeTaskRef.current !== requestedTaskId) return;
        if (messagesTaskIdRef.current !== requestedTaskId) return;
        const incoming = res.data?.messages || [];
        if (!incoming.length) return;
        if (!since) {
          applyMessages(requestedTaskId, incoming);
          return;
        }
        setMessages((prev) => {
          if (messagesTaskIdRef.current !== requestedTaskId) return prev;
          const seen = new Set(prev.map((m) => m._id));
          const merged = [...prev];
          incoming.forEach((m) => { if (!seen.has(m._id)) merged.push(m); });
          return merged;
        });
      } catch {
        // Polling failures are silent: the existing conversation stays usable.
      }
    }, 8000);
    return () => clearInterval(timer);
  }, [open, taskId, applyMessages]);

  // Follow new messages only when the reader is already at the bottom, unless a
  // saved offset is about to be restored for this task.
  useEffect(() => {
    if (pendingScrollRef.current) return;
    if (messagesTaskId !== taskId) return;
    if (!nearBottomRef.current) return;
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, loading, messagesTaskId, taskId]);

  // Restore the saved offset once this task's own messages are in the sheet.
  // While minimized the sheet is display:none, so the offset waits for restore.
  useEffect(() => {
    const pending = pendingScrollRef.current;
    if (!pending || pending.taskId !== taskId) return;
    if (minimized || loading || messagesTaskId !== taskId) return;
    pendingScrollRef.current = null;
    if (scrollRef.current) scrollRef.current.scrollTop = pending.scrollTop;
  }, [taskId, minimized, loading, messagesTaskId, messages]);

  useEffect(() => {
    if (open && inputRef.current) {
      const t = setTimeout(() => inputRef.current?.focus(), 150);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [open]);

  // Clicking Chat again for the task already on screen restores its minimized
  // conversation. A click for a different task is handled by the switch effect
  // above (which consumes the nonce), so the paths never overlap.
  useEffect(() => {
    if (!openNonce || openNonce === lastNonceRef.current) return;
    lastNonceRef.current = openNonce;
    if (!open || !taskId || taskId !== activeTaskRef.current || !minimized) return;
    handleRestore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openNonce]);

  // Mobile keyboard handling: pin the sheet to the visual viewport so an open
  // soft keyboard shrinks the panel instead of pushing the header off screen.
  // Only the messages area consumes the shrink; header and composer stay put.
  const [visualViewport, setVisualViewport] = useState(null);
  useEffect(() => {
    if (!open || typeof window === 'undefined' || !window.visualViewport) {
      setVisualViewport(null);
      return undefined;
    }
    const vv = window.visualViewport;
    let frame = null;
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

  if (!open) return null;

  // Only ever render the conversation that belongs to the task on screen.
  const visibleMessages = messagesTaskId === taskId ? messages : [];

  const handleSend = async () => {
    const message = text.trim();
    if (!message || sending || !taskId) return;
    // Pin the send to the task it was typed for, even if the sheet is switched
    // or closed while the request is in flight.
    const sendTaskId = taskId;
    setSending(true);
    setError('');
    nearBottomRef.current = true;
    // Optimistic echo so the client sees their message immediately.
    const optimistic = {
      _id: `tmp-${Date.now()}`,
      sender: 'CLIENT',
      senderId: currentUserId || undefined,
      senderLabel: 'CLIENT',
      text: message,
      attachments: [],
      createdAt: new Date().toISOString(),
    };
    messagesTaskIdRef.current = sendTaskId;
    setMessagesTaskId(sendTaskId);
    setMessages((prev) => (
      messagesTaskId === sendTaskId ? [...prev, optimistic] : [optimistic]
    ));
    setText('');
    try {
      await api.post(`/client/tasks/${sendTaskId}/message`, { text: message });
      if (activeTaskRef.current === sendTaskId) await loadLatest();
    } catch (err) {
      // Never roll back into another task's sheet or overwrite its draft.
      if (activeTaskRef.current !== sendTaskId) return;
      setError(err.response?.data?.error || 'Failed to send message. Please try again.');
      setMessages((prev) => prev.filter((m) => m._id !== optimistic._id));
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

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const formatTime = (iso) => {
    try {
      return new Date(iso).toLocaleString('en-IN', {
        day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
      });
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

  const lastMessage = visibleMessages.length
    ? String(visibleMessages[visibleMessages.length - 1].text || '').trim()
    : '';
  const minibarPreview = lastMessage
    ? (lastMessage.length > 60 ? `${lastMessage.slice(0, 60)}…` : lastMessage)
    : 'Tap to reopen this conversation';

  // A visual viewport noticeably shorter than the window means the soft keyboard
  // is open. The sheet fills the remaining height so the composer sits directly
  // above the keyboard and the header stays pinned at the top.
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

  const renderMessage = (msg) => {
    const isAdmin = msg.sender === 'ADMIN';
    const isMine = Boolean(
      currentUserId && msg.senderId && String(msg.senderId) === String(currentUserId)
    );
    let senderLabel = 'Client';
    if (isAdmin) senderLabel = 'Admin';
    else if (isMine) senderLabel = 'You';
    else if (msg.senderLabel === 'ASSIGNED_USER') senderLabel = 'Team';

    return (
      <div
        key={msg._id}
        style={{
          display: 'flex', flexDirection: 'column',
          alignItems: isAdmin ? 'flex-end' : 'flex-start',
          marginBottom: '10px',
        }}
      >
        <span style={{
          fontSize: '11px', fontWeight: '600',
          color: isAdmin ? '#6366f1' : '#64748b',
          marginBottom: '4px',
          paddingLeft: isAdmin ? '0' : '4px',
          paddingRight: isAdmin ? '4px' : '0',
        }}>
          {senderLabel}
        </span>
        <div style={{
          maxWidth: '82%', padding: '10px 14px', borderRadius: '16px',
          backgroundColor: isAdmin ? '#6366f1' : '#f1f5f9',
          color: isAdmin ? '#fff' : '#0f172a',
        }}>
          {msg.attachments && msg.attachments.length > 0 && (
            <div style={{
              display: 'flex', flexWrap: 'wrap', gap: '8px',
              marginBottom: msg.text && msg.text !== '[Image]' ? '8px' : 0,
            }}>
              {msg.attachments.map((att, attIdx) => {
                // Server media objects render via the shared MediaBubble; legacy
                // string attachments keep the existing image path.
                if (att && typeof att === 'object' && att.kind) {
                  return <MediaBubble key={attIdx} att={att} taskId={taskId} />;
                }
                const imgUrl = typeof att === 'string' ? att : att?.url;
                if (!imgUrl) return null;
                return (
                  <a key={attIdx} href={imgUrl} target="_blank" rel="noopener noreferrer">
                    <img
                      src={imgUrl}
                      alt="Attachment"
                      style={{
                        maxWidth: '200px', maxHeight: '150px', borderRadius: '8px',
                        cursor: 'pointer', objectFit: 'cover', display: 'block',
                      }}
                    />
                  </a>
                );
              })}
            </div>
          )}
          {msg.text && msg.text !== '[Image]' && (
            <p style={{
              fontSize: '14px', margin: 0, lineHeight: 1.5,
              whiteSpace: 'pre-wrap', wordBreak: 'break-word',
            }}>
              {msg.text}
            </p>
          )}
          <p style={{
            fontSize: '10px', margin: '6px 0 0',
            color: isAdmin ? 'rgba(255,255,255,0.7)' : '#94a3b8',
            textAlign: 'right',
          }}>
            {formatTime(msg.createdAt)}
          </p>
        </div>
      </div>
    );
  };

  return (
    <>
      {/* Minimized floating bar. The offset is supplied by the host page so it
          clears the fixed bottom layers instead of covering them. */}
      {minimized && (
        <button
          type="button"
          onClick={handleRestore}
          aria-label={`Restore chat about ${taskTitle}`}
          title="Restore chat"
          style={{
            position: 'fixed', left: '50%', transform: 'translateX(-50%)',
            bottom: minimizedBottomOffset,
            zIndex: 1500, width: 'min(92vw, 420px)',
            display: 'flex', alignItems: 'center', gap: '10px',
            padding: '10px 14px', textAlign: 'left', cursor: 'pointer',
            backgroundColor: '#fff', border: '1px solid rgba(99,102,241,0.35)',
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
            <span style={{
              display: 'block', fontSize: '10px', fontWeight: '800',
              letterSpacing: '0.06em', textTransform: 'uppercase', color: '#6366f1',
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            }}>
              Task Chat · {taskTitle}
            </span>
            <span style={{
              display: 'block', fontSize: '13px', color: '#1a1a2e',
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            }}>
              {minibarPreview}
            </span>
          </span>
          <span style={{ fontSize: '11px', fontWeight: '700', color: '#6366f1', flexShrink: 0 }}>Restore</span>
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
          role="dialog"
          aria-modal="true"
          aria-label={`Task chat about ${taskTitle}`}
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
            padding: '16px 18px',
            paddingTop: maximized ? 'calc(16px + env(safe-area-inset-top))' : '16px',
            borderBottom: '1px solid #eef0f2',
            display: 'flex', alignItems: 'center', gap: '12px', flexShrink: 0,
            background: 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)', color: '#fff',
          }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: '16px', fontWeight: '700' }}>Task Chat</div>
              <div style={{
                fontSize: '13px', opacity: 0.9, whiteSpace: 'nowrap',
                overflow: 'hidden', textOverflow: 'ellipsis',
              }}>
                {taskTitle}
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
              {/* Close ends the session via onClose; this task's draft and scroll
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

          {/* Messages — the only region that resizes and scrolls */}
          <div
            ref={scrollRef}
            onScroll={handleScroll}
            style={{
              flex: 1, minHeight: 0, overflowY: 'auto', padding: '16px',
              backgroundColor: '#f7f8fa', overscrollBehavior: 'contain',
              WebkitOverflowScrolling: 'touch',
            }}
          >
            {loading && visibleMessages.length === 0 ? (
              <div style={{ textAlign: 'center', color: '#6c757d', fontSize: '14px', marginTop: '24px' }}>Loading conversation…</div>
            ) : visibleMessages.length === 0 ? (
              <div style={{ textAlign: 'center', color: '#6c757d', fontSize: '14px', marginTop: '24px', lineHeight: 1.6 }}>
                <div style={{ fontSize: '32px', marginBottom: '8px' }}>💬</div>
                No messages yet for <strong>{taskTitle}</strong>.
                <br />Start the conversation with our team.
              </div>
            ) : (
              visibleMessages.map(renderMessage)
            )}
          </div>

          {/* Error */}
          {error && (
            <div style={{ padding: '8px 16px', backgroundColor: '#fdecea', color: '#b71c1c', fontSize: '13px' }}>
              {error}
            </div>
          )}

          {/* Composer — pinned directly above the keyboard */}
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
              placeholder="Type your message…"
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
                backgroundColor: (sending || !text.trim()) ? '#c7cbd1' : '#6366f1',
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

export default TaskChatModal;
