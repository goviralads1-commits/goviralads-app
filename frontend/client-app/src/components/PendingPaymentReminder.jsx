import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../services/api';
import UpiRechargePanel from './UpiRechargePanel';
import {
  describeOrderPlans,
  formatPendingAmount,
  selectPendingUpiPlanOrders,
  selectRecentUpiOutcomes,
} from '../utils/pendingPlanPayments';

// Only Admin decisions are remembered locally, and only so a resolved
// confirmation does not repeat. Nothing here can hide an unresolved payment:
// the pending card is always derived from the server's order list.
const OUTCOME_ACK_KEY = 'gva::office::paymentOutcomes::v1';

const readOutcomeAcks = () => {
  try {
    const parsed = JSON.parse(localStorage.getItem(OUTCOME_ACK_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};

const writeOutcomeAck = (orderId) => {
  try {
    const next = { ...readOutcomeAcks(), [orderId]: true };
    const entries = Object.entries(next).slice(-50);
    localStorage.setItem(OUTCOME_ACK_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Storage unavailable: the confirmation simply shows again next visit.
  }
};

// The payment attempt already exists for these orders, so the panel never needs
// to record another one. Kept as a guard in case a future render path asks.
const noopPay = () => false;

const PendingPaymentReminder = ({ orders, onOrdersChanged }) => {
  const navigate = useNavigate();
  const pending = useMemo(() => selectPendingUpiPlanOrders(orders), [orders]);
  const [acks, setAcks] = useState(() => readOutcomeAcks());
  // Collapsing is deliberately in-memory only, so the reminder comes back
  // expanded on the next Office visit instead of being dismissed forever.
  const [collapsed, setCollapsed] = useState(false);
  const [windowData, setWindowData] = useState(null);
  const [loadingOrderId, setLoadingOrderId] = useState('');
  const [notice, setNotice] = useState('');
  const [claimBusy, setClaimBusy] = useState(false);
  const lastRefreshRef = useRef(0);

  const outcomes = useMemo(
    () => selectRecentUpiOutcomes(orders).filter((order) => !acks[order.id]),
    [orders, acks]
  );

  // Admin decisions happen elsewhere, so an unresolved reminder re-checks the
  // existing order list once when the tab becomes visible again. No polling and
  // no extra request while nothing is pending.
  useEffect(() => {
    if (pending.length === 0) return undefined;
    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastRefreshRef.current < 10000) return;
      lastRefreshRef.current = now;
      onOrdersChanged?.();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [pending.length, onOrdersChanged]);

  const closeWindow = useCallback(() => {
    setWindowData(null);
    setNotice('');
    setClaimBusy(false);
  }, []);

  useEffect(() => {
    if (!windowData) return undefined;
    const handleKey = (event) => {
      if (event.key === 'Escape') closeWindow();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [windowData, closeWindow]);

  // If Admin decides while this panel is open, close it instead of leaving a
  // stale payment screen behind. The resolved confirmation then takes over.
  useEffect(() => {
    if (!windowData) return;
    const current = (Array.isArray(orders) ? orders : []).find((order) => order.id === windowData.order.id);
    if (current && (current.paymentStatus !== 'PENDING' || current.orderStatus !== 'PENDING_APPROVAL')) {
      closeWindow();
    }
  }, [orders, windowData, closeWindow]);

  const openPaymentWindow = async (order) => {
    if (loadingOrderId) return;
    setNotice('');
    setLoadingOrderId(order.id);
    try {
      const response = await api.get(`/client/orders/${order.id}/payment-window`);
      if (!response.data?.intent?.upiUri) throw new Error('Payment window unavailable');
      setWindowData(response.data);
    } catch (err) {
      setNotice(err.response?.data?.error || 'This payment could not be reopened. Please check your Orders page.');
      // The order may have just been approved or rejected: one re-read drops the
      // stale row instead of leaving a dead "Complete Payment" action.
      onOrdersChanged?.();
    } finally {
      setLoadingOrderId('');
    }
  };

  const claimPaid = async () => {
    if (!windowData || claimBusy) return false;
    setClaimBusy(true);
    try {
      const response = await api.post(`/client/orders/${windowData.order.id}/payment-claim`);
      const freshOrder = response.data?.order;
      // Admin may have decided at the same moment: never show a stale payment
      // screen for an order that is no longer awaiting payment.
      if (freshOrder && (freshOrder.paymentStatus !== 'PENDING' || freshOrder.status !== 'PENDING_APPROVAL')) {
        setWindowData(null);
        await onOrdersChanged?.();
        return true;
      }
      if (freshOrder) {
        setWindowData((prev) => (prev ? { ...prev, order: { ...prev.order, ...freshOrder } } : prev));
      }
      await onOrdersChanged?.();
      return true;
    } catch (err) {
      onOrdersChanged?.();
      if (err.response?.status === 409) {
        // The order was just approved or rejected, so the claim no longer applies.
        setWindowData(null);
        return true;
      }
      throw new Error(err.response?.data?.error || 'Could not save your confirmation. Please try again.');
    } finally {
      setClaimBusy(false);
    }
  };

  const handleDone = () => {
    closeWindow();
    onOrdersChanged?.();
  };

  const acknowledgeOutcome = (order) => {
    writeOutcomeAck(order.id);
    setAcks((prev) => ({ ...prev, [order.id]: true }));
  };

  if (pending.length === 0 && outcomes.length === 0) return null;

  const collapsedTotal = pending.reduce((sum, order) => sum + Number(order.totalAmount || 0), 0);

  return (
    <div style={{ marginBottom: '24px' }}>
      {outcomes.map((order) => {
        const approved = order.orderStatus === 'APPROVED';
        return (
          <div
            key={order.id}
            style={{
              display: 'flex', alignItems: 'flex-start', gap: '10px',
              backgroundColor: approved ? '#f0fdf4' : '#fef2f2',
              border: `1px solid ${approved ? '#bbf7d0' : '#fecaca'}`,
              borderRadius: '14px', padding: '12px 14px', marginBottom: '10px'
            }}
          >
            <span style={{ fontSize: '16px', lineHeight: 1.3 }}>{approved ? '\u2705' : '\u26a0\ufe0f'}</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <p style={{
                fontSize: '13.5px', fontWeight: '800', margin: '0 0 2px 0',
                color: approved ? '#166534' : '#991b1b'
              }}>
                {approved ? 'Payment Successful – Order Approved' : 'Order Not Approved'}
              </p>
              <p style={{ fontSize: '12px', color: approved ? '#15803d' : '#b91c1c', margin: '0 0 3px 0' }}>
                {describeOrderPlans(order)} · {formatPendingAmount(order.totalAmount)}
                {order.orderId ? ` · ${order.orderId}` : ''}
              </p>
              <p style={{ fontSize: '11.5px', color: approved ? '#15803d' : '#b91c1c', margin: 0, lineHeight: 1.5 }}>
                {approved
                  ? 'Admin verified your payment and your order is approved.'
                  : `Payment was not completed for this order.${order.rejectionReason ? ` Reason: ${order.rejectionReason}` : ''}`}
              </p>
            </div>
            <button
              type="button"
              onClick={() => acknowledgeOutcome(order)}
              style={{
                flexShrink: 0, padding: '6px 10px', borderRadius: '8px', fontSize: '11.5px',
                fontWeight: '700', cursor: 'pointer', whiteSpace: 'nowrap',
                border: `1px solid ${approved ? '#bbf7d0' : '#fecaca'}`,
                background: '#fff', color: approved ? '#166534' : '#991b1b'
              }}
            >
              Dismiss
            </button>
          </div>
        );
      })}

      {pending.length > 0 && (collapsed ? (
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          style={{
            display: 'flex', alignItems: 'center', gap: '10px', width: '100%',
            backgroundColor: '#fffbeb', border: '1px solid #fde68a', borderRadius: '12px',
            padding: '10px 14px', cursor: 'pointer', textAlign: 'left'
          }}
        >
          <span style={{ fontSize: '15px' }}>{'\u23f3'}</span>
          <span style={{ flex: 1, minWidth: 0, fontSize: '12.5px', fontWeight: '700', color: '#92400e' }}>
            Pending payment · {pending.length} order{pending.length === 1 ? '' : 's'} · {formatPendingAmount(collapsedTotal)}
          </span>
          <span style={{ fontSize: '12px', fontWeight: '800', color: '#4338ca', whiteSpace: 'nowrap' }}>Review</span>
        </button>
      ) : (
        <div style={{
          backgroundColor: '#fff', borderRadius: '16px', border: '1px solid #e2e8f0',
          boxShadow: '0 1px 2px rgba(15,23,42,0.04)', padding: '14px 16px'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '4px' }}>
            <div style={{
              width: '28px', height: '28px', borderRadius: '8px', flexShrink: 0,
              background: 'linear-gradient(135deg, #f59e0b, #f97316)',
              display: 'flex', alignItems: 'center', justifyContent: 'center'
            }}>
              <span style={{ fontSize: '14px' }}>{'\u23f3'}</span>
            </div>
            <h3 style={{ fontSize: '17px', fontWeight: '700', color: '#0f172a', margin: 0, letterSpacing: '-0.2px' }}>
              Pending Payment
            </h3>
            <span style={{
              backgroundColor: '#fef3c7', color: '#b45309', padding: '2px 8px',
              borderRadius: '8px', fontSize: '11px', fontWeight: '700'
            }}>
              {pending.length}
            </span>
            <div style={{ flex: 1 }} />
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              aria-label="Minimize pending payment reminder"
              title="Minimize — this reminder returns on your next Office visit"
              style={{
                width: '28px', height: '28px', borderRadius: '8px', border: '1px solid #e2e8f0',
                background: '#f8fafc', color: '#64748b', fontSize: '15px', lineHeight: 1,
                cursor: 'pointer', flexShrink: 0
              }}
            >
              {'\u2212'}
            </button>
          </div>

          {pending.map((order, index) => (
            <div
              key={order.id}
              style={{
                padding: '12px 0 0 0',
                marginTop: index === 0 ? '6px' : '12px',
                borderTop: index === 0 ? 'none' : '1px solid #f1f5f9'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px' }}>
                <div style={{ minWidth: 0 }}>
                  <p style={{
                    fontSize: '14px', fontWeight: '700', color: '#0f172a', margin: '0 0 2px 0',
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
                  }}>
                    {describeOrderPlans(order)}
                  </p>
                  <p style={{ fontSize: '11.5px', color: '#64748b', margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {order.orderId}
                    {order.paymentReference ? ` · Ref ${order.paymentReference}` : ''}
                  </p>
                </div>
                <p style={{ fontSize: '15px', fontWeight: '800', color: '#0f172a', margin: 0, whiteSpace: 'nowrap' }}>
                  {formatPendingAmount(order.totalAmount)}
                </p>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '9px', flexWrap: 'wrap' }}>
                <span style={{
                  fontSize: '10.5px', fontWeight: '700', padding: '3px 8px', borderRadius: '8px',
                  backgroundColor: order.paymentClaimed ? '#eef2ff' : '#fef3c7',
                  color: order.paymentClaimed ? '#4338ca' : '#b45309'
                }}>
                  {order.paymentClaimed
                    ? 'Payment Received – Awaiting Verification'
                    : 'Payment In Progress · Awaiting Verification'}
                </span>
                <div style={{ flex: 1 }} />
                <button
                  type="button"
                  onClick={() => navigate(`/orders?orderId=${order.id}`)}
                  style={{
                    padding: '7px 10px', borderRadius: '9px', border: '1px solid #e2e8f0',
                    background: '#fff', color: '#475569', fontSize: '11.5px', fontWeight: '700',
                    cursor: 'pointer', whiteSpace: 'nowrap'
                  }}
                >
                  View order
                </button>
                <button
                  type="button"
                  onClick={() => openPaymentWindow(order)}
                  disabled={loadingOrderId === order.id}
                  style={{
                    padding: '7px 12px', borderRadius: '9px', border: '1px solid #c7d2fe',
                    background: '#eef2ff', color: '#3730a3', fontSize: '11.5px', fontWeight: '700',
                    cursor: loadingOrderId === order.id ? 'not-allowed' : 'pointer', whiteSpace: 'nowrap'
                  }}
                >
                  {loadingOrderId === order.id
                    ? 'Opening…'
                    : (order.paymentClaimed ? 'View details' : 'Complete Payment')}
                </button>
              </div>
            </div>
          ))}

          <p style={{ fontSize: '11px', color: '#94a3b8', margin: '12px 0 0 0', lineHeight: 1.5 }}>
            Nothing is marked paid until Admin verifies the bank receipt. If you already paid,
            open the payment and choose “I’ve paid” — no second payment is needed.
          </p>

          {notice && (
            <p style={{ fontSize: '12px', color: '#dc2626', margin: '8px 0 0 0' }}>{notice}</p>
          )}
        </div>
      ))}

      {windowData && (
        <div
          role="presentation"
          onClick={closeWindow}
          style={{
            position: 'fixed', inset: 0, backgroundColor: 'rgba(15,23,42,0.55)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: '16px', zIndex: 1200
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={windowData.order.paymentClaimed ? 'Payment details' : 'Complete payment'}
            onClick={(event) => event.stopPropagation()}
            style={{
              backgroundColor: '#fff', borderRadius: '18px', width: '100%', maxWidth: '430px',
              maxHeight: '90vh', overflowY: 'auto', padding: '18px',
              boxShadow: '0 24px 60px rgba(15,23,42,0.28)'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', marginBottom: '10px' }}>
              <h3 style={{ fontSize: '15px', fontWeight: '800', color: '#0f172a', margin: 0 }}>
                {windowData.order.paymentClaimed ? 'Payment Details' : 'Complete Payment'}
              </h3>
              <button
                type="button"
                onClick={closeWindow}
                aria-label="Close"
                style={{
                  width: '28px', height: '28px', borderRadius: '8px', border: '1px solid #e2e8f0',
                  background: '#f8fafc', color: '#64748b', fontSize: '16px', lineHeight: 1,
                  cursor: 'pointer', flexShrink: 0
                }}
              >
                {'\u00d7'}
              </button>
            </div>

            <UpiRechargePanel
              purpose="PLAN_PURCHASE"
              intent={windowData.intent}
              paidRequest={windowData.order}
              submitting={false}
              error={notice}
              initialMethod="UPI"
              onPay={noopPay}
              onBack={closeWindow}
              onDone={handleDone}
              onPaymentClaimed={claimPaid}
              paymentClaimed={Boolean(windowData.order.paymentClaimed)}
            />
          </div>
        </div>
      )}
    </div>
  );
};

export default PendingPaymentReminder;
