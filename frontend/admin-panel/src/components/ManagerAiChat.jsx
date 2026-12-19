import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import api from '../services/api';
import ManagerAiActionCard, { isTerminal as isTerminalAction } from './ManagerAiActionCard';
import {
  isRetainableFailure,
  mergeActionRecords,
  pendingProposalIds,
  seedPendingRecords,
  settledActionIds,
  splitProposals,
} from './managerActionState';
import {
  EMPTY_FOCUS,
  FocusBar,
  applyFocusPatch,
  focusEquals,
  focusPayload,
  hasFocus,
  normalizeFocus,
  useManagerContextData,
} from './ManagerAiContext';
import './ManagerAiChat.css';
import { useAutoGrowTextarea } from './chat/composerGrow';
import useChatFullView from './chat/useChatFullView';
import FullViewToggle from './chat/FullViewToggle';

const MANAGER_BASE = '/admin/ai-manager';
const CHAT_TIMEOUT_MS = 180000;

const SUGGESTIONS = [
  'Give me the business summary for the last 30 days.',
  'पिछले 30 दिनों का बिज़नेस सारांश बताइए।',
  'Mujhe last 30 days ka business summary batao.',
  'Search clients and show their status.',
];

const TOOL_LABELS = {
  search_clients: 'Searched clients',
  get_client_summary: 'Client summary',
  list_plans: 'Listed plans',
  get_plan: 'Plan details',
  list_tasks: 'Listed tasks',
  get_task: 'Task details',
  get_task_progress: 'Task progress',
  list_orders: 'Listed orders',
  get_order: 'Order details',
  get_wallet: 'Client wallet',
  list_wallet_transactions: 'Wallet transactions',
  get_client_report: 'Client report',
  get_business_summary: 'Business summary',
};

function formatMoney(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '$0.00';
  if (number > 0 && number < 0.01) return `$${number.toFixed(4)}`;
  return `$${number.toFixed(2)}`;
}

function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString();
}

function safeErrorMessage(err, fallback) {
  const data = err?.response?.data;
  if (data && typeof data.error === 'string' && data.error.trim()) return data.error.trim();
  if (err?.code === 'ECONNABORTED') return 'Manager AI request timed out. Please try again.';
  return fallback;
}

const ManagerAiChat = ({ onSwitchTab }) => {
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState('');
  const [conversations, setConversations] = useState([]);
  const [activeConversationId, setActiveConversationId] = useState(null);
  const [messages, setMessages] = useState([]);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [mobileListOpen, setMobileListOpen] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const [focus, setFocus] = useState(EMPTY_FOCUS);
  const [focusError, setFocusError] = useState('');
  const [savingFocus, setSavingFocus] = useState(false);
  // Confirmation cards. `actionRecords` mirrors the backend audit queue keyed by
  // action id, so a card only ever shows a status the server actually reported.
  const [actionRecords, setActionRecords] = useState({});
  const [actionHydrated, setActionHydrated] = useState(true);
  const [busyActions, setBusyActions] = useState([]);
  const [actionFeedback, setActionFeedback] = useState({});
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [tokenView, setTokenView] = useState(0);
  // actionId -> one-time confirmation token. Held in a ref so it is never part of
  // `messages` or any persisted/state object: no chat history, no browser storage,
  // no log line can carry it. Tokens are deleted as soon as they are spent.
  const confirmTokensRef = useRef(new Map());
  // Synchronous per-action claim, so two rapid clicks can never start two requests.
  const inFlightRef = useRef(new Set());
  const messagesRef = useRef(null);
  const inputRef = useRef(null);
  const activeIdRef = useRef(null);
  const focusRef = useRef(EMPTY_FOCUS);
  const focusSeqRef = useRef(0);
  // Full View reuses the shared Support-chat hook: it only adds a class to the
  // existing shell element, so the conversation, the Focus selection, the pending
  // action cards and the unsent draft all survive entering and leaving it.
  const shellRef = useRef(null);
  const { fullView, toggleFullView, className: fullViewClass } = useChatFullView(shellRef);
  const contextData = useManagerContextData();
  // Re-derived whenever the token map is bumped, so the render can ask "does this
  // card still have a usable token?" without the token itself reaching React state.
  const tokenIds = useMemo(() => new Set(confirmTokensRef.current.keys()), [tokenView]);
  // The Manager AI composer grows with the typed question up to the same cap as the
  // other Support composers, then scrolls inside the box and resets when sent.
  useAutoGrowTextarea(inputRef, input, 42, 140);

  useEffect(() => {
    activeIdRef.current = activeConversationId;
  }, [activeConversationId]);

  useEffect(() => {
    focusRef.current = focus;
  }, [focus]);

  const loadConversations = useCallback(async () => {
    try {
      const response = await api.get(`${MANAGER_BASE}/conversations`);
      const list = Array.isArray(response.data?.conversations) ? response.data.conversations : [];
      setConversations(list);
    } catch (err) {
      // List failure is non-fatal; the chat can still start a new conversation.
    }
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      const response = await api.get(`${MANAGER_BASE}/status`);
      setStatus(response.data || null);
      setStatusError('');
    } catch (err) {
      setStatusError(safeErrorMessage(err, 'Unable to load Manager AI status'));
    }
  }, []);

  useEffect(() => {
    loadStatus();
    loadConversations();
  }, [loadStatus, loadConversations]);

  useEffect(() => {
    // Scroll only the message list (never the page) so the mobile composer
    // stays reachable right after sending.
    const node = messagesRef.current;
    if (node) {
      node.scrollTop = node.scrollHeight;
    }
  }, [messages, sending]);

  const openConversation = async (conversationId) => {
    if (!conversationId) return;
    const focusSeqAtOpen = focusSeqRef.current;
    const listRow = conversations.find(item => item.id === conversationId) || null;
    activeIdRef.current = conversationId;
    setMobileListOpen(false);
    setActiveConversationId(conversationId);
    setError('');
    setFocusError('');
    setSavingFocus(false);
    setFocus(normalizeFocus(listRow?.context));
    setLoadingConversation(true);
    try {
      const response = await api.get(`${MANAGER_BASE}/conversations/${encodeURIComponent(conversationId)}`);
      if (activeIdRef.current !== conversationId) return;
      setMessages(Array.isArray(response.data?.messages) ? response.data.messages : []);
      // Restore the conversation's saved Focus unless the Admin already
      // changed focus while the conversation was loading.
      if (focusSeqRef.current === focusSeqAtOpen) {
        const stored = response.data?.conversation
          ? normalizeFocus(response.data.conversation.context)
          : normalizeFocus(listRow?.context);
        setFocus(stored);
      }
    } catch (err) {
      if (activeIdRef.current !== conversationId) return;
      setMessages([]);
      setError(safeErrorMessage(err, 'Unable to open this conversation'));
    } finally {
      if (activeIdRef.current === conversationId) setLoadingConversation(false);
    }
  };

  const startNewConversation = () => {
    focusSeqRef.current += 1;
    activeIdRef.current = null;
    setActiveConversationId(null);
    setMessages([]);
    setError('');
    setFocusError('');
    setSavingFocus(false);
    setFocus({ ...EMPTY_FOCUS });
    setMobileListOpen(false);
  };

  const handleFocusChange = async (nextFocus) => {
    if (sending) return;
    const next = normalizeFocus(nextFocus);
    const previous = normalizeFocus(focusRef.current);
    if (focusEquals(previous, next)) return;
    setFocus(next);
    setFocusError('');
    const conversationId = activeConversationId;
    if (!conversationId) return; // New conversation: focus is sent with first message.
    const seq = ++focusSeqRef.current;
    setSavingFocus(true);
    try {
      const response = await api.patch(
        `${MANAGER_BASE}/conversations/${encodeURIComponent(conversationId)}/context`,
        { context: focusPayload(next) }
      );
      if (seq !== focusSeqRef.current || activeIdRef.current !== conversationId) return;
      const stored = response.data?.context !== undefined
        ? normalizeFocus(response.data.context)
        : normalizeFocus(response.data?.conversation?.context || next);
      setFocus(stored);
      setConversations(prev => prev.map(item => (
        item.id === conversationId ? { ...item, context: focusPayload(stored) } : item
      )));
    } catch (err) {
      if (seq !== focusSeqRef.current || activeIdRef.current !== conversationId) return;
      setFocus(previous);
      setFocusError(safeErrorMessage(err, 'Unable to update focus for this conversation'));
    } finally {
      if (seq === focusSeqRef.current) setSavingFocus(false);
    }
  };

  const updateBudgetFromResponse = (budget) => {
    if (!budget) return;
    setStatus(prev => (prev ? {
      ...prev,
      spend: {
        ...(prev.spend || {}),
        dayCostUsd: Number(budget.dayCostUsd) || 0,
        monthCostUsd: Number(budget.monthCostUsd) || 0,
        remainingDailyUsd: Number(budget.remainingDailyUsd) || 0,
        remainingMonthlyUsd: Number(budget.remainingMonthlyUsd) || 0,
      },
    } : prev));
  };

  // ---------------------------------------------------------------------------
  // Change confirmation. The card status always comes from the backend audit
  // queue; the one-time token never leaves confirmTokensRef until it is spent.
  // ---------------------------------------------------------------------------

  const noteFor = useCallback((actionId, feedback) => {
    setActionFeedback(prev => {
      const next = { ...prev };
      if (feedback) next[actionId] = feedback;
      else delete next[actionId];
      return next;
    });
  }, []);

  const applyRecord = useCallback((record) => {
    if (!record || !record.id) return;
    setActionRecords(prev => ({ ...prev, [record.id]: record }));
    // A settled action can never run again, so its token is destroyed for good.
    if (isTerminalAction(record.status) && confirmTokensRef.current.delete(record.id)) {
      setTokenView(value => value + 1);
    }
  }, []);

  // After a confirm or a cancel the card state is re-read from the server, so it
  // reports what the CRM actually did rather than what we hoped.
  const refreshAction = useCallback(async (actionId) => {
    try {
      const response = await api.get(`${MANAGER_BASE}/actions/${encodeURIComponent(actionId)}`);
      applyRecord(response.data?.action);
    } catch (err) {
      // A failed re-read must not contradict the settled record the mutation
      // response already carried.
    }
  }, [applyRecord]);

  // The chat response is the only carrier of the one-time token. splitProposals
  // hands back the two halves separately: records go to state, tokens go to the ref.
  const collectProposalTokens = useCallback((liveProposals) => {
    const { records, tokens } = splitProposals(liveProposals);
    const freshIds = Object.keys(tokens);
    if (freshIds.length > 0) {
      for (const actionId of freshIds) confirmTokensRef.current.set(actionId, tokens[actionId]);
      setTokenView(value => value + 1);
    }
    if (Object.keys(records).length > 0) {
      setActionRecords(prev => seedPendingRecords(prev, records));
      setNowTick(Date.now());
    }
  }, []);

  // One lock per action id, taken synchronously before the first await, so a
  // double click can never queue a second confirmation.
  const withActionLock = useCallback(async (actionId, worker) => {
    if (!actionId || inFlightRef.current.has(actionId)) return;
    inFlightRef.current.add(actionId);
    setBusyActions(prev => (prev.includes(actionId) ? prev : [...prev, actionId]));
    noteFor(actionId, null);
    try {
      await worker();
    } finally {
      inFlightRef.current.delete(actionId);
      setBusyActions(prev => prev.filter(id => id !== actionId));
      setNowTick(Date.now());
    }
  }, [noteFor]);

  const confirmProposal = useCallback(async (actionId, password) => {
    await withActionLock(actionId, async () => {
      const token = confirmTokensRef.current.get(actionId);
      if (typeof token !== 'string' || !token) {
        noteFor(actionId, { tone: 'warn', text: 'This browser no longer holds the one-time token. Ask for a fresh one, then confirm.' });
        return;
      }
      // Spend it before the request leaves: whatever comes back, this token is dead.
      confirmTokensRef.current.delete(actionId);
      setTokenView(value => value + 1);
      try {
        const body = { token };
        if (password) body.password = password;
        const response = await api.post(`${MANAGER_BASE}/actions/${encodeURIComponent(actionId)}/confirm`, body);
        applyRecord(response.data?.action);
        await refreshAction(actionId);
      } catch (err) {
        // A pre-claim rejection (rate limit / unusable audit store) left the action
        // pending, so the token is still good. Anything else burns it.
        if (isRetainableFailure(err?.response?.data?.code)) {
          confirmTokensRef.current.set(actionId, token);
          setTokenView(value => value + 1);
        }
        await refreshAction(actionId);
        noteFor(actionId, { tone: 'danger', text: safeErrorMessage(err, 'The change was not applied. Nothing was confirmed.') });
      }
    });
  }, [applyRecord, noteFor, refreshAction, withActionLock]);

  const cancelProposal = useCallback(async (actionId) => {
    await withActionLock(actionId, async () => {
      try {
        const response = await api.post(`${MANAGER_BASE}/actions/${encodeURIComponent(actionId)}/cancel`, {
          reason: 'cancelled from the confirmation card',
        });
        applyRecord(response.data?.action);
        await refreshAction(actionId);
        noteFor(actionId, { tone: 'ok', text: 'Cancelled. Nothing was written to the CRM.' });
      } catch (err) {
        await refreshAction(actionId);
        noteFor(actionId, { tone: 'danger', text: safeErrorMessage(err, 'The change could not be cancelled. Nothing was applied.') });
      }
    });
  }, [applyRecord, noteFor, refreshAction, withActionLock]);

  const reissueProposalToken = useCallback(async (actionId) => {
    await withActionLock(actionId, async () => {
      try {
        const response = await api.post(`${MANAGER_BASE}/actions/${encodeURIComponent(actionId)}/token`, {});
        const fresh = response.data?.confirmToken;
        if (typeof fresh === 'string' && fresh) {
          // Only the previous token is invalidated; the change still needs a
          // separate, explicit Confirm.
          confirmTokensRef.current.set(actionId, fresh);
          setTokenView(value => value + 1);
          noteFor(actionId, { tone: 'ok', text: 'A fresh one-time token is ready. Press Confirm to apply the change.' });
        }
        await refreshAction(actionId);
      } catch (err) {
        await refreshAction(actionId);
        noteFor(actionId, { tone: 'danger', text: safeErrorMessage(err, 'A new confirmation token could not be issued. Nothing was changed.') });
      }
    });
  }, [noteFor, refreshAction, withActionLock]);

  // Re-read the audit queue whenever the opened conversation changes, so a card
  // restored from history shows its real state instead of the state it had when
  // the preview was first drawn.
  useEffect(() => {
    if (!activeConversationId) {
      setActionHydrated(true);
      return undefined;
    }
    if (status && status.actionsEnabled === false) {
      setActionHydrated(true);
      return undefined;
    }
    let discarded = false;
    setActionHydrated(false);
    (async () => {
      try {
        const response = await api.get(`${MANAGER_BASE}/actions`, {
          params: { conversationId: activeConversationId, limit: 50 },
        });
        if (discarded) return;
        const rows = Array.isArray(response.data?.actions) ? response.data.actions : [];
        // The audit queue is the authority for this conversation, so its rows
        // replace the local map. Anything already settled loses its token.
        for (const actionId of settledActionIds(rows)) {
          if (confirmTokensRef.current.delete(actionId)) setTokenView(value => value + 1);
        }
        setActionRecords(mergeActionRecords(null, rows));
        setActionFeedback({});
      } catch (err) {
        // Unreachable queue: fall back to the preview payload and let the
        // Confirm call itself be the authority.
        if (!discarded) setActionRecords({});
      } finally {
        if (!discarded) setActionHydrated(true);
      }
    })();
    return () => { discarded = true; };
  }, [activeConversationId, status?.actionsEnabled]);

  // The countdown only needs to breathe while something is still awaiting a decision.
  const hasPendingProposal = useMemo(
    () => pendingProposalIds(messages, actionRecords).length > 0,
    [messages, actionRecords]
  );

  useEffect(() => {
    if (!hasPendingProposal) return undefined;
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasPendingProposal]);

  const sendMessage = async (textOverride) => {
    const text = String(textOverride !== undefined ? textOverride : input).trim();
    if (!text || sending || savingFocus) return;
    if (status && status.enabled === false) return;
    const maxChars = status?.limits?.maxMessageChars || 2000;
    if (text.length > maxChars) {
      setError(`Message exceeds ${maxChars} characters`);
      return;
    }
    const tempId = `temp-${Date.now()}`;
    const conversationIdForSend = activeConversationId;
    const focusForSend = normalizeFocus(focusRef.current);
    setSending(true);
    setError('');
    setInput('');
    setMessages(prev => [...prev, {
      id: tempId,
      role: 'USER',
      content: text,
      language: 'en',
      toolCalls: [],
      createdAt: new Date().toISOString(),
    }]);
    try {
      const payload = { message: text };
      if (conversationIdForSend) {
        payload.conversationId = conversationIdForSend;
        // Existing conversation: always send the exact focus (or explicit null)
        // so switching/clearing Focus is never inferred from stale history.
        payload.context = hasFocus(focusForSend) ? focusPayload(focusForSend) : null;
      } else if (hasFocus(focusForSend)) {
        payload.context = focusPayload(focusForSend);
      }
      const response = await api.post(`${MANAGER_BASE}/chat`, payload, { timeout: CHAT_TIMEOUT_MS });
      const data = response.data || {};
      collectProposalTokens(data.proposals);
      setMessages(prev => {
        const withoutTemp = prev.filter(item => item.id !== tempId);
        const next = [...withoutTemp];
        if (data.userMessage) next.push(data.userMessage);
        if (data.message) next.push(data.message);
        return next;
      });
      if (data.conversation?.id) {
        activeIdRef.current = data.conversation.id;
        setActiveConversationId(data.conversation.id);
        if (data.conversation.context !== undefined) {
          setFocus(normalizeFocus(data.conversation.context));
        }
      }
      updateBudgetFromResponse(data.budget);
      loadConversations();
    } catch (err) {
      setMessages(prev => prev.filter(item => item.id !== tempId));
      setInput(text);
      setError(safeErrorMessage(err, 'Manager AI request failed. Please try again.'));
      if (err?.response?.data?.code === 'AI_BUDGET_EXCEEDED') loadStatus();
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendMessage();
    }
  };

  const disabled = status ? status.enabled === false || status.runnable === false : false;
  const maxChars = status?.limits?.maxMessageChars || 2000;
  const activeConversation = conversations.find(item => item.id === activeConversationId) || null;
  const focusActive = hasFocus(focus);
  // Admin actions stay invisible until the backend says they are switched on, so a
  // disabled environment renders exactly the read-only chat it did before.
  const actionsEnabled = status?.actionsEnabled === true;

  return (
    <div ref={shellRef} className={`ma-shell${fullViewClass}`}>
      <div className="ma-topbar">
        <div className="ma-title-row">
          <div className="ma-title-wrap">
            <div className="ma-title">Manager AI</div>
            <button
              type="button"
              className="ma-info-btn"
              aria-label="About Manager AI"
              aria-expanded={showInfo}
              onClick={() => setShowInfo(prev => !prev)}
            >
              i
            </button>
            {showInfo ? (
              <div className="ma-info-pop" role="dialog" aria-label="Manager AI information">
                <div className="ma-info-line">
                  {actionsEnabled
                    ? 'CRM assistant with change previews for the Main Admin'
                    : 'Read-only CRM assistant for the Main Admin'}
                  {status?.model ? ` · ${status.model}` : ''}
                  {status?.tools ? ` · ${status.tools} read tools` : ''}
                  {actionsEnabled && status?.actionTools ? ` · ${status.actionTools} proposal tools` : ''}
                </div>
                <div className="ma-footnote">
                  {actionsEnabled
                    ? 'Nothing is written until you press Confirm on a preview card. Manager AI only proposes; the backend re-checks your confirmation.'
                    : 'Read-only: Manager AI can look up CRM records but cannot change, approve, refund or send anything.'}
                </div>
              </div>
            ) : null}
          </div>
          <div className="ma-budget">
            {status?.spend ? (
              <>
                <span className="ma-pill">Today {formatMoney(status.spend.dayCostUsd)} / {formatMoney(status.limits?.dailyBudgetUsd)}</span>
                <span className="ma-pill">Month {formatMoney(status.spend.monthCostUsd)} / {formatMoney(status.limits?.monthlyBudgetUsd)}</span>
              </>
            ) : null}
            {typeof onSwitchTab === 'function' ? (
              <button type="button" className="ma-link-btn" onClick={() => onSwitchTab('ai')}>
                AI draft inbox
              </button>
            ) : null}
          </div>
          {/* Esc or the same button restores the normal view; nothing is remounted. */}
          <FullViewToggle fullView={fullView} onToggle={toggleFullView} />
        </div>
        {statusError ? <div className="ma-banner ma-banner-error">{statusError}</div> : null}
        {disabled && !statusError ? (
          <div className="ma-banner ma-banner-warn">
            Manager AI is not enabled in this environment. It stays off until AI_MANAGER_ENABLED is switched on by an administrator.
          </div>
        ) : null}
      </div>

      <div className="ma-body">
        <aside className={`ma-sidebar ${mobileListOpen ? 'ma-sidebar-open' : ''}`}>
          <button type="button" className="ma-new-btn" onClick={startNewConversation}>
            + New chat
          </button>
          <div className="ma-sidebar-label">Conversations</div>
          <div className="ma-conv-list">
            {conversations.length === 0 ? (
              <div className="ma-empty-small">No conversations yet</div>
            ) : conversations.map(conversation => (
              <button
                type="button"
                key={conversation.id}
                className={`ma-conv-item ${conversation.id === activeConversationId ? 'ma-conv-active' : ''}`}
                onClick={() => openConversation(conversation.id)}
              >
                <span className="ma-conv-title">{conversation.title || 'New conversation'}</span>
                <span className="ma-conv-preview">{conversation.lastMessagePreview || 'No messages yet'}</span>
                <span className="ma-conv-time">{formatTime(conversation.lastMessageAt || conversation.updatedAt)}</span>
              </button>
            ))}
          </div>
        </aside>

        <section className="ma-chat">
          <div className="ma-mobile-bar">
            <button type="button" className="ma-mobile-btn" onClick={() => setMobileListOpen(prev => !prev)}>
              {mobileListOpen ? 'Close' : `Chats (${conversations.length})`}
            </button>
            <select
              className="ma-mobile-select"
              value={activeConversationId || ''}
              onChange={(event) => {
                const value = event.target.value;
                if (value) openConversation(value);
                else startNewConversation();
              }}
              aria-label="Select conversation"
            >
              <option value="">New chat</option>
              {conversations.map(conversation => (
                <option key={conversation.id} value={conversation.id}>
                  {conversation.title || 'New conversation'}
                </option>
              ))}
            </select>
            <button type="button" className="ma-mobile-btn" onClick={startNewConversation}>New</button>
          </div>

          <FocusBar
            focus={focus}
            onChange={handleFocusChange}
            data={contextData}
            disabled={disabled || sending || loadingConversation}
            saving={savingFocus}
            error={focusError}
            query={input}
          />

          <div className="ma-messages" ref={messagesRef} aria-live="polite">
            {loadingConversation ? (
              <div className="ma-empty">Loading conversation…</div>
            ) : messages.length === 0 ? (
              <div className="ma-empty">
                <div className="ma-empty-title">
                  {activeConversation ? (activeConversation.title || 'New conversation') : 'Ask about your CRM'}
                </div>
                <div className="ma-empty-text">
                  {focusActive
                    ? 'Ask about the focused record. Use Focus above to switch or clear context.'
                    : 'Manager AI answers with live data from the read-only CRM tools. You can write in English, Hindi or Hinglish.'}
                </div>
                {!focusActive ? (
                  <div className="ma-suggestions">
                    {SUGGESTIONS.map(suggestion => (
                      <button
                        type="button"
                        key={suggestion}
                        className="ma-suggestion"
                        disabled={disabled || sending}
                        onClick={() => sendMessage(suggestion)}
                      >
                        {suggestion}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : messages.map(message => {
              const isUser = message.role === 'USER';
              return (
                <div key={message.id} className={`ma-msg-row ${isUser ? 'ma-msg-user' : 'ma-msg-assistant'}`}>
                  <div className={`ma-bubble ${isUser ? 'ma-bubble-user' : 'ma-bubble-assistant'}`}>
                    <div className="ma-bubble-text">{message.content || ''}</div>
                    {!isUser && Array.isArray(message.toolCalls) && message.toolCalls.length > 0 ? (
                      <div className="ma-tools">
                        {message.toolCalls.map((tool, index) => (
                          <span
                            key={`${tool.name}-${index}`}
                            className={`ma-tool-chip ${tool.ok ? 'ma-tool-ok' : 'ma-tool-fail'}`}
                            title={tool.code ? `Error: ${tool.code}` : 'Read succeeded'}
                          >
                            {TOOL_LABELS[tool.name] || tool.name}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {!isUser && Array.isArray(message.meta?.proposals) && message.meta.proposals.length > 0 ? (
                      actionsEnabled ? (
                        <div className="ma-actions">
                          {message.meta.proposals.map(proposal => (proposal && proposal.actionId ? (
                            <ManagerAiActionCard
                              key={proposal.actionId}
                              proposal={proposal}
                              record={actionRecords[proposal.actionId] || null}
                              tokenAvailable={tokenIds.has(proposal.actionId)}
                              busy={busyActions.includes(proposal.actionId)}
                              hydrated={actionHydrated}
                              now={nowTick}
                              feedback={actionFeedback[proposal.actionId] || null}
                              onConfirm={confirmProposal}
                              onCancel={cancelProposal}
                              onReissue={reissueProposalToken}
                            />
                          ) : null))}
                        </div>
                      ) : (
                        <div className="ma-action ma-action-muted">
                          <div className="ma-action-note">
                            A change was previewed here, but admin actions are switched off in this environment, so it cannot be confirmed.
                          </div>
                        </div>
                      )
                    ) : null}
                    <div className="ma-msg-time">{formatTime(message.createdAt)}</div>
                  </div>
                </div>
              );
            })}
            {sending ? (
              <div className="ma-msg-row ma-msg-assistant">
                <div className="ma-bubble ma-bubble-assistant ma-thinking">
                  <span className="ma-dot" /><span className="ma-dot" /><span className="ma-dot" />
                  <span className="ma-thinking-text">Checking CRM data…</span>
                </div>
              </div>
            ) : null}
          </div>

          {error ? <div className="ma-error" role="alert">{error}</div> : null}

          <div className="ma-composer">
            <textarea
              ref={inputRef}
              className="ma-input gva-composer-grow"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={disabled ? 'Manager AI is disabled' : 'Ask about clients, plans, tasks, orders or wallet…'}
              rows={1}
              maxLength={maxChars}
              disabled={disabled || sending || savingFocus}
              aria-label="Message Manager AI"
              title="Enter sends the question · Shift+Enter starts a new line"
            />
            <div className="ma-composer-side">
              <div className="ma-counter">{input.length}/{maxChars}</div>
              <button
                type="button"
                className="ma-send-btn"
                onClick={() => sendMessage()}
                disabled={disabled || sending || savingFocus || !input.trim()}
              >
                {sending ? 'Sending…' : 'Send'}
              </button>
            </div>
          </div>
          <div className="ma-footnote">
            {actionsEnabled
              ? 'Nothing is written until you press Confirm on a preview card. Manager AI only proposes; the backend re-checks your confirmation.'
              : 'Read-only: Manager AI can look up CRM records but cannot change, approve, refund or send anything.'}
          </div>
        </section>
      </div>
    </div>
  );
};

export default ManagerAiChat;
