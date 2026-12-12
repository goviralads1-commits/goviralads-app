import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useOrderNotifications } from '../context/OrderNotificationsContext';
import {
  describeOrderPlans,
  formatPendingAmount,
  canPayOrder,
  selectPendingUpiPlanOrders,
  selectRecentUpiOutcomes,
} from '../utils/pendingPlanPayments';

// Office is a presentation of the SAME server-backed state as the global popup.
// It does not own a fetch, an acknowledgment cache or a second payment modal.
const PendingPaymentReminder = () => {
  const navigate = useNavigate();
  const { orders, ready, dismiss, busyId, openingId: loadingOrderId, notice, openPaymentWindow } = useOrderNotifications();
  const pending = useMemo(() => selectPendingUpiPlanOrders(orders), [orders]);
  const outcomes = useMemo(() => selectRecentUpiOutcomes(orders), [orders]);
  const [collapsed, setCollapsed] = useState(false);

  if (!ready || (pending.length === 0 && outcomes.length === 0)) return null;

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
                  : `This order was rejected.${order.rejectionReason ? ` Reason: ${order.rejectionReason}` : ''}`}
              </p>
            </div>
            <button
              type="button"
              onClick={() => dismiss(order.id)}
              disabled={Boolean(busyId)}
              style={{
                flexShrink: 0, padding: '6px 10px', borderRadius: '8px', fontSize: '11.5px',
                fontWeight: '700', cursor: 'pointer', whiteSpace: 'nowrap',
                border: `1px solid ${approved ? '#bbf7d0' : '#fecaca'}`,
                background: '#fff', color: approved ? '#166534' : '#991b1b'
              }}
            >
              {busyId === order.id ? 'Saving…' : 'Dismiss'}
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
                    ? 'Payment Reported – Awaiting Verification'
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
                  disabled={Boolean(loadingOrderId) || Boolean(busyId)}
                  style={{
                    padding: '7px 12px', borderRadius: '9px', border: '1px solid #c7d2fe',
                    background: '#eef2ff', color: '#3730a3', fontSize: '11.5px', fontWeight: '700',
                    cursor: loadingOrderId === order.id ? 'not-allowed' : 'pointer', whiteSpace: 'nowrap'
                  }}
                >
                  {loadingOrderId === order.id
                    ? 'Opening…'
                    : (canPayOrder(order) ? 'Pay Now' : 'View details')}
                </button>
                <button type="button" onClick={() => dismiss(order.id)} disabled={Boolean(busyId)}
                  style={{ padding: '7px 10px', borderRadius: '9px', border: '1px solid #e2e8f0', background: '#fff', color: '#64748b', fontSize: '11.5px', cursor: 'pointer' }}>
                  {busyId === order.id ? 'Saving…' : 'Dismiss'}
                </button>
              </div>
            </div>
          ))}

          <p style={{ fontSize: '11px', color: '#94a3b8', margin: '12px 0 0 0', lineHeight: 1.5 }}>
            Nothing is marked paid until Admin verifies the bank receipt. If you already paid,
            open the payment and choose “I’ve paid” — no second payment is needed.
          </p>


        </div>
      ))}

      {notice && <p role="alert" style={{ fontSize: '12px', color: '#dc2626', margin: '8px 0 0' }}>{notice}</p>}
    </div>
  );
};

export default PendingPaymentReminder;
