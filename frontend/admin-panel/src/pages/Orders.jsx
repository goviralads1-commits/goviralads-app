import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import api from '../services/api';
import Header from '../components/Header';
import OrderContentPanel from '../components/OrderContentPanel';
import OrderFinancePanel from '../components/OrderFinancePanel';

const ORDER_STATUSES = ['ALL', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'IN_PROGRESS', 'COMPLETED', 'MANUAL_ADJUSTMENT'];

const statusColors = {
  PENDING_APPROVAL: { bg: '#fef3c7', text: '#b45309', label: 'Pending' },
  APPROVED: { bg: '#dbeafe', text: '#1d4ed8', label: 'Approved' },
  REJECTED: { bg: '#fee2e2', text: '#dc2626', label: 'Rejected' },
  IN_PROGRESS: { bg: '#e0e7ff', text: '#4f46e5', label: 'In Progress' },
  COMPLETED: { bg: '#dcfce7', text: '#16a34a', label: 'Completed' },
  MANUAL_ADJUSTMENT: { bg: '#fef3c7', text: '#b45309', label: 'Needs Adjustment' },
};

// The order list exposes the persisted credit split. An automatic refund may
// only be promised when BOTH pools were stored and they reconcile exactly with
// the charged total - the same rule the server applies before refunding.
const getOrderRefundInfo = (order) => {
  const total = Number(order?.totalAmount) || 0;
  const subscription = Number(order?.subscriptionCreditsUsed) || 0;
  const wallet = Number(order?.walletCreditsUsed) || 0;
  const splitRecorded = order?.splitRecorded === true;
  return {
    total,
    subscription,
    wallet,
    splitRecorded,
    refundTotal: subscription + wallet,
    hasSourceSplit: splitRecorded && (subscription + wallet) === total,
  };
};

const getOrderRejectNotice = (order, formatAmount) => {
  if (order?.paymentMethod === 'UPI') {
    return 'This UPI order was never charged to the client wallet, so no wallet refund will be issued. Rejecting only closes the order.';
  }
  const info = getOrderRefundInfo(order);
  if (info.total <= 0 && info.refundTotal <= 0) {
    return 'No credits were charged for this order, so no refund will be issued.';
  }
  if (!info.splitRecorded) {
    return 'Automatic refund will not be issued for this order because the original credit split was not fully recorded. Rejecting will close the order; manual review and adjustment will be required.';
  }
  if (!info.hasSourceSplit) {
    return `The recorded credit split (${info.subscription} subscription + ${info.wallet} wallet) does not match the order total of ${formatAmount(info.total)}. Automatic refund will not be issued; rejecting will close the order and manual review and adjustment will be required.`;
  }
  return `This will automatically refund ${formatAmount(info.total)} to the same credit sources that were charged.`;
};

const Orders = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const initialOrderId = searchParams.get('orderId');
  
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [selectedOrder, setSelectedOrder] = useState(null);
  const [showDetailModal, setShowDetailModal] = useState(false);
  // PLAN INQUIRY HISTORY (Step 6): pre-sales Plan Support conversation(s) linked
  // to the currently open order, shown read-only for authorized admins.
  const [planInquiries, setPlanInquiries] = useState([]);
  const [actionLoading, setActionLoading] = useState(false);
  const [manualAdjustmentLoading, setManualAdjustmentLoading] = useState(false);
  const [toast, setToast] = useState(null);
  const [rejectionReason, setRejectionReason] = useState('');
  const [showRejectModal, setShowRejectModal] = useState(false);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [adminUsers, setAdminUsers] = useState([]);
  const [clientUsers, setClientUsers] = useState([]);
  // Commission team selection for order approval
  const [approvalTeam, setApprovalTeam] = useState([]);
  const addApprovalMember = () => setApprovalTeam(prev => [...prev, { userId: '', percentage: 0 }]);
  const removeApprovalMember = (idx) => setApprovalTeam(prev => prev.filter((_, i) => i !== idx));
  const updateApprovalMember = (idx, field, value) => {
    setApprovalTeam(prev => prev.map((m, i) => i === idx ? { ...m, [field]: field === 'percentage' ? Number(value) || 0 : value } : m));
  };
  const approvalTeamTotal = approvalTeam.reduce((s, m) => s + (Number(m.percentage) || 0), 0);
  const approvalTeamUserIds = approvalTeam.map(m => m.userId).filter(Boolean);
  // Fetch admin users (used for order display)
  useEffect(() => {
    api.get('/admin/admin-users').then(res => setAdminUsers(res.data.users || [])).catch(() => {});
    api.get('/admin/assignable-clients').then(res => setClientUsers(res.data.users || [])).catch(() => {});
  }, []);

  // Fetch orders
  const fetchOrders = useCallback(async () => {
    setLoading(true);
    try {
      const params = {};
      if (statusFilter === 'MANUAL_ADJUSTMENT') params.manualAdjustment = 'pending';
      else if (statusFilter !== 'ALL') params.status = statusFilter;
      if (fromDate) params.fromDate = fromDate;
      if (toDate) params.toDate = toDate;
      console.log('[Orders] Fetching with params:', params);
      const res = await api.get('/admin/orders', { params });
      setOrders(res.data.orders || []);
      setError(null);
    } catch (err) {
      console.error('Failed to fetch orders:', err);
      setError(err.response?.data?.error || 'Failed to fetch orders');
    } finally {
      setLoading(false);
    }
  }, [statusFilter, fromDate, toDate]);

  useEffect(() => {
    fetchOrders();
  }, [fetchOrders]);

  // Helper: extract plan default commission recipients from order
  const getPlanDefaults = (order) => {
    const defaults = order?.items?.[0]?.planSnapshot?.defaultAssignedUsers || [];
    return defaults
      .filter(u => u.userId && u.percentage > 0)
      .map(u => ({
        userId: typeof u.userId === 'object' ? (u.userId?._id || u.userId?.id || '') : (u.userId || ''),
        percentage: u.percentage || 0,
      }));
  };

  // Open order detail if orderId is in URL
  useEffect(() => {
    if (initialOrderId && orders.length > 0) {
      const order = orders.find(o => o.id === initialOrderId || o._id === initialOrderId);
      if (order) {
        setSelectedOrder(order);
        setShowDetailModal(true);
        setApprovalTeam(getPlanDefaults(order));
      }
    }
  }, [initialOrderId, orders]);

  // Auto-hide toast
  useEffect(() => {
    if (toast) {
      const timer = setTimeout(() => setToast(null), toast.type === 'warning' ? 15000 : 4000);
      return () => clearTimeout(timer);
    }
  }, [toast]);

  // PLAN INQUIRY HISTORY (Step 6): when an order detail is open, load any
  // pre-sales Plan Support conversation linked to this order so an authorized
  // admin can read the original inquiry from the Order context. Read-only and
  // supplementary — failures are silent and never affect the order view.
  useEffect(() => {
    if (!showDetailModal || !selectedOrder) { setPlanInquiries([]); return undefined; }
    const oid = selectedOrder.id || selectedOrder._id;
    if (!oid) { setPlanInquiries([]); return undefined; }
    let cancelled = false;
    api.get(`/admin/plan-inquiries/by-order/${oid}`)
      .then((res) => { if (!cancelled) setPlanInquiries(res.data?.inquiries || []); })
      .catch(() => { if (!cancelled) setPlanInquiries([]); });
    return () => { cancelled = true; };
  }, [showDetailModal, selectedOrder]);

  // Approve order
  const handleApprove = async () => {
    if (!selectedOrder) return;
    setActionLoading(true);
    try {
      const validTeam = approvalTeam.filter(u => u.userId && u.percentage > 0);
      const payload = {
        commissionReviewed: true,
        assignedUsers: validTeam.map(u => ({ userId: u.userId, percentage: u.percentage })),
      };
      const res = await api.post(`/admin/orders/${selectedOrder.id || selectedOrder._id}/approve`, payload);
      const warning = res.data.order?.billingWarning;
      setToast({ type: warning ? 'warning' : 'success', message: warning || res.data.message || 'Order approved successfully!' });
      setShowDetailModal(false);
      setSelectedOrder(null);
      setApprovalTeam([]);
      fetchOrders();
    } catch (err) {
      setToast({ type: 'error', message: err.response?.data?.error || 'Failed to approve order' });
    } finally {
      setActionLoading(false);
    }
  };

  // Reject order
  const handleReject = async () => {
    if (!selectedOrder) return;
    setActionLoading(true);
    try {
      const res = await api.post(`/admin/orders/${selectedOrder.id || selectedOrder._id}/reject`, {
        reason: rejectionReason || 'Order rejected by admin'
      });
      setToast({ type: 'success', message: res.data.message || 'Order rejected.' });
      setShowRejectModal(false);
      setShowDetailModal(false);
      setSelectedOrder(null);
      setRejectionReason('');
      fetchOrders();
    } catch (err) {
      setToast({ type: 'error', message: err.response?.data?.error || 'Failed to reject order' });
    } finally {
      setActionLoading(false);
    }
  };

  const openOrderDetail = (order) => {
    setSelectedOrder(order);
    setShowDetailModal(true);
    setApprovalTeam(getPlanDefaults(order));
  };

  // Tracking only: the wallet adjustment itself is performed separately and is
  // never triggered by this call.
  const handleResolveManualAdjustment = async (resolved) => {
    if (!selectedOrder || manualAdjustmentLoading) return;
    if (resolved && !window.confirm('Confirm that manual review and any required adjustment have been completed separately. This action only updates tracking and does not move credits.')) return;
    setManualAdjustmentLoading(true);
    try {
      const res = await api.patch(`/admin/orders/${selectedOrder.id || selectedOrder._id}/manual-adjustment`, { resolved });
      setToast({ type: 'success', message: res.data.message || 'Manual adjustment marked as completed.' });
      setShowDetailModal(false);
      setSelectedOrder(null);
      fetchOrders();
    } catch (err) {
      setToast({ type: 'error', message: err.response?.data?.error || 'Failed to update manual adjustment' });
    } finally {
      setManualAdjustmentLoading(false);
    }
  };

  const formatDate = (dateStr) => {
    if (!dateStr) return '-';
    return new Date(dateStr).toLocaleDateString('en-IN', {
      day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
    });
  };

  const formatCurrency = (amount) => {
    return `${(amount || 0).toLocaleString('en-IN')} credits`;
  };

  const rejectNotice = getOrderRejectNotice(selectedOrder, formatCurrency);

  return (
    <div style={{ minHeight: '100vh', backgroundColor: '#f8fafc', paddingBottom: '100px' }}>
      <Header title="Orders" />

      {/* Toast */}
      {toast && (
        <div style={{
          position: 'fixed', top: '80px', left: '50%', transform: 'translateX(-50%)',
          backgroundColor: toast.type === 'error' ? '#dc2626' : toast.type === 'warning' ? '#b45309' : '#16a34a',
          color: '#fff', padding: '14px 28px', borderRadius: '12px',
          fontSize: '14px', fontWeight: '600', boxShadow: '0 8px 32px rgba(0,0,0,0.2)',
          zIndex: 1000, maxWidth: '90%', textAlign: 'center'
        }}>
          {toast.message}
        </div>
      )}

      <div style={{ maxWidth: '1200px', margin: '0 auto', padding: '20px 16px' }}>
        {/* Header */}
        <div style={{ marginBottom: '24px' }}>
          <h1 style={{ fontSize: '28px', fontWeight: '800', color: '#0f172a', margin: '0 0 8px' }}>
            📦 Orders
          </h1>
          <p style={{ fontSize: '14px', color: '#64748b', margin: 0 }}>
            Manage customer orders and approvals
          </p>
        </div>

        {/* Status Filter Tabs + Date Filter */}
        <div style={{
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          marginBottom: '20px', flexWrap: 'wrap', gap: '12px'
        }}>
          <div className="premium-tab-bar" data-theme="indigo" style={{ display: 'flex', gap: '8px', overflowX: 'auto', paddingBottom: '4px' }}>
            {ORDER_STATUSES.map(status => (
              <button
                key={status}
                onClick={() => setStatusFilter(status)}
                className={`premium-tab${statusFilter === status ? ' active' : ''}`}
                style={{
                  padding: '10px 18px',
                  borderRadius: '10px',
                  fontSize: '13px',
                  fontWeight: '600',
                  whiteSpace: 'nowrap'
                }}
              >
                {status === 'ALL' ? 'All Orders' : statusColors[status]?.label || status}
              </button>
            ))}
          </div>

          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <input
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              style={{
                padding: '8px 12px', borderRadius: '8px', border: '1px solid #e2e8f0',
                fontSize: '13px', color: '#0f172a', backgroundColor: '#fff'
              }}
            />
            <span style={{ fontSize: '13px', color: '#94a3b8' }}>to</span>
            <input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              style={{
                padding: '8px 12px', borderRadius: '8px', border: '1px solid #e2e8f0',
                fontSize: '13px', color: '#0f172a', backgroundColor: '#fff'
              }}
            />
            {(fromDate || toDate) && (
              <button
                onClick={() => { setFromDate(''); setToDate(''); }}
                style={{
                  padding: '8px 12px', borderRadius: '8px', border: 'none',
                  backgroundColor: '#fee2e2', color: '#dc2626',
                  fontSize: '12px', fontWeight: '600', cursor: 'pointer'
                }}
              >
                Clear
              </button>
            )}
          </div>
        </div>

        {/* Error State */}
        {error && (
          <div style={{
            padding: '20px', backgroundColor: '#fef2f2', borderRadius: '12px',
            color: '#dc2626', marginBottom: '20px', textAlign: 'center'
          }}>
            {error}
          </div>
        )}

        {/* Loading State */}
        {loading ? (
          <div style={{ textAlign: 'center', padding: '60px 20px' }}>
            <div style={{ fontSize: '48px', marginBottom: '16px' }}>⏳</div>
            <p style={{ color: '#64748b' }}>Loading orders...</p>
          </div>
        ) : orders.length === 0 ? (
          <div style={{
            backgroundColor: '#fff', borderRadius: '20px', padding: '60px 24px',
            textAlign: 'center', boxShadow: '0 2px 12px rgba(0,0,0,0.04)'
          }}>
            <div style={{ fontSize: '64px', marginBottom: '16px' }}>📭</div>
            <h2 style={{ fontSize: '20px', fontWeight: '700', color: '#0f172a', marginBottom: '8px' }}>
              No orders found
            </h2>
            <p style={{ fontSize: '14px', color: '#64748b' }}>
              {statusFilter === 'MANUAL_ADJUSTMENT'
                ? 'No orders awaiting manual adjustment'
                : statusFilter !== 'ALL' ? `No ${statusColors[statusFilter]?.label.toLowerCase()} orders` : 'Orders will appear here when clients place them'}
            </p>
          </div>
        ) : (
          /* Orders List */
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {orders.map(order => (
              <div
                key={order.id || order._id}
                onClick={() => openOrderDetail(order)}
                style={{
                  backgroundColor: '#fff',
                  borderRadius: '16px',
                  padding: '20px',
                  boxShadow: '0 2px 12px rgba(0,0,0,0.04)',
                  cursor: 'pointer',
                  transition: 'all 0.2s',
                  border: order.orderStatus === 'PENDING_APPROVAL' ? '2px solid #f59e0b' : '1px solid transparent'
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '12px' }}>
                  <div>
                    <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#0f172a', margin: '0 0 4px' }}>
                      {order.orderId}
                    </h3>
                    <p style={{ fontSize: '13px', color: '#64748b', margin: 0 }}>
                      {order.clientEmail || order.clientId?.identifier || 'Unknown Client'}
                    </p>
                  </div>
                  <span style={{
                    padding: '6px 12px',
                    borderRadius: '8px',
                    fontSize: '12px',
                    fontWeight: '600',
                    backgroundColor: statusColors[order.orderStatus]?.bg || '#f1f5f9',
                    color: statusColors[order.orderStatus]?.text || '#64748b'
                  }}>
                    {statusColors[order.orderStatus]?.label || order.orderStatus}
                  </span>
                </div>

                <div style={{ display: 'flex', gap: '20px', fontSize: '13px', color: '#64748b' }}>
                  <span>📦 {order.items?.length || 0} item(s)</span>
                  <span>💰 {formatCurrency(order.totalAmount)}</span>
                  <span>🕐 {formatDate(order.createdAt)}</span>
                </div>

                {order.orderStatus === 'PENDING_APPROVAL' && (
                  <div style={{
                    marginTop: '12px', padding: '10px 14px',
                    backgroundColor: '#fef3c7', borderRadius: '10px',
                    display: 'flex', alignItems: 'center', gap: '8px'
                  }}>
                    <span style={{ fontSize: '16px' }}>⏳</span>
                    <span style={{ fontSize: '13px', fontWeight: '600', color: '#b45309' }}>
                      Awaiting your approval
                    </span>
                  </div>
                )}

                {order.manualAdjustmentPending && (
                  <div style={{
                    marginTop: '12px', padding: '10px 14px',
                    backgroundColor: '#fffbeb', borderRadius: '10px',
                    display: 'flex', alignItems: 'center', gap: '8px'
                  }}>
                    <span style={{ fontSize: '16px' }}>⚠️</span>
                    <span style={{ fontSize: '13px', fontWeight: '600', color: '#b45309' }}>
                      Manual credit adjustment pending
                    </span>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Order Detail Modal */}
      {showDetailModal && selectedOrder && (
        <div style={{
          position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.5)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          zIndex: 1001, padding: '20px'
        }}>
          <div style={{
            backgroundColor: '#fff', borderRadius: '24px',
            maxWidth: '600px', width: '100%', maxHeight: '90vh',
            overflowY: 'auto', position: 'relative'
          }}>
            {/* Modal Header */}
            <div style={{
              padding: '24px', borderBottom: '1px solid #f1f5f9',
              display: 'flex', justifyContent: 'space-between', alignItems: 'center',
              position: 'sticky', top: 0, backgroundColor: '#fff', zIndex: 1
            }}>
              <div>
                <h2 style={{ fontSize: '20px', fontWeight: '700', color: '#0f172a', margin: '0 0 4px' }}>
                  {selectedOrder.orderId}
                </h2>
                <span style={{
                  padding: '4px 10px', borderRadius: '6px', fontSize: '12px', fontWeight: '600',
                  backgroundColor: statusColors[selectedOrder.orderStatus]?.bg || '#f1f5f9',
                  color: statusColors[selectedOrder.orderStatus]?.text || '#64748b'
                }}>
                  {statusColors[selectedOrder.orderStatus]?.label || selectedOrder.orderStatus}
                </span>
              </div>
              <button
                onClick={() => { setShowDetailModal(false); setSelectedOrder(null); }}
                style={{
                  width: '40px', height: '40px', borderRadius: '12px',
                  backgroundColor: '#f8fafc', border: 'none', cursor: 'pointer',
                  display: 'flex', alignItems: 'center', justifyContent: 'center'
                }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2">
                  <path d="M18 6L6 18M6 6l12 12" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            </div>

            {/* Modal Content */}
            <div style={{ padding: '24px' }}>
              {selectedOrder.manualAdjustmentRequiredAt && (
                <div style={{
                  backgroundColor: selectedOrder.manualAdjustmentPending ? '#fffbeb' : '#f0fdf4',
                  border: `1px solid ${selectedOrder.manualAdjustmentPending ? '#fcd34d' : '#bbf7d0'}`,
                  borderRadius: '12px', padding: '16px', marginBottom: '24px'
                }}>
                  <h4 style={{ fontSize: '14px', fontWeight: '700', color: selectedOrder.manualAdjustmentPending ? '#b45309' : '#16a34a', margin: '0 0 8px' }}>
                    {selectedOrder.manualAdjustmentPending ? '⚠️ Manual credit adjustment pending' : '✅ Manual review marked completed'}
                  </h4>
                  <p style={{ margin: '0 0 8px', fontSize: '13px', color: '#475569' }}>
                    {selectedOrder.manualAdjustmentReason === 'SPLIT_INCONSISTENT'
                      ? 'The recorded credit split does not match the order total. Manual review was required; no automatic refund was issued.'
                      : 'The original credit split was not fully recorded. Manual review was required; no automatic refund was issued.'}
                    {!selectedOrder.manualAdjustmentPending && ` Review marked completed on ${formatDate(selectedOrder.manualAdjustmentResolvedAt)}. This is not confirmation of an automatic refund.`}
                  </p>
                  <>
                      <p style={{ margin: '0 0 12px', fontSize: '12px', color: '#92400e' }}>
                        Verify the amount and credit source before any separate adjustment. Mark the review completed only after that work is finished. This action only updates tracking and never moves credits or changes order/payment status.
                      </p>
                      <button
                        type="button"
                        onClick={() => handleResolveManualAdjustment(selectedOrder.manualAdjustmentPending)}
                        disabled={manualAdjustmentLoading}
                        style={{
                          padding: '10px 16px', border: 'none', borderRadius: '10px',
                          backgroundColor: manualAdjustmentLoading ? '#94a3b8' : '#b45309',
                          color: '#fff', fontSize: '13px', fontWeight: '600',
                          cursor: manualAdjustmentLoading ? 'not-allowed' : 'pointer'
                        }}
                      >
                        {manualAdjustmentLoading ? 'Saving...' : selectedOrder.manualAdjustmentPending ? 'Mark review as completed' : 'Reopen manual review'}
                      </button>
                  </>
                </div>
              )}

              {/* Client Info */}
              <div style={{ marginBottom: '24px' }}>
                <h4 style={{ fontSize: '14px', fontWeight: '600', color: '#64748b', margin: '0 0 12px' }}>
                  Client Information
                </h4>
                <div style={{ backgroundColor: '#f8fafc', borderRadius: '12px', padding: '16px' }}>
                  <p style={{ margin: '0 0 8px', fontSize: '14px' }}>
                    <strong>Email:</strong> {selectedOrder.clientEmail || selectedOrder.clientId?.identifier || '-'}
                  </p>
                  <p style={{ margin: 0, fontSize: '14px' }}>
                    <strong>Order Date:</strong> {formatDate(selectedOrder.createdAt)}
                  </p>
                </div>
              </div>

              {/* Order Items */}
              <div style={{ marginBottom: '24px' }}>
                <h4 style={{ fontSize: '14px', fontWeight: '600', color: '#64748b', margin: '0 0 12px' }}>
                  Order Items ({selectedOrder.items?.length || 0})
                </h4>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {(selectedOrder.items || []).map((item, idx) => (
                    <div key={idx} style={{ backgroundColor: '#f8fafc', borderRadius: '12px', padding: '16px' }}>
                      <div style={{
                        display: 'flex', justifyContent: 'space-between', alignItems: 'center'
                      }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                          <span style={{ fontSize: '24px' }}>{item.planIcon || '📦'}</span>
                          <div>
                            <p style={{ margin: '0 0 4px', fontSize: '14px', fontWeight: '600', color: '#0f172a' }}>
                              {item.planTitle}
                            </p>
                            <p style={{ margin: 0, fontSize: '13px', color: '#64748b' }}>
                              {formatCurrency(item.unitPrice)} × {item.quantity}
                            </p>
                          </div>
                        </div>
                        <span style={{ fontSize: '16px', fontWeight: '700', color: '#16a34a' }}>
                          {formatCurrency(item.totalPrice)}
                        </span>
                      </div>

                      {/* Client Inputs */}
                      {item.inputs && item.inputs.length > 0 && (
                        <div style={{ marginTop: '12px', borderTop: '1px solid #e2e8f0', paddingTop: '12px' }}>
                          <p style={{ margin: '0 0 8px', fontSize: '12px', fontWeight: '600', color: '#6366f1', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                            Client Inputs
                          </p>
                          {item.inputs.map((input, inputIdx) => (
                            <div key={inputIdx} style={{
                              backgroundColor: '#fff', borderRadius: '8px', padding: '10px 12px',
                              marginBottom: inputIdx < item.inputs.length - 1 ? '6px' : 0,
                              border: '1px solid #e2e8f0'
                            }}>
                              {item.inputs.length > 1 && (
                                <p style={{ margin: '0 0 6px', fontSize: '11px', fontWeight: '700', color: '#94a3b8', textTransform: 'uppercase' }}>
                                  Item {inputIdx + 1}
                                </p>
                              )}
                              {input.link && (
                                <p style={{ margin: '0 0 4px', fontSize: '13px', color: '#0f172a' }}>
                                  <strong style={{ color: '#64748b' }}>Link:</strong>{' '}
                                  <a href={input.link} target="_blank" rel="noopener noreferrer" style={{ color: '#6366f1', textDecoration: 'underline', wordBreak: 'break-all' }}>
                                    {input.link}
                                  </a>
                                </p>
                              )}
                              {input.customInput && (
                                <p style={{ margin: 0, fontSize: '13px', color: '#0f172a' }}>
                                  <strong style={{ color: '#64748b' }}>{item.planSnapshot?.customInputLabel || 'Comment'}:</strong>{' '}
                                  {input.customInput}
                                </p>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              <OrderFinancePanel key={`finance-${selectedOrder.id || selectedOrder._id}`} orderId={selectedOrder.id || selectedOrder._id} />
              <OrderContentPanel
                key={selectedOrder.id || selectedOrder._id}
                resourceUrl={`/admin/orders/${selectedOrder.id || selectedOrder._id}/content`}
              />

              {/* Order Total */}
              <div style={{
                backgroundColor: '#f0fdf4', borderRadius: '12px', padding: '16px',
                display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                marginBottom: '24px'
              }}>
                <span style={{ fontSize: '16px', fontWeight: '600', color: '#0f172a' }}>Total Amount</span>
                <span style={{ fontSize: '24px', fontWeight: '800', color: '#16a34a' }}>
                  {formatCurrency(selectedOrder.totalAmount)}
                </span>
              </div>

              {/* Payment Info */}
              <div style={{ marginBottom: '24px' }}>
                <h4 style={{ fontSize: '14px', fontWeight: '600', color: '#64748b', margin: '0 0 12px' }}>
                  Payment Information
                </h4>
                <div style={{ backgroundColor: '#f8fafc', borderRadius: '12px', padding: '16px' }}>
                  <p style={{ margin: '0 0 8px', fontSize: '14px' }}>
                    <strong>Method:</strong> {selectedOrder.paymentMethod || 'WALLET'}
                  </p>
                  <p style={{ margin: selectedOrder.paymentReference ? '0 0 8px' : 0, fontSize: '14px' }}>
                    <strong>Status:</strong>{' '}
                    <span style={{
                      color: selectedOrder.paymentStatus === 'PAID'
                        ? '#16a34a'
                        : selectedOrder.paymentStatus === 'PENDING' ? '#b45309' : '#dc2626',
                      fontWeight: '600'
                    }}>
                      {selectedOrder.paymentStatus === 'PENDING' ? 'PENDING – awaiting bank verification' : selectedOrder.paymentStatus}
                    </span>
                  </p>
                  {selectedOrder.paymentReference && (
                    <p style={{ margin: 0, fontSize: '14px' }}>
                      <strong>Payment Reference:</strong> {selectedOrder.paymentReference}
                    </p>
                  )}
                  {selectedOrder.paymentMethod === 'UPI' && selectedOrder.paymentStatus === 'PENDING' && (
                    <div style={{
                      marginTop: '12px', padding: '10px 12px', backgroundColor: '#fefce8',
                      borderRadius: '8px', fontSize: '12px', color: '#a16207', lineHeight: 1.5
                    }}>
                      Verify the payment reference against the actual bank receipt before approving. No credits were deducted for this UPI order.
                    </div>
                  )}
                </div>
              </div>

              {/* Linked Tasks */}
              {selectedOrder.taskIds && selectedOrder.taskIds.length > 0 && (
                <div style={{ marginBottom: '24px' }}>
                  <h4 style={{ fontSize: '14px', fontWeight: '600', color: '#64748b', margin: '0 0 12px' }}>
                    Linked Tasks ({selectedOrder.taskIds.length})
                  </h4>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {selectedOrder.taskIds.map((taskId, idx) => (
                      <div 
                        key={taskId || idx}
                        onClick={() => navigate(`/tasks/${taskId}`)}
                        style={{
                          backgroundColor: '#f0f5ff', borderRadius: '10px', padding: '12px 16px',
                          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                          cursor: 'pointer', border: '1px solid #e0e7ff', transition: 'all 0.2s'
                        }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.backgroundColor = '#e0e7ff';
                          e.currentTarget.style.borderColor = '#6366f1';
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.backgroundColor = '#f0f5ff';
                          e.currentTarget.style.borderColor = '#e0e7ff';
                        }}
                      >
                        <span style={{ fontSize: '13px', fontWeight: '500', color: '#0f172a' }}>
                          Task #{idx + 1}
                        </span>
                        <span style={{ fontSize: '12px', color: '#6366f1', fontWeight: '600' }}>
                          View →
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Plan Inquiry History (pre-sales conversation linked to this order) */}
              {planInquiries.length > 0 && (
                <div style={{ marginBottom: '24px' }}>
                  <h4 style={{ fontSize: '14px', fontWeight: '600', color: '#64748b', margin: '0 0 12px' }}>
                    Plan Inquiry History ({planInquiries.length})
                  </h4>
                  {planInquiries.map((inq) => (
                    <div key={inq.id} style={{
                      backgroundColor: '#f8fafc', borderRadius: '12px', padding: '16px',
                      marginBottom: '10px', border: '1px solid #e2e8f0'
                    }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                        <span style={{ fontSize: '13px', fontWeight: '700', color: '#667eea' }}>{inq.plan?.title || 'Plan'}</span>
                        <span style={{ fontSize: '11px', color: '#94a3b8' }}>{inq.client?.name || 'Client'}</span>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '260px', overflowY: 'auto' }}>
                        {(inq.messages || []).map((m) => {
                          const isAdmin = m.senderRole === 'ADMIN';
                          return (
                            <div key={m.id} style={{ display: 'flex', justifyContent: isAdmin ? 'flex-end' : 'flex-start' }}>
                              <div style={{
                                maxWidth: '80%', padding: '8px 12px', borderRadius: '12px',
                                backgroundColor: isAdmin ? '#3b82f6' : '#fff',
                                color: isAdmin ? '#fff' : '#0f172a',
                                border: isAdmin ? 'none' : '1px solid #e2e8f0'
                              }}>
                                <div style={{ fontSize: '10px', fontWeight: '700', opacity: 0.7, marginBottom: '2px' }}>{isAdmin ? 'Admin' : 'Client'}</div>
                                <div style={{ fontSize: '13px', lineHeight: 1.4, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{m.message}</div>
                                {(m.attachments || []).map((url, i) => (
                                  <img key={i} src={url} alt="attachment" style={{ maxWidth: '100%', borderRadius: '8px', marginTop: '6px', display: 'block' }} />
                                ))}
                                <div style={{ fontSize: '9px', marginTop: '3px', textAlign: 'right', opacity: 0.6 }}>
                                  {new Date(m.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Rejection Reason if rejected */}
              {selectedOrder.orderStatus === 'REJECTED' && selectedOrder.rejectionReason && (
                <div style={{
                  backgroundColor: '#fef2f2', borderRadius: '12px', padding: '16px',
                  marginBottom: '24px'
                }}>
                  <h4 style={{ fontSize: '14px', fontWeight: '600', color: '#dc2626', margin: '0 0 8px' }}>
                    Rejection Reason
                  </h4>
                  <p style={{ margin: 0, fontSize: '14px', color: '#991b1b' }}>
                    {selectedOrder.rejectionReason}
                  </p>
                </div>
              )}

              {/* Action Buttons (only for PENDING_APPROVAL) */}
              {selectedOrder.orderStatus === 'PENDING_APPROVAL' && (
                <>
                  {/* Commission Recipients Selection */}
                  <div style={{ backgroundColor: '#f8fafc', borderRadius: '12px', padding: '16px', marginBottom: '16px' }}>
                    <h4 style={{ fontSize: '13px', fontWeight: '700', color: '#475569', textTransform: 'uppercase', letterSpacing: '0.06em', margin: '0 0 12px' }}>
                      👥 Commission Recipients <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: '400', textTransform: 'none' }}>(Optional – overrides plan defaults)</span>
                    </h4>
                    {approvalTeam.map((member, idx) => (
                      <div key={idx} style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '8px', alignItems: 'center' }}>
                        <select
                          value={member.userId}
                          onChange={(e) => updateApprovalMember(idx, 'userId', e.target.value)}
                          style={{ flex: '1 1 60%', minWidth: '0', padding: '10px 12px', fontSize: '13px', border: '2px solid #e2e8f0', borderRadius: '8px', backgroundColor: '#fff', boxSizing: 'border-box' }}
                        >
                          <option value="">Select user...</option>
                          {clientUsers.filter(u => !approvalTeamUserIds.includes(u.id) || u.id === member.userId).map(u => (
                            <option key={u.id} value={u.id}>{u.name || u.identifier}</option>
                          ))}
                        </select>
                        <input
                          type="number"
                          value={member.percentage}
                          onChange={(e) => updateApprovalMember(idx, 'percentage', e.target.value)}
                          placeholder="%"
                          min="0"
                          max="100"
                          style={{ flex: '0 0 60px', width: '60px', padding: '10px 8px', fontSize: '13px', border: '2px solid #e2e8f0', borderRadius: '8px', textAlign: 'center', boxSizing: 'border-box' }}
                        />
                        <button type="button" onClick={() => removeApprovalMember(idx)} style={{ flex: '0 0 36px', padding: '8px 12px', fontSize: '14px', border: 'none', backgroundColor: '#fee2e2', color: '#dc2626', borderRadius: '8px', cursor: 'pointer' }}>✕</button>
                      </div>
                    ))}
                    {approvalTeam.length > 0 && (
                      <div style={{ marginBottom: '8px', fontSize: '12px', fontWeight: '600', color: approvalTeamTotal > 100 ? '#dc2626' : '#16a34a' }}>
                        Total: {approvalTeamTotal}% {approvalTeamTotal > 100 && '⚠️ Exceeds 100%'}
                      </div>
                    )}
                    <button type="button" onClick={addApprovalMember} disabled={approvalTeamTotal >= 100} style={{ padding: '10px 16px', fontSize: '13px', fontWeight: '600', border: '2px dashed #cbd5e1', borderRadius: '8px', backgroundColor: '#f8fafc', color: '#475569', cursor: 'pointer', width: '100%' }}>+ Add Commission Recipient</button>
                    {approvalTeam.length > 0 && (
                      <div style={{ marginTop: '8px', padding: '8px 12px', backgroundColor: '#eff6ff', borderRadius: '8px', fontSize: '11px', color: '#3b82f6' }}>
                        ℹ️ When set, this overrides plan defaults and employee team assignment.
                      </div>
                    )}
                    {approvalTeam.length === 0 && (
                      <div style={{ marginTop: '8px', padding: '8px 12px', backgroundColor: '#fefce8', borderRadius: '8px', fontSize: '11px', color: '#a16207' }}>
                        ℹ️ If empty, plan defaults or employee team will be used as fallback.
                      </div>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: '12px' }}>
                  <button
                    onClick={() => setShowRejectModal(true)}
                    disabled={actionLoading}
                    style={{
                      flex: 1, padding: '16px',
                      backgroundColor: '#fef2f2', color: '#dc2626',
                      border: 'none', borderRadius: '12px',
                      fontSize: '15px', fontWeight: '600', cursor: 'pointer'
                    }}
                  >
                    ❌ Reject
                  </button>
                  <button
                    onClick={handleApprove}
                    disabled={actionLoading}
                    style={{
                      flex: 2, padding: '16px',
                      backgroundColor: actionLoading ? '#94a3b8' : '#16a34a',
                      color: '#fff', border: 'none', borderRadius: '12px',
                      fontSize: '15px', fontWeight: '600', cursor: actionLoading ? 'not-allowed' : 'pointer',
                      boxShadow: '0 4px 12px rgba(22,163,74,0.3)'
                    }}
                  >
                    {actionLoading ? 'Processing...' : '✅ Approve Order'}
                  </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Reject Confirmation Modal */}
      {showRejectModal && (
        <div style={{
          position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.6)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          zIndex: 1002, padding: '20px'
        }}>
          <div style={{
            backgroundColor: '#fff', borderRadius: '20px',
            maxWidth: '440px', width: '100%', padding: '24px'
          }}>
            <h3 style={{ fontSize: '18px', fontWeight: '700', color: '#0f172a', margin: '0 0 8px' }}>
              Reject Order?
            </h3>
            <p style={{ fontSize: '14px', color: '#64748b', margin: '0 0 20px' }}>
              {rejectNotice}
            </p>
            
            <textarea
              value={rejectionReason}
              onChange={(e) => setRejectionReason(e.target.value)}
              placeholder="Reason for rejection (optional)"
              style={{
                width: '100%', padding: '14px', borderRadius: '12px',
                border: '2px solid #e2e8f0', fontSize: '14px',
                minHeight: '100px', resize: 'vertical', marginBottom: '20px',
                boxSizing: 'border-box'
              }}
            />

            <div style={{ display: 'flex', gap: '12px' }}>
              <button
                onClick={() => { setShowRejectModal(false); setRejectionReason(''); }}
                disabled={actionLoading}
                style={{
                  flex: 1, padding: '14px',
                  backgroundColor: '#f8fafc', color: '#64748b',
                  border: 'none', borderRadius: '12px',
                  fontSize: '14px', fontWeight: '600', cursor: 'pointer'
                }}
              >
                Cancel
              </button>
              <button
                onClick={handleReject}
                disabled={actionLoading}
                style={{
                  flex: 1, padding: '14px',
                  backgroundColor: actionLoading ? '#94a3b8' : '#dc2626',
                  color: '#fff', border: 'none', borderRadius: '12px',
                  fontSize: '14px', fontWeight: '600', cursor: actionLoading ? 'not-allowed' : 'pointer'
                }}
              >
                {actionLoading ? 'Processing...' : 'Confirm Reject'}
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};

export default Orders;
