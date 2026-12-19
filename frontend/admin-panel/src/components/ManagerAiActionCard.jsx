import React, { useState } from 'react';

// =============================================================================
// Manager AI — admin change confirmation card.
//
// Rendered inside an assistant bubble for every entry in message.meta.proposals.
// It is deliberately PRESENTATIONAL: the one-time confirmation token is owned by
// ManagerAiChat and is never passed in as a prop, so this component cannot render
// it into markup, stash it in browser storage or leak it into a log. The card only
// reports `tokenAvailable` and asks the parent to perform the action.
//
// All status text comes from the backend action record. Nothing here claims a
// change happened until the server says so.
// =============================================================================

// Mirrors ACTION_STATUSES in src/models/AiManagerAction.js.
export const ACTION_STATE_VIEW = {
  PENDING: { label: 'Awaiting your confirmation', tone: 'pending' },
  EXECUTING: { label: 'Applying…', tone: 'running' },
  SUCCEEDED: { label: 'Confirmed and applied', tone: 'success' },
  FAILED: { label: 'Failed — nothing was changed', tone: 'danger' },
  CANCELLED: { label: 'Cancelled', tone: 'muted' },
  EXPIRED: { label: 'Expired — window closed', tone: 'warn' },
};

export const ACTION_TITLES = {
  propose_create_client: 'Create client account',
  propose_update_client: 'Update client details',
  propose_wallet_adjustment: 'Wallet credit adjustment',
  propose_create_task: 'Create task for client',
  propose_update_task_details: 'Update task details',
  propose_assign_task: 'Change task assignment',
  propose_update_task_status: 'Change task status',
  propose_update_task_progress: 'Update progress settings',
  propose_create_plan: 'Create plan listing',
  propose_update_plan: 'Update plan settings',
  propose_edit_plan_details: 'Draft plan content changes',
};

const POOL_LABELS = {
  walletCredits: 'Wallet credits',
  subscriptionCredits: 'Subscription credits (expiring)',
};

// Terminal states can never run again, so their controls stay away for good.
export const TERMINAL_STATES = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED'];

// Most FAILED actions mean the CRM never applied anything, so "nothing was
// changed" is accurate. Two codes are different: a wallet move whose compensation
// could not run, and an execution that was interrupted before it could settle. On
// those the backend never claimed the balance was untouched, and neither may the
// card.
export const UNVERIFIED_OUTCOME_CODES = ['WALLET_STATE_UNCORRECTED', 'EXECUTION_OUTCOME_UNKNOWN'];
export const UNVERIFIED_FAILURE_VIEW = { label: 'Failed — wallet state needs checking', tone: 'danger' };

export function stateViewFor(status, errorCode) {
  const view = ACTION_STATE_VIEW[status] || ACTION_STATE_VIEW.PENDING;
  if (status === 'FAILED' && UNVERIFIED_OUTCOME_CODES.includes(clean(errorCode))) return UNVERIFIED_FAILURE_VIEW;
  return view;
}

function clean(value, fallback = '') {
  if (value === null || value === undefined) return fallback;
  const text = String(value).trim();
  return text || fallback;
}

export function actionTitle(action) {
  return ACTION_TITLES[action] || clean(action, 'Change');
}

export function isTerminal(status) {
  return TERMINAL_STATES.includes(status);
}

// The card is only interactive while the server says the action is still PENDING
// and the local confirmation window has not already elapsed.
export function windowElapsed(expiresAt, now = Date.now()) {
  if (!expiresAt) return false;
  const at = new Date(expiresAt).getTime();
  if (!Number.isFinite(at)) return false;
  return at <= now;
}

export function remainingLabel(expiresAt, now = Date.now()) {
  if (!expiresAt) return '';
  const at = new Date(expiresAt).getTime();
  if (!Number.isFinite(at)) return '';
  const left = Math.max(0, Math.floor((at - now) / 1000));
  const minutes = Math.floor(left / 60);
  const seconds = left % 60;
  if (minutes <= 0) return `${seconds}s`;
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

// Records the card is about, taken from the preview impact the CRM produced.
// Task updates, assignment, progress and plan actions do not target a client
// account, so the preview carries no client identity for them; the line is then
// omitted rather than claiming a "New client account" that is not involved.
export function affectedClient(proposal, record) {
  const impact = (record && record.impact) || (proposal && proposal.impact) || {};
  const named = clean(impact.clientName) || clean(impact.identifier);
  if (named) return named;
  const clientId = clean(impact.clientId);
  return clientId ? `Client ${clientId.slice(-6)}` : '';
}

// Signed credit movement, only when the change is genuinely financial.
export function creditDelta(proposal, record) {
  const impact = (record && record.impact) || (proposal && proposal.impact) || {};
  if (typeof impact.delta !== 'number' || !Number.isFinite(impact.delta) || impact.delta === 0) return null;
  return {
    label: POOL_LABELS[impact.pool] || 'Credits',
    delta: impact.delta,
    before: typeof impact.before === 'number' ? impact.before : null,
    after: typeof impact.after === 'number' ? impact.after : null,
  };
}

export function changesFor(proposal, record) {
  const rows = (record && Array.isArray(record.changes) && record.changes.length ? record.changes : proposal && proposal.changes) || [];
  return rows
    .filter(row => row && (row.field || row.to))
    .slice(0, 8)
    .map(row => ({
      field: clean(row.field, 'Field'),
      from: clean(row.from, '—'),
      to: clean(row.to, '—'),
    }));
}

// After a confirmed change, show what the CRM actually reported instead of the
// preview, so the Admin sees the real resulting balance / new account id. A
// result `note` is operator guidance the backend attached (for example that a
// plan edit was saved only as an unpublished draft), so it is shown first.
export function resultLines(record) {
  const result = record && record.result;
  if (!result || typeof result !== 'object') return [];
  const lines = [];
  if (clean(result.note)) lines.push({ label: 'Note', value: clean(result.note) });
  if (typeof result.walletCredits === 'number') lines.push({ label: 'Wallet credits', value: String(result.walletCredits) });
  if (typeof result.subscriptionCredits === 'number') lines.push({ label: 'Subscription credits', value: String(result.subscriptionCredits) });
  if (clean(result.identifier)) lines.push({ label: 'Account', value: clean(result.identifier) });
  if (clean(result.role)) lines.push({ label: 'Role', value: clean(result.role) });
  if (clean(result.name)) lines.push({ label: 'Name', value: clean(result.name) });
  if (clean(result.status)) lines.push({ label: 'Status', value: clean(result.status) });
  return lines.slice(0, 6);
}

// Which controls the card should offer, given the server state we know.
export function controlFor({ status, tokenAvailable, hydrated, busy, elapsed }) {
  if (!hydrated) return 'checking';
  if (status === 'EXECUTING') return 'running';
  if (isTerminal(status)) return 'done';
  if (elapsed) return 'elapsed';
  if (!tokenAvailable) return 'needs-token';
  if (busy) return 'busy';
  return 'confirmable';
}

// A short line the parent wants the Admin to see about this card only: a rejected
// confirmation, or a token that was just re-issued. Never contains a secret.
const FEEDBACK_TONES = ['ok', 'warn', 'danger'];

const ManagerAiActionCard = ({
  proposal,
  record = null,
  tokenAvailable = false,
  busy = false,
  hydrated = true,
  now = Date.now(),
  feedback = null,
  onConfirm,
  onCancel,
  onReissue,
}) => {
  const action = (proposal && proposal.action) || (record && record.action) || '';
  const needsPassword = action === 'propose_create_client';
  const [password, setPassword] = useState('');

  const status = (record && record.status) || 'PENDING';
  const view = stateViewFor(status, record && record.errorCode);
  const elapsed = status === 'PENDING' && windowElapsed(
    (record && record.expiresAt) || (proposal && proposal.expiresAt),
    now
  );
  const control = controlFor({
    status,
    tokenAvailable,
    hydrated,
    busy,
    elapsed,
  });

  const title = actionTitle(action);
  const risk = clean((record && record.riskLevel) || (proposal && proposal.riskLevel), 'HIGH').toUpperCase();
  const summary = clean((record && record.summary) || (proposal && proposal.summary), `${title} pending confirmation`);
  const changes = changesFor(proposal, record);
  const credits = creditDelta(proposal, record);
  const results = status === 'SUCCEEDED' ? resultLines(record) : [];
  const resultSource = clean(record && record.resultSource);
  const errorText = status === 'FAILED'
    ? clean(record && (record.errorMessage || record.errorCode), 'The CRM rejected this change.')
    : '';
  const feedbackTone = FEEDBACK_TONES.includes(feedback && feedback.tone) ? feedback.tone : 'warn';
  const feedbackText = clean(feedback && feedback.text);
  const clientName = affectedClient(proposal, record);
  const remaining = status === 'PENDING' ? remainingLabel((record && record.expiresAt) || (proposal && proposal.expiresAt), now) : '';

  const handleConfirm = () => {
    if (typeof onConfirm !== 'function') return;
    const value = password;
    // The secret is handed over once and then dropped from this card at once.
    setPassword('');
    onConfirm(proposal && proposal.actionId ? proposal.actionId : (record && record.id), needsPassword ? value : '');
  };

  const handleCancel = () => {
    if (typeof onCancel !== 'function') return;
    setPassword('');
    onCancel(proposal && proposal.actionId ? proposal.actionId : (record && record.id));
  };

  const handleReissue = () => {
    if (typeof onReissue !== 'function') return;
    onReissue(proposal && proposal.actionId ? proposal.actionId : (record && record.id));
  };

  return (
    <div className={`ma-action ma-action-${view.tone}`} aria-live="polite">
      <div className="ma-action-head">
        <span className="ma-action-kind">{title}</span>
        <span className={`ma-action-state ma-state-${view.tone}`}>{view.label}</span>
        {risk === 'HIGH' ? <span className="ma-action-risk">HIGH RISK</span> : <span className="ma-action-risk ma-action-risk-low">LOW RISK</span>}
      </div>

      <div className="ma-action-summary">{summary}</div>
      {clientName ? <div className="ma-action-client">Affected client: <strong>{clientName}</strong></div> : null}

      {proposal && proposal.reused === true ? (
        <div className="ma-action-note">An identical change was already waiting, so this reuses that existing card.</div>
      ) : null}

      {changes.length > 0 ? (
        <div className="ma-action-changes" role="table" aria-label="Current and proposed values">
          <div className="ma-action-row ma-action-headrow" role="row">
            <span role="columnheader">Field</span>
            <span role="columnheader">Current</span>
            <span role="columnheader">Proposed</span>
          </div>
          {changes.map((change, index) => (
            <div className="ma-action-row" role="row" key={`${change.field}-${index}`}>
              <span className="ma-action-field" role="cell">{change.field}</span>
              <span className="ma-action-from" role="cell">{change.from}</span>
              <span className="ma-action-to" role="cell">{change.to}</span>
            </div>
          ))}
        </div>
      ) : null}

      {credits ? (
        <div className="ma-action-impact">
          <span className={`ma-action-delta ${credits.delta > 0 ? 'ma-delta-up' : 'ma-delta-down'}`}>
            {credits.delta > 0 ? '+' : '-'}{Math.abs(credits.delta)} {credits.label}
          </span>
          {credits.before !== null && credits.after !== null ? (
            <span className="ma-action-after">Balance {credits.before} → {credits.after}</span>
          ) : null}
        </div>
      ) : null}

      {results.length > 0 || resultSource ? (
        <div className="ma-action-result">
          {results.map(line => (
            <span className="ma-action-result-line" key={line.label}>{line.label}: <strong>{line.value}</strong></span>
          ))}
          {resultSource ? <span className="ma-action-source">via {resultSource}</span> : null}
        </div>
      ) : null}

      {errorText ? <div className="ma-action-error">{errorText}</div> : null}

      {feedbackText ? <div className={`ma-action-feedback ma-feedback-${feedbackTone}`}>{feedbackText}</div> : null}

      {control === 'confirmable' || control === 'busy' || control === 'needs-token' ? (
        <div className="ma-action-timer">
          Confirmation window closes in {remaining || 'a moment'} — nothing is written until you confirm.
        </div>
      ) : null}

      {needsPassword && (control === 'confirmable' || control === 'busy') ? (
        <label className="ma-action-password">
          <span>Initial password (used once, never stored)</span>
          <input
            type="password"
            className="ma-action-password-input"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="new-password"
            spellCheck={false}
            maxLength={128}
            disabled={control === 'busy'}
            aria-label="Initial password for the new client account"
          />
        </label>
      ) : null}

      {control === 'confirmable' ? (
        <div className="ma-action-controls">
          <button type="button" className="ma-action-confirm" onClick={handleConfirm}>
            Confirm change
          </button>
          <button type="button" className="ma-action-cancel" onClick={handleCancel}>
            Cancel
          </button>
        </div>
      ) : null}

      {control === 'busy' ? (
        <div className="ma-action-controls">
          <button type="button" className="ma-action-confirm" disabled>
            Applying…
          </button>
          <button type="button" className="ma-action-cancel" disabled>
            Cancel
          </button>
        </div>
      ) : null}

      {control === 'running' ? (
        <div className="ma-action-note">This change is being applied. Do not submit it again.</div>
      ) : null}

      {control === 'checking' ? (
        <div className="ma-action-note">Checking the status of this change…</div>
      ) : null}

      {control === 'elapsed' ? (
        <div className="ma-action-note">The confirmation window closed. Ask Manager AI for this change again.</div>
      ) : null}

      {control === 'needs-token' ? (
        <div className="ma-action-controls">
          <div className="ma-action-note">
            This change is still pending, but its one-time token is not in this browser session (page reload or another device).
          </div>
          <button type="button" className="ma-action-reissue" onClick={handleReissue}>
            Get a new confirmation token
          </button>
          <button type="button" className="ma-action-cancel" onClick={handleCancel}>
            Cancel
          </button>
        </div>
      ) : null}

      {control === 'done' ? (
        <div className="ma-action-final">
          {status === 'SUCCEEDED' ? 'Applied by you after confirmation. ' : ''}
          {record && (record.executedAt || record.cancelledAt || record.confirmedAt)
            ? new Date(record.executedAt || record.cancelledAt || record.confirmedAt).toLocaleString()
            : ''}
        </div>
      ) : null}
    </div>
  );
};

export default ManagerAiActionCard;
