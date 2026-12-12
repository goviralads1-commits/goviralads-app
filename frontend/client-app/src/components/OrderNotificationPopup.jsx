import React, { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useOrderNotifications } from '../context/OrderNotificationsContext';
import UpiRechargePanel from './UpiRechargePanel';
import { canPayOrder, describeOrderPlans, formatPendingAmount, paymentUnavailableMessage,
  selectPendingUpiPlanOrders, selectRecentUpiOutcomes } from '../utils/pendingPlanPayments';

const button = { padding: '10px 14px', borderRadius: '10px', border: '1px solid #e2e8f0',
  background: '#fff', color: '#475569', fontSize: '13px', fontWeight: 700, cursor: 'pointer' };
const noopPay = () => false; // Resuming an existing order NEVER records another attempt.

export default function OrderNotificationPopup() {
  const state = useOrderNotifications();
  const navigate = useNavigate();
  const location = useLocation();
  const [activeId, setActiveId] = useState(null);
  const [otherDialog, setOtherDialog] = useState(false);
  const [visibleTab, setVisibleTab] = useState(document.visibilityState === 'visible');
  const dialog = useRef(null);
  const { orders, ready, identity, windowData, presented, blocked, notice, busyId, openingId, claimBusy, resumeBusy } = state;

  useEffect(() => {
    let frame = null;
    const check = () => {
      frame = null;
      setOtherDialog(Boolean(document.querySelector('[data-order-alert-blocker], [role="dialog"]:not([data-order-notification-dialog])')));
    };
    const observer = new MutationObserver(() => {
      if (frame === null) frame = requestAnimationFrame(check);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const visibility = () => setVisibleTab(document.visibilityState === 'visible');
    check();
    document.addEventListener('visibilitychange', visibility);
    return () => { observer.disconnect(); if (frame !== null) cancelAnimationFrame(frame); document.removeEventListener('visibilitychange', visibility); };
  }, []);

  const candidates = ready ? [...selectPendingUpiPlanOrders(orders),
    ...selectRecentUpiOutcomes(orders)] : [];
  const active = candidates.find(order => order.id === activeId);
  const allowed = identity && ready && visibleTab && !blocked && !otherDialog
    && !['/login', '/register', '/unauthorized'].includes(location.pathname);

  useEffect(() => {
    if (!allowed || windowData || openingId
      || document.querySelector('[data-order-alert-blocker], [role="dialog"]:not([data-order-notification-dialog])')) return;
    if (activeId && candidates.some(order => order.id === activeId)) return;
    const next = candidates.find(order => !presented.current.has(order.id));
    if (next) presented.current.add(next.id);
    setActiveId(next?.id || null);
  }, [allowed, orders, activeId, windowData, openingId, presented]);

  const displayId = allowed ? (windowData?.order.id || active?.id) : null;
  const busy = Boolean(busyId || openingId || claimBusy || resumeBusy);
  const close = () => { if (displayId && !busy) state.dismiss(displayId); };
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    if (!displayId) return;
    const previous = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialog.current?.querySelector('button')?.focus();
    const onKey = event => {
      if (event.key === 'Escape') { event.preventDefault(); closeRef.current(); }
      if (event.key === 'Tab') {
        const controls = dialog.current?.querySelectorAll('button:not(:disabled), a[href], [tabindex="0"]');
        if (!controls?.length) { event.preventDefault(); return; }
        const first = controls[0], last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => { document.body.style.overflow = previousOverflow; window.removeEventListener('keydown', onKey); previous?.focus?.(); };
  }, [displayId]);

  if (!displayId) return null;
  const rejected = active?.orderStatus === 'REJECTED';
  const approved = active?.orderStatus === 'APPROVED';
  const payable = active && canPayOrder(active);
  const title = windowData ? 'Order payment details' : rejected ? 'Order Not Approved'
    : approved ? 'Order Approved' : active.paymentClaimed ? 'Awaiting Payment Verification' : 'Order Payment Pending';

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 1199, padding: '16px', display: 'flex',
      alignItems: 'center', justifyContent: 'center', background: 'rgba(15,23,42,0.55)' }}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="order-notification-title" data-order-notification-dialog
        style={{ background: '#fff', borderRadius: '18px', padding: '20px', width: '100%', maxWidth: '430px',
          maxHeight: '90vh', overflowY: 'auto', boxShadow: '0 24px 60px rgba(15,23,42,0.28)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', justifyContent: 'space-between', marginBottom: '14px' }}>
          <h2 id="order-notification-title" style={{ fontSize: '17px', color: rejected ? '#991b1b' : '#0f172a', margin: 0 }}>{title}</h2>
          <button type="button" aria-label="Dismiss this order notification permanently" disabled={busy} onClick={close} style={button}>×</button>
        </div>
        {windowData ? (
          <UpiRechargePanel key={windowData.order.id} purpose="PLAN_PURCHASE" initialMethod="UPI"
            intent={windowData.intent} paidRequest={windowData.order} submitting={busy}
            error={notice} onPay={noopPay} onBack={close} onDone={close}
            onPaymentClaimed={state.claimPayment} paymentClaimed={Boolean(windowData.order.paymentClaimed)}
            paymentEligibility={windowData.order.paymentEligibility} onResumePayment={state.resumePayment} />
        ) : (
          <>
            <p style={{ fontSize: '14px', fontWeight: 700, color: '#334155' }}>{describeOrderPlans(active)} · {formatPendingAmount(active.totalAmount)}</p>
            <p style={{ fontSize: '12px', color: '#64748b', overflowWrap: 'anywhere' }}>{active.orderId}</p>
            <p style={{ fontSize: '13px', lineHeight: 1.6, color: '#475569' }}>
              {rejected ? `This order was rejected.${active.rejectionReason ? ` Reason: ${active.rejectionReason}` : ''}`
                : approved ? 'Admin approved this order. No further payment is needed.'
                : payable ? 'Payment has not been verified. If you already transferred this amount, choose “I’ve paid” in the payment details. Do not pay twice.'
                  : paymentUnavailableMessage(active.paymentClaimed ? 'AWAITING_VERIFICATION'
                    : active.paymentEligibility?.canPay ? 'WINDOW_EXPIRED' : active.paymentEligibility?.reason)}
            </p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '18px' }}>
              <button type="button" disabled={busy} style={button} onClick={close}>{busyId ? 'Saving…' : 'Dismiss'}</button>
              <button type="button" disabled={busy} style={button} onClick={() => {
                state.clearNotice(); setActiveId(null); navigate(`/orders?orderId=${encodeURIComponent(active.id)}`);
              }}>View order</button>
              {!rejected && !approved && <button type="button" disabled={busy} style={{ ...button, background: '#4f46e5', color: '#fff', borderColor: '#4f46e5' }}
                onClick={async () => { if (await state.openPaymentWindow(active)) setActiveId(null); }}>
                {openingId ? 'Opening…' : payable ? 'Pay Now' : 'View details'}
              </button>}
            </div>
          </>
        )}
        {notice && <p role="alert" style={{ color: '#dc2626', fontSize: '12px', lineHeight: 1.5 }}>{notice}</p>}
        <p style={{ fontSize: '11px', color: '#94a3b8', marginBottom: 0 }}>Dismiss or × permanently hides this order’s alert, not the order itself.</p>
      </div>
    </div>
  );
}
