import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useCart } from '../context/CartContext';
import api from '../services/api';
import Header from '../components/Header';
import OrderContentUpload from '../components/OrderContentUpload';
import UpiRechargePanel from '../components/UpiRechargePanel';
import { invalidate } from '../services/smartCache';

const Cart = () => {
  const navigate = useNavigate();
  const { cartItems, cartTotal, removeFromCart, clearCart, updateCartItemQuantity } = useCart();
  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [purchasing, setPurchasing] = useState(false);
  const [toast, setToast] = useState(null);
  const [walletBalance, setWalletBalance] = useState(null);
  const [itemInputs, setItemInputs] = useState({});
  const [modalItems, setModalItems] = useState([]);
  const [uploadStates, setUploadStates] = useState({});
  // Plans can be paid with existing credits (unchanged) or by UPI. The UPI
  // window is server-issued, so the QR amount is the exact cart total.
  const [paymentMethod, setPaymentMethod] = useState('WALLET');
  const [planUpi, setPlanUpi] = useState({ intent: null, loading: false, submitting: false, paid: null, error: '' });
  const updateUnitInput = (planId, unitIndex, changes) => {
    setItemInputs(prev => {
      const inputs = [...(prev[planId] || [])];
      inputs[unitIndex] = { ...inputs[unitIndex], ...changes };
      return { ...prev, [planId]: inputs };
    });
  };

  // Fetch wallet balance on mount
  React.useEffect(() => {
    const fetchBalance = async () => {
      try {
        const res = await api.get('/client/wallet');
        setWalletBalance(res.data.balance);
      } catch (err) {
        console.error('Failed to fetch wallet:', err);
      }
    };
    fetchBalance();
  }, []);

  const handleProceedToCheckout = async () => {
    setUploadStates({});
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
        plansMap[p.id] = p;
      });

      // Merge real plan config into cart items
      const mergedItems = cartItems.map(item => {
        const plan = plansMap[item.id];
        if (!plan) return item;
        return {
          ...item,
          requireLink: plan.requireLink,
          requireCustomInput: plan.requireCustomInput,
          customInputLabel: plan.customInputLabel,
          customInputPlaceholder: plan.customInputPlaceholder
        };
      });

      setModalItems(mergedItems);

      // Initialize per-quantity inputs with merged data
      const inputs = {};
      mergedItems.forEach(item => {
        const qty = item.quantity || 1;
        inputs[item.id] = Array(qty).fill(null).map(() => ({ link: '', customInput: '' }));
      });
      setItemInputs(inputs);
      
      // Open only if data exists
      if (mergedItems.length > 0) {
        setShowConfirmModal(true);
      }
    } catch (err) {
      console.error('Failed to fetch plan config:', err);
      // Fallback: open modal anyway with existing cart items
      const inputs = {};
      cartItems.forEach(item => {
        const qty = item.quantity || 1;
        inputs[item.id] = Array(qty).fill(null).map(() => ({ link: '', customInput: '' }));
      });
      setItemInputs(inputs);
      setModalItems(cartItems);
      setShowConfirmModal(true);
    }
  };

  const handleConfirmPurchase = async () => {
    if (purchasing || !isFormValid) return;
    if (paymentMethod === 'UPI') {
      startPlanUpiPayment();
      return;
    }
    setPurchasing(true);

    try {
      // Send items with quantities AND inputs for the new Order system
      const items = modalItems.map(item => ({
        planId: item.id,
        quantity: item.quantity || 1,
        inputs: itemInputs[item.id] || []
      }));
      const response = await api.post('/client/purchase-cart', { items });

      setShowConfirmModal(false);
      setItemInputs({});
      setModalItems([]);
      setUploadStates({});
      setPurchasing(false);
      clearCart();

      // Handle new Order response
      const orderInfo = response.data.order;
      setToast({ 
        type: 'success', 
        message: orderInfo 
          ? `Order ${orderInfo.orderId} placed! Awaiting approval.`
          : `${response.data.tasks?.length || cartItems.length} plan(s) purchased successfully!` 
      });

      // Update wallet balance display
      setWalletBalance(response.data.walletBalance);

      // Smart Data Persistence: a purchase creates orders/tasks and changes the
      // wallet balance, so drop the affected cached payloads. The next visit to
      // Tasks / Support / Dashboard / Wallet then revalidates and shows the newly
      // created tasks immediately instead of a stale cached copy.
      invalidate('client::tasks::v1');
      invalidate('client::support::v1');
      invalidate('client::dashboard::v1');
      invalidate('client::wallet::v1');

      setTimeout(() => {
        setToast(null);
        // Navigate to orders page to see the new order
        navigate('/orders');
      }, 2000);
    } catch (err) {
      setPurchasing(false);

      setToast({ 
        type: 'error', 
        message: err.response?.data?.error || 'Failed to place order'
      });
      setTimeout(() => setToast(null), 5000);
    }
  };

  // Creates the server-side UPI window for this exact cart. Nothing is deducted
  // and no order exists until the client taps Pay.
  const startPlanUpiPayment = async () => {
    if (planUpi.loading || purchasing) return;
    const items = modalItems.map(item => ({
      planId: item.id,
      quantity: item.quantity || 1,
      inputs: itemInputs[item.id] || [],
    }));
    setPlanUpi(prev => ({ ...prev, loading: true, error: '' }));
    try {
      const response = await api.post('/client/cart/payment-intent', { items });
      const intent = response.data?.intent;
      if (!intent) throw new Error('Missing payment intent');
      setPlanUpi({ intent, loading: false, submitting: false, paid: null, error: '' });
    } catch (err) {
      setPlanUpi(prev => ({
        ...prev,
        loading: false,
        error: err.response?.data?.error || 'Failed to start UPI payment',
      }));
    }
  };

  // Pay records the attempt BEFORE the UPI app opens. The server creates a
  // PENDING_APPROVAL order with no credit deduction; only an admin approval can
  // verify the bank receipt and create the tasks.
  const submitPlanUpiAttempt = async () => {
    if (!planUpi.intent) return false;
    if (planUpi.paid) return true;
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
      return true;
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
    setShowConfirmModal(false);
    setItemInputs({});
    setModalItems([]);
    setUploadStates({});
    setPurchasing(false);
    navigate(orderId ? `/orders?orderId=${orderId}` : '/orders');
  };

  const insufficientBalance = walletBalance !== null && walletBalance < cartTotal;

  const closeConfirmModal = () => {
    if (purchasing) return;
    closePlanUpi();
    setShowConfirmModal(false);
    setItemInputs({});
    setModalItems([]);
    setUploadStates({});
  };

  // Validation: all required per-quantity inputs must be filled
  const isFormValid = modalItems.length > 0 &&
    Object.values(uploadStates).every(status => status === 'idle' || status === 'ready') &&
    modalItems.every(item => {
      const qty = item.quantity || 1;
      const planInputs = itemInputs[item.id] || [];
      return planInputs.length === qty && planInputs.every(input => {
        const link = input.link?.trim();
        if (link) {
          try { if (!['http:', 'https:'].includes(new URL(link).protocol)) return false; }
          catch (_) { return false; }
        }
        const fileReady = input.attachment && new Date(input.attachment.expiresAt).getTime() > Date.now();
        return Boolean(link || input.customInput?.trim() || fileReady);
      });
    });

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
          zIndex: 1000, maxWidth: '90%', textAlign: 'center'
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
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0' }}>
                        {item.originalPrice && item.originalPrice > item.price && (
                          <span style={{ fontSize: '13px', color: '#adb5bd', textDecoration: 'line-through', marginRight: '8px' }}>
                            {item.originalPrice} credits
                          </span>
                        )}
                        <span style={{ fontSize: '16px', fontWeight: '700', color: '#28a745' }}>
                          {item.price} credits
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
                    {/* Per-item subtotal */}
                    {(item.quantity || 1) > 1 && (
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
            {insufficientBalance && (
              <div style={{ 
                padding: '16px 20px', backgroundColor: '#fef2f2', borderRadius: '14px', 
                border: '1px solid #fecaca', marginBottom: '20px'
              }}>
                <p style={{ margin: 0, fontSize: '14px', color: '#dc2626', fontWeight: '600' }}>
                  ⚠️ Insufficient credits
                </p>
                <p style={{ margin: '4px 0 0 0', fontSize: '13px', color: '#ef4444' }}>
                  You need {(cartTotal - walletBalance).toLocaleString()} more credits to complete this purchase
                </p>
                <button 
                  onClick={() => navigate('/wallet')} 
                  style={{ marginTop: '12px', padding: '10px 20px', backgroundColor: '#dc2626', color: '#fff', fontSize: '13px', fontWeight: '600', borderRadius: '10px', border: 'none', cursor: 'pointer' }}
                >
                  Recharge Wallet
                </button>
              </div>
            )}

            {/* Order Summary */}
            <div style={{ backgroundColor: '#fff', borderRadius: '20px', padding: '24px', boxShadow: '0 2px 12px rgba(0,0,0,0.06)' }}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1a1a2e', margin: '0 0 16px 0' }}>Order Summary</h3>
              
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '12px' }}>
                <span style={{ color: '#6c757d' }}>Items ({cartItems.reduce((sum, i) => sum + (i.quantity || 1), 0)})</span>
                <span style={{ fontWeight: '600', color: '#1a1a2e' }}>{cartTotal.toLocaleString()} credits</span>
              </div>
              
              {walletBalance !== null && (
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '12px' }}>
                  <span style={{ color: '#6c757d' }}>Available Credits</span>
                  <span style={{ fontWeight: '600', color: walletBalance >= cartTotal ? '#28a745' : '#dc3545' }}>
                    {walletBalance.toLocaleString()} credits
                  </span>
                </div>
              )}

              <div style={{ borderTop: '2px solid #f1f3f5', paddingTop: '16px', marginTop: '16px', display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ fontSize: '18px', fontWeight: '700', color: '#1a1a2e' }}>Total</span>
                <span style={{ fontSize: '24px', fontWeight: '800', color: '#28a745' }}>{cartTotal.toLocaleString()} credits</span>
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
              <div style={{ fontSize: '24px', fontWeight: '800', color: '#28a745' }}>{cartTotal.toLocaleString()} credits</div>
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
        <div style={{ 
          position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.5)', 
          display: 'flex', alignItems: 'center', justifyContent: 'center', 
          zIndex: 1001, padding: '20px'
        }}>
          <div style={{ 
            backgroundColor: '#fff', borderRadius: '24px', padding: '32px', 
            maxWidth: '440px', width: '100%', maxHeight: '80vh', overflowY: 'auto'
          }}>
            {planUpi.intent ? (
              <UpiRechargePanel
                purpose="PLAN_PURCHASE"
                intent={planUpi.intent}
                paidRequest={planUpi.paid}
                submitting={planUpi.submitting}
                error={planUpi.error}
                onPay={submitPlanUpiAttempt}
                onBack={closePlanUpi}
                onDone={finishPlanUpi}
              />
            ) : (
            <>
            <h2 style={{ fontSize: '22px', fontWeight: '800', color: '#1a1a2e', margin: '0 0 8px 0', textAlign: 'center' }}>
              Confirm Order
            </h2>
            <p style={{ fontSize: '14px', color: '#6c757d', margin: '0 0 24px 0', textAlign: 'center' }}>
              Place your order for these plans?
            </p>

            {/* Items List */}
            <div style={{ backgroundColor: '#f8f9fa', borderRadius: '16px', padding: '16px', marginBottom: '20px' }}>
              {modalItems.map(item => (
                <div key={item.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid #e9ecef' }}>
                  <span style={{ fontSize: '14px', color: '#1a1a2e', fontWeight: '500' }}>{item.title} {(item.quantity || 1) > 1 ? `×${item.quantity}` : ''}</span>
                  <span style={{ fontSize: '14px', color: '#28a745', fontWeight: '600' }}>{((item.price || 0) * (item.quantity || 1)).toLocaleString()} credits</span>
                </div>
              ))}
              <div style={{ display: 'flex', justifyContent: 'space-between', paddingTop: '12px', marginTop: '8px' }}>
                <span style={{ fontSize: '16px', fontWeight: '700', color: '#1a1a2e' }}>Total</span>
                <span style={{ fontSize: '18px', fontWeight: '800', color: '#28a745' }}>{cartTotal.toLocaleString()} credits</span>
              </div>
            </div>

            <p style={{ fontSize: '13px', color: '#6c757d', textAlign: 'center', marginBottom: '24px' }}>
              {paymentMethod === 'UPI'
                ? 'Nothing is deducted now. Pay the exact amount by UPI; tasks are created only after admin verifies the payment.'
                : 'Credits will be deducted immediately. Order will be reviewed by admin.'}
            </p>

            {/* Per-Quantity Required Inputs */}
            {modalItems.map(item => {
              console.log("CART ITEM DEBUG:", item);
              console.log("RENDER CHECK:", {
                requireLink: item.requireLink,
                requireCustomInput: item.requireCustomInput,
                hasRequirements: item.requireLink || item.requireCustomInput
              });
              const qty = item.quantity || 1;
              const planInputs = itemInputs[item.id] || [];
              
              return (
                <div key={`inputs-${item.id}`} style={{ marginBottom: '16px' }}>
                  <div style={{ fontSize: '14px', fontWeight: '700', color: '#0f172a', marginBottom: '10px' }}>
                    {item.title}
                  </div>
                  
                  {Array.from({ length: qty }).map((_, unitIndex) => (
                    <div key={unitIndex} style={{ padding: '12px', marginBottom: '8px', backgroundColor: '#f8f9fa', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
                      <div style={{ fontSize: '12px', fontWeight: '600', color: '#64748b', marginBottom: '8px' }}>
                        Item {unitIndex + 1} of {qty}
                      </div>
                      
                      <p style={{ fontSize: '12px', color: '#64748b' }}>Provide at least one: a link, instructions, or an uploaded file.</p>
                      <input
                        type="url"
                        aria-label="Content link"
                        placeholder="Enter link"
                        maxLength={2048}
                        disabled={purchasing}
                        value={planInputs[unitIndex]?.link || ''}
                        onChange={e => updateUnitInput(item.id, unitIndex, { link: e.target.value })}
                        style={{ width: '100%', padding: '8px 10px', border: '1px solid #e2e8f0', borderRadius: '8px', fontSize: '13px', boxSizing: 'border-box' }}
                      />
                      <div style={{ marginTop: '8px' }}>
                        <label style={{ fontSize: '13px', fontWeight: 500, color: '#0f172a', display: 'block', marginBottom: '4px' }}>
                          {item.customInputLabel || 'Instructions / suggestions'}
                        </label>
                        <textarea
                          placeholder={item.customInputPlaceholder || 'Write your instructions here...'}
                          maxLength={4000}
                          disabled={purchasing}
                          value={planInputs[unitIndex]?.customInput || ''}
                          onChange={e => updateUnitInput(item.id, unitIndex, { customInput: e.target.value })}
                          rows={4}
                          style={{ width: '100%', padding: '10px', border: '1px solid #e2e8f0', borderRadius: '8px', fontSize: '13px', boxSizing: 'border-box', resize: 'vertical', fontFamily: 'inherit' }}
                        />
                      </div>
                      <OrderContentUpload
                        disabled={purchasing}
                        onChange={(attachment, status) => {
                          updateUnitInput(item.id, unitIndex, { attachment });
                          setUploadStates(prev => ({ ...prev, [`${item.id}:${unitIndex}`]: status }));
                        }}
                      />
                    </div>
                  ))}
                </div>
              );
            })}

            {/* Payment Method */}
            <div style={{ marginBottom: '20px' }}>
              <p style={{ fontSize: '13px', fontWeight: '700', color: '#0f172a', margin: '0 0 10px 0' }}>Payment Method</p>

              <button
                type="button"
                onClick={() => setPaymentMethod('WALLET')}
                disabled={purchasing || planUpi.loading}
                style={{
                  display: 'flex', alignItems: 'center', gap: '12px', width: '100%',
                  padding: '12px 14px', marginBottom: '10px', textAlign: 'left',
                  borderRadius: '14px', border: `2px solid ${paymentMethod === 'WALLET' ? '#6366f1' : '#e2e8f0'}`,
                  background: paymentMethod === 'WALLET' ? '#eef2ff' : '#fff', cursor: 'pointer'
                }}
              >
                <span style={{ fontSize: '20px' }}>💳</span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', fontSize: '14px', fontWeight: '700', color: '#0f172a' }}>Pay via Wallet</span>
                  <span style={{ display: 'block', fontSize: '12px', color: '#64748b' }}>
                    {walletBalance !== null
                      ? `${walletBalance.toLocaleString()} credits available`
                      : 'Use your existing subscription / wallet credits'}
                  </span>
                </span>
                {paymentMethod === 'WALLET' && (
                  <span style={{ fontSize: '11px', fontWeight: '700', color: '#4338ca' }}>Selected</span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setPaymentMethod('UPI')}
                disabled={purchasing || planUpi.loading}
                style={{
                  display: 'flex', alignItems: 'center', gap: '12px', width: '100%',
                  padding: '12px 14px', textAlign: 'left',
                  borderRadius: '14px', border: `2px solid ${paymentMethod === 'UPI' ? '#6366f1' : '#e2e8f0'}`,
                  background: paymentMethod === 'UPI' ? '#eef2ff' : '#fff', cursor: 'pointer'
                }}
              >
                <span style={{ fontSize: '20px' }}>📲</span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', fontSize: '14px', fontWeight: '700', color: '#0f172a' }}>Pay via UPI</span>
                  <span style={{ display: 'block', fontSize: '12px', color: '#64748b' }}>
                    Pay ₹{cartTotal.toLocaleString()} with GPay, PhonePe or Paytm
                  </span>
                </span>
                {paymentMethod === 'UPI' && (
                  <span style={{ fontSize: '11px', fontWeight: '700', color: '#4338ca' }}>Selected</span>
                )}
              </button>

              {paymentMethod === 'WALLET' && insufficientBalance && (
                <p style={{ fontSize: '12px', color: '#dc2626', margin: '10px 0 0 0' }}>
                  Not enough credits for this order. Choose Pay via UPI instead.
                </p>
              )}
              {planUpi.error && (
                <p style={{ fontSize: '12px', color: '#dc2626', margin: '10px 0 0 0' }}>{planUpi.error}</p>
              )}
            </div>

            <div style={{ display: 'flex', gap: '12px' }}>
              <button 
                onClick={closeConfirmModal}
                disabled={purchasing || planUpi.loading}
                style={{ 
                  flex: 1, padding: '14px', backgroundColor: '#f1f3f5', color: '#495057', 
                  fontSize: '15px', fontWeight: '600', borderRadius: '12px', border: 'none', cursor: 'pointer'
                }}
              >
                Cancel
              </button>
              <button 
                onClick={handleConfirmPurchase}
                disabled={purchasing || planUpi.loading || !isFormValid || (paymentMethod === 'WALLET' && insufficientBalance)}
                style={{ 
                  flex: 1.5, padding: '14px', 
                  backgroundColor: (purchasing || planUpi.loading || !isFormValid || (paymentMethod === 'WALLET' && insufficientBalance)) ? '#6c757d' : '#28a745', 
                  color: '#fff', fontSize: '15px', fontWeight: '700', borderRadius: '12px', border: 'none', 
                  cursor: purchasing ? 'not-allowed' : 'pointer',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px'
                }}
              >
                {purchasing || planUpi.loading ? (
                  <>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ animation: 'spin 1s linear infinite' }}>
                      <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                      <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" />
                    </svg>
                    Processing...
                  </>
                ) : (
                  paymentMethod === 'UPI' ? 'Continue to UPI Payment' : 'Place Order'
                )}
              </button>
            </div>
            </>
            )}
          </div>
        </div>
      )}

      <style>{`@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }`}</style>
    </div>
  );
};

export default Cart;
