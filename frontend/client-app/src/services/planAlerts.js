// Shared view state for the EXISTING Plan Availability Subscription ("Notify
// Me") feature.
//
// The marketplace list endpoint deliberately does not carry the subscription
// flag, so the Plan List and the Plan Detail would otherwise disagree after a
// toggle. This module keeps ONE record per authenticated client + plan that
// both screens read and write. It stores presentation state only: every value
// is seeded from the existing availability-subscription API (or its cached plan
// payload), and no notification, booking or capacity logic is duplicated here.
//
// Guarantees
//  • Identity scoped — the record is keyed by the same authenticated client id
//    the SWR cache uses, and it is dropped on logout / account switch.
//  • One source of truth per plan — the plan id is the only key, so toggling a
//    Plan can never affect another Plan or another client.
//  • Never older-over-newer — a plan read that was already in flight when the
//    client toggled cannot undo that fresh choice (short local-write hold).
//  • Mobile safe — storage failures (private mode / quota) fall back to memory.

import { useSyncExternalStore } from 'react';
import { getCacheIdentity } from './smartCache.js';

const STORAGE_PREFIX = 'gva_plan_alerts_v1';
// A server read that started before a local choice must not overwrite it.
const LOCAL_WRITE_HOLD_MS = 5000;

const listeners = new Set();
let activeClientId = null;
let entries = new Map(); // planId -> boolean
const localWrites = new Map(); // planId -> timestamp of the last local choice
let version = 0;

function readIdentity() {
  try {
    return getCacheIdentity();
  } catch {
    return null;
  }
}

function storageKey(clientId) {
  return `${STORAGE_PREFIX}::${clientId}`;
}

function load(clientId) {
  const map = new Map();
  if (!clientId) return map;
  try {
    const raw = localStorage.getItem(storageKey(clientId));
    if (!raw) return map;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return map;
    Object.keys(parsed).forEach((planId) => {
      if (typeof parsed[planId] === 'boolean') map.set(String(planId), parsed[planId]);
    });
  } catch {
    // Storage unavailable — the in-memory copy stays authoritative.
  }
  return map;
}

function persist() {
  if (!activeClientId) return;
  try {
    const plain = {};
    entries.forEach((value, planId) => { plain[planId] = value; });
    localStorage.setItem(storageKey(activeClientId), JSON.stringify(plain));
  } catch {
    // Quota / private mode: keep the memory copy for this session.
  }
}

function emit() {
  version += 1;
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // A subscriber must never break the store for the other screens.
    }
  });
}

function adoptIdentity(identity) {
  if (activeClientId && activeClientId !== identity) {
    // Logout / account switch: the previous client's record must not survive.
    try { localStorage.removeItem(storageKey(activeClientId)); } catch { /* ignore */ }
  }
  activeClientId = identity;
  entries = load(identity);
  localWrites.clear();
  emit();
}

function apply(planId, subscribed) {
  const id = String(planId);
  const next = subscribed === true;
  if (entries.get(id) === next) return;
  entries.set(id, next);
  persist();
  emit();
}

export function subscribeToPlanAlerts(listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// Stable snapshot for useSyncExternalStore — components re-render whenever any
// plan's subscription changes and then read the per-plan value below.
export function getPlanAlertVersion() {
  return version;
}

// True only when THIS client has an explicit (known) value for THIS plan.
export function hasPlanAlertState(planId) {
  return Boolean(planId) && entries.has(String(planId));
}

export function isPlanAlertSubscribed(planId) {
  return planId ? entries.get(String(planId)) === true : false;
}

// Record a choice the client just made through the existing API.
export function setPlanAlertSubscribed(planId, subscribed) {
  if (!planId) return;
  localWrites.set(String(planId), Date.now());
  apply(planId, subscribed);
}

// Seed from the authoritative plan payload returned by the detail endpoint (or
// its cache). `onlyIfUnknown` is used by the listing's background resolution so
// it can never fight a toggle the client just made on the card.
export function hydratePlanAlert(planId, plan, options) {
  const subscribed = plan?.availabilitySubscription?.subscribed;
  if (!planId || typeof subscribed !== 'boolean') return;
  const id = String(planId);
  const writtenAt = localWrites.get(id);
  if (writtenAt && Date.now() - writtenAt < LOCAL_WRITE_HOLD_MS) return;
  if (options?.onlyIfUnknown && entries.has(id)) return;
  apply(id, subscribed);
}

// Reactive accessor for components: subscribing here makes the calling screen
// re-render whenever the same client's subscription changes anywhere else.
export function usePlanAlerts() {
  useSyncExternalStore(subscribeToPlanAlerts, getPlanAlertVersion, getPlanAlertVersion);
  return {
    isSubscribed: isPlanAlertSubscribed,
    hasState: hasPlanAlertState,
  };
}

activeClientId = readIdentity();
entries = load(activeClientId);

if (typeof window !== 'undefined') {
  window.addEventListener('gva-auth-changed', () => adoptIdentity(readIdentity()));
}

export default usePlanAlerts;
