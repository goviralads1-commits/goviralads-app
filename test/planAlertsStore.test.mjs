// Guards the shared "Notify Me" view store used by the Plan Listing and the Plan
// Detail. It must stay a thin, client-scoped view over the EXISTING Plan
// Availability Subscription: one record per plan, no duplicated subscription
// lifecycle, and no stale read overwriting a choice the client just made.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  subscribeToPlanAlerts,
  getPlanAlertVersion,
  hasPlanAlertState,
  isPlanAlertSubscribed,
  setPlanAlertSubscribed,
  hydratePlanAlert,
} from '../frontend/client-app/src/services/planAlerts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

test('an unknown plan is reported as OFF until the server payload says otherwise', () => {
  assert.equal(hasPlanAlertState('unknown-plan'), false);
  assert.equal(isPlanAlertSubscribed('unknown-plan'), false);
});

test('hydrating from the plan payload adopts the server verdict', () => {
  hydratePlanAlert('plan-hydrate-1', { availabilitySubscription: { subscribed: true } });
  assert.equal(hasPlanAlertState('plan-hydrate-1'), true);
  assert.equal(isPlanAlertSubscribed('plan-hydrate-1'), true);

  hydratePlanAlert('plan-hydrate-2', { availabilitySubscription: { subscribed: false } });
  assert.equal(isPlanAlertSubscribed('plan-hydrate-2'), false);
});

test('a payload without an explicit subscription flag never invents a state', () => {
  hydratePlanAlert('plan-no-flag', { title: 'Plan' });
  hydratePlanAlert('plan-null-flag', { availabilitySubscription: null });
  hydratePlanAlert('plan-string-flag', { availabilitySubscription: { subscribed: 'yes' } });
  ['plan-no-flag', 'plan-null-flag', 'plan-string-flag'].forEach((planId) => {
    assert.equal(hasPlanAlertState(planId), false, `${planId} stays unknown`);
  });
});

test('onlyIfUnknown never overwrites a known value', () => {
  hydratePlanAlert('plan-known', { availabilitySubscription: { subscribed: true } });
  hydratePlanAlert('plan-known', { availabilitySubscription: { subscribed: false } }, { onlyIfUnknown: true });
  assert.equal(isPlanAlertSubscribed('plan-known'), true, 'background read keeps the known ON');
});

test('a local choice survives a read that was already in flight', () => {
  setPlanAlertSubscribed('plan-race', true);
  // The read below started before the toggle was answered by the server.
  hydratePlanAlert('plan-race', { availabilitySubscription: { subscribed: false } });
  hydratePlanAlert('plan-race', { availabilitySubscription: { subscribed: false } }, { onlyIfUnknown: true });
  assert.equal(isPlanAlertSubscribed('plan-race'), true, 'the client choice wins');
});

test('a choice is scoped to this exact plan', () => {
  setPlanAlertSubscribed('plan-scope-a', true);
  assert.equal(isPlanAlertSubscribed('plan-scope-a'), true);
  assert.equal(hasPlanAlertState('plan-scope-b'), false);
  assert.equal(isPlanAlertSubscribed('plan-scope-b'), false);

  setPlanAlertSubscribed('plan-scope-b', true);
  setPlanAlertSubscribed('plan-scope-a', false);
  assert.equal(isPlanAlertSubscribed('plan-scope-a'), false);
  assert.equal(isPlanAlertSubscribed('plan-scope-b'), true, 'plan B is untouched by plan A');
});

test('ON then OFF is reflected and subscribers are notified once per change', () => {
  const seen = [];
  const unsubscribe = subscribeToPlanAlerts(() => seen.push(getPlanAlertVersion()));
  const before = getPlanAlertVersion();

  setPlanAlertSubscribed('plan-events', true);
  assert.ok(getPlanAlertVersion() > before, 'version advances');
  assert.equal(seen.length, 1);

  setPlanAlertSubscribed('plan-events', true); // same value — no redundant render
  assert.equal(seen.length, 1);

  setPlanAlertSubscribed('plan-events', false);
  assert.equal(seen.length, 2);
  assert.equal(isPlanAlertSubscribed('plan-events'), false);

  unsubscribe();
  setPlanAlertSubscribed('plan-events', true);
  assert.equal(seen.length, 2, 'unsubscribed listener is not called');
});

test('the store never calls the API or touches booking and delivery logic', () => {
  const source = read('frontend', 'client-app', 'src', 'services', 'planAlerts.js');
  // Comments legitimately describe the API, so only executable code is checked.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /\bapi\.(get|post|put|patch|delete)\b/, 'no API call lives in the view store');
  assert.doesNotMatch(code, /\bfetch\(|axios|availability-subscription/, 'no API call lives in the view store');
  assert.doesNotMatch(code, /booking|capacity|slots?Booked|notificationService/i,
    'no booking/capacity/delivery logic is duplicated');
  assert.match(code, /getCacheIdentity/, 'the record is keyed by the authenticated identity');
  assert.match(code, /gva-auth-changed/, 'the record follows login/logout');
  assert.match(code, /availabilitySubscription/, 'values are seeded from the existing payload');
});

test('both surfaces share the store and the existing subscription endpoint', () => {
  const listing = read('frontend', 'client-app', 'src', 'pages', 'Plans.jsx');
  const detail = read('frontend', 'client-app', 'src', 'pages', 'PlanDetail.jsx');

  [listing, detail].forEach((source) => {
    assert.match(source, /services\/planAlerts/, 'reads the shared store');
    assert.match(source, /\/client\/plans\/\$\{planId\}\/availability-subscription/, 'uses the existing API');
    assert.match(source, /enabled: next|enabled: false/, 'sends the enabled flag');
    assert.doesNotMatch(source, /new Notification|Notification\.requestPermission/, 'no second notification system');
  });

  // The listing resolves the flag from the detail endpoint the Plan Detail uses.
  assert.match(listing, /hydratePlanAlert\(planId, /);
  assert.match(detail, /hydratePlanAlert\(planId, p\.plan, options\)/);
});

test('every full plan is resolved before the card can claim OFF', () => {
  const listing = read('frontend', 'client-app', 'src', 'pages', 'Plans.jsx');

  // No silent cap: a cap leaves the plans past it showing OFF to a client who is
  // actually subscribed. All full plans must be read.
  assert.doesNotMatch(listing, /\.slice\(0,\s*6\)/, 'no 6-plan hydration cap');
  assert.match(listing, /resolvingAlertIds/, 'a pending plan is tracked');
  assert.match(
    listing,
    /const alertResolving = authed && isFull && !hasPlanAlertState\(planKey\) && resolvingAlertIds\.has\(planKey\)/,
    'pending is distinguished from OFF'
  );
  assert.match(listing, /disabled=\{alertResolving \|\| alertBusyId === planKey\}/, 'pending switch is not clickable');
  assert.match(listing, /is-resolving/, 'pending switch has its own look');
  assert.match(listing, /Checking alert status/, 'pending is labelled, not described as off');
  assert.match(listing, /Math\.min\(3, queue\.length\)/, 'reads run three at a time');
});
