// =============================================================================
// PLAN BOOKING CONTROL PANEL (Admin)
// =============================================================================
// Live operational controls for one published plan: daily Task capacity,
// manual close/reopen and the customer-facing closed-status text.
//
// Deliberately independent from the plan form's save button: booking control is
// live state, not public content, so saving it never creates a publication
// draft and never touches pricing, inclusions or descriptions.
//
// The numbers here (Tasks used today, the limit, remaining capacity) are Admin-only.
// The customer website receives nothing but { available, statusText }.
// =============================================================================

import React, { useCallback, useEffect, useState } from 'react';
import api from '../services/api';

const CLOSED_MODE = {
  NONE: 'NONE',
  SLOTS_BOOKED: 'SLOTS_BOOKED',
  ALL_SLOTS_BOOKED: 'ALL_SLOTS_BOOKED',
};

const cardStyle = {
  backgroundColor: '#fff',
  borderRadius: '24px',
  padding: '24px',
  boxShadow: '0 4px 20px rgba(0,0,0,0.08)',
  marginBottom: '20px',
};

const labelStyle = { fontSize: '13px', fontWeight: '700', color: '#1a1a2e', display: 'block', marginBottom: '6px' };
const helpStyle = { fontSize: '12px', color: '#64748b', margin: '4px 0 0', lineHeight: 1.5 };
const inputStyle = {
  width: '100%', padding: '10px 12px', borderRadius: '10px', border: '1px solid #e2e8f0',
  fontSize: '14px', color: '#1a1a2e', backgroundColor: '#fff', boxSizing: 'border-box',
};
const primaryBtn = {
  padding: '10px 18px', borderRadius: '10px', border: 'none', cursor: 'pointer',
  fontSize: '13px', fontWeight: '700', color: '#fff', backgroundColor: '#4f46e5',
};

function formatReopen(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString();
}

const PlanBookingPanel = ({ planId }) => {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [enabled, setEnabled] = useState(false);
  const [limit, setLimit] = useState('');
  const [statusText, setStatusText] = useState('Slots Booked');
  const [closeMode, setCloseMode] = useState(CLOSED_MODE.SLOTS_BOOKED);
  const [reopenAt, setReopenAt] = useState('');

  const applyStatus = useCallback((booking) => {
    setStatus(booking);
    setEnabled(booking.bookingControlEnabled === true);
    setLimit(booking.dailyBookingLimit ? String(booking.dailyBookingLimit) : '');
    setStatusText(booking.bookingStatusText || 'Slots Booked');
    if (booking.bookingClosedMode === CLOSED_MODE.ALL_SLOTS_BOOKED) {
      setCloseMode(CLOSED_MODE.ALL_SLOTS_BOOKED);
    }
    if (booking.bookingReopenAt) {
      const d = new Date(booking.bookingReopenAt);
      if (!Number.isNaN(d.getTime())) {
        const pad = (n) => String(n).padStart(2, '0');
        setReopenAt(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`);
      }
    } else {
      setReopenAt('');
    }
  }, []);

  const load = useCallback(async () => {
    if (!planId) return;
    setLoading(true);
    try {
      const res = await api.get(`/admin/plan-booking/${planId}`);
      applyStatus(res.data.booking);
      setError(null);
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to load booking status');
    } finally {
      setLoading(false);
    }
  }, [planId, applyStatus]);

  useEffect(() => { load(); }, [load]);

  const flash = (message, type = 'success') => {
    setNotice({ message, type });
    setTimeout(() => setNotice(null), 3500);
  };

  const run = async (fn, successMessage) => {
    setBusy(true);
    try {
      const res = await fn();
      if (res?.data?.booking) applyStatus(res.data.booking);
      setError(null);
      flash(successMessage);
    } catch (err) {
      setError(err.response?.data?.error || 'Action failed');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSettings = () => run(
    () => api.put(`/admin/plan-booking/${planId}/settings`, {
      bookingControlEnabled: enabled,
      dailyBookingLimit: limit === '' ? null : Number(limit),
      bookingStatusText: statusText,
    }),
    'Booking settings saved'
  );

  const handleClose = () => run(
    () => api.post(`/admin/plan-booking/${planId}/close`, {
      mode: closeMode,
      reopenAt: closeMode === CLOSED_MODE.SLOTS_BOOKED && reopenAt
        ? new Date(reopenAt).toISOString()
        : null,
    }),
    'Booking closed'
  );

  const handleReopen = () => run(
    () => api.post(`/admin/plan-booking/${planId}/reopen`),
    'Booking reopened — Book Now is live again'
  );

  if (loading) {
    return (
      <div style={cardStyle}>
        <div style={{ fontSize: '14px', color: '#64748b' }}>Loading booking control…</div>
      </div>
    );
  }

  if (!status) {
    return (
      <div style={cardStyle}>
        <div style={{ fontSize: '14px', color: '#dc2626' }}>{error || 'Booking control unavailable'}</div>
      </div>
    );
  }

  const manuallyClosed = status.bookingClosedMode !== CLOSED_MODE.NONE;
  const availabilityColor = status.available ? '#16a34a' : '#dc2626';

  return (
    <div style={cardStyle}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', marginBottom: '16px' }}>
        <div>
          <h3 style={{ fontSize: '16px', fontWeight: '800', color: '#1a1a2e', margin: 0 }}>
            Booking Control
          </h3>
          <p style={helpStyle}>Daily Task capacity and manual open/closed status. Customers only see the status text.</p>
        </div>
        <span style={{
          padding: '6px 12px', borderRadius: '999px', fontSize: '12px', fontWeight: '800',
          backgroundColor: status.available ? '#dcfce7' : '#fee2e2', color: availabilityColor, whiteSpace: 'nowrap'
        }}>
          {status.available ? 'BOOKING OPEN' : (status.closedBy === 'DAILY_CAPACITY' ? 'CAPACITY REACHED' : 'CLOSED')}
        </span>
      </div>

      {notice && (
        <div style={{
          marginBottom: '14px', padding: '10px 12px', borderRadius: '10px', fontSize: '13px', fontWeight: '600',
          backgroundColor: notice.type === 'error' ? '#fef2f2' : '#f0fdf4',
          color: notice.type === 'error' ? '#b91c1c' : '#15803d',
        }}>
          {notice.message}
        </div>
      )}
      {error && !notice && (
        <div style={{ marginBottom: '14px', padding: '10px 12px', borderRadius: '10px', fontSize: '13px', fontWeight: '600', backgroundColor: '#fef2f2', color: '#b91c1c' }}>
          {error}
        </div>
      )}

      {/* Today's count against the configured capacity */}
      <div style={{
        display: 'flex', flexWrap: 'wrap', gap: '10px', marginBottom: '18px',
        padding: '14px', borderRadius: '14px', backgroundColor: '#f8fafc', border: '1px solid #e2e8f0'
      }}>
        <div style={{ minWidth: '120px' }}>
          <div style={{ fontSize: '11px', fontWeight: '700', color: '#64748b', textTransform: 'uppercase' }}>Tasks used today</div>
          <div style={{ fontSize: '20px', fontWeight: '800', color: '#1a1a2e' }}>
            {status.todayUsed}{status.dailyBookingLimit ? ` / ${status.dailyBookingLimit}` : ''}
          </div>
        </div>
        <div style={{ minWidth: '120px' }}>
          <div style={{ fontSize: '11px', fontWeight: '700', color: '#64748b', textTransform: 'uppercase' }}>Remaining</div>
          <div style={{ fontSize: '20px', fontWeight: '800', color: '#1a1a2e' }}>
            {status.todayRemaining === null ? 'No cap' : status.todayRemaining}
          </div>
        </div>
        <div style={{ minWidth: '140px' }}>
          <div style={{ fontSize: '11px', fontWeight: '700', color: '#64748b', textTransform: 'uppercase' }}>Business day (IST)</div>
          <div style={{ fontSize: '14px', fontWeight: '700', color: '#1a1a2e', paddingTop: '4px' }}>{status.dayKey}</div>
        </div>
        {manuallyClosed && (
          <div style={{ minWidth: '180px' }}>
            <div style={{ fontSize: '11px', fontWeight: '700', color: '#64748b', textTransform: 'uppercase' }}>Manual closure</div>
            <div style={{ fontSize: '14px', fontWeight: '700', color: '#b45309', paddingTop: '4px' }}>
              {status.bookingClosedMode === CLOSED_MODE.ALL_SLOTS_BOOKED ? 'All Slots Booked' : 'Slots Booked'}
              {status.bookingClosedMode === CLOSED_MODE.SLOTS_BOOKED ? ` · reopens ${formatReopen(status.bookingReopenAt)}` : ' · manual reopen only'}
            </div>
          </div>
        )}
      </div>

      {/* Capacity settings */}
      <div style={{ marginBottom: '16px' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer', marginBottom: '12px' }}>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            style={{ width: '16px', height: '16px' }}
          />
          <span style={{ fontSize: '13px', fontWeight: '700', color: '#1a1a2e' }}>
            Enable daily booking control for this plan
          </span>
        </label>
        <p style={{ ...helpStyle, marginTop: 0, marginBottom: '12px' }}>
          When disabled, this plan keeps its existing behaviour: Book Now is always shown and no daily
          capacity or manual closure applies. Saving with control disabled reopens the plan.
        </p>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '14px' }}>
          <div>
            <label style={labelStyle}>Maximum Tasks per day</label>
            <input
              type="number"
              min="1"
              step="1"
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
              placeholder="e.g. 4"
              style={inputStyle}
            />
            <p style={helpStyle}>One slot = one Task. An approved order for 4 videos uses 4 slots of today&apos;s capacity.</p>
          </div>
          <div>
            <label style={labelStyle}>Customer-facing closed text</label>
            <input
              type="text"
              maxLength={60}
              value={statusText}
              onChange={(e) => setStatusText(e.target.value)}
              placeholder="Slots Booked"
              style={inputStyle}
            />
            <p style={helpStyle}>Shown instead of Book Now. Default: Slots Booked.</p>
          </div>
        </div>

        <button type="button" onClick={handleSaveSettings} disabled={busy} style={{ ...primaryBtn, marginTop: '14px', opacity: busy ? 0.6 : 1 }}>
          {busy ? 'Saving…' : 'Save booking settings'}
        </button>
      </div>

      {/* Manual close / reopen */}
      <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: '16px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '16px', alignItems: 'flex-end' }}>
          <div style={{ flex: '1 1 220px', minWidth: '200px' }}>
            <label style={labelStyle}>Close booking</label>
            <select value={closeMode} onChange={(e) => setCloseMode(e.target.value)} style={inputStyle}>
              <option value={CLOSED_MODE.SLOTS_BOOKED}>A. Slots Booked — may reopen automatically</option>
              <option value={CLOSED_MODE.ALL_SLOTS_BOOKED}>B. All Slots Booked — manual reopen only</option>
            </select>
          </div>
          {closeMode === CLOSED_MODE.SLOTS_BOOKED && (
            <div style={{ flex: '1 1 220px', minWidth: '200px' }}>
              <label style={labelStyle}>Automatic reopening (optional)</label>
              <input
                type="datetime-local"
                value={reopenAt}
                onChange={(e) => setReopenAt(e.target.value)}
                style={inputStyle}
              />
            </div>
          )}
        </div>
        <p style={helpStyle}>
          {closeMode === CLOSED_MODE.ALL_SLOTS_BOOKED
            ? 'Booking stays closed indefinitely. Only a manual reopen restores Book Now.'
            : reopenAt
              ? 'Booking reopens automatically at this time, and can also be reopened earlier.'
              : 'Without a reopening time, booking stays closed until you reopen it manually.'}
        </p>

        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '12px' }}>
          <button
            type="button"
            onClick={handleClose}
            disabled={busy}
            style={{
              padding: '10px 18px', borderRadius: '10px', border: '1px solid #fecaca',
              backgroundColor: '#fef2f2', color: '#b91c1c', fontSize: '13px', fontWeight: '700',
              cursor: busy ? 'not-allowed' : 'pointer', opacity: busy ? 0.6 : 1,
            }}
          >
            Close booking
          </button>
          <button
            type="button"
            onClick={handleReopen}
            disabled={busy}
            style={{
              padding: '10px 18px', borderRadius: '10px', border: '1px solid #bbf7d0',
              backgroundColor: '#f0fdf4', color: '#15803d', fontSize: '13px', fontWeight: '700',
              cursor: busy ? 'not-allowed' : 'pointer', opacity: busy ? 0.6 : 1,
            }}
          >
            Reopen booking now
          </button>
        </div>
      </div>
    </div>
  );
};

export default PlanBookingPanel;
