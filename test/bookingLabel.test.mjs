import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  bookingUnavailableLabel,
  BOOKING_UNAVAILABLE_LABEL,
} from '../frontend/client-app/src/utils/bookingLabel.js';

const read = (relativePath) =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');

test('the default booking status is displayed as "Slot Full"', () => {
  assert.equal(BOOKING_UNAVAILABLE_LABEL, 'Slot Full');
  assert.equal(bookingUnavailableLabel('Slots Booked'), 'Slot Full');
  assert.equal(bookingUnavailableLabel('  slots booked '), 'Slot Full');
  assert.equal(bookingUnavailableLabel(''), 'Slot Full');
  assert.equal(bookingUnavailableLabel(null), 'Slot Full');
  assert.equal(bookingUnavailableLabel(undefined), 'Slot Full');
});

test('an Admin-configured status text is preserved verbatim', () => {
  assert.equal(bookingUnavailableLabel('Fully booked for today'), 'Fully booked for today');
  assert.equal(bookingUnavailableLabel('Temporarily paused'), 'Temporarily paused');
});

test('the listing card and the plan detail render the mapped label', () => {
  const listing = read('../frontend/client-app/src/pages/Plans.jsx');
  const detail = read('../frontend/client-app/src/pages/PlanDetail.jsx');

  assert.match(listing, /bookingUnavailableLabel\(plan\.booking\?\.statusText\)/);
  assert.match(detail, /bookingUnavailableLabel\(plan\.booking\.statusText\)/);

  // The old default literal must no longer be rendered directly.
  assert.doesNotMatch(listing, /statusText \|\| 'Slots Booked'/);
  assert.doesNotMatch(detail, /statusText \|\| 'Slots Booked'/);
});

test('both surfaces share the existing availability-subscription endpoint', () => {
  const listing = read('../frontend/client-app/src/pages/Plans.jsx');
  const detail = read('../frontend/client-app/src/pages/PlanDetail.jsx');

  const endpoint = /\/client\/plans\/\$\{planId\}\/availability-subscription/;
  assert.match(listing, endpoint);
  assert.match(detail, endpoint);
  // No second notification system: the shared view store is the only addition.
  assert.match(listing, /services\/planAlerts/);
  assert.match(detail, /services\/planAlerts/);
});
