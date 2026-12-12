import React, { useEffect, useMemo, useRef, useState } from 'react';

// Dynamic UPI payment panel for wallet recharge.
//
// The amount, UPI ID and reference ALWAYS come from the server-issued intent —
// nothing here is editable, so a client can never change what is paid for.
// The QR is rendered client-side from the intent's UPI URI; the qrcode library
// is imported lazily so it is only downloaded once the client picks UPI.
//
// Pay flow:
//   1. The client picks a payment method (UPI now; Card is visibly unavailable).
//   2. Tapping Pay records the payment attempt on the server FIRST, then hands
//      the exact UPI URI to the operating system's app chooser.
//   3. The panel shows "Payment In Progress" — never "Payment Successful".
//      Only an admin approval can confirm the bank credit.

const formatAmount = (value) =>
  `₹${Number(value || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const formatCredits = (value) => Number(value || 0).toLocaleString('en-IN');

const formatCountdown = (totalSeconds) => {
  const safe = Math.max(0, totalSeconds);
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
};

const copyText = async (text) => {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    document.execCommand('copy');
    document.body.removeChild(el);
    return true;
  } catch {
    return false;
  }
};

const SummaryRow = ({ label, children }) => (
  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '16px', padding: '6px 0' }}>
    <span style={{ fontSize: '13px', color: '#64748b' }}>{label}</span>
    <span style={{ fontSize: '13px', color: '#0f172a', fontWeight: '600', textAlign: 'right', wordBreak: 'break-all' }}>
      {children}
    </span>
  </div>
);

const UpiRechargePanel = ({ intent, paidRequest, submitting, error, onPay, onBack, onDone, purpose = 'WALLET_RECHARGE', initialMethod = null, onPaymentClaimed = null, paymentClaimed = false, paymentEligibility = null, onResumePayment = null }) => {
  const isSubscription = purpose === 'SUBSCRIPTION';
  const isWalletPack = isSubscription && intent.creditPool === 'WALLET';
  // A service-plan order (Plans tab / Cart) pays for plans, not credits.
  const isPlanPurchase = purpose === 'PLAN_PURCHASE';
  // "I've paid" is an UNVERIFIED client claim. It only changes the copy on this
  // screen: the order stays PENDING until Admin verifies the bank receipt.
  const claimed = isPlanPurchase && Boolean(paymentClaimed || paidRequest?.paymentClaimed);
  const pendingPlan = paidRequest?.status === 'PENDING_APPROVAL' && paidRequest?.paymentStatus === 'PENDING';
  const canAskClaim = isPlanPurchase && pendingPlan && !claimed && typeof onPaymentClaimed === 'function';
  // Credits come from the server snapshot, so the number shown here is exactly
  // what admin approval grants (it already includes bonus-coupon credits).
  const snapshotCredits = Number(intent.totalCredits);
  const hasSnapshotCredits = isSubscription && Number.isFinite(snapshotCredits) && snapshotCredits > 0;
  const grantedCredits = Number(paidRequest?.totalCredits ?? intent.totalCredits);
  const hasGrantedCredits = isSubscription && Number.isFinite(grantedCredits) && grantedCredits > 0;
  // A plan checkout already chose UPI before this panel opened, so the panel can
  // start on the QR/amount step. Other purposes still start on the chooser.
  const [method, setMethod] = useState(initialMethod === 'UPI' ? 'UPI' : null); // null | 'UPI' | 'CARD'
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [qrFailed, setQrFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [payError, setPayError] = useState('');
  // Plan purchases only: one-time acknowledgement that the client paid, and
  // the local toggle that reveals the same payment window after "Not yet".
  const [claimBusy, setClaimBusy] = useState(false);
  const [claimError, setClaimError] = useState('');
  const [payDetailsOpen, setPayDetailsOpen] = useState(false);
  // Returning from the UPI app only proves the browser regained focus — it is
  // never treated as payment confirmation.
  const [returnedFromApp, setReturnedFromApp] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(() =>
    Math.max(0, Math.floor((new Date(intent.expiresAt).getTime() - Date.now()) / 1000))
  );
  const copyTimerRef = useRef(null);
  const leftAppRef = useRef(false);
  const resumeLock = useRef(false);
  const [resumeBusy, setResumeBusy] = useState(false);
  const expired = !Number.isFinite(secondsLeft) || secondsLeft <= 0;
  const recordedPayable = !isPlanPurchase || (pendingPlan && !claimed && !expired
    && paymentEligibility?.canPay === true && typeof onResumePayment === 'function'
    && new Date(paymentEligibility.expiresAt).getTime() > Date.now() && Boolean(intent.upiUri));
  const qrAllowed = !isPlanPurchase || (!expired && Boolean(intent.upiUri)
    && (!paidRequest || (recordedPayable && (!canAskClaim || payDetailsOpen))));

  // Lazy-load the QR renderer only when the client actually chooses UPI.
  useEffect(() => {
    if (method !== 'UPI' || !qrAllowed) { setQrDataUrl(''); return undefined; }
    let cancelled = false;
    setQrDataUrl('');
    setQrFailed(false);

    (async () => {
      try {
        const mod = await import('qrcode');
        const QRCode = mod.default || mod;
        const dataUrl = await QRCode.toDataURL(intent.upiUri, {
          errorCorrectionLevel: 'M',
          margin: 1,
          width: 256,
          color: { dark: '#0f172a', light: '#ffffff' },
        });
        if (!cancelled) setQrDataUrl(dataUrl);
      } catch {
        if (!cancelled) setQrFailed(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [intent.upiUri, method, qrAllowed]);

  // One-second countdown; stops at zero.
  useEffect(() => {
    const compute = () => Math.max(0, Math.floor((new Date(intent.expiresAt).getTime() - Date.now()) / 1000));
    setSecondsLeft(compute());
    const timer = setInterval(() => {
      const next = compute();
      setSecondsLeft(next);
      if (next <= 0) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [intent.expiresAt]);

  // Detect the browser regaining focus/visibility after the UPI app opened.
  // The page must have been hidden at least once first, so the click that
  // opened the app cannot be mistaken for a return.
  useEffect(() => {
    if (!paidRequest) return undefined;
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        leftAppRef.current = true;
      } else if (leftAppRef.current) {
        setReturnedFromApp(true);
      }
    };
    const handleFocus = () => {
      if (leftAppRef.current) setReturnedFromApp(true);
    };
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleFocus);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleFocus);
    };
  }, [paidRequest]);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const isMobile = useMemo(
    () => /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || ''),
    []
  );

  const handleCopy = async () => {
    if (isPlanPurchase && !qrAllowed) return;
    const ok = await copyText(intent.upiId);
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
  };

  // Stores the client's own claim. The server saves only a timestamp — this can
  // never mark the order paid, so Admin verification remains mandatory.
  const handleClaimPaid = async () => {
    if (claimBusy || submitting || resumeLock.current || !canAskClaim) return;
    setClaimError('');
    setClaimBusy(true);
    try {
      const saved = await onPaymentClaimed();
      if (saved === false) setClaimError('Could not save your confirmation. Please try again.');
    } catch (err) {
      setClaimError(err?.message || 'Could not save your confirmation. Please try again.');
    } finally {
      setClaimBusy(false);
    }
  };

  // Records the attempt on the server BEFORE opening the UPI app. If recording
  // fails the app is never opened, so the client cannot pay against an
  // untracked order. Mobile browsers can refuse a `upi://` handoff that happens
  // after an awaited request, so the verified screen always offers a real link
  // that re-opens the same URI in a user gesture.
  const handleResume = async (launch = false) => {
    if (!recordedPayable || submitting || claimBusy || resumeLock.current) return;
    resumeLock.current = true;
    setResumeBusy(true);
    setPayError('');
    setPayDetailsOpen(false);
    try {
      const uri = await onResumePayment();
      if (!uri || new Date(intent.expiresAt).getTime() <= Date.now()) return;
      setPayDetailsOpen(true);
      if (launch) window.location.assign(uri);
    } catch (err) {
      setPayError(err.response?.data?.error || err.message || 'Could not reopen the payment window.');
    } finally {
      resumeLock.current = false;
      setResumeBusy(false);
    }
  };

  const handlePay = async () => {
    if (submitting || expired) return;
    setPayError('');
    const recorded = await onPay();
    if (!recorded) return;
    try {
      // Plan orders return only a freshly revalidated ORIGINAL window URI.
      if (isPlanPurchase && (typeof recorded !== 'string' || new Date(intent.expiresAt).getTime() <= Date.now())) return;
      window.location.assign(isPlanPurchase ? recorded : intent.upiUri);
    } catch {
      setPayError('Could not open a UPI app. Scan the QR above or copy the UPI ID.');
    }
  };

  // ---- Payment attempt recorded: verification pending, never "success" ----
  if (paidRequest) {
    return (
      <div style={{ padding: '4px 0' }}>
        <div style={{ textAlign: 'center', marginBottom: '18px' }}>
          <div style={{
            width: '54px', height: '54px', borderRadius: '50%', margin: '0 auto 12px auto',
            backgroundColor: '#e0e7ff', color: '#4338ca', fontSize: '26px', fontWeight: '700',
            display: 'flex', alignItems: 'center', justifyContent: 'center'
          }}>
            ⏳
          </div>
          <h3 style={{ fontSize: '18px', fontWeight: '800', color: '#0f172a', margin: '0 0 6px 0' }}>
            {claimed ? 'Payment Reported' : isPlanPurchase && !pendingPlan ? 'Order payment details' : 'Payment In Progress'}
          </h3>
          <p style={{ fontSize: '13px', color: '#64748b', margin: 0, lineHeight: 1.5 }}>
            {claimed
              ? 'Your payment confirmation was received. Admin verification is still pending — no further payment is needed.'
              : isSubscription
                ? (isWalletPack ? 'Your payment request is awaiting verification. Non-expiring wallet credits will be issued after Admin approval.' : 'Your payment request has been sent for verification. Your subscription will be activated after Admin approval.')
                : isPlanPurchase
                  ? 'Your payment request has been sent for verification. Your order will be approved and your tasks created only after Admin approval.'
                  : 'Your payment request has been sent for verification. Your credits will be added after Admin approval.'}
          </p>
        </div>

        <div style={{ backgroundColor: '#f8fafc', borderRadius: '14px', padding: '14px 16px', marginBottom: '16px' }}>
          {(isSubscription || isPlanPurchase) && intent.planName && (
            <SummaryRow label={isPlanPurchase ? 'Order' : 'Plan'}>{intent.planName}</SummaryRow>
          )}
          {hasGrantedCredits && (
            <SummaryRow label="Credits">{formatCredits(grantedCredits)}</SummaryRow>
          )}
          <SummaryRow label="Amount">{formatAmount(paidRequest.amount)}</SummaryRow>
          <SummaryRow label="Order Reference">{paidRequest.reference || intent.reference}</SummaryRow>
          <SummaryRow label="Payment Method">UPI</SummaryRow>
          <SummaryRow label="Status">
            <span style={{ color: '#4338ca' }}>
              {claimed ? 'Payment Reported – Awaiting Verification' : isPlanPurchase && !pendingPlan ? paidRequest.paymentStatus : 'Payment In Progress'}
            </span>
          </SummaryRow>
        </div>

        {canAskClaim && !payDetailsOpen && (
          <div style={{
            backgroundColor: '#eef2ff', border: '1px solid #c7d2fe', borderRadius: '12px',
            padding: '12px 14px', marginBottom: '16px'
          }}>
            <p style={{ fontSize: '13px', fontWeight: '700', color: '#312e81', margin: '0 0 4px 0' }}>
              Have you completed this payment?
            </p>
            <p style={{ fontSize: '12px', color: '#475569', margin: '0 0 10px 0', lineHeight: 1.5 }}>
              This only tells Admin to check your payment. It never marks the order paid.
            </p>
            <div style={{ display: 'flex', gap: '10px' }}>
              <button
                type="button"
                onClick={handleClaimPaid}
                disabled={claimBusy || submitting || resumeBusy}
                style={{
                  flex: 1, padding: '10px', borderRadius: '10px', border: 'none',
                  background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)', color: '#fff',
                  fontSize: '13px', fontWeight: '700', cursor: claimBusy ? 'not-allowed' : 'pointer'
                }}
              >
                {claimBusy ? 'Saving…' : "I've paid"}
              </button>
              {recordedPayable && <button
                type="button"
                onClick={() => handleResume(false)}
                disabled={claimBusy || submitting || resumeBusy}
                style={{
                  flex: 1, padding: '10px', borderRadius: '10px', border: '1px solid #c7d2fe',
                  background: '#fff', color: '#4338ca', fontSize: '13px', fontWeight: '700',
                  cursor: claimBusy ? 'not-allowed' : 'pointer'
                }}
              >
                {resumeBusy ? 'Checking…' : 'Not yet'}
              </button>}
            </div>
            {claimError && (
              <p style={{ fontSize: '12px', color: '#dc2626', margin: '8px 0 0 0' }}>{claimError}</p>
            )}
          </div>
        )}

        {returnedFromApp && (
          <p style={{ fontSize: '12px', color: '#64748b', margin: '0 0 14px 0', textAlign: 'center' }}>
            Returned from your UPI app. Verification is still pending — nothing is credited yet.
          </p>
        )}

        {recordedPayable && !claimed && (!canAskClaim || payDetailsOpen) && isMobile && (
          <div style={{ textAlign: 'center', margin: '0 0 14px 0' }}>
            <p style={{ fontSize: '12px', color: '#64748b', margin: '0 0 8px 0' }}>
              UPI app did not open?
            </p>
            {/* A real anchor keeps this handoff inside a user gesture. */}
            {isPlanPurchase ? <button type="button" onClick={() => handleResume(true)}
              disabled={submitting || claimBusy || resumeBusy}
              style={{ padding: '10px 18px', borderRadius: '10px', border: '1px solid #c7d2fe', background: '#eef2ff', color: '#4338ca', fontWeight: 700 }}>
              {resumeBusy ? 'Checking…' : 'Open UPI app again'}
            </button> : <a
              href={intent.upiUri}
              style={{
                display: 'inline-block', padding: '10px 18px', borderRadius: '10px',
                border: '1px solid #c7d2fe', background: '#eef2ff', color: '#4338ca',
                fontSize: '13px', fontWeight: '700', textDecoration: 'none'
              }}
            >
              Open UPI app again
            </a>}
          </div>
        )}

        {/* Desktop cannot open a UPI app, so the QR the client was shown stays
            available until they finish paying. */}
        {recordedPayable && !claimed && (!canAskClaim || payDetailsOpen) && !isMobile && (
          <div style={{ textAlign: 'center', marginBottom: '16px' }}>
            <p style={{ fontSize: '12px', color: '#64748b', margin: '0 0 8px 0' }}>
              Still need to pay? Scan this QR with your phone.
            </p>
            {qrDataUrl && (
              <img
                src={qrDataUrl}
                alt={`UPI QR code for ${intent.reference}`}
                width={150}
                height={150}
                style={{ borderRadius: '10px', border: '1px solid #e2e8f0', display: 'block', margin: '0 auto 6px auto' }}
              />
            )}
            <p style={{ fontSize: '12px', color: '#475569', margin: 0, wordBreak: 'break-all' }}>
              UPI ID: {intent.upiId}
            </p>
          </div>
        )}

        {isPlanPurchase && !recordedPayable && !claimed && (
          <p style={{ fontSize: '13px', color: '#92400e', lineHeight: 1.5 }}>
            {expired ? 'This original payment window has expired.' : 'This order is not currently eligible for payment.'}
            {' '}Do not pay again. You can still report an earlier transfer or contact support.
          </p>
        )}
        {(payError || error) && <p role="alert" style={{ color: '#dc2626', fontSize: '13px' }}>{payError || error}</p>}
        <p style={{ fontSize: '12px', color: '#94a3b8', margin: '0 0 16px 0', lineHeight: 1.5, textAlign: 'center' }}>
          {isSubscription
            ? 'You can close this screen. This plan stays marked as Payment In Progress until Admin approval.'
            : isPlanPurchase
              ? (claimed
                ? 'You can close this screen. Your payment report still needs Admin verification.'
                : 'You can close this screen. This order stays marked as Payment In Progress until Admin verification.')
              : 'You can close this screen and check this same request in Recharge History at any time.'}
        </p>

        <button
          type="button"
          onClick={onDone}
          disabled={submitting || claimBusy || resumeBusy}
          style={{
            width: '100%', padding: '14px', borderRadius: '12px', border: 'none',
            background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)', color: '#fff',
            fontSize: '14px', fontWeight: '700', cursor: 'pointer'
          }}
        >
          Done
        </button>
      </div>
    );
  }

  // ---- Step 1: payment method selection ----
  if (method === null || method === 'CARD') {
    const cardSelected = method === 'CARD';
    return (
      <div style={{ padding: '4px 0' }}>
        <h3 style={{ fontSize: '18px', fontWeight: '800', color: '#0f172a', margin: '0 0 6px 0' }}>
          Choose Payment Method
        </h3>
        <p style={{ fontSize: '13px', color: '#64748b', margin: '0 0 16px 0' }}>
          Amount to pay: <b style={{ color: '#0f172a' }}>{formatAmount(intent.amount)}</b>
        </p>
        {isSubscription && intent.planName && (
          <p style={{ fontSize: '13px', color: '#64748b', margin: '-8px 0 16px 0' }}>
            Plan: <b style={{ color: '#0f172a' }}>{intent.planName}</b>
            <span> · {isWalletPack ? 'Non-expiring wallet credits' : intent.validityDays ? `${intent.validityDays}-day subscription credits` : 'See the original subscription validity'}</span>
            {hasSnapshotCredits && (
              <span> · <b style={{ color: '#0f172a' }}>{formatCredits(snapshotCredits)} credits</b></span>
            )}
          </p>
        )}
        {isPlanPurchase && intent.planName && (
          <p style={{ fontSize: '13px', color: '#64748b', margin: '-8px 0 16px 0' }}>
            Order: <b style={{ color: '#0f172a' }}>{intent.planName}</b>
          </p>
        )}

        <button
          type="button"
          onClick={() => setMethod('UPI')}
          style={{
            display: 'flex', alignItems: 'center', gap: '12px', width: '100%',
            padding: '14px 16px', marginBottom: '12px', textAlign: 'left',
            borderRadius: '14px', border: '2px solid #6366f1', background: '#eef2ff',
            cursor: 'pointer'
          }}
        >
          <span style={{ fontSize: '22px' }}>📲</span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: 'block', fontSize: '15px', fontWeight: '700', color: '#0f172a' }}>UPI</span>
            <span style={{ display: 'block', fontSize: '12px', color: '#64748b' }}>
              GPay, PhonePe, Paytm or any installed UPI app
            </span>
          </span>
          <span style={{
            fontSize: '10px', fontWeight: '700', color: '#15803d', backgroundColor: '#dcfce7',
            padding: '3px 8px', borderRadius: '10px', whiteSpace: 'nowrap'
          }}>
            Available
          </span>
        </button>

        <button
          type="button"
          onClick={() => setMethod('CARD')}
          aria-disabled="true"
          style={{
            display: 'flex', alignItems: 'center', gap: '12px', width: '100%',
            padding: '14px 16px', marginBottom: '12px', textAlign: 'left',
            borderRadius: '14px', border: '2px solid #e2e8f0', background: '#f8fafc',
            cursor: 'pointer'
          }}
        >
          <span style={{ fontSize: '22px', opacity: 0.6 }}>💳</span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: 'block', fontSize: '15px', fontWeight: '700', color: '#94a3b8' }}>
              Card – 5% extra
            </span>
            <span style={{ display: 'block', fontSize: '12px', color: '#94a3b8' }}>
              Debit / credit card payments are not enabled yet
            </span>
          </span>
        </button>

        {cardSelected && (
          <div style={{
            backgroundColor: '#fffbeb', border: '1px solid #fde68a', borderRadius: '12px',
            padding: '12px 14px', marginBottom: '14px'
          }}>
            <p style={{ fontSize: '13px', color: '#92400e', margin: '0 0 10px 0', lineHeight: 1.5 }}>
              Card payments are currently unavailable. Please choose UPI.
            </p>
            <button
              type="button"
              onClick={() => setMethod('UPI')}
              style={{
                width: '100%', padding: '11px', borderRadius: '10px', border: 'none',
                background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)', color: '#fff',
                fontSize: '13px', fontWeight: '700', cursor: 'pointer'
              }}
            >
              Pay with UPI instead
            </button>
          </div>
        )}

        <button
          type="button"
          onClick={onBack}
          style={{
            width: '100%', padding: '13px', borderRadius: '12px', border: '2px solid #e2e8f0',
            backgroundColor: 'transparent', color: '#64748b', fontSize: '14px', fontWeight: '600',
            cursor: 'pointer'
          }}
        >
          Back
        </button>
      </div>
    );
  }

  // ---- Step 2: UPI QR + Pay ----
  return (
    <div style={{ padding: '4px 0' }}>
      <h3 style={{ fontSize: '18px', fontWeight: '800', color: '#0f172a', margin: '0 0 6px 0' }}>
        Pay via UPI
      </h3>
      <p style={{ fontSize: '13px', color: '#64748b', margin: '0 0 16px 0' }}>
        Scan the QR with GPay, PhonePe, Paytm or any UPI app.
      </p>

      <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '16px' }}>
        {qrAllowed && qrDataUrl ? (
          <img
            src={qrDataUrl}
            alt={`UPI QR code for ${intent.reference}`}
            width={220}
            height={220}
            style={{ borderRadius: '12px', border: '1px solid #e2e8f0', display: 'block' }}
          />
        ) : (
          <div style={{
            width: '220px', height: '220px', borderRadius: '12px', border: '1px dashed #cbd5e1',
            display: 'flex', alignItems: 'center', justifyContent: 'center', textAlign: 'center',
            padding: '16px', fontSize: '12px', color: '#94a3b8', boxSizing: 'border-box'
          }}>
            {!qrAllowed ? 'Payment window unavailable' : qrFailed ? 'QR could not be generated. Use the UPI ID below.' : 'Generating QR…'}
          </div>
        )}
      </div>

      <div style={{ backgroundColor: '#f8fafc', borderRadius: '14px', padding: '12px 16px', marginBottom: '14px' }}>
        {(isSubscription || isPlanPurchase) && intent.planName && (
          <SummaryRow label={isPlanPurchase ? 'Order' : 'Plan'}>{intent.planName}</SummaryRow>
        )}
        {hasSnapshotCredits && (
          <SummaryRow label="Credits">{formatCredits(snapshotCredits)}</SummaryRow>
        )}
        <SummaryRow label="Amount">
          <span style={{ fontSize: '16px', fontWeight: '800' }}>{formatAmount(intent.amount)}</span>
        </SummaryRow>
        <SummaryRow label="UPI ID">
          {qrAllowed ? intent.upiId : 'Unavailable'}
          <button
            type="button"
            onClick={handleCopy}
            disabled={isPlanPurchase && !qrAllowed}
            style={{
              marginLeft: '8px', padding: '2px 8px', borderRadius: '6px', border: '1px solid #cbd5e1',
              background: '#fff', color: '#475569', fontSize: '11px', fontWeight: '600', cursor: 'pointer'
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </SummaryRow>
        <SummaryRow label="Payee">{intent.payeeName}</SummaryRow>
        <SummaryRow label="Order Reference">
          <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>{intent.reference}</span>
        </SummaryRow>
      </div>

      <p style={{
        fontSize: '12px', fontWeight: '600', margin: '0 0 14px 0',
        color: expired ? '#dc2626' : '#64748b', textAlign: 'center'
      }}>
        {expired
          ? 'This payment window has expired. Go back and generate a new QR.'
          : `This payment window closes in ${formatCountdown(secondsLeft)}`}
      </p>

      <button
        type="button"
        onClick={handlePay}
        disabled={submitting || expired}
        style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px',
          width: '100%', padding: '15px 16px', marginBottom: '6px',
          borderRadius: '14px', border: 'none',
          background: expired ? '#e2e8f0' : 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)',
          color: expired ? '#94a3b8' : '#fff', fontSize: '15px', fontWeight: '800', letterSpacing: '-0.2px',
          cursor: submitting || expired ? 'not-allowed' : 'pointer',
          boxShadow: expired ? 'none' : '0 6px 18px rgba(79, 70, 229, 0.35)'
        }}
      >
        {submitting ? 'Recording payment…' : `Pay ${formatAmount(intent.amount)}`}
      </button>
      <p style={{ fontSize: '11px', color: '#94a3b8', margin: '0 0 14px 0', textAlign: 'center', lineHeight: 1.5 }}>
        {isMobile
          ? 'Opens your installed UPI app (GPay, PhonePe, Paytm…) after recording this attempt.'
          : 'Scan the QR with your phone, then tap Pay to record this payment attempt.'}
      </p>

      {(payError || error) && (
        <p style={{ fontSize: '13px', color: '#dc2626', margin: '0 0 12px 0', textAlign: 'center' }}>
          {payError || error}
        </p>
      )}

      <div style={{ display: 'flex', gap: '12px' }}>
        <button
          type="button"
          onClick={() => setMethod(null)}
          disabled={submitting}
          style={{
            flex: 1, padding: '13px', borderRadius: '12px', border: '2px solid #e2e8f0',
            backgroundColor: 'transparent', color: '#64748b', fontSize: '13px', fontWeight: '600',
            cursor: submitting ? 'not-allowed' : 'pointer'
          }}
        >
          Change method
        </button>
        <button
          type="button"
          onClick={onBack}
          disabled={submitting}
          style={{
            flex: 1, padding: '13px', borderRadius: '12px', border: '2px solid #e2e8f0',
            backgroundColor: 'transparent', color: '#64748b', fontSize: '13px', fontWeight: '600',
            cursor: submitting ? 'not-allowed' : 'pointer'
          }}
        >
          Back
        </button>
      </div>

      <p style={{ fontSize: '11px', color: '#94a3b8', margin: '12px 0 0 0', lineHeight: 1.5, textAlign: 'center' }}>
        {isSubscription
          ? 'Manual verification: your subscription is activated only after an admin checks the bank credit.'
          : isPlanPurchase
            ? 'Manual verification: this order is approved and its tasks created only after an admin checks the bank credit.'
            : 'Manual verification: wallet credits are added only after an admin checks the bank credit.'}
      </p>
    </div>
  );
};

export default UpiRechargePanel;
