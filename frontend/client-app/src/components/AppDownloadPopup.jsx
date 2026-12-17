import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import api from '../services/api';
import {
  ANON_POPUP_STORAGE_KEY,
  claimAnonymousPopupDisplay,
  hasSeenAnonymousPopup,
  normalizeDownloadAppLink,
} from '../utils/appDownloadPopup';

const PENDING_POLL_MS = 20000;
const EXCLUDED_PATHS = ['/login', '/register', '/unauthorized'];
const BLOCKER_SELECTOR = '[data-order-alert-blocker], [role="dialog"]:not([data-app-download-popup-dialog])';

function isExcludedPath(pathname) {
  return EXCLUDED_PATHS.includes(pathname) || pathname.startsWith('/legal/');
}

function hasBlockingDialog() {
  return Boolean(document.querySelector(BLOCKER_SELECTOR));
}

function isTabVisible() {
  return document.visibilityState === 'visible';
}

// Manual one-time Admin popup + anonymous first-visit popup.
//  - Anonymous visitors: browser-side one-time marker is written the moment the
//    card is about to display, so refresh/close/ignore/multiple tabs never repeat it.
//  - Signed-in clients: only an explicit Admin manual send is shown. The server
//    atomically claims PENDING -> SHOWN before display, so it is one-time per send.
export default function AppDownloadPopup({ authReady = false, isLoggedIn = false, userRole = null, userId = null }) {
  const location = useLocation();
  const excluded = isExcludedPath(location.pathname);
  const sessionKey = authReady && isLoggedIn && userRole === 'CLIENT' && userId ? String(userId) : null;
  const eligibleClient = Boolean(sessionKey);

  const [popup, setPopup] = useState(null); // { mode, sendId?, downloadUrl, sessionKey? }
  const [candidate, setCandidate] = useState(null); // unclaimed manual send
  const [otherDialog, setOtherDialog] = useState(false);
  const [visibleTab, setVisibleTab] = useState(() => typeof document !== 'undefined' && isTabVisible());

  const dialogRef = useRef(null);
  const mountedRef = useRef(true);
  const anonStartedRef = useRef(false);
  const claimInFlightRef = useRef(false);
  const claimRequestIdRef = useRef(0);
  const sessionEpochRef = useRef(0);
  const lastSessionRef = useRef(sessionKey);
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const eligibleClientRef = useRef(eligibleClient);
  eligibleClientRef.current = eligibleClient;
  const excludedRef = useRef(excluded);
  excludedRef.current = excluded;
  const isLoggedInRef = useRef(isLoggedIn);
  isLoggedInRef.current = isLoggedIn;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Never stack over another modal/alert/reminder.
  useEffect(() => {
    let frame = null;
    const check = () => {
      frame = null;
      setOtherDialog(hasBlockingDialog());
    };
    const observer = new MutationObserver(() => {
      if (frame === null) frame = requestAnimationFrame(check);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const onVisibility = () => setVisibleTab(isTabVisible());
    check();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // Another tab claiming the anonymous popup dismisses any momentary duplicate.
  // Any auth event invalidates in-flight work and clears every popup candidate,
  // so a popup can never carry over to a logged-out or different account.
  useEffect(() => {
    const onStorage = (event) => {
      if (event.key === ANON_POPUP_STORAGE_KEY && event.newValue) {
        setPopup((current) => (current?.mode === 'anonymous' ? null : current));
      }
    };
    const onAuthChanged = () => {
      sessionEpochRef.current += 1;
      claimRequestIdRef.current += 1;
      claimInFlightRef.current = false;
      setCandidate(null);
      setPopup(null);
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('gva-auth-changed', onAuthChanged);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('gva-auth-changed', onAuthChanged);
    };
  }, []);

  // Account switch / logout / login identity change: invalidate any in-flight
  // claim and clear every popup so nothing from the previous identity survives.
  useEffect(() => {
    if (lastSessionRef.current === sessionKey) return;
    lastSessionRef.current = sessionKey;
    sessionEpochRef.current += 1;
    claimRequestIdRef.current += 1;
    claimInFlightRef.current = false;
    anonStartedRef.current = false;
    setPopup(null);
    setCandidate(null);
  }, [sessionKey]);

  // Leaving for auth/legal routes hides AND discards a currently displayed
  // one-time popup. Returning later must not re-show an already consumed popup.
  useEffect(() => {
    if (!excluded) return;
    sessionEpochRef.current += 1;
    claimRequestIdRef.current += 1;
    claimInFlightRef.current = false;
    setPopup(null);
    setCandidate(null);
  }, [excluded]);

  useEffect(() => {
    if (isLoggedIn && popup?.mode === 'anonymous') setPopup(null);
    if (!eligibleClient && popup?.mode === 'manual') setPopup(null);
    if (popup?.mode === 'manual' && popup.sessionKey !== sessionKey) setPopup(null);
    if (!eligibleClient) setCandidate(null);
  }, [isLoggedIn, eligibleClient, sessionKey, popup?.mode, popup?.sessionKey]);

  // Anonymous first-visit check. The card only renders when a valid admin-configured
  // download URL exists; the one-time marker is written BEFORE the card is shown.
  useEffect(() => {
    if (!authReady || isLoggedIn || excluded || anonStartedRef.current) return;
    anonStartedRef.current = true;
    let active = true;

    (async () => {
      try {
        if (hasSeenAnonymousPopup()) return;
        if (!isTabVisible() || hasBlockingDialog()) {
          anonStartedRef.current = false;
          return;
        }
        const res = await api.get('/public/agency-info');
        const downloadUrl = normalizeDownloadAppLink(res.data?.downloadApp);
        if (!downloadUrl) return;
        if (!active || !isTabVisible() || hasBlockingDialog()) {
          anonStartedRef.current = false;
          return;
        }
        const claimed = await claimAnonymousPopupDisplay();
        if (!claimed || !active || !mountedRef.current || isLoggedInRef.current || excludedRef.current) return;
        setPopup({ mode: 'anonymous', downloadUrl });
      } catch {
        // A failed config check must never break the public site. No marker is
        // written, so a later visit can retry.
        anonStartedRef.current = false;
      }
    })();

    return () => {
      active = false;
      // If navigation/auth changes interrupted the check before the marker was
      // claimed, allow a later eligible visit to try again. A claimed marker
      // still blocks any repeat display.
      anonStartedRef.current = false;
    };
  }, [authReady, isLoggedIn, excluded]);

  // Signed-in client: lightweight pending check (plus visibility/focus/online and
  // a 20s poll) so an Admin manual send appears without refreshing the page.
  useEffect(() => {
    if (!eligibleClient || excluded) return;
    let cancelled = false;
    let inFlight = false;
    const epoch = sessionEpochRef.current;
    const expectedSession = sessionKey;

    const checkPending = async () => {
      if (inFlight || !isTabVisible()) return;
      inFlight = true;
      try {
        const res = await api.get('/client/app-download-popup/pending');
        if (
          cancelled
          || sessionEpochRef.current !== epoch
          || sessionKeyRef.current !== expectedSession
          || !eligibleClientRef.current
          || excludedRef.current
        ) return;
        const pending = res.data?.hasPending ? res.data.popup : null;
        const downloadUrl = pending ? normalizeDownloadAppLink({ enabled: true, url: pending.downloadUrl }) : null;
        if (pending?.id && downloadUrl) {
          setCandidate((current) => (current?.id === pending.id ? current : pending));
        }
      } catch {
        // Non-blocking: polling retries on the next event/interval.
      } finally {
        inFlight = false;
      }
    };

    checkPending();
    const interval = setInterval(checkPending, PENDING_POLL_MS);
    const onVisibility = () => { if (isTabVisible()) checkPending(); };
    window.addEventListener('focus', checkPending);
    window.addEventListener('online', checkPending);
    window.addEventListener('gva-auth-changed', checkPending);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      clearInterval(interval);
      window.removeEventListener('focus', checkPending);
      window.removeEventListener('online', checkPending);
      window.removeEventListener('gva-auth-changed', checkPending);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [eligibleClient, sessionKey, excluded]);

  // Atomic server claim. Only the winning tab receives a popup; every other tab
  // gets 409 and clears its candidate without displaying anything. A response
  // from a previous session/route is ignored after invalidation.
  useEffect(() => {
    if (!eligibleClient || !candidate || popup || excluded || !visibleTab || otherDialog) return;
    if (!isTabVisible() || hasBlockingDialog() || claimInFlightRef.current) return;
    const epoch = sessionEpochRef.current;
    const expectedSession = sessionKey;
    const requestId = claimRequestIdRef.current + 1;
    claimRequestIdRef.current = requestId;
    claimInFlightRef.current = true;

    (async () => {
      try {
        const res = await api.post(`/client/app-download-popup/${candidate.id}/claim`);
        const downloadUrl = normalizeDownloadAppLink({ enabled: true, url: res.data?.popup?.downloadUrl });
        if (
          res.data?.success
          && downloadUrl
          && mountedRef.current
          && claimRequestIdRef.current === requestId
          && sessionEpochRef.current === epoch
          && sessionKeyRef.current === expectedSession
          && eligibleClientRef.current
          && !excludedRef.current
        ) {
          setPopup({
            mode: 'manual',
            sendId: res.data.popup.id || candidate.id,
            downloadUrl,
            sessionKey: expectedSession,
          });
        }
      } catch {
        // 409 = already shown by this or another tab, or link unavailable.
      } finally {
        if (claimRequestIdRef.current === requestId) {
          claimInFlightRef.current = false;
          if (mountedRef.current && sessionEpochRef.current === epoch && sessionKeyRef.current === expectedSession) {
            setCandidate(null);
          }
        }
      }
    })();
  }, [eligibleClient, sessionKey, candidate, popup, excluded, visibleTab, otherDialog]);

  const recordOutcome = useCallback((currentPopup, outcome) => {
    if (currentPopup?.mode !== 'manual' || !currentPopup.sendId) return;
    api.post(`/client/app-download-popup/${currentPopup.sendId}/outcome`, { outcome }).catch(() => {});
  }, []);

  const closePopup = useCallback(() => {
    const current = popup;
    if (!current) return;
    recordOutcome(current, 'CLOSED');
    setPopup(null);
  }, [popup, recordOutcome]);

  const handleDownload = useCallback(() => {
    const current = popup;
    if (!current?.downloadUrl) return;
    recordOutcome(current, 'DOWNLOAD_CLICKED');
    setPopup(null);
  }, [popup, recordOutcome]);

  const closeRef = useRef(closePopup);
  closeRef.current = closePopup;

  const popupMatchesSession = popup && (
    popup.mode === 'anonymous'
      ? Boolean(authReady && !isLoggedIn)
      : Boolean(eligibleClient && popup.sessionKey === sessionKey)
  );
  const visiblePopup = popup && popupMatchesSession && visibleTab && !excluded ? popup : null;

  useEffect(() => {
    if (!visiblePopup) return;
    const previous = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const primary = dialogRef.current?.querySelector('[data-primary-action]');
    primary?.focus?.();

    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeRef.current();
      }
      if (event.key === 'Tab') {
        const controls = dialogRef.current?.querySelectorAll('button:not(:disabled), a[href], [tabindex="0"]');
        if (!controls?.length) {
          event.preventDefault();
          return;
        }
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKey);
      previous?.focus?.();
    };
  }, [visiblePopup]);

  if (!visiblePopup) return null;

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 10000, padding: '16px',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'rgba(15,23,42,0.62)', backdropFilter: 'blur(4px)',
    }}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="app-download-popup-title"
        data-app-download-popup-dialog
        style={{
          width: '100%', maxWidth: '430px', maxHeight: '92vh', overflowY: 'auto',
          background: '#fff', borderRadius: '24px',
          boxShadow: '0 28px 70px rgba(15,23,42,0.35)',
        }}
      >
        <div style={{
          position: 'relative', padding: '26px 24px 22px',
          background: 'linear-gradient(135deg, #4f46e5 0%, #7c3aed 55%, #db2777 100%)',
          color: '#fff', textAlign: 'center', overflow: 'hidden',
        }}>
          <button
            type="button"
            onClick={closePopup}
            aria-label="Close app download popup"
            style={{
              position: 'absolute', top: '10px', right: '10px', width: '44px', height: '44px',
              borderRadius: '999px', border: '1px solid rgba(255,255,255,0.35)',
              background: 'rgba(255,255,255,0.16)', color: '#fff', fontSize: '22px',
              lineHeight: 1, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          >×</button>

          <div style={{
            width: '76px', height: '76px', margin: '0 auto 14px', borderRadius: '22px',
            background: 'rgba(255,255,255,0.16)', border: '1px solid rgba(255,255,255,0.28)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="6" y="2.5" width="12" height="19" rx="2.6" stroke="#fff" strokeWidth="1.7" />
              <path d="M10 5.2h4" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" />
              <path d="M12 9v5m0 0-2.2-2.2M12 14l2.2-2.2" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
              <circle cx="12" cy="18.2" r="0.9" fill="#fff" />
            </svg>
          </div>

          <h2 id="app-download-popup-title" style={{ margin: '0 0 8px', fontSize: '22px', fontWeight: 800, letterSpacing: '-0.3px' }}>
            GoViralAds in your pocket
          </h2>
          <p style={{ margin: 0, fontSize: '13.5px', lineHeight: 1.55, color: 'rgba(255,255,255,0.92)' }}>
            Download the GoViralAds app and manage your plans, tasks and updates wherever you are.
          </p>
        </div>

        <div style={{ padding: '20px 24px 24px' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '9px', marginBottom: '18px' }}>
            {[
              'Get order, payment and task updates on the go',
              'Track your campaign progress anytime',
              'Open the app with one tap',
            ].map((line) => (
              <div key={line} style={{ display: 'flex', alignItems: 'center', gap: '10px', fontSize: '13px', color: '#334155' }}>
                <span style={{
                  width: '20px', height: '20px', borderRadius: '999px', flexShrink: 0,
                  background: '#eef2ff', color: '#4f46e5', display: 'inline-flex',
                  alignItems: 'center', justifyContent: 'center', fontSize: '12px', fontWeight: 800,
                }}>✓</span>
                <span>{line}</span>
              </div>
            ))}
          </div>

          <a
            data-primary-action
            href={visiblePopup.downloadUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={handleDownload}
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '9px',
              width: '100%', boxSizing: 'border-box', padding: '13px 18px', borderRadius: '14px',
              background: 'linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%)',
              color: '#fff', fontSize: '14px', fontWeight: 800, textDecoration: 'none',
              boxShadow: '0 10px 24px rgba(99,102,241,0.32)',
            }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z" />
            </svg>
            Download App
          </a>

          <button
            type="button"
            onClick={closePopup}
            style={{
              width: '100%', marginTop: '10px', padding: '10px 16px', borderRadius: '12px',
              border: '1px solid #e2e8f0', background: '#fff', color: '#64748b',
              fontSize: '13px', fontWeight: 700, cursor: 'pointer',
            }}
          >
            Not now
          </button>

          <p style={{ margin: '12px 0 0', textAlign: 'center', fontSize: '11px', color: '#94a3b8' }}>
            This one-time message will not appear automatically again.
          </p>
        </div>
      </div>
    </div>
  );
}
