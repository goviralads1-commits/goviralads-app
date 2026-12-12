import React, { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import api from '../services/api';
import { useLocation } from 'react-router-dom';
import {
  AUTH_CHANGED_EVENT, ORDERS_CHANGED_EVENT, ORDER_ALERT_SYNC_KEY,
  createOrderNotificationStore, readClientOrderSession,
} from '../services/orderNotifications';
import { paymentUnavailableMessage } from '../utils/pendingPlanPayments';

const OrderNotificationsContext = createContext(null);
export const useOrderNotifications = () => useContext(OrderNotificationsContext);

// Storage is optional; permanent dismissal still works when it is unavailable.
const storage = {
  getItem: key => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
};

export function OrderNotificationsProvider({ children }) {
  const { pathname } = useLocation();
  const [store] = useState(() => {
    const instance = createOrderNotificationStore({
      api, storage, getSession: () => readClientOrderSession(storage),
      onDismiss: event => {
        try { storage.setItem(ORDER_ALERT_SYNC_KEY, JSON.stringify(event)); } catch { /* Server remains authoritative. */ }
      },
    });
    instance.syncSession();
    return instance;
  });
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);

  // Navigation only revalidates stale data; rapid route changes reuse the same request.
  useEffect(() => { store.refresh().catch(() => {}); }, [pathname, store]);

  useEffect(() => {
    const refresh = () => { store.refresh().catch(() => {}); };
    const authChanged = () => { store.syncSession(); refresh(); };
    const ordersChanged = () => { store.refresh({ force: true }).catch(() => {}); };
    const visibility = () => { if (document.visibilityState === 'visible') refresh(); };
    const onStorage = event => {
      if (!event.key || event.key === 'token' || event.key === 'user') authChanged();
      if (event.key === ORDER_ALERT_SYNC_KEY && event.newValue) {
        try { store.receiveDismissal(JSON.parse(event.newValue)); } catch { /* Ignore malformed cross-tab messages. */ }
      }
    };
    let pushTimer;
    const onPush = event => {
      const data = event.detail?.data || {};
      // An approval can link to a task, so include ORDER_APPROVED/NEW_UPDATE.
      if (data.orderId || /order|new_update/i.test(data.type || '')) {
        clearTimeout(pushTimer);
        pushTimer = setTimeout(ordersChanged, 100);
      }
    };
    authChanged();
    window.addEventListener(AUTH_CHANGED_EVENT, authChanged);
    window.addEventListener(ORDERS_CHANGED_EVENT, ordersChanged);
    window.addEventListener('storage', onStorage);
    window.addEventListener('gva-fcm-message', onPush);
    window.addEventListener('online', ordersChanged);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener(AUTH_CHANGED_EVENT, authChanged);
      window.removeEventListener(ORDERS_CHANGED_EVENT, ordersChanged);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('gva-fcm-message', onPush);
      clearTimeout(pushTimer);
      window.removeEventListener('online', ordersChanged);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [store]);

  // Account changes reset all private presentation state before the next paint.
  return <OrderSession key={snapshot.generation} store={store} snapshot={snapshot}>{children}</OrderSession>;
}

function OrderSession({ store, snapshot, children }) {
  const [windowData, setWindowData] = useState(null);
  const [openingId, setOpeningId] = useState('');
  const [busyId, setBusyId] = useState('');
  const [notice, setNotice] = useState('');
  const [claimBusy, setClaimBusy] = useState(false);
  const [resumeBusy, setResumeBusy] = useState(false);
  const [clock, setClock] = useState(0);
  const resumeLock = useRef(false);
  const [blocked, setBlocked] = useState(false);
  const openLock = useRef(false);
  const claimLock = useRef(false);
  const blockers = useRef(new Set());
  const presented = useRef(new Set());

  const pausePopups = React.useCallback((key, paused) => {
    if (paused) blockers.current.add(key); else blockers.current.delete(key);
    setBlocked(blockers.current.size > 0);
  }, []);

  // One local boundary timer updates every Pay Now control without API polling.
  useEffect(() => {
    const now = Date.now();
    const deadlines = snapshot.orders.filter(order => order.paymentEligibility?.canPay)
      .map(order => new Date(order.paymentEligibility.expiresAt).getTime()).filter(time => time > now);
    if (!deadlines.length) return;
    const timer = setTimeout(() => setClock(value => value + 1), Math.min(2147483647, Math.min(...deadlines) - now + 1));
    return () => clearTimeout(timer);
  }, [snapshot.orders, clock]);

  useEffect(() => {
    if (!windowData) return;
    const order = snapshot.orders.find(item => item.id === windowData.order.id);
    if (!order || (order.clientOrderAlertDismissedAt || null) !== windowData.dismissalAtOpen
      || order.orderStatus !== 'PENDING_APPROVAL' || order.paymentStatus !== 'PENDING') {
      setWindowData(null);
    } else if ((order.paymentClaimed && !windowData.order.paymentClaimed)
      || (order.paymentEligibility?.canPay !== true && windowData.intent.upiUri)) {
      setWindowData(prev => prev && ({ ...prev, intent: { ...prev.intent, upiUri: null },
        order: { ...prev.order, paymentClaimed: order.paymentClaimed,
          paymentEligibility: order.paymentEligibility || { canPay: false, reason: 'WINDOW_UNAVAILABLE' } } }));
    }
  }, [snapshot.orders, windowData]);

  const openPaymentWindow = async order => {
    if (openLock.current) return false;
    openLock.current = true;
    const dismissalAtOpen = store.getSnapshot().orders.find(item => item.id === order.id)?.clientOrderAlertDismissedAt || null;
    setOpeningId(order.id);
    setNotice('');
    try {
      const data = await store.paymentWindow(order.id);
      presented.current.add(order.id);
      setWindowData({ ...data, dismissalAtOpen });
      return true;
    } catch (err) {
      if (err.name !== 'AbortError') {
        setNotice(err.response?.data?.error || 'Could not open payment details. Please retry.');
        store.refresh({ force: true }).catch(() => {});
      }
      return false;
    } finally {
      openLock.current = false;
      setOpeningId('');
    }
  };

  const resumePayment = async () => {
    if (!windowData || resumeLock.current) return null;
    resumeLock.current = true;
    setResumeBusy(true);
    try {
      const data = await store.paymentWindow(windowData.order.id);
      setWindowData(prev => prev && ({ ...prev, ...data }));
      if (!data.order.paymentEligibility?.canPay || !data.intent.upiUri
        || new Date(data.order.paymentEligibility.expiresAt).getTime() <= Date.now()) {
        throw new Error(paymentUnavailableMessage(data.order.paymentEligibility?.reason));
      }
      return data.intent.upiUri;
    } catch (err) {
      setWindowData(prev => prev && ({ ...prev, intent: { ...prev.intent, upiUri: null },
        order: { ...prev.order, paymentEligibility: { canPay: false, reason: 'WINDOW_UNAVAILABLE' } } }));
      if (err.name !== 'AbortError') {
        setNotice(err.response?.data?.error || err.message || 'Payment window unavailable.');
        store.refresh({ force: true }).catch(() => {});
      }
      throw err;
    } finally {
      resumeLock.current = false;
      setResumeBusy(false);
    }
  };

  const claimPayment = async () => {
    if (!windowData || claimLock.current) return false;
    claimLock.current = true;
    setClaimBusy(true);
    try {
      const order = await store.claimPayment(windowData.order.id);
      if (order.status !== 'PENDING_APPROVAL' || order.paymentStatus !== 'PENDING') setWindowData(null);
      else setWindowData(prev => prev && ({ ...prev, intent: { ...prev.intent, upiUri: null },
        order: { ...prev.order, ...order, paymentEligibility: { canPay: false, reason: 'AWAITING_VERIFICATION' } } }));
      return true;
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      store.refresh({ force: true }).catch(() => {});
      throw new Error(err.response?.data?.error || 'Could not save your payment confirmation.');
    } finally {
      claimLock.current = false;
      setClaimBusy(false);
    }
  };

  const dismiss = async id => {
    setBusyId(id);
    setNotice('');
    try {
      await store.dismiss(id);
      setWindowData(prev => prev?.order.id === id ? null : prev);
      return true;
    } catch (err) {
      if (err.name !== 'AbortError') setNotice(err.response?.data?.error || err.message || 'Dismissal was not saved. Please retry.');
      return false;
    } finally { setBusyId(''); }
  };

  const value = { ...snapshot, refreshOrders: store.refresh, getOrderPaymentWindow: store.paymentWindow, dismiss, windowData,
    openPaymentWindow, resumePayment, claimPayment, claimBusy, resumeBusy, openingId, busyId, clock,
    notice, clearNotice: () => setNotice(''), closePaymentWindow: () => setWindowData(null),
    blocked, pausePopups, presented };
  return <OrderNotificationsContext.Provider value={value}>{children}</OrderNotificationsContext.Provider>;
}
