// A single session-scoped order source. Deliberately does not hydrate payment
// alerts from the dashboard's persisted cache: the database is authoritative.
export const LEGACY_ORDER_ACK_KEY = 'gva::office::paymentOutcomes::v1';
export const ORDER_ALERT_SYNC_KEY = 'gva::order-alerts::dismissal';
export const ORDERS_CHANGED_EVENT = 'gva-orders-changed';
export const AUTH_CHANGED_EVENT = 'gva-auth-changed';

export function readClientOrderSession(storage) {
  try {
    const token = storage.getItem('token');
    const user = JSON.parse(storage.getItem('user') || 'null');
    const id = user?.id || user?._id;
    return token && user?.role === 'CLIENT' && id ? { id: String(id), token } : null;
  } catch { return null; }
}

export function notifyOrdersChanged() {
  window.dispatchEvent(new Event(ORDERS_CHANGED_EVENT));
}

const staleSession = () => Object.assign(new Error('Session changed'), { name: 'AbortError' });
const sameSession = (a, b) => a?.id === b?.id && a?.token === b?.token;

export function createOrderNotificationStore({ api, storage, getSession, now = Date.now, onDismiss = () => {} }) {
  let session = null;
  let generation = 0;
  let controller = new AbortController();
  let inflight = null;
  let reloadQueued = false;
  let lastAttempt = -Infinity;
  let revision = 0;
  const listeners = new Set();
  const dismissals = new Map();
  const dismissRequests = new Map();
  const patches = new Map();
  const empty = () => ({ identity: session?.id || null, generation, orders: [], ready: false, loading: false, error: '' });
  let state = empty();
  const emit = patch => {
    state = { ...state, ...patch };
    listeners.forEach(listener => listener());
  };
  const current = context => context.generation === generation && sameSession(context.session, getSession());
  const capture = () => ({ generation, session, signal: controller.signal });
  const assertCurrent = context => { if (!current(context)) throw staleSession(); };

  function syncSession() {
    const next = getSession();
    if (sameSession(session, next)) return false;
    controller.abort();
    controller = new AbortController();
    session = next;
    generation += 1;
    inflight = null;
    reloadQueued = false;
    lastAttempt = -Infinity;
    revision = 0;
    dismissals.clear();
    dismissRequests.clear();
    patches.clear();
    state = empty();
    emit({});
    return true;
  }

  function patchOrder(id, patch) {
    revision += 1;
    patches.set(id, { revision, patch: { ...patches.get(id)?.patch, ...patch } });
    emit({ orders: state.orders.map(order => order.id === id ? { ...order, ...patch } : order) });
  }

  function applyDismissal({ id, dismissedAt }, broadcast = false) {
    if (!id || !dismissedAt) return;
    dismissals.set(id, dismissedAt);
    patchOrder(id, { clientOrderAlertDismissedAt: dismissedAt });
    if (broadcast) onDismiss({ clientId: session.id, id, dismissedAt });
  }

  async function migrateLegacy(orders, context) {
    let acks;
    try { acks = JSON.parse(storage.getItem(LEGACY_ORDER_ACK_KEY) || '{}'); } catch { return; }
    if (!acks || typeof acks !== 'object' || Array.isArray(acks)) return;
    const owned = orders.filter(order => acks[order.id] === true && order.paymentMethod === 'UPI'
      && ['APPROVED', 'REJECTED'].includes(order.orderStatus)).slice(0, 50);
    const ids = owned.filter(order => !order.clientOrderAlertDismissedAt).map(order => order.id);
    let imported = owned.filter(order => order.clientOrderAlertDismissedAt)
      .map(order => ({ id: order.id, dismissedAt: order.clientOrderAlertDismissedAt }));
    if (ids.length) {
      assertCurrent(context);
      const response = await api.post('/client/orders/notification-dismissals/import', { orderIds: ids }, { signal: context.signal });
      assertCurrent(context);
      imported = imported.concat(response.data?.dismissals || []);
      if (ids.some(id => !imported.some(item => item.id === id && item.dismissedAt))) {
        throw new Error('Could not preserve previous dismissals. Please retry.');
      }
    }
    imported.forEach(item => applyDismissal(item));
    // Remove only confirmed owned IDs, preserving another account's old acks.
    try {
      const remaining = JSON.parse(storage.getItem(LEGACY_ORDER_ACK_KEY) || '{}');
      imported.forEach(({ id }) => { delete remaining[id]; });
      if (imported.length) storage.setItem(LEGACY_ORDER_ACK_KEY, JSON.stringify(remaining));
    } catch { /* Database acknowledgments already persisted; import is idempotent. */ }
  }

  function refresh({ force = false } = {}) {
    syncSession();
    if (!session) return Promise.resolve([]);
    if (inflight) {
      if (force) reloadQueued = true;
      return inflight;
    }
    if (!force && now() - lastAttempt < 30000) return Promise.resolve(state.orders);
    lastAttempt = now();
    const context = capture();
    const startedRevision = revision;
    emit({ loading: true });
    const request = (async () => {
      try {
        const response = await api.get('/client/orders', { signal: context.signal });
        assertCurrent(context);
        const orders = response.data?.orders;
        if (!Array.isArray(orders)) throw new Error('Could not load orders');
        await migrateLegacy(orders, context);
        assertCurrent(context);
        const merged = orders.map(order => {
          const local = patches.get(order.id);
          return {
            ...order,
            ...(local?.revision > startedRevision && order.orderStatus === 'PENDING_APPROVAL'
              && order.paymentStatus === 'PENDING' ? local.patch : {}),
            ...(dismissals.has(order.id) ? { clientOrderAlertDismissedAt: dismissals.get(order.id) } : {}),
          };
        });
        emit({ orders: merged, ready: true, error: '' });
        return merged;
      } catch (err) {
        if (current(context)) emit({
          error: err.response?.data?.error || err.message || 'Could not load orders',
          orders: state.orders.map(order => ({ ...order, paymentEligibility: { canPay: false, reason: 'WINDOW_UNAVAILABLE' } })),
        });
        throw err;
      } finally {
        if (current(context)) {
          inflight = null;
          emit({ loading: false });
          if (reloadQueued) {
            reloadQueued = false;
            refresh({ force: true }).catch(() => {});
          }
        }
      }
    })();
    inflight = request;
    return request;
  }

  function dismiss(id) {
    syncSession();
    const order = state.orders.find(item => item.id === id);
    if (!session || !order) return Promise.reject(staleSession());
    if (dismissRequests.has(id)) return dismissRequests.get(id);
    if (dismissals.has(id) || order.clientOrderAlertDismissedAt) return Promise.resolve();
    const context = capture();
    const request = (async () => {
      try {
        const response = await api.patch(`/client/orders/${encodeURIComponent(id)}/notification-dismissal`, {}, { signal: context.signal });
        assertCurrent(context);
        if (response.data?.id !== id || !response.data?.dismissedAt) throw new Error('Dismissal was not saved. Please retry.');
        applyDismissal(response.data, true);
      } finally {
        if (current(context)) dismissRequests.delete(id);
      }
    })();
    dismissRequests.set(id, request);
    return request;
  }

  async function paymentWindow(id) {
    syncSession();
    if (!session) throw staleSession();
    const context = capture();
    try {
      const response = await api.get(`/client/orders/${encodeURIComponent(id)}/payment-window`, { signal: context.signal });
      assertCurrent(context);
      if (response.data?.order?.id !== id || !response.data?.intent) throw new Error('Payment window unavailable');
      const order = response.data.order;
      const known = state.orders.find(item => item.id === id);
      // A delayed window response cannot undo a claim or a newer Admin decision.
      if (known && (known.orderStatus !== 'PENDING_APPROVAL' || known.paymentStatus !== 'PENDING'
        || (known.paymentClaimed && !order.paymentClaimed))) throw new Error('Order payment state changed. Please reopen details.');
      patchOrder(id, { paymentEligibility: order.paymentEligibility, paymentClaimed: order.paymentClaimed,
        orderStatus: order.status, paymentStatus: order.paymentStatus });
      return response.data;
    } catch (err) {
      if (!current(context)) throw staleSession();
      patchOrder(id, { paymentEligibility: { canPay: false, reason: 'WINDOW_UNAVAILABLE' } });
      throw err;
    }
  }

  async function claimPayment(id) {
    syncSession();
    if (!session) throw staleSession();
    const context = capture();
    const response = await api.post(`/client/orders/${encodeURIComponent(id)}/payment-claim`, {}, { signal: context.signal })
      .catch(err => { if (!current(context)) throw staleSession(); throw err; });
    assertCurrent(context);
    const order = response.data?.order;
    if (!order || order.id !== id) throw new Error('Payment confirmation was not saved');
    patchOrder(id, { paymentClaimed: order.paymentClaimed, paymentStatus: order.paymentStatus,
      orderStatus: order.status, paymentEligibility: { canPay: false, reason: 'AWAITING_VERIFICATION' } });
    return order;
  }

  return {
    getSnapshot: () => state,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    syncSession, refresh, dismiss, paymentWindow, claimPayment,
    receiveDismissal: event => {
      syncSession();
      if (session && event?.clientId === session.id) applyDismissal(event);
    },
  };
}
