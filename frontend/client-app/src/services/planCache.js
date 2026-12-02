// Plan prefetching — extends the EXISTING Smart Data Persistence (SWR) cache.
// No second cache and no new dependency: entries are warmed through the same
// readCache/cachedFetch pair, under the exact key the Plan View reads, so a
// listing → Plan View navigation paints from cache instead of waiting on a
// fresh round-trip. Concurrent prefetch + navigation share ONE request because
// cachedFetch deduplicates in-flight keys.

import api from './api';
import { readCacheEntry, cachedFetch } from './smartCache';
import { isAuthenticated } from './authService';

// Same namespace/version as the Plan View. Kept in one place so the prefetch and
// the screen can never drift apart.
export const PLAN_DETAIL_KEY_VERSION = 'v1';

// A plan entry younger than this is served without an immediate revalidation.
// It is what stops a click right after a prefetch from firing a duplicate GET.
// Older entries still revalidate (the existing stale-while-revalidate flow).
export const PLAN_DETAIL_FRESH_MS = 60000;

export function planDetailCacheKey(planId, authed) {
  return `client::plandetail::${PLAN_DETAIL_KEY_VERSION}::${authed ? 'auth' : 'guest'}::${planId}`;
}

// Respect the device's data-saving signals: prefetching is optional traffic.
function canPrefetch() {
  if (typeof navigator === 'undefined') return false;
  if (navigator.onLine === false) return false;
  try {
    if (navigator.connection && navigator.connection.saveData) return false;
  } catch {
    /* unsupported connection API */
  }
  return true;
}

// Warm the Plan View data for one plan. Best-effort: failures are silent because
// the Plan View itself surfaces real errors and keeps its cached copy.
export function prefetchPlanDetail(planId) {
  if (!planId || !canPrefetch()) return;
  const authed = isAuthenticated();
  const key = planDetailCacheKey(planId, authed);
  const entry = readCacheEntry(key);
  if (entry && Date.now() - entry.ts < PLAN_DETAIL_FRESH_MS) return; // already warm

  const endpoint = authed ? `/client/plans/${planId}` : `/public/plans/${planId}`;
  // Metadata + media URLs only — images and videos keep their lazy loading.
  cachedFetch(key, async () => {
    const response = await api.get(endpoint);
    return { plan: response.data.plan };
  }).catch(() => { /* prefetch is optional; the Plan View handles errors */ });
}

// Warm the code-split route chunk so the Plan View mounts without the Suspense
// spinner. Vite resolves this to the same chunk App.jsx lazy-loads, so the
// module is fetched at most once.
let planChunkPromise = null;
export function prefetchPlanChunk() {
  if (!planChunkPromise) {
    planChunkPromise = import('../pages/PlanDetail').catch(() => {
      planChunkPromise = null; // allow a later retry
    });
  }
  return planChunkPromise;
}

// Intent prefetch: chunk first (cheap, shared) then the plan payload.
export function prefetchPlan(planId) {
  prefetchPlanChunk();
  prefetchPlanDetail(planId);
}
