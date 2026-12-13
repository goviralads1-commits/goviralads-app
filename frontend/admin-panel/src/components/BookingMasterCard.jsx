// =============================================================================
// GLOBAL BOOKINGS ON/OFF CARD (Admin)
// =============================================================================
// One switch for the whole marketplace. It is independent of the per-plan Daily
// Task Limit, which keeps its own settings, counters and IST-midnight reset.
//
// Turning bookings OFF stops NEW bookings everywhere, even where daily capacity
// is available. Existing Tasks, Orders, wallets and history are untouched.
// The automatic reopening schedule is optional and never pre-filled.
// =============================================================================

import React, { useCallback, useEffect, useState } from 'react';
import api from '../services/api';

const CARD = {
  backgroundColor: '#fff',
  borderRadius: '20px',
  padding: '20px 22px',
  boxShadow: '0 4px 20px rgba(0,0,0,0.08)',
  marginBottom: '24px',
  border: '1px solid #e2e8f0',
};

const help = { fontSize: '12px', color: '#64748b', margin: '4px 0 0', lineHeight: 1.55 };

function formatMoment(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString();
}

function toLocalInput(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const BookingMasterCard = () => {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  // Two-step OFF: the optional schedule is only shown before confirming.
  const [confirmOff, setConfirmOff] = useState(false);
  const [reopenAt, setReopenAt] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get('/admin/booking-master');
      const master = res.data.master;
      setStatus(master);
      setReopenAt(toLocalInput(master.reopenAt));
      setError(null);
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to load the bookings switch');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const flash = (message) => {
    setNotice(message);
    setTimeout(() => setNotice(null), 4000);
  };

  const save = async (payload, successMessage) => {
    setBusy(true);
    try {
      const res = await api.put('/admin/booking-master', payload);
      const master = res.data.master;
      setStatus(master);
      setReopenAt(toLocalInput(master.reopenAt));
      setError(null);
      setConfirmOff(false);
      flash(successMessage);
    } catch (err) {
      setError(err.response?.data?.error || 'Action failed');
    } finally {
      setBusy(false);
    }
  };

  const handleTurnOff = () => save(
    { enabled: false, reopenAt: reopenAt ? new Date(reopenAt).toISOString() : null },
    'Bookings are OFF — new bookings are blocked on every plan'
  );

  const handleTurnOn = () => save(
    { enabled: true, reopenAt: null },
    'Bookings are ON — the existing Daily Task Limit is back in control'
  );

  if (loading) {
    return <div style={CARD}><div style={{ fontSize: '14px', color: '#64748b' }}>Loading bookings switch…</div></div>;
  }

  if (!status) {
    return <div style={CARD}><div style={{ fontSize: '14px', color: '#dc2626' }}>{error || 'Bookings switch unavailable'}</div></div>;
  }

  const isOn = status.enabled === true;
  const scheduledReopen = formatMoment(status.reopenAt);
  const closedAt = formatMoment(status.closedAt);

  return (
    <div style={CARD}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '16px', flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 320px', minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <h2 style={{ fontSize: '17px', fontWeight: '800', color: '#0f172a', margin: 0 }}>
              Booking Availability
            </h2>
            <span style={{
              padding: '5px 12px', borderRadius: '999px', fontSize: '12px', fontWeight: '800', letterSpacing: '0.02em',
              backgroundColor: isOn ? '#dcfce7' : '#fee2e2',
              color: isOn ? '#15803d' : '#b91c1c',
            }}>
              {isOn ? 'BOOKINGS ON' : 'BOOKINGS OFF'}
            </span>
          </div>
          <p style={{ ...help, marginTop: '8px', marginBottom: 0, fontSize: '13px' }}>
            Global master switch, independent of the Daily Task Limit.
            {isOn
              ? ' New bookings follow each plan\'s existing daily capacity exactly as before.'
              : ' No new bookings are accepted on any plan, even where daily capacity remains available.'}
          </p>
        </div>

        {isOn && !confirmOff && (
          <button
            type="button"
            onClick={() => setConfirmOff(true)}
            disabled={busy}
            style={{
              padding: '11px 18px', borderRadius: '12px', border: '1px solid #fecaca',
              backgroundColor: '#fef2f2', color: '#b91c1c', fontSize: '13px', fontWeight: '700',
              cursor: busy ? 'not-allowed' : 'pointer', opacity: busy ? 0.6 : 1, whiteSpace: 'nowrap',
            }}
          >
            Turn Bookings OFF
          </button>
        )}

        {!isOn && (
          <button
            type="button"
            onClick={handleTurnOn}
            disabled={busy}
            style={{
              padding: '11px 18px', borderRadius: '12px', border: '1px solid #bbf7d0',
              backgroundColor: '#f0fdf4', color: '#15803d', fontSize: '13px', fontWeight: '700',
              cursor: busy ? 'not-allowed' : 'pointer', opacity: busy ? 0.6 : 1, whiteSpace: 'nowrap',
            }}
          >
            {busy ? 'Saving…' : 'Turn Bookings ON now'}
          </button>
        )}
      </div>

      {notice && (
        <div style={{
          marginTop: '14px', padding: '10px 14px', borderRadius: '12px', fontSize: '13px', fontWeight: '600',
          backgroundColor: '#f0fdf4', color: '#15803d',
        }}>
          {notice}
        </div>
      )}
      {error && (
        <div style={{
          marginTop: '14px', padding: '10px 14px', borderRadius: '12px', fontSize: '13px', fontWeight: '600',
          backgroundColor: '#fef2f2', color: '#b91c1c',
        }}>
          {error}
        </div>
      )}

      {/* Current state detail */}
      <div style={{
        display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '16px',
        padding: '14px', borderRadius: '14px', backgroundColor: '#f8fafc', border: '1px solid #e2e8f0',
      }}>
        <div style={{ minWidth: '170px' }}>
          <div style={{ fontSize: '11px', fontWeight: '700', color: '#64748b', textTransform: 'uppercase' }}>Customer sees</div>
          <div style={{ fontSize: '14px', fontWeight: '700', color: isOn ? '#15803d' : '#b45309', paddingTop: '4px' }}>
            {isOn ? 'Book Now' : `“${status.statusText}”`}
          </div>
        </div>
        <div style={{ minWidth: '200px' }}>
          <div style={{ fontSize: '11px', fontWeight: '700', color: '#64748b', textTransform: 'uppercase' }}>Automatic reopening</div>
          <div style={{ fontSize: '14px', fontWeight: '700', color: '#0f172a', paddingTop: '4px' }}>
            {isOn ? '—' : (scheduledReopen ? scheduledReopen : 'Not scheduled · manual ON only')}
          </div>
        </div>
        {!isOn && closedAt && (
          <div style={{ minWidth: '170px' }}>
            <div style={{ fontSize: '11px', fontWeight: '700', color: '#64748b', textTransform: 'uppercase' }}>Turned off at</div>
            <div style={{ fontSize: '14px', fontWeight: '700', color: '#0f172a', paddingTop: '4px' }}>{closedAt}</div>
          </div>
        )}
      </div>

      {/* Optional schedule, only while turning OFF */}
      {isOn && confirmOff && (
        <div style={{ marginTop: '16px', paddingTop: '16px', borderTop: '1px solid #e2e8f0' }}>
          <label style={{ display: 'block', fontSize: '13px', fontWeight: '700', color: '#0f172a', marginBottom: '6px' }}>
            Automatic reopening (optional)
          </label>
          <input
            type="datetime-local"
            value={reopenAt}
            onChange={(e) => setReopenAt(e.target.value)}
            style={{
              width: '100%', maxWidth: '280px', padding: '10px 12px', borderRadius: '10px',
              border: '1px solid #e2e8f0', fontSize: '14px', color: '#0f172a', backgroundColor: '#fff',
              boxSizing: 'border-box',
            }}
          />
          <p style={help}>
            {reopenAt
              ? 'Bookings turn ON automatically at this time. You can also turn them ON earlier.'
              : 'Leave this empty and bookings stay OFF until you turn them ON manually.'}
          </p>
          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '12px' }}>
            <button
              type="button"
              onClick={handleTurnOff}
              disabled={busy}
              style={{
                padding: '11px 18px', borderRadius: '12px', border: 'none',
                backgroundColor: '#dc2626', color: '#fff', fontSize: '13px', fontWeight: '700',
                cursor: busy ? 'not-allowed' : 'pointer', opacity: busy ? 0.6 : 1,
              }}
            >
              {busy ? 'Saving…' : 'Confirm — stop new bookings'}
            </button>
            <button
              type="button"
              onClick={() => { setConfirmOff(false); setReopenAt(''); }}
              disabled={busy}
              style={{
                padding: '11px 18px', borderRadius: '12px', border: '1px solid #e2e8f0',
                backgroundColor: '#fff', color: '#475569', fontSize: '13px', fontWeight: '700',
                cursor: busy ? 'not-allowed' : 'pointer', opacity: busy ? 0.6 : 1,
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <p style={{ ...help, marginTop: '14px', marginBottom: 0 }}>
        The Daily Task Limit is not changed by this switch. Its settings, daily counts and IST-midnight
        reset keep running as they do today, and they resume normal control as soon as bookings are ON.
        Existing Tasks, Orders and history are never affected.
      </p>
    </div>
  );
};

export default BookingMasterCard;
