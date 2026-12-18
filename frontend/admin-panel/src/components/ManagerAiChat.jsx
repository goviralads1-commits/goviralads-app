import React, { useState, useEffect, useRef, useCallback } from 'react';
import api from '../services/api';
import './ManagerAiChat.css';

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
  const messagesRef = useRef(null);
  const activeIdRef = useRef(null);

  useEffect(() => {
    activeIdRef.current = activeConversationId;
  }, [activeConversationId]);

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
    setMobileListOpen(false);
    setActiveConversationId(conversationId);
    setError('');
    setLoadingConversation(true);
    try {
      const response = await api.get(`${MANAGER_BASE}/conversations/${encodeURIComponent(conversationId)}`);
      if (activeIdRef.current !== conversationId) return;
      setMessages(Array.isArray(response.data?.messages) ? response.data.messages : []);
    } catch (err) {
      setMessages([]);
      setError(safeErrorMessage(err, 'Unable to open this conversation'));
    } finally {
      setLoadingConversation(false);
    }
  };

  const startNewConversation = () => {
    setActiveConversationId(null);
    setMessages([]);
    setError('');
    setMobileListOpen(false);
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

  const sendMessage = async (textOverride) => {
    const text = String(textOverride !== undefined ? textOverride : input).trim();
    if (!text || sending) return;
    if (status && status.enabled === false) return;
    const maxChars = status?.limits?.maxMessageChars || 2000;
    if (text.length > maxChars) {
      setError(`Message exceeds ${maxChars} characters`);
      return;
    }
    const tempId = `temp-${Date.now()}`;
    const conversationIdForSend = activeConversationId;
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
      if (conversationIdForSend) payload.conversationId = conversationIdForSend;
      const response = await api.post(`${MANAGER_BASE}/chat`, payload, { timeout: CHAT_TIMEOUT_MS });
      const data = response.data || {};
      setMessages(prev => {
        const withoutTemp = prev.filter(item => item.id !== tempId);
        const next = [...withoutTemp];
        if (data.userMessage) next.push(data.userMessage);
        if (data.message) next.push(data.message);
        return next;
      });
      if (data.conversation?.id) setActiveConversationId(data.conversation.id);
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

  return (
    <div className="ma-shell">
      <div className="ma-topbar">
        <div className="ma-title-row">
          <div>
            <div className="ma-title">Manager AI</div>
            <div className="ma-subtitle">
              Read-only CRM assistant for the Main Admin
              {status?.model ? ` · ${status.model}` : ''}
              {status?.tools ? ` · ${status.tools} read tools` : ''}
            </div>
          </div>
          <div className="ma-budget">
            {status?.spend ? (
              <>
                <span>Today {formatMoney(status.spend.dayCostUsd)} / {formatMoney(status.limits?.dailyBudgetUsd)}</span>
                <span>Month {formatMoney(status.spend.monthCostUsd)} / {formatMoney(status.limits?.monthlyBudgetUsd)}</span>
              </>
            ) : null}
            {typeof onSwitchTab === 'function' ? (
              <button type="button" className="ma-link-btn" onClick={() => onSwitchTab('ai')}>
                AI draft inbox
              </button>
            ) : null}
          </div>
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

          <div className="ma-messages" ref={messagesRef} aria-live="polite">
            {loadingConversation ? (
              <div className="ma-empty">Loading conversation…</div>
            ) : messages.length === 0 ? (
              <div className="ma-empty">
                <div className="ma-empty-title">
                  {activeConversation ? (activeConversation.title || 'New conversation') : 'Ask about your CRM'}
                </div>
                <div className="ma-empty-text">
                  Manager AI answers with live data from the read-only CRM tools. You can write in English, Hindi or Hinglish.
                </div>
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
              className="ma-input"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={disabled ? 'Manager AI is disabled' : 'Ask about clients, plans, tasks, orders or wallet…'}
              rows={2}
              maxLength={maxChars}
              disabled={disabled || sending}
              aria-label="Message Manager AI"
            />
            <div className="ma-composer-side">
              <div className="ma-counter">{input.length}/{maxChars}</div>
              <button
                type="button"
                className="ma-send-btn"
                onClick={() => sendMessage()}
                disabled={disabled || sending || !input.trim()}
              >
                {sending ? 'Sending…' : 'Send'}
              </button>
            </div>
          </div>
          <div className="ma-footnote">
            Read-only: Manager AI can look up CRM records but cannot change, approve, refund or send anything.
          </div>
        </section>
      </div>
    </div>
  );
};

export default ManagerAiChat;
