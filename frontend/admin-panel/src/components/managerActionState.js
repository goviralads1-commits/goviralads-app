import { isTerminal } from './ManagerAiActionCard';

// =============================================================================
// Pure state transitions behind the Manager AI confirmation cards.
//
// Everything here is a plain function over plain data so the security-critical
// split — display data versus one-time confirmation token — can be tested without
// a browser. ManagerAiChat owns the token map in a ref; these helpers decide what
// may and may not travel with it.
// =============================================================================

// A rejection that happened before the action was claimed leaves the action
// PENDING and the token still valid, so the card may offer it again. Anything
// else (a real CRM rejection, an expired window, a lost network response) burns
// the token rather than hoarding it.
export const RETAINABLE_FAILURES = ['RATE_LIMIT', 'AUDIT_UNAVAILABLE'];

export function isRetainableFailure(code) {
  return RETAINABLE_FAILURES.includes(code);
}

// A pending record built from the preview card. Only display fields are copied, so
// this object is safe to keep in React state and to re-render from.
export function pendingRecordFromProposal(proposal) {
  return {
    id: proposal.actionId,
    action: proposal.action || '',
    riskLevel: proposal.riskLevel || '',
    status: 'PENDING',
    summary: proposal.summary || '',
    changes: Array.isArray(proposal.changes) ? proposal.changes : [],
    impact: proposal.impact || {},
    expiresAt: proposal.expiresAt || null,
    conversationId: proposal.conversationId || null,
  };
}

// The chat response carries both halves of a proposal: `message.meta.proposals`
// (transcript-safe, no token) and `data.proposals` (token attached). Split them so
// the token can go to the in-memory map and nothing token-bearing can reach the
// message list, React state, browser storage or a log line.
export function splitProposals(liveProposals) {
  const rows = Array.isArray(liveProposals) ? liveProposals : [];
  const records = {};
  const tokens = {};
  for (const proposal of rows) {
    if (!proposal || !proposal.actionId) continue;
    records[proposal.actionId] = pendingRecordFromProposal(proposal);
    if (typeof proposal.confirmToken === 'string' && proposal.confirmToken) {
      tokens[proposal.actionId] = proposal.confirmToken;
    }
  }
  return { records, tokens };
}

// Backend rows win outright: they are the authority on what already happened.
export function mergeActionRecords(prev, rows) {
  const next = { ...(prev || {}) };
  for (const record of Array.isArray(rows) ? rows : []) {
    if (!record || !record.id) continue;
    next[record.id] = record;
  }
  return next;
}

// Seed proposals without ever downgrading an action the server moved on from.
export function seedPendingRecords(prev, records) {
  const next = { ...(prev || {}) };
  for (const [actionId, seed] of Object.entries(records || {})) {
    const existing = next[actionId];
    if (!existing || existing.status === 'PENDING') {
      next[actionId] = { ...existing, ...seed };
    }
  }
  return next;
}

// Ids whose action has reached a terminal state, so their caller can forget the
// token: a settled change can never be confirmed a second time.
export function settledActionIds(rows) {
  const ids = [];
  for (const record of Array.isArray(rows) ? rows : []) {
    if (record && record.id && isTerminal(record.status)) ids.push(record.id);
  }
  return ids;
}

// Which proposals still sit in the transcript awaiting a decision. Drives the
// countdown ticker so it only runs while a card is actually live.
export function pendingProposalIds(messages, actionRecords) {
  const ids = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || message.role !== 'ASSISTANT') continue;
    const proposals = message.meta && Array.isArray(message.meta.proposals) ? message.meta.proposals : [];
    for (const proposal of proposals) {
      if (!proposal || !proposal.actionId) continue;
      const record = (actionRecords || {})[proposal.actionId];
      if (!record || record.status === 'PENDING') ids.push(proposal.actionId);
    }
  }
  return ids;
}
