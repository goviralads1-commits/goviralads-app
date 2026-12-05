import React, { useEffect, useMemo, useRef, useState } from 'react';

// Dynamic UPI payment panel for wallet recharge.
//
// The amount, UPI ID and reference ALWAYS come from the server-issued intent —
// nothing here is editable, so a client can never change what is paid for.
// The QR is rendered client-side from the intent's UPI URI; the qrcode library
// is imported lazily so it is only downloaded when this panel actually opens.
// Submitting "I've Paid" NEVER credits the wallet: it only creates a PENDING
// request that an admin verifies against the actual bank credit.

const formatAmount = (value) =>
  `₹${Number(value || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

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

const UpiRechargePanel = ({ intent, paidRequest, submitting, error, onPaid, onBack, onDone }) => {
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [qrFailed, setQrFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(() =>
    Math.max(0, Math.floor((new Date(intent.expiresAt).getTime() - Date.now()) / 1000))
  );
  const copyTimerRef = useRef(null);

  // Lazy-load the QR renderer only while this panel is mounted.
  useEffect(() => {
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
  }, [intent.upiUri]);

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

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const isMobile = useMemo(
    () => /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || ''),
    []
  );

  const expired = secondsLeft <= 0;

  const handleCopy = async () => {
    const ok = await copyText(intent.upiId);
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
  };

  // Hands the EXACT same UPI URI that the QR encodes to the operating system, so
  // Android/iOS show their installed UPI app chooser. Nothing about the amount,
  // VPA or reference is recomputed here.
  const openUpiApp = () => {
    window.location.href = intent.upiUri;
  };

  // ---- Submitted state: same screen, no extra confirmation step ----
  if (paidRequest) {
    return (
      <div style={{ padding: '4px 0' }}>
        <div style={{ textAlign: 'center', marginBottom: '18px' }}>
          <div style={{
            width: '54px', height: '54px', borderRadius: '50%', margin: '0 auto 12px auto',
            backgroundColor: '#dcfce7', color: '#15803d', fontSize: '26px', fontWeight: '700',
            display: 'flex', alignItems: 'center', justifyContent: 'center'
          }}>
            ✓
          </div>
          <h3 style={{ fontSize: '18px', fontWeight: '800', color: '#0f172a', margin: '0 0 6px 0' }}>
            Payment Submitted – Awaiting Admin Verification
          </h3>
          <p style={{ fontSize: '13px', color: '#64748b', margin: 0 }}>
            Credits are added only after an admin confirms the bank credit.
          </p>
        </div>

        <div style={{ backgroundColor: '#f8fafc', borderRadius: '14px', padding: '14px 16px', marginBottom: '18px' }}>
          <SummaryRow label="Amount">{formatAmount(paidRequest.amount)}</SummaryRow>
          <SummaryRow label="Order Reference">{paidRequest.reference || intent.reference}</SummaryRow>
          <SummaryRow label="Status">Awaiting Admin Verification</SummaryRow>
        </div>

        <button
          type="button"
          onClick={onDone}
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

  // ---- Awaiting payment ----
  return (
    <div style={{ padding: '4px 0' }}>
      <h3 style={{ fontSize: '18px', fontWeight: '800', color: '#0f172a', margin: '0 0 6px 0' }}>
        Pay via UPI
      </h3>
      <p style={{ fontSize: '13px', color: '#64748b', margin: '0 0 16px 0' }}>
        Scan the QR with GPay, PhonePe, Paytm or any UPI app, then tap “I’ve Paid”.
      </p>

      <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '16px' }}>
        {qrDataUrl ? (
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
            {qrFailed ? 'QR could not be generated. Use the UPI ID below.' : 'Generating QR…'}
          </div>
        )}
      </div>

      <div style={{ backgroundColor: '#f8fafc', borderRadius: '14px', padding: '12px 16px', marginBottom: '14px' }}>
        <SummaryRow label="Amount">
          <span style={{ fontSize: '16px', fontWeight: '800' }}>{formatAmount(intent.amount)}</span>
        </SummaryRow>
        <SummaryRow label="UPI ID">
          {intent.upiId}
          <button
            type="button"
            onClick={handleCopy}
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

      {isMobile && !expired && (
        <>
          <button
            type="button"
            onClick={openUpiApp}
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px',
              width: '100%', padding: '15px 16px', marginBottom: '6px',
              borderRadius: '14px', border: 'none',
              background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)',
              color: '#fff', fontSize: '15px', fontWeight: '800', letterSpacing: '-0.2px',
              cursor: 'pointer', boxShadow: '0 6px 18px rgba(79, 70, 229, 0.35)',
              transition: 'transform 0.15s ease, box-shadow 0.15s ease'
            }}
          >
            Pay {formatAmount(intent.amount)}
          </button>
          <p style={{ fontSize: '11px', color: '#94a3b8', margin: '0 0 14px 0', textAlign: 'center' }}>
            Opens your installed UPI app (GPay, PhonePe, Paytm…)
          </p>
        </>
      )}

      {error && (
        <p style={{ fontSize: '13px', color: '#dc2626', margin: '0 0 12px 0', textAlign: 'center' }}>
          {error}
        </p>
      )}

      <div style={{ display: 'flex', gap: '12px' }}>
        <button
          type="button"
          onClick={onBack}
          disabled={submitting}
          style={{
            flex: 1, padding: '14px', borderRadius: '12px', border: '2px solid #e2e8f0',
            backgroundColor: 'transparent', color: '#64748b', fontSize: '14px', fontWeight: '600',
            cursor: submitting ? 'not-allowed' : 'pointer'
          }}
        >
          Back
        </button>
        <button
          type="button"
          onClick={onPaid}
          disabled={submitting || expired}
          style={{
            flex: 2, padding: '14px', borderRadius: '12px', border: 'none',
            background: expired ? '#e2e8f0' : 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)',
            color: expired ? '#94a3b8' : '#fff', fontSize: '14px', fontWeight: '700',
            cursor: submitting || expired ? 'not-allowed' : 'pointer',
            opacity: submitting ? 0.7 : 1
          }}
        >
          {submitting ? 'Submitting…' : "I've Paid"}
        </button>
      </div>

      <p style={{ fontSize: '11px', color: '#94a3b8', margin: '12px 0 0 0', lineHeight: 1.5, textAlign: 'center' }}>
        Manual verification: wallet credits are added only after an admin checks the bank credit.
      </p>
    </div>
  );
};

export default UpiRechargePanel;
