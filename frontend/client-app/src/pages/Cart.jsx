import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useCart } from '../context/CartContext';
import api from '../services/api';
import Header from '../components/Header';
import PlanTerms, { DirectUpiPrice } from '../components/PlanTerms';
import UpiRechargePanel from '../components/UpiRechargePanel';
import { invalidate } from '../services/smartCache';
import { useOrderNotifications } from '../context/OrderNotificationsContext';
import { notifyOrdersChanged } from '../services/orderNotifications';

// A payment method is only offered when its price is a real payable amount.
// These mirror the backend guards exactly (validCreditPrice: any positive
// number; upiPrice: at least ₹1 with at most two decimals) and never
// recalculate or substitute a price.
const hasPayableCredits = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0;
const hasPayableUpi = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 1
  && Math.abs(value * 100 - Math.round(value * 100)) < 0.000001;

const Cart = () => {
  const navigate = useNavigate();
  const { pausePopups, getOrderPaymentWindow, orders, presented } = useOrderNotifications();
  const { cartItems, cartTotal, removeFromCart, clearCart, updateCartItemQuantity, refreshCartPlans } = useCart();
  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [purchasing, setPurchasing] = useState(false);
  const [toast, setToast] = useState(null);
  const [walletBalance, setWalletBalance] = useState(null);
  const [walletParts, setWalletParts] = useState({ subscriptionCredits: 0, walletCredits: 0 });
  const [balanceLoading, setBalanceLoading] = useState(false);
  const [balanceError, setBalanceError] = useState('');
  // The page-level toast renders UNDER the modal overlay (z-index), so a failed
  // checkout used to be completely silent. Server errors now show inside it.
  const [submitError, setSubmitError] = useState('');
  const [modalItems, setModalItems] = useState([]);
  // Plans can be paid with existing credits (unchanged) or by UPI. The UPI
  // window is server-issued, so the QR amount is the exact cart total.
  const [paymentMethod, setPaymentMethod] = useState('WALLET');
  const [planUpi, setPlanUpi] = useState({ intent: null, loading: false, submitting: false, paid: null, error: '' });
  // State updates are asynchronous, so two rapid taps could both pass the
  // `purchasing` check and send two orders. This ref closes that window.
  const submitLockRef = React.useRef(false);

  React.useEffect(() => {
    pausePopups('cart-checkout', showConfirmModal);
    return () => pausePopups('cart-checkout', false);
  }, [showConfirmModal, pausePopups]);

  React.useEffect(() => {
    const order = orders.find(item => item.id === planUpi.paid?.id);
    if (!order) return;
    if (order.orderStatus !== 'PENDING_APPROVAL' || order.paymentStatus !== 'PENDING' || order.paymentClaimed) {
      setPlanUpi(prev => ({ ...prev, intent: { ...prev.intent, upiUri: null },
        paid: { ...prev.paid, status: order.orderStatus, paymentStatus: order.paymentStatus,
          paymentClaimed: order.paymentClaimed, paymentEligibility: { canPay: false } } }));
    }
  }, [orders, planUpi.paid?.id]);

  // Single source for the payable-credits figure. The server already returns the
  // hybrid total (subscription first, then wallet), so the modal shows the same
  // number the deduction will use.
  const loadWalletBalance = async () => {
    setBalanceLoading(true);
    setBalanceError('');
    try {
      const res = await api.get('/client/wallet');
      const total = Number(res.data?.totalCredits ?? res.data?.balance);
      setWalletBalance(Number.isFinite(total) ? total : 0);
      setWalletParts({
        subscriptionCredits: Number(res.data?.subscriptionCredits) || 0,
        walletCredits: Number(res.data?.walletCredits) || 0,
      });
    } catch (err) {
      console.error('Failed to fetch wallet:', err);
      setBalanceError(err.response?.data?.error || 'Could not load your credit balance.');
    } finally {
      setBalanceLoading(false);
    }
  };

  // Fetch wallet balance on mount
  React.useEffect(() => {
    loadWalletBalance();
  }, []);

  // The checkout sheet is a full-height scroll area on a phone, so the page
  // behind it must not scroll while it is open.
  React.useEffect(() => {
    if (!showConfirmModal) return undefined;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, [showConfirmModal]);

  const handleProceedToCheckout = async () => {
    setSubmitError('');
    // Refresh before the sheet opens: a recharge made in another tab must be
    // reflected in the available-credits figure the client is about to pay from.
    loadWalletBalance();
    if (cartItems.length === 0) {
      setToast({ type: 'error', message: 'Your cart is empty' });
      setTimeout(() => setToast(null), 3000);
      return;
    }

    // Fetch latest plan data for each cart item
    try {
      const response = await api.get('/client/plans');
      const plans = response.data.plans || [];
      
      const plansMap = {};
      plans.forEach(p => {
        plansMap[p.id || p._id] = p;
      });

      // Merge real plan config into cart items
      const mergedItems = cartItems.map(item => {
        const plan = plansMap[item.id];
        if (!plan) throw new Error(`${item.title} is no longer available. Remove it before checkout.`);
        // Quote-only and externally billed Plans never reach the cart. A stale
        // entry from an older build is refused here instead of showing a
        // zero-credit total that the server would reject anyway.
        if (plan.purchaseMode && plan.purchaseMode !== 'DIRECT') {
          throw new Error(`${item.title} is not available for online checkout. Remove it from your cart to continue.`);
        }
        return { ...item, ...plan, id: item.id, quantity: item.quantity,
          price: plan.offerPrice ?? plan.creditCost ?? 0, upiPrice: plan.upiPrice ?? null };
      });

      setModalItems(mergedItems);
      refreshCartPlans(plans);
      // Open on a method that can actually be paid, so a plan without a Credits
      // price never starts on a disabled option.
      const creditsPayable = mergedItems.every(item => hasPayableCredits(item.price));
      const upiPayable = mergedItems.every(item => hasPayableUpi(item.upiPrice));
      setPaymentMethod(creditsPayable ? 'WALLET' : (upiPayable ? 'UPI' : 'WALLET'));
      
      // Open only if data exists
      if (mergedItems.length > 0) {
        setShowConfirmModal(true);
      }
    } catch (err) {
      console.error('Failed to fetch plan config:', err);
      setModalItems([]);
      setToast({ type: 'error', message: err.response?.data?.error || err.message || 'Current prices could not be verified. Please retry.' });
    }
  };

  // Plans carry no content at checkout: the client shares the link, the
  // instructions and the files in the Task View chat after approval.
  const buildItemsPayload = () => modalItems.map(item => ({
    planId: item.id,
    quantity: Math.max(1, parseInt(item.quantity, 10) || 1),
  }));

  const handleConfirmPurchase = async () => {
    if (submitLockRef.current) return;
    if (purchasing || planUpi.loading) return;
    if (!isFormValid) {
      // Never fail silently: the disabled state alone does not say what is missing.
      setSubmitError(formHint || 'Complete the required details to continue.');
      return;
    }
    submitLockRef.current = true;
    setSubmitError('');

    if (paymentMethod === 'UPI') {
      try {
        await startPlanUpiPayment();
      } finally {
        submitLockRef.current = false;
      }
      return;
    }

    setPurchasing(true);

    try {
      // Plan purchases carry no content: only the plan and its quantity are sent.
      const response = await api.post('/client/purchase-cart', { items: buildItemsPayload(), expectedTotal: creditTotal });
      const orderInfo = response.data?.order;

      setShowConfirmModal(false);
      setModalItems([]);
      setPurchasing(false);
      clearCart();

      setToast({
        type: 'success',
        message: orderInfo
          ? `Order ${orderInfo.orderId} placed! Awaiting admin approval.`
          : `${response.data?.tasks?.length || cartItems.length} plan(s) purchased successfully!`,
      });

      // Re-read the authoritative figure (/client/wallet drops expired plan
      // credits, unlike the simple sum in the purchase response).
      loadWalletBalance();

      // Smart Data Persistence: a purchase creates orders/tasks and changes the
      // wallet balance, so drop the affected cached payloads. The next visit to
      // Tasks / Support / Dashboard / Wallet then revalidates and shows the newly
      // created tasks immediately instead of a stale cached copy.
      invalidate('client::tasks::v1');
      invalidate('client::support::v1');
      invalidate('client::dashboard::v1');
      invalidate('client::wallet::v1');
      notifyOrdersChanged();

      setTimeout(() => {
        setToast(null);
        // Navigate to orders page to see the new order (and its PENDING_APPROVAL status).
        navigate(orderInfo?.id ? `/orders?orderId=${orderInfo.id}` : '/orders');
      }, 2000);
    } catch (err) {
      setPurchasing(false);
      const data = err.response?.data || {};

      if (err.response?.status === 409) {
        // The server's duplicate guard means an earlier tap already created this
        // exact order. Show it instead of charging again. The server returns the
        // human-readable orderId (ORD-…), which is not the detail-page key, so
        // this opens the orders list rather than a broken deep link.
        setSubmitError(data.existingOrderId
          ? `This order was already submitted (${data.existingOrderId}). Opening your orders.`
          : (data.error || 'This order was already submitted. Open Orders to track it.'));
        if (data.existingOrderId) {
          setTimeout(() => {
            setShowConfirmModal(false);
            clearCart();
            navigate('/orders');
          }, 1600);
        }
      } else {
        // Inline inside the sheet. The page toast sits below the overlay, which is
        // why a rejected checkout previously looked like nothing happened.
        setSubmitError(data.error || 'Failed to place the order. Please try again.');
        if (!walletBalance) loadWalletBalance();
      }
    } finally {
      submitLockRef.current = false;
    }
  };

  // Creates the server-side UPI window for this exact cart. Nothing is deducted
  // and no order exists until the client taps Pay.
  const startPlanUpiPayment = async () => {
    if (planUpi.loading) return false;
    setPlanUpi(prev => ({ ...prev, loading: true, error: '' }));
    try {
      const response = await api.post('/client/cart/payment-intent', { items: buildItemsPayload(), expectedTotal: upiTotal });
      const intent = response.data?.intent;
      // An intent without a UPI URI cannot open a payment screen, so it is a
      // failure here rather than a blank panel for the client.
      if (!intent || !intent.upiUri) throw new Error('The UPI payment window could not be created.');
      setPlanUpi({ intent, loading: false, submitting: false, paid: null, error: '' });
      return true;
    } catch (err) {
      const message = err.response?.data?.error || err.message || 'Failed to start UPI payment';
      setPlanUpi(prev => ({ ...prev, loading: false, error: message }));
      return false;
    }
  };

  // Pay records the attempt BEFORE the UPI app opens. The server creates a
  // PENDING_APPROVAL order with no credit deduction; only an admin approval can
  // verify the bank receipt and create the tasks.
  const resumePlanPayment = async (id = planUpi.paid?.id) => {
    if (!id) return null;
    try {
      const data = await getOrderPaymentWindow(id);
      setPlanUpi(prev => ({ ...prev, intent: data.intent, paid: data.order, error: '' }));
      if (!data.order.paymentEligibility?.canPay || !data.intent.upiUri
        || new Date(data.order.paymentEligibility.expiresAt).getTime() <= Date.now()) {
        throw new Error('This original payment window is not eligible. Do not pay again.');
      }
      return data.intent.upiUri;
    } catch (err) {
      setPlanUpi(prev => ({ ...prev, intent: { ...prev.intent, upiUri: null },
        paid: prev.paid && { ...prev.paid, paymentEligibility: { canPay: false } },
        error: err.response?.data?.error || err.message || 'Payment window unavailable.' }));
      throw err;
    }
  };

  const submitPlanUpiAttempt = async () => {
    if (!planUpi.intent) return false;
    if (planUpi.paid) return resumePlanPayment();
    if (planUpi.submitting) return false;
    setPlanUpi(prev => ({ ...prev, submitting: true, error: '' }));
    try {
      const response = await api.post(`/client/payment-intents/${planUpi.intent.id}/attempt`, {});
      const request = response.data?.request || {
        amount: planUpi.intent.amount,
        reference: planUpi.intent.reference,
      };
      setPlanUpi(prev => ({ ...prev, submitting: false, paid: request, error: '' }));
      // The order now exists server-side, so the cart has done its job.
      clearCart();
      invalidate('client::tasks::v1');
      invalidate('client::support::v1');
      invalidate('client::dashboard::v1');
      invalidate('client::wallet::v1');
      if (request.id) presented.current.add(request.id);
      notifyOrdersChanged();
      return await resumePlanPayment(request.id);
    } catch (err) {
      setPlanUpi(prev => ({
        ...prev,
        submitting: false,
        error: err.response?.data?.error || 'Failed to record this payment. Please try again.',
      }));
      return false;
    }
  };

  const closePlanUpi = () => {
    setPlanUpi({ intent: null, loading: false, submitting: false, paid: null, error: '' });
  };

  const finishPlanUpi = () => {
    const orderId = planUpi.paid?.id;
    closePlanUpi();
    setSubmitError('');
    setShowConfirmModal(false);
    setModalItems([]);
    setPurchasing(false);
    navigate(orderId ? `/orders?orderId=${orderId}` : '/orders');
  };

  const creditTotal = modalItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
  // Each method is offered only when every item carries a real payable price
  // for it. These checks only gate visibility; creditTotal/upiTotal below keep
  // the existing amounts untouched.
  const creditsAvailable = modalItems.length > 0 && modalItems.every(item => hasPayableCredits(item.price));
  const upiAvailable = modalItems.length > 0 && modalItems.every(item => hasPayableUpi(item.upiPrice));
  const upiTotal = upiAvailable ? Math.round(modalItems.reduce((sum, item) => sum + item.upiPrice * item.quantity, 0) * 100) / 100 : null;
  const formatSelected = value => value == null ? 'Unavailable' : paymentMethod === 'UPI'
    ? `₹${value.toLocaleString('en-IN', { maximumFractionDigits: 2 })}` : `${value.toLocaleString()} credits`;
  const selectedTotal = paymentMethod === 'UPI' ? upiTotal : (creditsAvailable ? creditTotal : null);
  const payableCredits = showConfirmModal ? creditTotal : cartTotal;
  const insufficientBalance = walletBalance !== null && walletBalance < payableCredits;
  // Page-level mirror of the checkout gate: a Credits figure is only meaningful
  // when every cart line has a payable Credits price. Display only.
  const cartCreditsAvailable = cartItems.length > 0 && cartItems.every(item => hasPayableCredits(item.price));

  const closeConfirmModal = () => {
    if (purchasing) return;
    closePlanUpi();
    setSubmitError('');
    setShowConfirmModal(false);
    setModalItems([]);
  };

  // Plan purchases collect no content at checkout, so the only submit gate is a
  // non-empty cart. Links, instructions and files are shared in the Task View
  // chat once the order is approved.
  const isFormValid = modalItems.length > 0 && (paymentMethod === 'UPI'
    ? upiAvailable : creditsAvailable && !balanceLoading && !balanceError && walletBalance !== null && !insufficientBalance);

  const formHint = (() => {
    if (modalItems.length === 0) return 'Add at least one plan to checkout.';
    if (!creditsAvailable && !upiAvailable) return 'No payment method is configured for this plan yet. Please contact support before ordering.';
    if (paymentMethod === 'UPI' && !upiAvailable) return 'Direct UPI prices are awaiting Admin configuration.';
    if (paymentMethod === 'WALLET' && !creditsAvailable) return 'Credits payment is not configured for this plan. Pay via UPI instead.';
    if (paymentMethod === 'WALLET' && balanceError) return balanceError;
    if (paymentMethod === 'WALLET' && balanceLoading) return 'Checking your available credits…';
    if (paymentMethod === 'WALLET' && insufficientBalance) {
      return `Add ${(payableCredits - walletBalance).toLocaleString()} more credits, or pay via UPI.`;
    }
    return '';
  })();

  return (
    <div style={{ minHeight: '100vh', backgroundColor: '#f8f9fa', paddingBottom: '140px' }}>
      <Header />
      
      {/* Toast */}
      {toast && (
        <div style={{ 
          position: 'fixed', top: '80px', left: '50%', transform: 'translateX(-50%)', 
          backgroundColor: toast.type === 'error' ? '#dc3545' : '#28a745', 
          color: '#fff', padding: '14px 28px', borderRadius: '16px', 
          fontSize: '14px', fontWeight: '600', boxShadow: '0 8px 32px rgba(0,0,0,0.2)', 
          zIndex: 1200, maxWidth: '90%', textAlign: 'center'
        }}>
          {toast.message}
        </div>
      )}

      <div style={{ maxWidth: '680px', margin: '0 auto', padding: '20px 16px' }}>
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '16px', marginBottom: '24px' }}>
          <button 
            onClick={() => navigate('/plans')} 
            style={{ 
              padding: '12px 18px', backgroundColor: '#fff', border: 'none', borderRadius: '14px', 
              fontSize: '14px', fontWeight: '600', color: '#495057', cursor: 'pointer', 
              boxShadow: '0 2px 8px rgba(0,0,0,0.06)', display: 'flex', alignItems: 'center', gap: '8px'
            }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M19 12H5M12 19l-7-7 7-7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Continue Shopping
          </button>
          <h1 style={{ fontSize: '24px', fontWeight: '800', color: '#1a1a2e', margin: 0 }}>
            Your Cart ({cartItems.length})
          </h1>
        </div>

        {/* Empty Cart */}
        {cartItems.length === 0 ? (
          <div style={{ backgroundColor: '#fff', borderRadius: '24px', padding: '60px 24px', textAlign: 'center', boxShadow: '0 2px 12px rgba(0,0,0,0.06)' }}>
            <div style={{ fontSize: '64px', marginBottom: '20px' }}>🛒</div>
            <h2 style={{ fontSize: '20px', fontWeight: '700', color: '#1a1a2e', marginBottom: '12px' }}>Your cart is empty</h2>
            <p style={{ fontSize: '15px', color: '#6c757d', marginBottom: '28px' }}>Browse our plans and add items to your cart</p>
            <button 
              onClick={() => navigate('/plans')} 
              style={{ padding: '14px 32px', backgroundColor: '#28a745', color: '#fff', fontSize: '15px', fontWeight: '600', borderRadius: '14px', border: 'none', cursor: 'pointer' }}
            >
              Browse Plans
            </button>
          </div>
        ) : (
          <>
            {/* Cart Items */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '20px' }}>
              {cartItems.map(item => (
                <div key={item.id} style={{ 
                  backgroundColor: '#fff', borderRadius: '20px', padding: '20px', 
                  boxShadow: '0 2px 12px rgba(0,0,0,0.06)', display: 'flex', gap: '16px', alignItems: 'center'
                }}>
                  {/* Image/Icon */}
                  <div style={{ 
                    width: '80px', height: '80px', borderRadius: '14px', backgroundColor: '#f8f9fa', 
                    display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, overflow: 'hidden'
                  }}>
                    {item.featureImage ? (
                      <img src={item.featureImage} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                    ) : (
                      <span style={{ fontSize: '32px' }}>{item.icon || '📦'}</span>
                    )}
                  </div>

                  {/* Details */}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1a1a2e', margin: '0 0 6px 0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {item.title}
                    </h3>
                    {item.categoryName && (
                      <span style={{ fontSize: '12px', color: '#6c757d' }}>{item.categoryName}</span>
                    )}
                    <div style={{ marginTop: '8px', display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px' }}>
                        {/* Credits is one independent payment option; the UPI amount is
                            rendered separately below in rupees. No strike-through or
                            discount is shown between the two denominations. */}
                        <span style={{ fontSize: '12px', fontWeight: '600', color: '#6c757d' }}>Credits Payment</span>
                        <span style={{ fontSize: '16px', fontWeight: '700', color: hasPayableCredits(item.price) ? '#28a745' : '#6c757d' }}>
                          {hasPayableCredits(item.price) ? `${item.price} credits` : 'Unavailable'}
                        </span>
                      </div>
                      {/* Quantity Controls */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <button
                          onClick={() => {
                            if ((item.quantity || 1) <= 1) { removeFromCart(item.id); }
                            else { updateCartItemQuantity(item.id, (item.quantity || 1) - 1); }
                          }}
                          style={{
                            width: '30px', height: '30px', borderRadius: '8px',
                            backgroundColor: '#f1f3f5', border: '1px solid #e2e8f0',
                            fontSize: '16px', fontWeight: '700', color: '#475569',
                            cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center'
                          }}
                        >−</button>
                        <span style={{ fontSize: '15px', fontWeight: '700', minWidth: '20px', textAlign: 'center', color: '#1a1a2e' }}>
                          {item.quantity || 1}
                        </span>
                        <button
                          onClick={() => updateCartItemQuantity(item.id, (item.quantity || 1) + 1)}
                          style={{
                            width: '30px', height: '30px', borderRadius: '8px',
                            backgroundColor: '#f1f3f5', border: '1px solid #e2e8f0',
                            fontSize: '16px', fontWeight: '700', color: '#475569',
                            cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center'
                          }}
                        >+</button>
                      </div>
                    </div>
                    <DirectUpiPrice plan={item} />
                    {/* Per-item subtotal */}
                    {(item.quantity || 1) > 1 && hasPayableCredits(item.price) && (
                      <p style={{ fontSize: '13px', fontWeight: '600', color: '#6c757d', margin: '6px 0 0 0' }}>
                        Subtotal: {((item.price || 0) * (item.quantity || 1)).toLocaleString()} credits
                      </p>
                    )}
                  </div>

                  {/* Remove Button */}
                  <button 
                    onClick={() => removeFromCart(item.id)}
                    style={{ 
                      width: '40px', height: '40px', borderRadius: '12px', 
                      backgroundColor: '#fef2f2', border: 'none', cursor: 'pointer',
                      display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0
                    }}
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#dc3545" strokeWidth="2">
                      <path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </button>
                </div>
              ))}
            </div>

            {/* Wallet Balance Warning */}
            {cartCreditsAvailable && insufficientBalance && (
              <div style={{ 
                padding: '16px 20px', backgroundColor: '#fef2f2', borderRadius: '14px', 
                border: '1px solid #fecaca', marginBottom: '20px'
              }}>
                <p style={{ margin: 0, fontSize: '14px', color: '#dc2626', fontWeight: '600' }}>
                  ⚠️ Insufficient credits
                </p>
                <p style={{ margin: '4px 0 0 0', fontSize: '13px', color: '#ef4444' }}>
                  You need {(payableCredits - walletBalance).toLocaleString()} more credits to complete this purchase
                </p>
                <button 
                  onClick={() => navigate('/wallet')} 
                  style={{ marginTop: '12px', padding: '10px 20px', backgroundColor: '#dc2626', color: '#fff', fontSize: '13px', fontWeight: '600', borderRadius: '10px', border: 'none', cursor: 'pointer' }}
                >
                  Recharge Credits
                </button>
              </div>
            )}

            {/* Order Summary */}
            <div style={{ backgroundColor: '#fff', borderRadius: '20px', padding: '24px', boxShadow: '0 2px 12px rgba(0,0,0,0.06)' }}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1a1a2e', margin: '0 0 16px 0' }}>Order Summary</h3>
              <p style={{ fontSize: 13, color: '#64748b' }}>Prices are refreshed before confirmation. Credits are not rupees.</p>
              {cartItems.every(item => typeof item.upiPrice === 'number' && item.upiPrice > 0) && (
                <p>Direct UPI total: ₹{(Math.round(cartItems.reduce((sum, item) => sum + item.upiPrice * item.quantity, 0) * 100) / 100).toLocaleString('en-IN')}</p>
              )}
              
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '12px' }}>
                <span style={{ color: '#6c757d' }}>Items ({cartItems.reduce((sum, i) => sum + (i.quantity || 1), 0)})</span>
                <span style={{ fontWeight: '600', color: cartCreditsAvailable ? '#1a1a2e' : '#6c757d' }}>
                  {cartCreditsAvailable ? `${cartTotal.toLocaleString()} credits` : 'Credits unavailable'}
                </span>
              </div>
              
              {cartCreditsAvailable && walletBalance !== null && (
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '12px' }}>
                  <span style={{ color: '#6c757d' }}>Available Credits</span>
                  <span style={{ fontWeight: '600', color: walletBalance >= cartTotal ? '#28a745' : '#dc3545' }}>
                    {walletBalance.toLocaleString()} credits
                  </span>
                </div>
              )}

              <div style={{ borderTop: '2px solid #f1f3f5', paddingTop: '16px', marginTop: '16px', display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ fontSize: '18px', fontWeight: '700', color: '#1a1a2e' }}>Total</span>
                <span style={{ fontSize: '24px', fontWeight: '800', color: cartCreditsAvailable ? '#28a745' : '#6c757d' }}>
                  {cartCreditsAvailable ? `${cartTotal.toLocaleString()} credits` : 'Credits unavailable'}
                </span>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Fixed Bottom CTA - positioned above nav bar */}
      {cartItems.length > 0 && (
        <div style={{ 
          position: 'fixed', bottom: '64px', left: 0, right: 0, 
          backgroundColor: '#fff', 
          padding: '16px 20px', 
          boxShadow: '0 -4px 24px rgba(0,0,0,0.1)', zIndex: 100
        }}>
          <div style={{ maxWidth: '680px', margin: '0 auto', display: 'flex', alignItems: 'center', gap: '16px' }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: '13px', color: '#6c757d', marginBottom: '2px' }}>Total ({cartItems.reduce((sum, i) => sum + (i.quantity || 1), 0)} items)</div>
              <div style={{ fontSize: '24px', fontWeight: '800', color: cartCreditsAvailable ? '#28a745' : '#6c757d' }}>
                {cartCreditsAvailable ? `${cartTotal.toLocaleString()} credits` : 'Credits unavailable'}
              </div>
            </div>
            <button
              onClick={handleProceedToCheckout}
              style={{
                flex: 1.5, padding: '18px 24px', 
                backgroundColor: '#28a745', 
                color: '#fff', fontSize: '16px', fontWeight: '700', borderRadius: '16px', border: 'none',
                cursor: 'pointer', 
                boxShadow: '0 6px 20px rgba(40,167,69,0.4)'
              }}
            >
              Proceed to Checkout
            </button>
          </div>
        </div>
      )}

      {/* Confirmation Modal */}
      {showConfirmModal && modalItems && modalItems.length > 0 && (
        <div className="cart-modal-overlay">
          {planUpi.intent ? (
            <div className="cart-modal cart-modal--upi" role="dialog" aria-modal="true" aria-label="UPI payment">
              <div className="cart-modal-body">
                <UpiRechargePanel
                  purpose="PLAN_PURCHASE"
                  intent={planUpi.intent}
                  paidRequest={planUpi.paid}
                  submitting={planUpi.submitting}
                  error={planUpi.error}
                  initialMethod="UPI"
                  onPay={submitPlanUpiAttempt}
                  onBack={closePlanUpi}
                  onDone={finishPlanUpi}
                  paymentEligibility={planUpi.paid?.paymentEligibility}
                  onResumePayment={() => resumePlanPayment()}
                />
              </div>
            </div>
          ) : (
            <div className="cart-modal" role="dialog" aria-modal="true" aria-labelledby="checkout-title">
              <div className="cart-modal-head">
                <div style={{ minWidth: 0 }}>
                  <p className="cart-modal-kicker">Checkout</p>
                  <h2 id="checkout-title" className="cart-modal-title">Confirm Order</h2>
                  <p className="cart-modal-sub">
                    {modalItems.length} plan{modalItems.length === 1 ? '' : 's'} · {formatSelected(selectedTotal)}
                  </p>
                </div>
                <button
                  type="button"
                  className="cart-modal-close"
                  onClick={closeConfirmModal}
                  disabled={purchasing || planUpi.loading}
                  aria-label="Close checkout"
                >
                  ✕
                </button>
              </div>

              <div className="cart-modal-body">
                <section className="cart-section" aria-labelledby="checkout-summary">
                  <h3 id="checkout-summary" className="cart-section-title">
                    <span className="cart-step">1</span> Order summary
                  </h3>
                  <div className="cart-summary-card">
                    {modalItems.map(item => (
                      <div key={item.id} className="cart-summary-row">
                        <span>{item.title}{(item.quantity || 1) > 1 ? ` ×${item.quantity}` : ''}</span>
                        <span>{formatSelected(paymentMethod === 'UPI'
                          ? (item.upiPrice == null ? null : Math.round(item.upiPrice * item.quantity * 100) / 100)
                          : (hasPayableCredits(item.price) ? item.price * item.quantity : null))}</span>
                      </div>
                    ))}
                    <div className="cart-summary-total">
                      <span>Total payable</span>
                      <span>{formatSelected(selectedTotal)}</span>
                    </div>
                  </div>
                </section>

                {modalItems.map(item => (
                  <details key={item.id} style={{ marginBottom: 12 }}>
                    <summary>{item.title} — scope and conditions</summary>
                    <DirectUpiPrice plan={item} />
                    <p>{hasPayableCredits(item.price)
                      ? `Credits Payment: ${item.price.toLocaleString()} credits per package`
                      : 'Credits Payment: not configured for this plan'}</p>
                    <PlanTerms plan={item} showScope />
                  </details>
                ))}
                <p className="cart-section-hint">Review the <a href="/legal/terms-of-service" target="_blank" rel="noreferrer">Terms</a>, <a href="/legal/privacy-policy" target="_blank" rel="noreferrer">Privacy Policy</a> and <a href="/legal/refund-policy" target="_blank" rel="noreferrer">cancellation/refund conditions</a> before confirming.</p>
                <section className="cart-section" aria-labelledby="checkout-payment">
                  <h3 id="checkout-payment" className="cart-section-title">
                    <span className="cart-step">2</span> Payment method
                  </h3>
                  <p className="cart-section-hint">
                    No content is needed now. After approval, share the link, instructions or files in the task chat.
                  </p>

                  <div className="cart-pay-list" role="radiogroup" aria-label="Payment method">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={paymentMethod === 'WALLET' && creditsAvailable}
                      aria-disabled={!creditsAvailable}
                      onClick={() => { if (!creditsAvailable) return; setPaymentMethod('WALLET'); setSubmitError(''); }}
                      disabled={purchasing || planUpi.loading || !creditsAvailable}
                      className={`cart-pay${paymentMethod === 'WALLET' && creditsAvailable ? ' cart-pay--on' : ''}${!creditsAvailable ? ' cart-pay--off' : ''}`}
                    >
                      <span className="cart-pay-icon" aria-hidden="true">💳</span>
                      <span className="cart-pay-body">
                        <span className="cart-pay-title">Pay via Wallet</span>
                        <span className="cart-pay-sub">
                          {!creditsAvailable
                            ? 'Credits price is not configured for this plan'
                            : balanceLoading
                              ? 'Checking your balance…'
                              : walletBalance === null
                                ? 'Subscription and wallet credits'
                                : `${walletBalance.toLocaleString()} credits available`}
                        </span>
                        {(walletParts.subscriptionCredits > 0 || walletParts.walletCredits > 0) && (
                          <span className="cart-pay-meta">
                            Subscription {walletParts.subscriptionCredits.toLocaleString()} · Wallet {walletParts.walletCredits.toLocaleString()}
                          </span>
                        )}
                        <span className="cart-pay-meta">Subscription credits are used first, then wallet credits.</span>
                        {creditsAvailable && insufficientBalance && (
                          <span className="cart-pay-warn">
                            Need {(payableCredits - walletBalance).toLocaleString()} more credits for this order.
                          </span>
                        )}
                        {balanceError && <span className="cart-pay-warn">{balanceError}</span>}
                      </span>
                      <span className="cart-pay-flag">{paymentMethod === 'WALLET' && creditsAvailable ? 'Selected' : ''}</span>
                    </button>

                    {balanceError && (
                      <button type="button" className="cart-link-btn" onClick={loadWalletBalance}>
                        Retry balance check
                      </button>
                    )}

                    <button
                      type="button"
                      role="radio"
                      aria-checked={paymentMethod === 'UPI' && upiAvailable}
                      aria-disabled={!upiAvailable}
                      onClick={() => { if (!upiAvailable) return; setPaymentMethod('UPI'); setSubmitError(''); }}
                      disabled={purchasing || planUpi.loading || !upiAvailable}
                      className={`cart-pay${paymentMethod === 'UPI' && upiAvailable ? ' cart-pay--on' : ''}${!upiAvailable ? ' cart-pay--off' : ''}`}
                    >
                      <span className="cart-pay-icon" aria-hidden="true">📲</span>
                      <span className="cart-pay-body">
                        <span className="cart-pay-title">Pay via UPI</span>
                        <span className="cart-pay-sub">
                          {upiAvailable ? `Pay ₹${upiTotal.toLocaleString('en-IN')} with GPay, PhonePe or Paytm` : 'Direct UPI pricing awaiting Admin configuration'}
                        </span>
                        <span className="cart-pay-meta">
                          Nothing is deducted now. Tasks are created only after an admin verifies the payment.
                        </span>
                      </span>
                      <span className="cart-pay-flag">{paymentMethod === 'UPI' && upiAvailable ? 'Selected' : ''}</span>
                    </button>

                    <button
                      type="button"
                      role="radio"
                      aria-checked="false"
                      aria-disabled="true"
                      disabled
                      className="cart-pay cart-pay--off"
                    >
                      <span className="cart-pay-icon" aria-hidden="true">💳</span>
                      <span className="cart-pay-body">
                        <span className="cart-pay-title">Card — unavailable</span>
                        <span className="cart-pay-sub">Debit / credit card payments are not enabled yet</span>
                      </span>
                    </button>
                  </div>

                  {planUpi.error && (
                    <p className="cart-unit-error" role="alert" style={{ marginTop: '10px' }}>{planUpi.error}</p>
                  )}
                </section>
              </div>

              <div className="cart-modal-foot">
                {submitError ? (
                  <p className="cart-foot-error" role="alert">{submitError}</p>
                ) : formHint ? (
                  <p className="cart-foot-hint">{formHint}</p>
                ) : null}
                <div className="cart-foot-actions">
                  <button
                    type="button"
                    className="cart-btn cart-btn--ghost"
                    onClick={closeConfirmModal}
                    disabled={purchasing || planUpi.loading}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="cart-btn cart-btn--primary"
                    onClick={handleConfirmPurchase}
                    disabled={purchasing || planUpi.loading || !isFormValid || (paymentMethod === 'WALLET' && insufficientBalance)}
                  >
                    {purchasing || planUpi.loading ? (
                      <>
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ animation: 'spin 1s linear infinite' }}>
                          <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                          <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" />
                        </svg>
                        Processing…
                      </>
                    ) : (
                      paymentMethod === 'UPI' ? 'Continue to UPI Payment' : 'Place Order'
                    )}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      <style>{`
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        .cart-modal-overlay{position:fixed;inset:0;background:rgba(15,23,42,0.55);display:flex;align-items:center;justify-content:center;z-index:1001;padding:16px;}
        .cart-modal{background:#fff;border-radius:22px;width:100%;max-width:480px;max-height:88vh;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 24px 64px rgba(15,23,42,0.3);}
        .cart-modal--upi{max-width:440px;}
        .cart-modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:18px 20px 14px;border-bottom:1px solid #eef2f7;}
        .cart-modal-kicker{margin:0 0 2px;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#6366f1;}
        .cart-modal-title{margin:0;font-size:19px;font-weight:800;color:#0f172a;letter-spacing:-.2px;}
        .cart-modal-sub{margin:4px 0 0;font-size:12px;color:#64748b;}
        .cart-modal-close{flex:none;width:34px;height:34px;border-radius:10px;border:1px solid #e2e8f0;background:#f8fafc;color:#475569;font-size:14px;line-height:1;cursor:pointer;}
        .cart-modal-close:disabled{opacity:.6;cursor:not-allowed;}
        .cart-modal-body{padding:16px 20px 4px;overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;flex:1;min-height:0;}
        .cart-modal--upi .cart-modal-body{padding:20px;}
        .cart-section{margin:0 0 18px;}
        .cart-section-title{display:flex;align-items:center;gap:8px;margin:0 0 10px;font-size:12px;font-weight:800;color:#0f172a;text-transform:uppercase;letter-spacing:.05em;}
        .cart-step{width:20px;height:20px;border-radius:999px;background:#eef2ff;color:#4338ca;font-size:11px;font-weight:800;display:inline-flex;align-items:center;justify-content:center;flex:none;}
        .cart-section-hint{margin:-4px 0 10px;font-size:12px;line-height:1.5;color:#64748b;}
        .cart-summary-card{background:#f8fafc;border:1px solid #eef2f7;border-radius:14px;padding:12px 14px;}
        .cart-summary-row{display:flex;justify-content:space-between;gap:12px;padding:4px 0;font-size:13px;color:#334155;}
        .cart-summary-row span:first-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
        .cart-summary-row span:last-child{flex:none;font-weight:600;color:#15803d;}
        .cart-summary-total{display:flex;justify-content:space-between;gap:12px;margin-top:8px;padding-top:10px;border-top:1px solid #e2e8f0;font-size:15px;font-weight:800;color:#0f172a;}
        .cart-unit-error{margin:8px 0 0;font-size:12px;line-height:1.45;color:#dc2626;font-weight:600;}
        .cart-pay-list{display:flex;flex-direction:column;gap:8px;}
        .cart-pay{display:flex;align-items:flex-start;gap:10px;width:100%;padding:12px;border:2px solid #e2e8f0;border-radius:14px;background:#fff;text-align:left;cursor:pointer;box-sizing:border-box;font-family:inherit;}
        .cart-pay--on{border-color:#6366f1;background:#eef2ff;}
        .cart-pay--off{background:#f8fafc;border-color:#e2e8f0;cursor:not-allowed;}
        .cart-pay:disabled{cursor:not-allowed;opacity:.85;}
        .cart-pay-icon{font-size:18px;line-height:1.2;flex:none;}
        .cart-pay-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}
        .cart-pay-title{font-size:14px;font-weight:800;color:#0f172a;}
        .cart-pay--off .cart-pay-title,.cart-pay--off .cart-pay-sub{color:#94a3b8;}
        .cart-pay-sub{font-size:12px;line-height:1.4;color:#64748b;}
        .cart-pay-meta{font-size:11px;line-height:1.4;color:#94a3b8;}
        .cart-pay-warn{font-size:12px;font-weight:700;line-height:1.4;color:#dc2626;}
        .cart-pay-flag{flex:none;font-size:10px;font-weight:800;color:#4338ca;padding-top:2px;}
        .cart-link-btn{align-self:flex-start;margin-top:6px;padding:0;border:none;background:none;color:#4338ca;font-size:12px;font-weight:700;text-decoration:underline;cursor:pointer;}
        .cart-modal-foot{flex:none;padding:12px 20px calc(12px + env(safe-area-inset-bottom, 0px));border-top:1px solid #eef2f7;background:#fff;}
        .cart-foot-error{margin:0 0 8px;font-size:12px;line-height:1.45;color:#dc2626;font-weight:700;}
        .cart-foot-hint{margin:0 0 8px;font-size:12px;line-height:1.45;color:#64748b;}
        .cart-foot-actions{display:flex;gap:10px;}
        .cart-btn{flex:1;min-height:50px;border-radius:14px;font-size:15px;font-weight:700;font-family:inherit;border:none;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:8px;}
        .cart-btn--ghost{background:#f1f5f9;color:#475569;}
        .cart-btn--primary{flex:1.4;background:#16a34a;color:#fff;box-shadow:0 6px 18px rgba(22,163,74,0.28);}
        .cart-btn--primary:disabled{background:#cbd5e1;color:#fff;box-shadow:none;cursor:not-allowed;}
        .cart-btn--ghost:disabled{opacity:.7;cursor:not-allowed;}
        @media (max-width: 640px){
          .cart-modal-overlay{align-items:flex-end;padding:0;}
          .cart-modal{max-width:none;max-height:94vh;border-radius:20px 20px 0 0;}
          .cart-modal--upi{max-width:none;}
          .cart-modal-body{padding:14px 16px 4px;}
          .cart-modal-foot{padding:12px 16px calc(12px + env(safe-area-inset-bottom, 0px));}
        }
      `}</style>
    </div>
  );
};

export default Cart;
