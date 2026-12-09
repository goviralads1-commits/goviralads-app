
import React, { useState, useEffect, useRef } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import api from '../services/api';
import Header from '../components/Header';

// Recharge notifications deep-link here as
// /wallet?tab=rechargeRequests[&requestId=<recharge request _id>].
// The tab lives in the URL so a refresh or a direct link keeps it selected.
const TAB_FROM_PARAM = {
  clients: 'clients',
  rechargerequests: 'rechargeRequests',
  recharges: 'rechargeRequests',
  planrequests: 'planRequests',
  subscriptions: 'planRequests',
};
const TAB_TO_PARAM = { rechargeRequests: 'rechargeRequests', planRequests: 'planRequests' };
const readTabParam = (params) => TAB_FROM_PARAM[String(params.get('tab') || '').toLowerCase()] || 'clients';

// Payment status and order status are separate axes and are shown as such: a UPI
// attempt can be pending payment, while a wallet order is paid at checkout but
// still needs approval before its tasks exist.
const PLAN_PAYMENT_STATUS = {
  PENDING: { label: 'Pending Payment', bg: '#fef3c7', color: '#b45309' },
  PAID: { label: 'Payment Received', bg: '#dcfce7', color: '#15803d' },
  REFUNDED: { label: 'Refunded', bg: '#e2e8f0', color: '#475569' },
};
const PLAN_ORDER_STATUS = {
  PENDING_APPROVAL: 'Awaiting Approval',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
};

// One plan payment request (a plan Order). Wallet and UPI orders are the same
// record type here, so they are told apart by the method badge, never by mixing
// in recharge or subscription records.
const PlanOrderCard = ({ order, highlighted, archived, canManage, canOpenOrder, busy, onOpen, onArchive, onRestore }) => {
  const method = String(order.paymentMethod || '').toUpperCase();
  const isUpi = method === 'UPI';
  const payment = PLAN_PAYMENT_STATUS[order.paymentStatus] || {
    label: order.paymentStatus || 'Unknown',
    bg: '#e2e8f0',
    color: '#475569',
  };
  const planLabel = (order.plans || [])
    .map(p => `${p.title}${Number(p.quantity) > 1 ? ` x${p.quantity}` : ''}`)
    .join(', ') || 'Plan';
  const creditSplit = (Number(order.subscriptionCreditsUsed) || 0) + (Number(order.walletCreditsUsed) || 0);
  // The server labels a legacy record explicitly; never present its defaulted
  // 0/0 as a genuine zero deduction.
  const splitRecorded = order.splitRecorded === true;
  const isPending = order.orderStatus === 'PENDING_APPROVAL';

  return (
    <div id={`plan-order-${order.id}`} style={{
      display: 'flex',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: '12px',
      padding: '16px',
      backgroundColor: isPending ? '#fffbeb' : '#f8fafc',
      borderRadius: '12px',
      border: `2px solid ${highlighted ? '#6366f1' : (order.paymentStatus === 'PENDING' ? '#fcd34d' : '#e2e8f0')}`,
      boxShadow: highlighted ? '0 0 0 3px rgba(99,102,241,0.35)' : 'none'
    }}>
      <div style={{flex: '1 1 240px', minWidth: 0}}>
        <div style={{display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '4px'}}>
          <span style={{fontSize: '14px', fontWeight: '600', color: '#334155'}}>{order.clientName}</span>
          <span style={{
            padding: '2px 8px',
            borderRadius: '6px',
            fontSize: '11px',
            fontWeight: '700',
            letterSpacing: '0.03em',
            backgroundColor: isUpi ? '#ede9fe' : '#e0e7ff',
            color: isUpi ? '#6d28d9' : '#3730a3'
          }}>
            {isUpi ? 'UPI' : (method === 'WALLET' ? 'Wallet' : (order.paymentMethod || '—'))}
          </span>
        </div>
        <p style={{fontSize: '15px', fontWeight: '700', color: '#6366f1', margin: '0 0 4px 0'}}>{planLabel}</p>
        <p style={{fontSize: '14px', fontWeight: '700', color: '#0f172a', margin: '0 0 4px 0'}}>
          ₹{Number(order.totalAmount || 0).toLocaleString('en-IN')}
          <span style={{fontWeight: '500', color: '#64748b', marginLeft: '6px'}}>
            {order.unitCount} item{order.unitCount === 1 ? '' : 's'}
          </span>
        </p>
        {isUpi ? (
          <p style={{fontSize: '12px', color: '#475569', margin: '0 0 4px 0'}}>
            Reference: {order.paymentReference || 'N/A'}
          </p>
        ) : (
          <p style={{fontSize: '12px', color: '#475569', margin: '0 0 4px 0'}}>
            {splitRecorded
              ? `${creditSplit.toLocaleString()} credits deducted (${Number(order.subscriptionCreditsUsed) || 0} subscription + ${Number(order.walletCreditsUsed) || 0} wallet)`
              : 'Source split not recorded (legacy)'}
          </p>
        )}
        <p style={{fontSize: '11px', color: '#94a3b8', margin: 0}}>
          Order {order.orderId} · {new Date(order.createdAt).toLocaleString()}
        </p>
        {archived && (
          <p style={{fontSize: '11px', color: '#b45309', fontWeight: '600', margin: '6px 0 0 0'}}>
            Archived {order.archivedAt ? new Date(order.archivedAt).toLocaleString() : ''}
            {order.archivedByName ? ` by ${order.archivedByName}` : ''}
          </p>
        )}
      </div>
      <div style={{display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '8px', flexShrink: 0}}>
        <span style={{
          padding: '5px 12px',
          borderRadius: '8px',
          fontSize: '12px',
          fontWeight: '700',
          backgroundColor: payment.bg,
          color: payment.color
        }}>
          {payment.label}
        </span>
        <span style={{fontSize: '11px', fontWeight: '600', color: '#64748b'}}>
          {PLAN_ORDER_STATUS[order.orderStatus] || order.orderStatus}
        </span>
        {canOpenOrder && (
          <button
            onClick={onOpen}
            style={{
              padding: '8px 16px',
              background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)',
              color: '#fff',
              fontSize: '13px',
              fontWeight: '600',
              borderRadius: '10px',
              border: 'none',
              cursor: 'pointer'
            }}
          >
            {isPending ? 'Review Payment' : 'View Order'}
          </button>
        )}
        {canManage && (
          <button
            onClick={archived ? onRestore : onArchive}
            disabled={busy}
            style={{
              padding: '6px 14px',
              backgroundColor: 'transparent',
              color: archived ? '#047857' : '#64748b',
              fontSize: '12px',
              fontWeight: '600',
              borderRadius: '8px',
              border: `1px solid ${archived ? '#a7f3d0' : '#e2e8f0'}`,
              cursor: busy ? 'not-allowed' : 'pointer',
              opacity: busy ? 0.6 : 1
            }}
          >
            {busy ? 'Working…' : (archived ? 'Restore' : 'Archive')}
          </button>
        )}
      </div>
    </div>
  );
};

// One payment-type column of Plan Requests. Wallet and UPI orders are split
// into two columns so the payment types are never mixed, while both keep the
// same pending/processed grouping and the same card component.
const PlanOrderColumn = ({ title, subtitle, accent, orders, emptyLabel, highlightedOrderId, canManage, canOpenOrder, loadingId, archived, onOpen, onArchive, onRestore }) => {
  const pending = orders.filter(order => order.orderStatus === 'PENDING_APPROVAL');
  const processed = orders.filter(order => order.orderStatus !== 'PENDING_APPROVAL');
  const renderCard = (order) => (
    <PlanOrderCard
      key={order.id}
      order={order}
      archived={archived}
      canManage={canManage}
      canOpenOrder={canOpenOrder}
      busy={loadingId === order.id}
      highlighted={highlightedOrderId === order.id}
      onOpen={() => onOpen(order)}
      onArchive={() => onArchive(order)}
      onRestore={() => onRestore(order)}
    />
  );

  return (
    <div style={{
      display: 'flex',
      flexDirection: 'column',
      gap: '12px',
      minWidth: 0,
      padding: '16px',
      borderRadius: '16px',
      backgroundColor: '#f8fafc',
      border: '1px solid #e2e8f0',
      borderTop: `4px solid ${accent}`
    }}>
      <div>
        <h3 style={{fontSize: '15px', fontWeight: '700', color: '#0f172a', margin: '0 0 2px 0'}}>{title}</h3>
        <p style={{fontSize: '12px', color: '#64748b', margin: 0}}>{subtitle}</p>
      </div>

      {pending.length > 0 && (
        <>
          <h4 style={{fontSize: '12px', fontWeight: '700', color: '#b45309', textTransform: 'uppercase', letterSpacing: '0.04em', margin: '4px 0 0 0'}}>
            Pending Payment / Approval ({pending.length})
          </h4>
          {pending.map(renderCard)}
        </>
      )}

      {processed.length > 0 && (
        <>
          <h4 style={{fontSize: '12px', fontWeight: '700', color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em', margin: '8px 0 0 0'}}>
            Processed ({processed.length})
          </h4>
          {processed.map(renderCard)}
        </>
      )}

      {orders.length === 0 && (
        <p style={{fontSize: '13px', color: '#94a3b8', textAlign: 'center', padding: '24px 0', margin: 0}}>
          {emptyLabel}
        </p>
      )}
    </div>
  );
};

const Wallet = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const [wallets, setWallets] = useState([]);
  const [rechargeRequests, setRechargeRequests] = useState([]);
  const [subscriptionRequests, setSubscriptionRequests] = useState([]);
  const [planOrders, setPlanOrders] = useState([]);
  const [canReviewOrders, setCanReviewOrders] = useState(false);
  // Archive/restore access (main admin or a custom role with canViewWallet),
  // separate from approval rights, which stay main-admin only.
  const [canArchiveOrders, setCanArchiveOrders] = useState(false);
  // Plan Requests queue filter: archived records are hidden from the active
  // list but stay reachable here and through notification deep links.
  const [planView, setPlanView] = useState('active'); // 'active' | 'archived'
  // Payment-type switch inside Plan Requests: Wallet and UPI requests are shown
  // one category at a time instead of stacking both full lists.
  const [planCategory, setPlanCategory] = useState('wallet'); // 'wallet' | 'upi'
  const [selectedClient, setSelectedClient] = useState(null);
  const [clientWallet, setClientWallet] = useState(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState(null);
  const [walletTab, setWalletTab] = useState(() => readTabParam(searchParams)); // 'clients' | 'rechargeRequests' | 'planRequests'
  // Set by a notification deep link; the matching request card is scrolled to.
  const highlightedRequestId = searchParams.get('requestId');
  const scrolledRequestRef = useRef('');
  // Plan payment notifications deep-link with &orderId=<order _id>.
  const highlightedOrderId = searchParams.get('orderId');
  const scrolledOrderRef = useRef('');
  // Set once per deep-linked order so the Archived/Active view is chosen from
  // the order itself without overriding a later manual filter change.
  const deepLinkViewRef = useRef('');
  
  // Mobile responsive
  const [isMobile, setIsMobile] = useState(window.innerWidth < 768);
  const [mobileView, setMobileView] = useState('list'); // 'list' | 'detail'
  
  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth < 768);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);
  
  // Add funds modal
  const [showAddFunds, setShowAddFunds] = useState(false);
  const [addAmount, setAddAmount] = useState('');
  const [addDescription, setAddDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [loadingId, setLoadingId] = useState(null);

  // Deduct funds modal
  const [showDeductFunds, setShowDeductFunds] = useState(false);
  const [deductAmount, setDeductAmount] = useState('');
  const [deductDescription, setDeductDescription] = useState('');
  const [deductHidden, setDeductHidden] = useState(false);

  useEffect(() => {
    fetchData();
  }, []);

  // URL -> tab: a notification click (or a refresh of that deep link) selects the
  // tab it asked for, including while this page is already mounted.
  useEffect(() => {
    const tabFromUrl = readTabParam(searchParams);
    setWalletTab(prev => (prev === tabFromUrl ? prev : tabFromUrl));
  }, [searchParams]);

  // Tab -> URL: the selection survives a refresh and stays shareable.
  const selectTab = (next) => {
    setWalletTab(next);
    const params = new URLSearchParams(searchParams);
    if (TAB_TO_PARAM[next]) params.set('tab', TAB_TO_PARAM[next]);
    else params.delete('tab');
    if (next !== 'rechargeRequests') params.delete('requestId');
    // A plan order highlight belongs to the Plan Requests tab only.
    if (next !== 'planRequests') params.delete('orderId');
    setSearchParams(params, { replace: true });
  };

  // Bring the request named by the notification into view once its card exists.
  useEffect(() => {
    if (!highlightedRequestId || loading || walletTab !== 'rechargeRequests') return;
    if (scrolledRequestRef.current === highlightedRequestId) return;
    const card = document.getElementById(`recharge-request-${highlightedRequestId}`);
    if (!card) return;
    scrolledRequestRef.current = highlightedRequestId;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [highlightedRequestId, loading, walletTab, rechargeRequests]);

  // Same for a plan payment deep link (Credits -> Plan Requests). A link to an
  // archived order still resolves: the Archived view is selected first, then
  // the exact card is highlighted.
  useEffect(() => {
    if (!highlightedOrderId || loading || walletTab !== 'planRequests') return;
    const target = planOrders.find(order => order.id === highlightedOrderId);
    if (target && deepLinkViewRef.current !== highlightedOrderId) {
      deepLinkViewRef.current = highlightedOrderId;
      const targetView = target.archivedAt ? 'archived' : 'active';
      // A deep-linked UPI order must select the UPI category, otherwise its card
      // would not be rendered by the Wallet/UPI switch.
      const targetCategory = String(target.paymentMethod || '').toUpperCase() === 'UPI' ? 'upi' : 'wallet';
      const viewChanged = planView !== targetView;
      const categoryChanged = planCategory !== targetCategory;
      if (viewChanged) setPlanView(targetView);
      if (categoryChanged) setPlanCategory(targetCategory);
      if (viewChanged || categoryChanged) return;
    }
    if (scrolledOrderRef.current === highlightedOrderId) return;
    const card = document.getElementById(`plan-order-${highlightedOrderId}`);
    if (!card) return;
    scrolledOrderRef.current = highlightedOrderId;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [highlightedOrderId, loading, walletTab, planOrders, planView, planCategory]);

  const fetchData = async () => {
    try {
      const [walletsRes, requestsRes, subRequestsRes, planOrdersRes] = await Promise.all([
        api.get('/admin/wallets'),
        api.get('/admin/recharge-requests'),
        api.get('/admin/subscription-requests'),
        // Plan payments are a separate record type. A failure here must never
        // blank out the recharge and subscription queues.
        api.get('/admin/plan-orders').catch(() => ({ data: { orders: [], canReviewOrders: false } }))
      ]);
      setWallets(walletsRes.data.wallets || []);
      setRechargeRequests(requestsRes.data.requests || []);
      setSubscriptionRequests(subRequestsRes.data.requests || []);
      setPlanOrders(planOrdersRes.data.orders || []);
      setCanReviewOrders(planOrdersRes.data.canReviewOrders === true);
      setCanArchiveOrders(planOrdersRes.data.canArchiveOrders === true);
    } catch (err) {
      console.error('Fetch error:', err);
      setError('Failed to load data');
    } finally {
      setLoading(false);
    }
  };

  const fetchWallets = async () => {
    try {
      const response = await api.get('/admin/wallets');
      setWallets(response.data.wallets || []);
    } catch (err) {
      console.error('Wallets error:', err);
    }
  };

  const fetchRechargeRequests = async () => {
    try {
      const response = await api.get('/admin/recharge-requests');
      setRechargeRequests(response.data.requests || []);
    } catch (err) {
      console.error('Recharge requests error:', err);
    }
  };

  const fetchSubscriptionRequests = async () => {
    try {
      const response = await api.get('/admin/subscription-requests');
      setSubscriptionRequests(response.data.requests || []);
    } catch (err) {
      console.error('Subscription requests error:', err);
    }
  };

  const fetchPlanOrders = async () => {
    try {
      const response = await api.get('/admin/plan-orders');
      setPlanOrders(response.data.orders || []);
      setCanReviewOrders(response.data.canReviewOrders === true);
      setCanArchiveOrders(response.data.canArchiveOrders === true);
    } catch (err) {
      console.error('Plan orders error:', err);
    }
  };

  // Archive/restore write archive metadata only: the backend keeps the payment
  // and order status untouched and rejects anyone but the main admin.
  const handleArchiveOrder = async (order) => {
    if (!order) return;
    try {
      setLoadingId(order.id);
      await api.post(`/admin/orders/${order.id}/archive`);
      setArchiveConfirm(null);
      setToast({ type: 'success', message: `Archived ${order.orderId}. Payment and order status are unchanged.` });
      setTimeout(() => setToast(null), 4000);
      await fetchPlanOrders();
    } catch (err) {
      console.error('Archive order error:', err);
      setToast({ type: 'error', message: err.response?.data?.error || 'Failed to archive request' });
      setTimeout(() => setToast(null), 4000);
    } finally {
      setLoadingId(null);
    }
  };

  const handleRestoreOrder = async (order) => {
    if (!order) return;
    try {
      setLoadingId(order.id);
      await api.post(`/admin/orders/${order.id}/restore`);
      setToast({ type: 'success', message: `Restored ${order.orderId} to the active list.` });
      setTimeout(() => setToast(null), 4000);
      await fetchPlanOrders();
    } catch (err) {
      console.error('Restore order error:', err);
      setToast({ type: 'error', message: err.response?.data?.error || 'Failed to restore request' });
      setTimeout(() => setToast(null), 4000);
    } finally {
      setLoadingId(null);
    }
  };

  const handleApprove = async (requestId) => {
    try {
      setLoadingId(requestId);
      const res = await api.post(`/admin/recharge-requests/${requestId}/approve`);
      const warning = res.data.billingWarning;
      setToast(warning ? { type: 'warning', message: warning } : 'Approved successfully');
      setTimeout(() => setToast(null), warning ? 15000 : 3000);
      try {
        await Promise.all([fetchWallets(), fetchRechargeRequests()]);
        if (selectedClient) await fetchClientWallet(selectedClient);
      } catch (refreshErr) {
        console.warn('Refresh after approve had issues:', refreshErr);
      }
    } catch (err) {
      console.error('Approve error:', err);
      setToast(err.response?.data?.error || 'Something went wrong. Please try again.');
      setTimeout(() => setToast(null), 4000);
    } finally {
      setLoadingId(null);
    }
  };

  const handleReject = async (requestId) => {
    try {
      setLoadingId(requestId);
      await api.post(`/admin/recharge-requests/${requestId}/reject`);
      setToast('Rejected successfully');
      setTimeout(() => setToast(null), 3000);
      try {
        await fetchRechargeRequests();
      } catch (refreshErr) {
        console.warn('Refresh after reject had issues:', refreshErr);
      }
    } catch (err) {
      console.error('Reject error:', err);
      setToast(err.response?.data?.error || 'Something went wrong. Please try again.');
      setTimeout(() => setToast(null), 4000);
    } finally {
      setLoadingId(null);
    }
  };

  // Subscription Request Handlers
  const handleSubscriptionApprove = async (requestId) => {
    try {
      setLoadingId(requestId);
      const res = await api.post(`/admin/subscription-requests/${requestId}/approve`);
      // Success - show green toast
      setToast({ type: 'success', message: `✅ Approved! ${res.data.totalCredits || ''} credits added` });
      setTimeout(() => setToast(null), 3000);
      try {
        await Promise.all([fetchWallets(), fetchSubscriptionRequests()]);
        if (selectedClient) await fetchClientWallet(selectedClient);
      } catch (refreshErr) {
        console.warn('Refresh after approve had issues:', refreshErr);
      }
    } catch (err) {
      console.error('Subscription approve error:', err);
      // Error - show red toast
      setToast({ type: 'error', message: err.response?.data?.details || err.response?.data?.error || 'Failed to approve' });
      setTimeout(() => setToast(null), err.response?.data?.code === 'BILLING_RECONCILIATION_REQUIRED' ? 15000 : 4000);
    } finally {
      setLoadingId(null);
    }
  };

  const handleSubscriptionReject = async (requestId) => {
    try {
      setLoadingId(requestId);
      await api.post(`/admin/subscription-requests/${requestId}/reject`);
      setToast('Rejected successfully');
      setTimeout(() => setToast(null), 3000);
      try {
        await fetchSubscriptionRequests();
      } catch (refreshErr) {
        console.warn('Refresh after reject had issues:', refreshErr);
      }
    } catch (err) {
      console.error('Subscription reject error:', err);
      setToast(err.response?.data?.error || 'Something went wrong. Please try again.');
      setTimeout(() => setToast(null), 4000);
    } finally {
      setLoadingId(null);
    }
  };

  // Delete confirmation state
  const [deleteConfirm, setDeleteConfirm] = useState(null); // { id, type: 'recharge'|'subscription' }
  // Archive confirmation state: { order } while the archive modal is open.
  const [archiveConfirm, setArchiveConfirm] = useState(null);

  const handleDeleteRecharge = async (requestId) => {
    try {
      setLoadingId(requestId);
      await api.delete(`/admin/recharge-requests/${requestId}`);
      setToast('Request deleted');
      setTimeout(() => setToast(null), 3000);
      try {
        await fetchRechargeRequests();
      } catch (refreshErr) {
        console.warn('Refresh after delete had issues:', refreshErr);
      }
    } catch (err) {
      console.error('Delete error:', err);
      setToast(err.response?.data?.error || 'Failed to delete request');
      setTimeout(() => setToast(null), 4000);
    } finally {
      setLoadingId(null);
      setDeleteConfirm(null);
    }
  };

  const handleDeleteSubscription = async (requestId) => {
    try {
      setLoadingId(requestId);
      await api.delete(`/admin/subscription-requests/${requestId}`);
      setToast('Request deleted');
      setTimeout(() => setToast(null), 3000);
      try {
        await fetchSubscriptionRequests();
      } catch (refreshErr) {
        console.warn('Refresh after delete had issues:', refreshErr);
      }
    } catch (err) {
      console.error('Delete error:', err);
      setToast(err.response?.data?.error || 'Failed to delete request');
      setTimeout(() => setToast(null), 4000);
    } finally {
      setLoadingId(null);
      setDeleteConfirm(null);
    }
  };

  const fetchClientWallet = async (clientId) => {
    setDetailLoading(true);
    try {
      const response = await api.get(`/admin/wallets/${clientId}`);
      setClientWallet(response.data);
      setSelectedClient(clientId);
      if (isMobile) setMobileView('detail');
    } catch (err) {
      console.error('Client wallet error:', err);
      setToast('Failed to load client wallet');
      setTimeout(() => setToast(null), 3000);
    } finally {
      setDetailLoading(false);
    }
  };

  const handleAddFunds = async (e) => {
    e.preventDefault();
    if (!selectedClient || !addAmount) return;
    
    setSubmitting(true);
    try {
      await api.post(`/admin/wallets/${selectedClient}/adjust`, {
        credits: parseFloat(addAmount),
        description: addDescription || 'Admin credit adjustment'
      });
      
      // Refresh data
      await fetchWallets();
      await fetchClientWallet(selectedClient);
      
      setShowAddFunds(false);
      setAddAmount('');
      setAddDescription('');
      setToast({ type: 'success', message: `+${addAmount} credits added successfully` });
      setTimeout(() => setToast(null), 3000);
    } catch (err) {
      console.error('Add funds error:', err);
      setToast({ type: 'error', message: err.response?.data?.error || 'Failed to add funds' });
      setTimeout(() => setToast(null), 4000);
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeductFunds = async (e) => {
    e.preventDefault();
    if (!selectedClient || !deductAmount) return;
    
    const amount = parseFloat(deductAmount);
    if (amount <= 0) {
      setToast({ type: 'error', message: 'Amount must be greater than 0' });
      setTimeout(() => setToast(null), 3000);
      return;
    }
    
    setSubmitting(true);
    try {
      await api.post(`/admin/wallets/${selectedClient}/adjust`, {
        credits: -amount, // Negative for deduction
        description: deductDescription || 'Admin credit deduction',
        isHidden: deductHidden
      });
      
      // Refresh data
      await fetchWallets();
      await fetchClientWallet(selectedClient);
      
      setShowDeductFunds(false);
      setDeductAmount('');
      setDeductDescription('');
      setDeductHidden(false);
      setToast({ type: 'success', message: `-${amount} credits deducted successfully` });
      setTimeout(() => setToast(null), 3000);
    } catch (err) {
      console.error('Deduct funds error:', err);
      setToast({ type: 'error', message: err.response?.data?.error || 'Failed to deduct funds' });
      setTimeout(() => setToast(null), 4000);
    } finally {
      setSubmitting(false);
    }
  };

  // Badge: pending plan payments (UPI awaiting verification or wallet orders
  // awaiting approval) plus pending subscription requests. Archived requests
  // are hidden from the queue, so they never contribute to the badge.
  const pendingPlanOrderCount = planOrders.filter(order => !order.archivedAt && order.orderStatus === 'PENDING_APPROVAL').length;
  const pendingPlanRequestCount = pendingPlanOrderCount + subscriptionRequests.filter(r => r.status === 'PENDING').length;

  const activePlanOrders = planOrders.filter(order => !order.archivedAt);
  const archivedPlanOrders = planOrders.filter(order => !!order.archivedAt);
  const visiblePlanOrders = planView === 'archived' ? archivedPlanOrders : activePlanOrders;
  // Payment types stay separate: an order belongs to exactly one category, and
  // only the selected category is rendered.
  const walletPlanOrders = visiblePlanOrders.filter(order => String(order.paymentMethod || '').toUpperCase() !== 'UPI');
  const upiPlanOrders = visiblePlanOrders.filter(order => String(order.paymentMethod || '').toUpperCase() === 'UPI');
  const selectedPlanOrders = planCategory === 'upi' ? upiPlanOrders : walletPlanOrders;

  if (loading) {
    return (
      <div style={{minHeight: '100vh', backgroundColor: '#f8fafc', paddingBottom: '100px'}}>
        <Header />
        <div style={{maxWidth: '1400px', margin: '0 auto', padding: '24px 20px'}}>
          <div style={{display: 'grid', gridTemplateColumns: '1fr 2fr', gap: '24px'}}>
            <div style={{backgroundColor: '#fff', borderRadius: '20px', padding: '24px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)'}}>
              {[1,2,3,4].map(i => (
                <div key={i} style={{padding: '16px', marginBottom: '12px', backgroundColor: '#f8fafc', borderRadius: '12px'}}>
                  <div style={{width: '60%', height: '18px', backgroundColor: '#e2e8f0', borderRadius: '4px', marginBottom: '8px', animation: 'pulse 1.5s infinite'}}></div>
                  <div style={{width: '40%', height: '24px', backgroundColor: '#e2e8f0', borderRadius: '4px', animation: 'pulse 1.5s infinite'}}></div>
                </div>
              ))}
            </div>
            <div style={{backgroundColor: '#fff', borderRadius: '20px', padding: '24px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)'}}>
              <div style={{width: '200px', height: '28px', backgroundColor: '#e2e8f0', borderRadius: '6px', marginBottom: '24px', animation: 'pulse 1.5s infinite'}}></div>
              <div style={{width: '100%', height: '200px', backgroundColor: '#f8fafc', borderRadius: '12px', animation: 'pulse 1.5s infinite'}}></div>
            </div>
          </div>
        </div>
        <style>{`@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }`}</style>
      </div>
    );
  }

  return (
    <div style={{minHeight: '100vh', backgroundColor: '#f8fafc', paddingBottom: '100px'}}>
      <Header />
      
      {/* Toast */}
      {toast && ((
        () => {
          const msg = typeof toast === 'object' ? toast.message : toast;
          const isError = typeof toast === 'object' 
            ? toast.type === 'error' 
            : (msg.toLowerCase().includes('fail') || msg.toLowerCase().includes('error') || msg.toLowerCase().includes('insufficient'));
          return (
            <div style={{
              position: 'fixed', top: '80px', left: '50%', transform: 'translateX(-50%)',
              backgroundColor: isError ? '#ef4444' : toast?.type === 'warning' ? '#b45309' : '#10b981',
              color: '#fff', padding: '12px 24px', borderRadius: '12px', fontSize: '14px', fontWeight: '600',
              boxShadow: '0 8px 24px rgba(0,0,0,0.15)', zIndex: 100
            }}>
              {msg}
            </div>
          );
        }
      )())}

      <div style={{maxWidth: '1400px', margin: '0 auto', padding: '24px 20px'}}>
        <h1 style={{fontSize: '28px', fontWeight: '700', color: '#0f172a', marginBottom: '24px'}}>Credits Management</h1>
        
        {/* Tab Switcher */}
        <div style={{display: 'flex', gap: '8px', marginBottom: '20px', flexWrap: 'wrap'}}>
          <button
            onClick={() => selectTab('clients')}
            style={{
              padding: '12px 24px',
              fontSize: '14px',
              fontWeight: '600',
              borderRadius: '12px',
              border: 'none',
              cursor: 'pointer',
              backgroundColor: walletTab === 'clients' ? '#6366f1' : '#f1f5f9',
              color: walletTab === 'clients' ? '#fff' : '#64748b',
              transition: 'all 0.2s'
            }}
          >
            Client Credits
          </button>
          <button
            onClick={() => selectTab('rechargeRequests')}
            style={{
              padding: '12px 24px',
              fontSize: '14px',
              fontWeight: '600',
              borderRadius: '12px',
              border: 'none',
              cursor: 'pointer',
              backgroundColor: walletTab === 'rechargeRequests' ? '#6366f1' : '#f1f5f9',
              color: walletTab === 'rechargeRequests' ? '#fff' : '#64748b',
              transition: 'all 0.2s',
              position: 'relative'
            }}
          >
            Recharge Requests
            {rechargeRequests.filter(r => r.status === 'PENDING').length > 0 && (
              <span style={{
                position: 'absolute', top: '-6px', right: '-6px',
                width: '20px', height: '20px',
                backgroundColor: '#ef4444', color: '#fff',
                borderRadius: '50%', fontSize: '11px', fontWeight: '700',
                display: 'flex', alignItems: 'center', justifyContent: 'center'
              }}>
                {rechargeRequests.filter(r => r.status === 'PENDING').length}
              </span>
            )}
          </button>
          <button
            onClick={() => selectTab('planRequests')}
            style={{
              padding: '12px 24px',
              fontSize: '14px',
              fontWeight: '600',
              borderRadius: '12px',
              border: 'none',
              cursor: 'pointer',
              backgroundColor: walletTab === 'planRequests' ? '#6366f1' : '#f1f5f9',
              color: walletTab === 'planRequests' ? '#fff' : '#64748b',
              transition: 'all 0.2s',
              position: 'relative'
            }}
          >
            Plan Requests
            {pendingPlanRequestCount > 0 && (
              <span style={{
                position: 'absolute', top: '-6px', right: '-6px',
                width: '20px', height: '20px',
                backgroundColor: '#ef4444', color: '#fff',
                borderRadius: '50%', fontSize: '11px', fontWeight: '700',
                display: 'flex', alignItems: 'center', justifyContent: 'center'
              }}>
                {pendingPlanRequestCount}
              </span>
            )}
          </button>
        </div>

        {walletTab === 'clients' ? (
        <div style={{display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '380px 1fr', gap: '24px'}}>
          {/* Client List - hidden on mobile when viewing detail */}
          {(!isMobile || mobileView === 'list') && (
          <div style={{backgroundColor: '#fff', borderRadius: '20px', padding: '20px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)'}}>
            <h2 style={{fontSize: '16px', fontWeight: '700', color: '#334155', marginBottom: '16px'}}>Clients</h2>
            
            {wallets.length === 0 ? (
              <p style={{fontSize: '14px', color: '#94a3b8', textAlign: 'center', padding: '32px 0'}}>No clients found</p>
            ) : (
              <div style={{display: 'flex', flexDirection: 'column', gap: '8px'}}>
                {wallets.map(wallet => (
                  <div
                    key={wallet.clientId}
                    onClick={() => fetchClientWallet(wallet.clientId)}
                    style={{
                      padding: '16px',
                      backgroundColor: selectedClient === wallet.clientId ? '#eef2ff' : '#f8fafc',
                      borderRadius: '12px',
                      cursor: 'pointer',
                      border: selectedClient === wallet.clientId ? '2px solid #6366f1' : '2px solid transparent',
                      transition: 'all 0.2s'
                    }}
                  >
                    <p style={{fontSize: '14px', fontWeight: '600', color: '#334155', margin: '0 0 4px 0'}}>
                      {wallet.clientIdentifier}
                    </p>
                    <p style={{fontSize: '20px', fontWeight: '700', color: '#0f172a', margin: 0}}>
                      {wallet.balance.toFixed(2)} credits
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>
          )}

          {/* Client Detail - hidden on mobile when viewing list */}
          {(!isMobile || mobileView === 'detail') && (
          <div style={{backgroundColor: '#fff', borderRadius: '20px', padding: '24px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)'}}>
            {isMobile && selectedClient && (
              <button
                onClick={() => { setMobileView('list'); setSelectedClient(null); setClientWallet(null); }}
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: '6px',
                  padding: '10px 16px', marginBottom: '16px',
                  backgroundColor: '#f1f5f9', color: '#475569',
                  fontSize: '14px', fontWeight: '600', borderRadius: '10px',
                  border: 'none', cursor: 'pointer'
                }}
              >
                ← Back to Clients
              </button>
            )}
            {!selectedClient ? (
              <div style={{textAlign: 'center', padding: '60px 0'}}>
                <p style={{fontSize: '16px', color: '#94a3b8'}}>Select a client to view wallet details</p>
              </div>
            ) : detailLoading ? (
              <div style={{textAlign: 'center', padding: '60px 0'}}>
                <p style={{fontSize: '14px', color: '#64748b'}}>Loading...</p>
              </div>
            ) : clientWallet ? (
              <>
                {/* Header */}
                <div style={{display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '24px', gap: '12px'}}>
                  <div>
                    <h2 style={{fontSize: '18px', fontWeight: '700', color: '#334155', margin: '0 0 4px 0'}}>
                      {clientWallet.clientIdentifier}
                    </h2>
                    <p style={{fontSize: '32px', fontWeight: '800', color: '#0f172a', margin: 0}}>
                      {clientWallet.balance.toFixed(2)} credits
                    </p>
                  </div>
                  <div style={{display: 'flex', gap: '8px', flexWrap: 'wrap'}}>
                    <button
                      onClick={() => setShowAddFunds(true)}
                      style={{
                        padding: '12px 20px',
                        background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                        color: '#fff',
                        fontSize: '14px',
                        fontWeight: '600',
                        borderRadius: '12px',
                        border: 'none',
                        cursor: 'pointer',
                        boxShadow: '0 4px 12px rgba(16,185,129,0.3)'
                      }}
                    >
                      + Add Funds
                    </button>
                    <button
                      onClick={() => setShowDeductFunds(true)}
                      style={{
                        padding: '12px 20px',
                        background: 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)',
                        color: '#fff',
                        fontSize: '14px',
                        fontWeight: '600',
                        borderRadius: '12px',
                        border: 'none',
                        cursor: 'pointer',
                        boxShadow: '0 4px 12px rgba(239,68,68,0.3)'
                      }}
                    >
                      − Deduct Funds
                    </button>
                  </div>
                </div>

                {/* Transaction History */}
                <h3 style={{fontSize: '14px', fontWeight: '700', color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '16px'}}>
                  Transaction History
                </h3>
                
                {clientWallet.transactions?.length === 0 ? (
                  <p style={{fontSize: '14px', color: '#94a3b8', textAlign: 'center', padding: '32px 0'}}>No transactions yet</p>
                ) : (
                  <div style={{display: 'flex', flexDirection: 'column', gap: '8px'}}>
                    {clientWallet.transactions?.map(tx => {
                      const delta = typeof tx.creditDelta === 'number' ? tx.creditDelta : 0;
                      const isPositive = delta > 0;
                      const isZero = delta === 0;
                      const type = tx.type?.toUpperCase() || '';
                      const getLabel = () => {
                        switch (type) {
                          case 'RECHARGE_APPROVED':     return 'Wallet Recharge';
                          case 'SUBSCRIPTION_PURCHASE': return 'Buy Credits';
                          case 'ORDER_PAYMENT':         return 'Order Payment';
                          case 'ORDER_REFUND':          return 'Order Refund';
                          case 'REFUND':                return 'Refund';
                          case 'PLAN_PURCHASE':         return 'Plan Purchase';
                          case 'SUBSCRIPTION_DEDUCTION': return 'Subscription Usage';
                          case 'MANUAL_CREDIT':         return 'Manual Credit';
                          case 'MANUAL_DEBIT':          return 'Manual Deduction';
                          case 'ADMIN_ADJUSTMENT':      return 'Admin Adjustment';
                          case 'EARNINGS_REDEEM':       return 'Earnings Redeem';
                          case 'SUBSCRIPTION_EXPIRED':  return 'Subscription Expired';
                          default:                      return tx.description || tx.type || 'Transaction';
                        }
                      };
                      return (
                      <div key={tx.id} style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '14px 16px',
                        backgroundColor: '#f8fafc',
                        borderRadius: '12px'
                      }}>
                        <div style={{minWidth: 0, flex: 1}}>
                          <p style={{fontSize: '14px', fontWeight: '600', color: '#334155', margin: '0 0 4px 0', wordBreak: 'break-word'}}>
                            {getLabel()}
                          </p>
                          <p style={{fontSize: '12px', color: '#94a3b8', margin: 0}}>
                            {new Date(tx.createdAt).toLocaleString()}
                            {tx.referenceId && <span style={{marginLeft: '8px'}}>• Ref: {tx.referenceId.slice(-8)}</span>}
                          </p>
                        </div>
                        <span style={{
                          fontSize: '16px',
                          fontWeight: '700',
                          color: isZero ? '#94a3b8' : isPositive ? '#10b981' : '#ef4444',
                          flexShrink: 0,
                          marginLeft: '12px'
                        }}>
                          {isZero ? '—' : `${isPositive ? '+' : ''}${delta.toLocaleString('en-IN')} credits`}
                        </span>
                      </div>
                      );
                    })}
                  </div>
                )}
              </>
            ) : null}
          </div>
          )}
        </div>
        ) : walletTab === 'rechargeRequests' ? (
        /* Recharge Requests Tab */
        <div style={{backgroundColor: '#fff', borderRadius: '20px', padding: '24px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)'}}>
          <h2 style={{fontSize: '18px', fontWeight: '700', color: '#334155', marginBottom: '20px'}}>Recharge Requests</h2>
          
          {rechargeRequests.length === 0 ? (
            <p style={{fontSize: '14px', color: '#94a3b8', textAlign: 'center', padding: '40px 0'}}>No recharge requests yet</p>
          ) : (
            <div style={{display: 'flex', flexDirection: 'column', gap: '12px'}}>
              {/* Pending Requests First */}
              {rechargeRequests.filter(r => r.status === 'PENDING').length > 0 && (
                <>
                  <h3 style={{fontSize: '14px', fontWeight: '600', color: '#f59e0b', textTransform: 'uppercase', letterSpacing: '0.05em', margin: '8px 0'}}>Pending Approval</h3>
                  {rechargeRequests.filter(r => r.status === 'PENDING').map(req => (
                    <div key={req.id} id={`recharge-request-${req.id}`} style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '12px',
                      padding: '16px',
                      backgroundColor: '#fffbeb',
                      borderRadius: '12px',
                      border: '2px solid #fcd34d',
                      // Deep-linked from a notification: mark the exact request.
                      boxShadow: highlightedRequestId === req.id ? '0 0 0 3px rgba(99,102,241,0.45)' : 'none'
                    }}>
                      <div style={{flex: '1 1 200px', minWidth: 0}}>
                        <p style={{fontSize: '14px', fontWeight: '600', color: '#334155', margin: '0 0 4px 0'}}>
                          {req.clientIdentifier}
                        </p>
                        <p style={{fontSize: '22px', fontWeight: '800', color: '#0f172a', margin: '0 0 4px 0'}}>
                          ₹{req.amount.toFixed(2)}
                        </p>
                        <p style={{fontSize: '12px', color: '#94a3b8', margin: 0}}>
                          Ref: {req.paymentReference} • {new Date(req.createdAt).toLocaleString()}
                        </p>
                      </div>
                      <div style={{display: 'flex', gap: '8px', flexShrink: 0}}>
                        <button
                          onClick={() => handleReject(req.id)}
                          disabled={loadingId === req.id}
                          style={{
                            padding: '8px 16px',
                            backgroundColor: '#fee2e2',
                            color: '#dc2626',
                            fontSize: '13px',
                            fontWeight: '600',
                            borderRadius: '10px',
                            border: 'none',
                            cursor: loadingId === req.id ? 'not-allowed' : 'pointer',
                            opacity: loadingId === req.id ? 0.6 : 1
                          }}
                        >
                          Reject
                        </button>
                        <button
                          onClick={() => handleApprove(req.id)}
                          disabled={loadingId === req.id}
                          style={{
                            padding: '8px 16px',
                            background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                            color: '#fff',
                            fontSize: '13px',
                            fontWeight: '600',
                            borderRadius: '10px',
                            border: 'none',
                            cursor: loadingId === req.id ? 'not-allowed' : 'pointer',
                            opacity: loadingId === req.id ? 0.6 : 1,
                            boxShadow: '0 4px 12px rgba(16,185,129,0.3)'
                          }}
                        >
                          {loadingId === req.id ? 'Processing...' : 'Approve'}
                        </button>
                        <button
                          onClick={() => setDeleteConfirm({ id: req.id, type: 'recharge' })}
                          disabled={loadingId === req.id}
                          style={{
                            padding: '8px 16px',
                            backgroundColor: '#f1f5f9',
                            color: '#64748b',
                            fontSize: '13px',
                            fontWeight: '600',
                            borderRadius: '10px',
                            border: '1px solid #e2e8f0',
                            cursor: loadingId === req.id ? 'not-allowed' : 'pointer',
                            opacity: loadingId === req.id ? 0.6 : 1
                          }}
                        >
                          🗑
                        </button>
                      </div>
                    </div>
                  ))}
                </>
              )}

              {/* Processed Requests */}
              {rechargeRequests.filter(r => r.status !== 'PENDING').length > 0 && (
                <>
                  <h3 style={{fontSize: '14px', fontWeight: '600', color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em', margin: '16px 0 8px 0'}}>History</h3>
                  {rechargeRequests.filter(r => r.status !== 'PENDING').map(req => (
                    <div key={req.id} id={`recharge-request-${req.id}`} style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '14px 20px',
                      backgroundColor: '#f8fafc',
                      borderRadius: '12px',
                      boxShadow: highlightedRequestId === req.id ? '0 0 0 3px rgba(99,102,241,0.45)' : 'none'
                    }}>
                      <div>
                        <p style={{fontSize: '14px', fontWeight: '600', color: '#334155', margin: '0 0 2px 0'}}>
                          {req.clientIdentifier}
                        </p>
                        <p style={{fontSize: '16px', fontWeight: '700', color: '#0f172a', margin: '0 0 4px 0'}}>
                          ₹{req.amount.toFixed(2)}
                        </p>
                        <p style={{fontSize: '11px', color: '#94a3b8', margin: 0}}>
                          {new Date(req.createdAt).toLocaleString()}
                        </p>
                      </div>
                      <span style={{
                        padding: '6px 14px',
                        borderRadius: '8px',
                        fontSize: '12px',
                        fontWeight: '600',
                        backgroundColor: req.status === 'APPROVED' ? '#dcfce7' : '#fee2e2',
                        color: req.status === 'APPROVED' ? '#15803d' : '#dc2626'
                      }}>
                        {req.status}
                      </span>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}
        </div>
        ) : (
        /* Plan Requests Tab */
        <div style={{backgroundColor: '#fff', borderRadius: '20px', padding: '24px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)'}}>
          <div style={{display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', marginBottom: '16px'}}>
            <div>
              <h2 style={{fontSize: '18px', fontWeight: '700', color: '#334155', margin: '0 0 4px 0'}}>Plan Requests</h2>
              <p style={{fontSize: '13px', color: '#64748b', margin: 0}}>
                Plan payments only — wallet recharges stay in the Recharge Requests tab.
              </p>
            </div>
            <div style={{display: 'inline-flex', gap: '4px', padding: '4px', backgroundColor: '#f1f5f9', borderRadius: '12px'}}>
              <button
                onClick={() => setPlanView('active')}
                style={{
                  padding: '8px 16px',
                  fontSize: '13px',
                  fontWeight: '600',
                  borderRadius: '9px',
                  border: 'none',
                  cursor: 'pointer',
                  backgroundColor: planView === 'active' ? '#fff' : 'transparent',
                  color: planView === 'active' ? '#3730a3' : '#64748b',
                  boxShadow: planView === 'active' ? '0 1px 3px rgba(15,23,42,0.12)' : 'none'
                }}
              >
                Active ({activePlanOrders.length})
              </button>
              <button
                onClick={() => setPlanView('archived')}
                style={{
                  padding: '8px 16px',
                  fontSize: '13px',
                  fontWeight: '600',
                  borderRadius: '9px',
                  border: 'none',
                  cursor: 'pointer',
                  backgroundColor: planView === 'archived' ? '#fff' : 'transparent',
                  color: planView === 'archived' ? '#3730a3' : '#64748b',
                  boxShadow: planView === 'archived' ? '0 1px 3px rgba(15,23,42,0.12)' : 'none'
                }}
              >
                Archived ({archivedPlanOrders.length})
              </button>
            </div>
          </div>

          {planView === 'archived' && (
            <p style={{fontSize: '12px', color: '#92400e', backgroundColor: '#fffbeb', border: '1px solid #fde68a', borderRadius: '10px', padding: '10px 14px', margin: '0 0 16px 0'}}>
              Archived requests are hidden from the active queue. Their order records, payment references and statuses are unchanged.
            </p>
          )}

          {!canArchiveOrders && (
            <p style={{fontSize: '12px', color: '#94a3b8', margin: '0 0 16px 0'}}>
              Your role does not include wallet access, so plan requests are hidden.
            </p>
          )}

          {!canReviewOrders && canArchiveOrders && (
            <p style={{fontSize: '12px', color: '#94a3b8', margin: '0 0 16px 0'}}>
              Only the main admin can approve or reject plan payments. You can archive and restore requests.
            </p>
          )}

          {/* Wallet / UPI switch — one payment category at a time, so the two
              complete request lists are never stacked vertically. */}
          <div style={{display: 'inline-flex', gap: '4px', padding: '4px', backgroundColor: '#f1f5f9', borderRadius: '12px', marginBottom: '16px', flexWrap: 'wrap'}}>
            <button
              onClick={() => setPlanCategory('wallet')}
              aria-pressed={planCategory === 'wallet'}
              style={{
                padding: '8px 16px',
                fontSize: '13px',
                fontWeight: '600',
                borderRadius: '9px',
                border: 'none',
                cursor: 'pointer',
                backgroundColor: planCategory === 'wallet' ? '#fff' : 'transparent',
                color: planCategory === 'wallet' ? '#3730a3' : '#64748b',
                boxShadow: planCategory === 'wallet' ? '0 1px 3px rgba(15,23,42,0.12)' : 'none'
              }}
            >
              Wallet Requests ({walletPlanOrders.length})
            </button>
            <button
              onClick={() => setPlanCategory('upi')}
              aria-pressed={planCategory === 'upi'}
              style={{
                padding: '8px 16px',
                fontSize: '13px',
                fontWeight: '600',
                borderRadius: '9px',
                border: 'none',
                cursor: 'pointer',
                backgroundColor: planCategory === 'upi' ? '#fff' : 'transparent',
                color: planCategory === 'upi' ? '#3730a3' : '#64748b',
                boxShadow: planCategory === 'upi' ? '0 1px 3px rgba(15,23,42,0.12)' : 'none'
              }}
            >
              UPI Requests ({upiPlanOrders.length})
            </button>
          </div>

          <div style={{marginBottom: '24px'}}>
            <PlanOrderColumn
              title={planCategory === 'upi' ? 'UPI Orders' : 'Credits / Wallet Orders'}
              subtitle={planCategory === 'upi' ? 'Direct UPI payments tracked against a reference' : "Paid from the client's credit balance"}
              accent={planCategory === 'upi' ? '#7c3aed' : '#4f46e5'}
              orders={selectedPlanOrders}
              emptyLabel={planCategory === 'upi'
                ? (planView === 'archived' ? 'No archived UPI orders' : 'No UPI orders')
                : (planView === 'archived' ? 'No archived wallet orders' : 'No wallet orders')}
              highlightedOrderId={highlightedOrderId}
              canManage={canArchiveOrders}
              canOpenOrder={canReviewOrders}
              loadingId={loadingId}
              archived={planView === 'archived'}
              onOpen={(order) => navigate(`/orders?orderId=${order.id}`)}
              onArchive={(order) => setArchiveConfirm({ order })}
              onRestore={handleRestoreOrder}
            />
          </div>

          {subscriptionRequests.length > 0 && (
            <h3 style={{fontSize: '14px', fontWeight: '600', color: '#6366f1', textTransform: 'uppercase', letterSpacing: '0.05em', margin: '8px 0'}}>Subscription Requests</h3>
          )}
          
          {subscriptionRequests.length === 0 ? (
            planOrders.length === 0 ? (
              <p style={{fontSize: '14px', color: '#94a3b8', textAlign: 'center', padding: '40px 0'}}>No plan requests yet</p>
            ) : null
          ) : (
            <div style={{display: 'flex', flexDirection: 'column', gap: '12px'}}>
              {/* Pending Requests First */}
              {subscriptionRequests.filter(r => r.status === 'PENDING').length > 0 && (
                <>
                  <h3 style={{fontSize: '14px', fontWeight: '600', color: '#f59e0b', textTransform: 'uppercase', letterSpacing: '0.05em', margin: '8px 0'}}>Pending Approval</h3>
                  {subscriptionRequests.filter(r => r.status === 'PENDING').map(req => (
                    <div key={req.id} style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '12px',
                      padding: '16px',
                      backgroundColor: '#fffbeb',
                      borderRadius: '12px',
                      border: '2px solid #fcd34d'
                    }}>
                      <div style={{flex: '1 1 200px', minWidth: 0}}>
                        <p style={{fontSize: '14px', fontWeight: '600', color: '#334155', margin: '0 0 4px 0'}}>
                          {req.clientIdentifier}
                        </p>
                        <p style={{fontSize: '16px', fontWeight: '700', color: '#6366f1', margin: '0 0 4px 0'}}>
                          {req.planName || req.planId?.name || 'Plan'}
                        </p>
                        <p style={{fontSize: '14px', fontWeight: '600', color: '#0f172a', margin: '0 0 4px 0'}}>
                          {req.totalCredits || ((req.planCredits || 0) + (req.planBonusCredits || 0))} credits
                        </p>
                        <p style={{fontSize: '13px', fontWeight: '600', color: '#0f172a', margin: '0 0 4px 0'}}>
                          ₹{Number(req.finalPrice || 0).toLocaleString('en-IN')}
                        </p>
                        {req.paymentMethod === 'UPI' && (
                          <p style={{fontSize: '12px', color: '#475569', margin: '0 0 4px 0'}}>
                            UPI attempt — Ref: {req.transactionId || 'N/A'}
                          </p>
                        )}
                        <p style={{fontSize: '12px', color: '#94a3b8', margin: 0}}>
                          {new Date(req.createdAt).toLocaleString()}
                        </p>
                      </div>
                      <div style={{display: 'flex', gap: '8px', flexShrink: 0}}>
                        <button
                          onClick={() => handleSubscriptionReject(req.id)}
                          disabled={loadingId === req.id}
                          style={{
                            padding: '8px 16px',
                            backgroundColor: '#fee2e2',
                            color: '#dc2626',
                            fontSize: '13px',
                            fontWeight: '600',
                            borderRadius: '10px',
                            border: 'none',
                            cursor: loadingId === req.id ? 'not-allowed' : 'pointer',
                            opacity: loadingId === req.id ? 0.6 : 1
                          }}
                        >
                          Reject
                        </button>
                        <button
                          onClick={() => handleSubscriptionApprove(req.id)}
                          disabled={loadingId === req.id}
                          style={{
                            padding: '8px 16px',
                            background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                            color: '#fff',
                            fontSize: '13px',
                            fontWeight: '600',
                            borderRadius: '10px',
                            border: 'none',
                            cursor: loadingId === req.id ? 'not-allowed' : 'pointer',
                            opacity: loadingId === req.id ? 0.6 : 1,
                            boxShadow: '0 4px 12px rgba(16,185,129,0.3)'
                          }}
                        >
                          {loadingId === req.id ? 'Processing...' : 'Approve'}
                        </button>
                        <button
                          onClick={() => setDeleteConfirm({ id: req.id, type: 'subscription' })}
                          disabled={loadingId === req.id}
                          style={{
                            padding: '8px 16px',
                            backgroundColor: '#f1f5f9',
                            color: '#64748b',
                            fontSize: '13px',
                            fontWeight: '600',
                            borderRadius: '10px',
                            border: '1px solid #e2e8f0',
                            cursor: loadingId === req.id ? 'not-allowed' : 'pointer',
                            opacity: loadingId === req.id ? 0.6 : 1
                          }}
                        >
                          🗑
                        </button>
                      </div>
                    </div>
                  ))}
                </>
              )}

              {/* Processed Requests */}
              {subscriptionRequests.filter(r => r.status !== 'PENDING').length > 0 && (
                <>
                  <h3 style={{fontSize: '14px', fontWeight: '600', color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em', margin: '16px 0 8px 0'}}>History</h3>
                  {subscriptionRequests.filter(r => r.status !== 'PENDING').map(req => (
                    <div key={req.id} style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '14px 20px',
                      backgroundColor: '#f8fafc',
                      borderRadius: '12px'
                    }}>
                      <div>
                        <p style={{fontSize: '14px', fontWeight: '600', color: '#334155', margin: '0 0 2px 0'}}>
                          {req.clientIdentifier}
                        </p>
                        <p style={{fontSize: '14px', fontWeight: '600', color: '#6366f1', margin: '0 0 4px 0'}}>
                          {req.planName || req.planId?.name || 'Plan'}
                        </p>
                        <p style={{fontSize: '11px', color: '#94a3b8', margin: 0}}>
                          {new Date(req.createdAt).toLocaleString()}
                        </p>
                      </div>
                      <span style={{
                        padding: '6px 14px',
                        borderRadius: '8px',
                        fontSize: '12px',
                        fontWeight: '600',
                        backgroundColor: req.status === 'APPROVED' ? '#dcfce7' : '#fee2e2',
                        color: req.status === 'APPROVED' ? '#15803d' : '#dc2626'
                      }}>
                        {req.status}
                      </span>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}
        </div>
        )}
      </div>

      {/* Add Funds Modal */}
      {showAddFunds && (
        <>
          <div 
            onClick={() => setShowAddFunds(false)}
            style={{
              position: 'fixed', inset: 0,
              backgroundColor: 'rgba(15,23,42,0.6)',
              backdropFilter: 'blur(8px)',
              zIndex: 80
            }}
          />
          <div style={{
            position: 'fixed',
            top: '50%', left: '50%',
            transform: 'translate(-50%, -50%)',
            backgroundColor: '#fff',
            borderRadius: '24px',
            padding: '32px',
            width: '90%',
            maxWidth: '400px',
            zIndex: 90,
            boxShadow: '0 25px 50px -12px rgba(0,0,0,0.25)'
          }}>
            <h3 style={{fontSize: '20px', fontWeight: '700', color: '#0f172a', margin: '0 0 24px 0'}}>Add Funds</h3>
            <form onSubmit={handleAddFunds}>
              <div style={{marginBottom: '20px'}}>
                <label style={{display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px'}}>
                  Credits
                </label>
                <input
                  type="number"
                  value={addAmount}
                  onChange={(e) => setAddAmount(e.target.value)}
                  placeholder="500"
                  required
                  min="1"
                  style={{
                    width: '100%',
                    padding: '14px 16px',
                    fontSize: '18px',
                    fontWeight: '600',
                    border: '2px solid #e2e8f0',
                    borderRadius: '12px',
                    outline: 'none',
                    boxSizing: 'border-box'
                  }}
                />
              </div>
              <div style={{marginBottom: '24px'}}>
                <label style={{display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px'}}>
                  Description
                </label>
                <input
                  type="text"
                  value={addDescription}
                  onChange={(e) => setAddDescription(e.target.value)}
                  placeholder="Reason for adjustment"
                  style={{
                    width: '100%',
                    padding: '14px 16px',
                    fontSize: '14px',
                    border: '2px solid #e2e8f0',
                    borderRadius: '12px',
                    outline: 'none',
                    boxSizing: 'border-box'
                  }}
                />
              </div>
              <div style={{display: 'flex', gap: '12px'}}>
                <button
                  type="button"
                  onClick={() => setShowAddFunds(false)}
                  style={{
                    flex: 1,
                    padding: '14px',
                    backgroundColor: 'transparent',
                    color: '#64748b',
                    fontSize: '14px',
                    fontWeight: '600',
                    borderRadius: '12px',
                    border: '2px solid #e2e8f0',
                    cursor: 'pointer'
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting || !addAmount}
                  style={{
                    flex: 1,
                    padding: '14px',
                    background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                    color: '#fff',
                    fontSize: '14px',
                    fontWeight: '600',
                    borderRadius: '12px',
                    border: 'none',
                    cursor: submitting ? 'not-allowed' : 'pointer',
                    opacity: submitting ? 0.6 : 1
                  }}
                >
                  {submitting ? 'Adding...' : 'Add Funds'}
                </button>
              </div>
            </form>
          </div>
        </>
      )}

      {/* Deduct Funds Modal */}
      {showDeductFunds && (
        <>
          <div 
            onClick={() => setShowDeductFunds(false)}
            style={{
              position: 'fixed', inset: 0,
              backgroundColor: 'rgba(15,23,42,0.6)',
              backdropFilter: 'blur(8px)',
              zIndex: 80
            }}
          />
          <div style={{
            position: 'fixed',
            top: '50%', left: '50%',
            transform: 'translate(-50%, -50%)',
            backgroundColor: '#fff',
            borderRadius: '24px',
            padding: '32px',
            width: '90%',
            maxWidth: '400px',
            zIndex: 90,
            boxShadow: '0 25px 50px -12px rgba(0,0,0,0.25)'
          }}>
            <h3 style={{fontSize: '20px', fontWeight: '700', color: '#ef4444', margin: '0 0 24px 0'}}>Deduct Funds</h3>
            <form onSubmit={handleDeductFunds}>
              <div style={{marginBottom: '20px'}}>
                <label style={{display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px'}}>
                  Credits to Deduct
                </label>
                <input
                  type="number"
                  value={deductAmount}
                  onChange={(e) => setDeductAmount(e.target.value)}
                  placeholder="500"
                  required
                  min="1"
                  style={{
                    width: '100%',
                    padding: '14px 16px',
                    fontSize: '18px',
                    fontWeight: '600',
                    border: '2px solid #fecaca',
                    borderRadius: '12px',
                    outline: 'none',
                    boxSizing: 'border-box'
                  }}
                />
              </div>
              <div style={{marginBottom: '20px'}}>
                <label style={{display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px'}}>
                  Reason (required)
                </label>
                <input
                  type="text"
                  value={deductDescription}
                  onChange={(e) => setDeductDescription(e.target.value)}
                  placeholder="e.g., Payment reversal, Manual correction"
                  required
                  style={{
                    width: '100%',
                    padding: '14px 16px',
                    fontSize: '14px',
                    border: '2px solid #e2e8f0',
                    borderRadius: '12px',
                    outline: 'none',
                    boxSizing: 'border-box'
                  }}
                />
              </div>
              <div style={{marginBottom: '24px'}}>
                <label style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  fontSize: '14px',
                  fontWeight: '500',
                  color: '#64748b',
                  cursor: 'pointer'
                }}>
                  <input
                    type="checkbox"
                    checked={deductHidden}
                    onChange={(e) => setDeductHidden(e.target.checked)}
                    style={{width: '18px', height: '18px', accentColor: '#6366f1'}}
                  />
                  Hide from client (admin-only record)
                </label>
              </div>
              <div style={{display: 'flex', gap: '12px'}}>
                <button
                  type="button"
                  onClick={() => {
                    setShowDeductFunds(false);
                    setDeductAmount('');
                    setDeductDescription('');
                    setDeductHidden(false);
                  }}
                  style={{
                    flex: 1,
                    padding: '14px',
                    backgroundColor: 'transparent',
                    color: '#64748b',
                    fontSize: '14px',
                    fontWeight: '600',
                    borderRadius: '12px',
                    border: '2px solid #e2e8f0',
                    cursor: 'pointer'
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting || !deductAmount || !deductDescription}
                  style={{
                    flex: 1,
                    padding: '14px',
                    background: 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)',
                    color: '#fff',
                    fontSize: '14px',
                    fontWeight: '600',
                    borderRadius: '12px',
                    border: 'none',
                    cursor: submitting ? 'not-allowed' : 'pointer',
                    opacity: (submitting || !deductDescription) ? 0.6 : 1
                  }}
                >
                  {submitting ? 'Processing...' : 'Deduct Funds'}
                </button>
              </div>
            </form>
          </div>
        </>
      )}

      {/* Archive Confirmation Modal */}
      {archiveConfirm && (() => {
        const order = archiveConfirm.order;
        const isPending = order.orderStatus === 'PENDING_APPROVAL';
        return (
          <>
            <div
              onClick={() => setArchiveConfirm(null)}
              style={{
                position: 'fixed', inset: 0,
                backgroundColor: 'rgba(15,23,42,0.6)',
                backdropFilter: 'blur(8px)',
                zIndex: 95
              }}
            />
            <div style={{
              position: 'fixed',
              top: '50%', left: '50%',
              transform: 'translate(-50%, -50%)',
              backgroundColor: '#fff',
              borderRadius: '24px',
              padding: '32px',
              width: '90%',
              maxWidth: '440px',
              zIndex: 100,
              boxShadow: '0 25px 50px -12px rgba(0,0,0,0.25)'
            }}>
              <h3 style={{fontSize: '18px', fontWeight: '700', color: '#0f172a', margin: '0 0 12px 0'}}>Archive this request?</h3>
              <p style={{fontSize: '13px', color: '#475569', margin: '0 0 14px 0', lineHeight: '1.6'}}>
                <strong>{order.orderId}</strong> will be hidden from the active Plan Requests list. Its order record,
                payment reference, transaction history and task history are kept, and it can be restored at any time.
              </p>
              {isPending && (
                <div style={{padding: '14px 16px', marginBottom: '16px', backgroundColor: '#fffbeb', border: '1px solid #fcd34d', borderRadius: '12px'}}>
                  <p style={{fontSize: '13px', fontWeight: '700', color: '#b45309', margin: '0 0 6px 0'}}>This request is still pending</p>
                  <p style={{fontSize: '13px', color: '#92400e', margin: 0, lineHeight: '1.6'}}>
                    Archiving only hides it from this list. The payment/order remains pending, nothing is approved or
                    rejected, and no refund is issued.
                  </p>
                </div>
              )}
              <div style={{display: 'flex', gap: '12px'}}>
                <button
                  type="button"
                  onClick={() => setArchiveConfirm(null)}
                  style={{
                    flex: 1,
                    padding: '14px',
                    backgroundColor: 'transparent',
                    color: '#64748b',
                    fontSize: '14px',
                    fontWeight: '600',
                    borderRadius: '12px',
                    border: '2px solid #e2e8f0',
                    cursor: 'pointer'
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={loadingId === order.id}
                  onClick={() => handleArchiveOrder(order)}
                  style={{
                    flex: 1,
                    padding: '14px',
                    background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)',
                    color: '#fff',
                    fontSize: '14px',
                    fontWeight: '600',
                    borderRadius: '12px',
                    border: 'none',
                    cursor: loadingId === order.id ? 'not-allowed' : 'pointer',
                    opacity: loadingId === order.id ? 0.6 : 1
                  }}
                >
                  {loadingId === order.id ? 'Archiving...' : 'Archive Request'}
                </button>
              </div>
            </div>
          </>
        );
      })()}

      {/* Delete Confirmation Modal */}
      {deleteConfirm && (
        <>
          <div
            onClick={() => setDeleteConfirm(null)}
            style={{
              position: 'fixed', inset: 0,
              backgroundColor: 'rgba(15,23,42,0.6)',
              backdropFilter: 'blur(8px)',
              zIndex: 95
            }}
          />
          <div style={{
            position: 'fixed',
            top: '50%', left: '50%',
            transform: 'translate(-50%, -50%)',
            backgroundColor: '#fff',
            borderRadius: '24px',
            padding: '32px',
            width: '90%',
            maxWidth: '380px',
            zIndex: 100,
            boxShadow: '0 25px 50px -12px rgba(0,0,0,0.25)'
          }}>
            <h3 style={{fontSize: '18px', fontWeight: '700', color: '#0f172a', margin: '0 0 12px 0'}}>Delete Request?</h3>
            <p style={{fontSize: '14px', color: '#64748b', margin: '0 0 24px 0', lineHeight: '1.5'}}>
              Delete this request? This cannot be undone.
            </p>
            <div style={{display: 'flex', gap: '12px'}}>
              <button
                type="button"
                onClick={() => setDeleteConfirm(null)}
                style={{
                  flex: 1,
                  padding: '14px',
                  backgroundColor: 'transparent',
                  color: '#64748b',
                  fontSize: '14px',
                  fontWeight: '600',
                  borderRadius: '12px',
                  border: '2px solid #e2e8f0',
                  cursor: 'pointer'
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={loadingId === deleteConfirm.id}
                onClick={() => {
                  if (deleteConfirm.type === 'recharge') {
                    handleDeleteRecharge(deleteConfirm.id);
                  } else {
                    handleDeleteSubscription(deleteConfirm.id);
                  }
                }}
                style={{
                  flex: 1,
                  padding: '14px',
                  background: 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)',
                  color: '#fff',
                  fontSize: '14px',
                  fontWeight: '600',
                  borderRadius: '12px',
                  border: 'none',
                  cursor: loadingId === deleteConfirm.id ? 'not-allowed' : 'pointer',
                  opacity: loadingId === deleteConfirm.id ? 0.6 : 1
                }}
              >
                {loadingId === deleteConfirm.id ? 'Deleting...' : 'Delete'}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
};

export default Wallet;
