import React, { useState, useEffect, useMemo } from 'react';
import api from '../services/api';
import './ManagerAiContext.css';

export const EMPTY_FOCUS = Object.freeze({ clientId: null, planId: null, taskId: null });

const cleanId = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

export function normalizeFocus(value) {
  const source = value && typeof value === 'object' ? value : {};
  return {
    clientId: cleanId(source.clientId),
    planId: cleanId(source.planId),
    taskId: cleanId(source.taskId),
  };
}

export function hasFocus(focus) {
  const normalized = normalizeFocus(focus);
  return Boolean(normalized.clientId || normalized.planId || normalized.taskId);
}

export function focusPayload(focus) {
  return normalizeFocus(focus);
}

export function focusEquals(a, b) {
  const left = normalizeFocus(a);
  const right = normalizeFocus(b);
  return left.clientId === right.clientId && left.planId === right.planId && left.taskId === right.taskId;
}

/**
 * Applies a partial focus change without ever mixing clients and tasks.
 * Selecting a task adopts the task's client. Changing the client clears a
 * focused task that belongs to a different client.
 */
export function applyFocusPatch(current, patch, data) {
  const base = normalizeFocus(current);
  const change = patch && typeof patch === 'object' ? patch : {};
  const next = normalizeFocus({ ...base, ...change });
  const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
  const findTask = (id) => tasks.find((task) => task.id === id) || null;
  const clientChanged = Object.prototype.hasOwnProperty.call(change, 'clientId');

  // Changing the client explicitly clears a task that belongs to another client.
  // This must run before task adoption so the previously focused task's client
  // cannot silently override an explicit client switch.
  if (clientChanged && next.taskId) {
    const task = findTask(next.taskId);
    if (task && task.clientId !== next.clientId) {
      next.taskId = null;
    } else if (!task && change.taskId === undefined) {
      next.taskId = null;
    }
  }

  // A task without a clientId (marketplace/unassigned) cannot be combined with a client focus.
  // Selecting a task alone adopts the task's client; an explicit client change wins.
  if (next.taskId) {
    const task = findTask(next.taskId);
    if (task) {
      if (task.clientId && !clientChanged) {
        next.clientId = task.clientId;
      } else if (!task.clientId && Object.prototype.hasOwnProperty.call(change, 'taskId')) {
        next.clientId = null;
      } else if (!task.clientId && next.clientId) {
        next.taskId = null;
      }
    }
  }

  return next;
}

/**
 * Loads the read-only options for the Focus selector. Uses the same admin list
 * endpoints the rest of the panel already reads; no new endpoints or writes.
 */
export function useManagerContextData() {
  const [data, setData] = useState({ clients: [], plans: [], tasks: [], loading: true, error: '' });

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const results = await Promise.allSettled([
        api.get('/admin/assignable-clients'),
        api.get('/admin/plans'),
        api.get('/admin/tasks'),
      ]);
      if (cancelled) return;
      const [clientsResult, plansResult, tasksResult] = results;
      const clients = clientsResult.status === 'fulfilled' && Array.isArray(clientsResult.value.data?.users)
        ? clientsResult.value.data.users
          .map((user) => ({
            id: user.id,
            name: user.name || user.identifier || 'Client',
            identifier: user.identifier || '',
          }))
          .filter((user) => cleanId(user.id))
        : [];
      const plans = plansResult.status === 'fulfilled' && Array.isArray(plansResult.value.data?.plans)
        ? plansResult.value.data.plans
          .map((plan) => ({ id: plan.id, title: plan.title || 'Plan' }))
          .filter((plan) => cleanId(plan.id))
        : [];
      const tasks = tasksResult.status === 'fulfilled' && Array.isArray(tasksResult.value.data?.tasks)
        ? tasksResult.value.data.tasks
          .map((task) => ({
            id: task.id,
            title: task.title || 'Task',
            clientId: cleanId(task.clientId),
            clientName: task.clientName || '',
          }))
          .filter((task) => cleanId(task.id))
        : [];
      const allFailed = results.every((result) => result.status === 'rejected');
      setData({
        clients,
        plans,
        tasks,
        loading: false,
        error: allFailed ? 'Unable to load Focus options' : '',
      });
    };
    load();
    return () => { cancelled = true; };
  }, []);

  return data;
}

function labelFor(list, id, key, fallback) {
  if (!id) return '';
  const match = Array.isArray(list) ? list.find((item) => item.id === id) : null;
  return (match && match[key]) || fallback;
}

function buildSuggestions(query, data, focus) {
  const trimmed = String(query || '').trim().toLowerCase();
  if (!trimmed || hasFocus(focus)) return [];
  const matches = [];
  const pushIf = (text, item) => {
    const haystack = String(text || '').toLowerCase();
    if (haystack && haystack.includes(trimmed)) matches.push(item);
  };
  (data?.clients || []).forEach((client) => {
    pushIf(client.name, { key: `client:${client.id}`, label: `Client: ${client.name}`, patch: { clientId: client.id } });
    pushIf(client.identifier, { key: `client:${client.id}`, label: `Client: ${client.name}`, patch: { clientId: client.id } });
  });
  (data?.plans || []).forEach((plan) => {
    pushIf(plan.title, { key: `plan:${plan.id}`, label: `Plan: ${plan.title}`, patch: { planId: plan.id } });
  });
  (data?.tasks || []).forEach((task) => {
    pushIf(task.title, { key: `task:${task.id}`, label: `Task: ${task.title}`, patch: { taskId: task.id } });
  });
  const seen = new Set();
  return matches.filter((item) => {
    if (seen.has(item.key)) return false;
    seen.add(item.key);
    return true;
  }).slice(0, 3);
}

/**
 * FocusBar — compact context selector for Manager AI.
 * Selection is explicit; suggestions only appear until the Admin chooses focus.
 */
export const FocusBar = ({
  focus,
  onChange,
  data,
  disabled = false,
  saving = false,
  error = '',
  query = '',
}) => {
  const [open, setOpen] = useState(false);
  const normalized = normalizeFocus(focus);
  const active = hasFocus(normalized);
  const clients = data?.clients || [];
  const plans = data?.plans || [];
  const tasks = data?.tasks || [];
  const isLoading = Boolean(data?.loading);
  const locked = disabled || saving;

  const clientTaskOptions = useMemo(() => {
    if (!normalized.clientId) return tasks;
    return tasks.filter((task) => task.clientId === normalized.clientId || task.id === normalized.taskId);
  }, [tasks, normalized.clientId, normalized.taskId]);

  const suggestions = useMemo(
    () => buildSuggestions(query, data, normalized),
    [query, data, normalized]
  );

  const update = (patch) => {
    if (locked) return;
    const next = applyFocusPatch(normalized, patch, data);
    if (!focusEquals(normalized, next)) onChange(next);
  };

  const clientLabel = labelFor(clients, normalized.clientId, 'name', 'Selected client');
  const planLabel = labelFor(plans, normalized.planId, 'title', 'Selected plan');
  const taskLabel = labelFor(tasks, normalized.taskId, 'title', 'Selected task');

  return (
    <div className="fc-wrap">
      <div className="fc-bar">
        <button
          type="button"
          className={`fc-toggle ${active ? 'fc-toggle-active' : ''}`}
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
        >
          <span className="fc-dot" aria-hidden="true" />
          Focus
          {active ? <span className="fc-count">{active ? [normalized.clientId, normalized.planId, normalized.taskId].filter(Boolean).length : 0}</span> : null}
        </button>

        {active ? (
          <div className="fc-chips">
            {normalized.clientId ? (
              <span className="fc-chip">
                <span className="fc-chip-kind">Client</span>
                <a
                  className="fc-chip-label"
                  href={`/clients/${encodeURIComponent(normalized.clientId)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Open client details in a new tab"
                >
                  {clientLabel}
                </a>
                <button
                  type="button"
                  className="fc-chip-x"
                  aria-label="Clear client focus"
                  disabled={locked}
                  onClick={() => update({ clientId: null })}
                >
                  ×
                </button>
              </span>
            ) : null}
            {normalized.planId ? (
              <span className="fc-chip">
                <span className="fc-chip-kind">Plan</span>
                <a
                  className="fc-chip-label"
                  href={`/plans/${encodeURIComponent(normalized.planId)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Open plan details in a new tab"
                >
                  {planLabel}
                </a>
                <button
                  type="button"
                  className="fc-chip-x"
                  aria-label="Clear plan focus"
                  disabled={locked}
                  onClick={() => update({ planId: null })}
                >
                  ×
                </button>
              </span>
            ) : null}
            {normalized.taskId ? (
              <span className="fc-chip">
                <span className="fc-chip-kind">Task</span>
                <a
                  className="fc-chip-label"
                  href={`/tasks/${encodeURIComponent(normalized.taskId)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Open task details in a new tab"
                >
                  {taskLabel}
                </a>
                <button
                  type="button"
                  className="fc-chip-x"
                  aria-label="Clear task focus"
                  disabled={locked}
                  onClick={() => update({ taskId: null })}
                >
                  ×
                </button>
              </span>
            ) : null}
            <button
              type="button"
              className="fc-clear"
              disabled={locked}
              onClick={() => onChange({ ...EMPTY_FOCUS })}
            >
              Clear
            </button>
          </div>
        ) : (
          <span className="fc-hint">Optional — guides Manager AI and its CRM queries</span>
        )}

        {saving ? <span className="fc-saving">Saving…</span> : null}
      </div>

      {open ? (
        <div className="fc-panel">
          <div className="fc-selects">
            <label className="fc-select-field">
              <span className="fc-select-label">Client</span>
              <select
                className="fc-select"
                value={normalized.clientId || ''}
                disabled={locked}
                onChange={(event) => update({ clientId: event.target.value || null })}
                aria-label="Focus client"
              >
                <option value="">{isLoading ? 'Loading…' : 'Any client'}</option>
                {normalized.clientId && !clients.some((client) => client.id === normalized.clientId) ? (
                  <option value={normalized.clientId}>{clientLabel}</option>
                ) : null}
                {clients.map((client) => (
                  <option key={client.id} value={client.id}>
                    {client.name}{client.identifier ? ` · ${client.identifier}` : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="fc-select-field">
              <span className="fc-select-label">Plan</span>
              <select
                className="fc-select"
                value={normalized.planId || ''}
                disabled={locked}
                onChange={(event) => update({ planId: event.target.value || null })}
                aria-label="Focus plan"
              >
                <option value="">{isLoading ? 'Loading…' : 'Any plan'}</option>
                {normalized.planId && !plans.some((plan) => plan.id === normalized.planId) ? (
                  <option value={normalized.planId}>{planLabel}</option>
                ) : null}
                {plans.map((plan) => (
                  <option key={plan.id} value={plan.id}>{plan.title}</option>
                ))}
              </select>
            </label>
            <label className="fc-select-field">
              <span className="fc-select-label">Task</span>
              <select
                className="fc-select"
                value={normalized.taskId || ''}
                disabled={locked}
                onChange={(event) => update({ taskId: event.target.value || null })}
                aria-label="Focus task"
              >
                <option value="">{isLoading ? 'Loading…' : 'Any task'}</option>
                {normalized.taskId && !clientTaskOptions.some((task) => task.id === normalized.taskId) ? (
                  <option value={normalized.taskId}>{taskLabel}</option>
                ) : null}
                {clientTaskOptions.map((task) => (
                  <option key={task.id} value={task.id}>
                    {task.title}{task.clientName ? ` · ${task.clientName}` : ''}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="fc-panel-note">
            Focus is saved with this conversation and applied to Manager AI&apos;s answers and CRM lookups.
            {normalized.taskId && normalized.clientId ? ' Task and client stay linked.' : ''}
          </p>
          {data?.error ? <div className="fc-error">{data.error}</div> : null}
        </div>
      ) : null}

      {!active && suggestions.length > 0 ? (
        <div className="fc-suggestions">
          <span className="fc-suggestions-label">Focus from message:</span>
          {suggestions.map((suggestion) => (
            <button
              key={suggestion.key}
              type="button"
              className="fc-suggestion"
              disabled={locked}
              onClick={() => onChange(applyFocusPatch(normalized, suggestion.patch, data))}
            >
              {suggestion.label}
            </button>
          ))}
        </div>
      ) : null}

      {error ? <div className="fc-error" role="alert">{error}</div> : null}
    </div>
  );
};

export default FocusBar;
