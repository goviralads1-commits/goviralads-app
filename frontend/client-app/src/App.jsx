import React, { useState, useEffect, createContext, useContext, Suspense } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { isAuthenticated, getUserRole } from './services/authService';
import { CartProvider } from './context/CartContext';
import { OrderNotificationsProvider } from './context/OrderNotificationsContext';
import OrderNotificationPopup from './components/OrderNotificationPopup';
// Critical startup components stay eager (no lazy) so login/auth shell loads instantly
import ErrorBoundary from './components/ErrorBoundary';
import LoginForm from './components/LoginForm';
import Header from './components/Header';
import CookieConsent from './components/CookieConsent';
import AppDownloadPopup from './components/AppDownloadPopup';
import SiteFooter from './components/SiteFooter';
// Pages are code-split: each route chunk loads only when navigated to
const Dashboard = React.lazy(() => import('./pages/Dashboard'));
const Wallet = React.lazy(() => import('./pages/Wallet'));
const Tasks = React.lazy(() => import('./pages/Tasks'));
const Plans = React.lazy(() => import('./pages/Plans'));
const PlanDetail = React.lazy(() => import('./pages/PlanDetail'));
const Cart = React.lazy(() => import('./pages/Cart'));
const Orders = React.lazy(() => import('./pages/Orders'));
const Subscriptions = React.lazy(() => import('./pages/Subscriptions'));
const Profile = React.lazy(() => import('./pages/Profile'));
const TaskDetail = React.lazy(() => import('./pages/TaskDetail'));
const Tickets = React.lazy(() => import('./pages/Tickets'));
const TicketDetail = React.lazy(() => import('./pages/TicketDetail'));
const Support = React.lazy(() => import('./pages/Support'));
const Notifications = React.lazy(() => import('./pages/Notifications'));
const LegalPage = React.lazy(() => import('./pages/LegalPage'));
const Register = React.lazy(() => import('./pages/Register'));
const Earnings = React.lazy(() => import('./pages/Earnings'));
const EarningsLedgerPage = React.lazy(() => import('./pages/EarningsLedger'));
const NotFound = React.lazy(() => import('./pages/NotFound'));
import { initPushNotifications, setupForegroundHandler, enablePushNotifications, getNotificationStatus, fetchPendingEnableReminder, resolveEnableReminder } from './services/pushService';

// Lightweight Suspense fallback while a lazy route chunk loads (existing spinner style)
const RouteLoadingFallback = () => (
  <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f8fafc' }}>
    <div style={{ textAlign: 'center' }}>
      <div style={{
        width: '32px', height: '32px',
        border: '3px solid #e2e8f0', borderTopColor: '#6366f1',
        borderRadius: '50%', animation: 'spin 1s linear infinite',
        margin: '0 auto 12px'
      }} />
      <p style={{ color: '#64748b', fontSize: '13px', margin: 0 }}>Loading...</p>
    </div>
    <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
  </div>
);

// Shown when a signed-in session holds a role this app cannot serve (e.g. an
// ADMIN token opened in the Client App). Deliberately eager: it must render
// even if every lazy chunk fails, and it never leaks which role was rejected.
const Unauthorized = () => (
  <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f8fafc', fontFamily: "'Inter', -apple-system, BlinkMacSystemFont, sans-serif", padding: '20px' }}>
    <div style={{ maxWidth: '420px', width: '100%', background: '#fff', border: '1px solid #e2e8f0', borderRadius: '16px', padding: '28px', textAlign: 'center' }}>
      <div style={{ width: '52px', height: '52px', borderRadius: '14px', background: 'linear-gradient(135deg, #6366f1, #4f46e5)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 16px' }}>
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round"><circle cx="7" cy="17" r="2.2" fill="#fff" stroke="none" /><path d="M7 11.5a5.5 5.5 0 0 1 5.5 5.5" /><path d="M7 6.5a10.5 10.5 0 0 1 10.5 10.5" /></svg>
      </div>
      <h1 style={{ fontSize: '18px', fontWeight: 800, color: '#0f172a', margin: '0 0 8px 0' }}>This area is for client accounts</h1>
      <p style={{ fontSize: '13.5px', lineHeight: 1.6, color: '#64748b', margin: '0 0 20px 0' }}>
        You are signed in, but this session is not a Go Viral Ads client account.
        Sign in with your client credentials, or open the admin panel at admin.goviralads.com.
      </p>
      <div style={{ display: 'flex', gap: '10px', justifyContent: 'center' }}>
        <a href="/login" style={{ padding: '10px 18px', borderRadius: '10px', background: 'linear-gradient(135deg, #6366f1, #4f46e5)', color: '#fff', fontSize: '13px', fontWeight: 700, textDecoration: 'none' }}>Switch account</a>
        <a href="/plans" style={{ padding: '10px 18px', borderRadius: '10px', border: '1px solid #e2e8f0', color: '#64748b', fontSize: '13px', fontWeight: 600, textDecoration: 'none' }}>Browse plans</a>
      </div>
    </div>
  </div>
);

// Auth Context for managing auth state
const AuthContext = createContext({
  isReady: false,
  isLoggedIn: false,
  userRole: null,
  userId: null
});

export const useAuth = () => useContext(AuthContext);

// Auth Provider that waits for localStorage to be ready
const AuthProvider = ({ children }) => {
  const [authState, setAuthState] = useState({
    isReady: false,
    isLoggedIn: false,
    userRole: null,
    userId: null
  });

  useEffect(() => {
    const initAuth = () => {
      try {
        const token = localStorage.getItem('token');
        const loggedIn = !!token;
        const role = getUserRole();
        let userId = null;
        try {
          const storedUser = localStorage.getItem('user');
          const parsedUser = storedUser ? JSON.parse(storedUser) : null;
          userId = parsedUser?.id ? String(parsedUser.id) : null;
        } catch {
          userId = null;
        }

        setAuthState({
          isReady: true,
          isLoggedIn: loggedIn,
          userRole: role,
          userId: loggedIn ? userId : null
        });
      } catch (err) {
        console.error('[Auth] Init error (non-fatal):', err.message);
        // Safety: always mark ready even if localStorage fails
        setAuthState({ isReady: true, isLoggedIn: false, userRole: null, userId: null });
      }
    };

    // Check immediately
    initAuth();
    
    // Safety net: force isReady=true after 3s if not already set
    const safety = setTimeout(() => {
      setAuthState(prev => prev.isReady ? prev : { isReady: true, isLoggedIn: false, userRole: null, userId: null });
    }, 3000);
    
    // Also listen for storage changes (when another tab logs in/out)
    const handleStorageChange = (e) => {
      if (e.key === 'token' || e.key === 'user') {
        initAuth();
      }
    };
    
    window.addEventListener('storage', handleStorageChange);
    window.addEventListener('gva-auth-changed', initAuth);
    return () => {
      clearTimeout(safety);
      window.removeEventListener('storage', handleStorageChange);
      window.removeEventListener('gva-auth-changed', initAuth);
    };
  }, []);

  return (
    <AuthContext.Provider value={authState}>
      {children}
    </AuthContext.Provider>
  );
};

// Protected Route Component - waits for auth to be ready
const ProtectedRoute = ({ children, allowedRoles }) => {
  const { isReady, isLoggedIn, userRole } = useAuth();
  const location = useLocation();

  // Show loading while auth is initializing
  if (!isReady) {
    return (
      <div style={{ 
        minHeight: '100vh', 
        display: 'flex', 
        alignItems: 'center', 
        justifyContent: 'center',
        background: '#f8fafc'
      }}>
        <div style={{ textAlign: 'center' }}>
          <div style={{
            width: '40px',
            height: '40px',
            border: '3px solid #e2e8f0',
            borderTopColor: '#6366f1',
            borderRadius: '50%',
            animation: 'spin 1s linear infinite',
            margin: '0 auto 16px'
          }} />
          <p style={{ color: '#64748b', fontSize: '14px' }}>Loading...</p>
        </div>
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    );
  }

  // Direct localStorage check as backup (context may be stale after same-tab login)
  const tokenExists = !!localStorage.getItem('token');
  let storedRole = null;
  try {
    const storedUser = localStorage.getItem('user');
    storedRole = storedUser ? JSON.parse(storedUser)?.role : null;
  } catch (e) {
    storedRole = null;
  }
  const actuallyLoggedIn = isLoggedIn || tokenExists;

  if (!actuallyLoggedIn) {
    // Store intended URL for redirect after login
    const intendedUrl = location.pathname + location.search;
    sessionStorage.setItem('intendedUrl', intendedUrl);
    return <Navigate to="/login" replace />;
  }

  if (allowedRoles && !allowedRoles.includes(userRole || storedRole)) {
    return <Navigate to="/unauthorized" replace />;
  }

  return children;
};

// Notification Click Handler - ALWAYS store URL first, then navigate
const NotificationClickHandler = () => {
  const navigate = useNavigate();

  useEffect(() => {
    // Handler for service worker messages
    const handleServiceWorkerMessage = (event) => {
      if (event.data?.type === 'NOTIFICATION_CLICK') {
        // Explicit routing: taskId → task page, orderId → orders page, fallback → support
        let url;
        if (event.data?.taskId) {
          url = `/tasks/${event.data.taskId}?scrollToChat=true`;
        } else if (event.data?.orderId) {
          url = event.data.url || `/orders?orderId=${event.data.orderId}`;
        } else {
          url = event.data?.url || '/support';
        }
        
        console.log('[Push] ========== NOTIFICATION CLICK ==========');
        console.log('[Push] URL from notification:', url);
        
        // ALWAYS store the redirect URL first (never lose it)
        sessionStorage.setItem('intendedUrl', url);
        console.log('[Push] Stored intendedUrl in sessionStorage');
        
        // Check auth directly from localStorage (not context - context can be stale)
        const token = localStorage.getItem('token');
        console.log('[Push] Token in localStorage:', token ? 'YES' : 'NO');
        
        if (token) {
          console.log('[Push] Logged in - navigating directly to:', url);
          sessionStorage.removeItem('intendedUrl'); // Clear since we're navigating directly
          navigate(url);
        } else {
          console.log('[Push] Not logged in - redirecting to login');
          navigate('/login');
        }
        
        console.log('[Push] ========================================');
      }
    };

    // Listen for messages from service worker
    navigator.serviceWorker?.addEventListener('message', handleServiceWorkerMessage);
    
    // Also listen on window for cases where postMessage goes to window
    window.addEventListener('message', handleServiceWorkerMessage);
    
    return () => {
      navigator.serviceWorker?.removeEventListener('message', handleServiceWorkerMessage);
      window.removeEventListener('message', handleServiceWorkerMessage);
    };
  }, [navigate]);

  return null;
};

// Global Push Notification Manager — initializes FCM foreground handler at app level
// so notifications work regardless of which page is open (not just Dashboard).
// Dispatches a custom DOM event 'gva-fcm-message' that Header and Support listen to
// for instant notification refetch without polling delay.
const PushNotificationManager = () => {
  const { isLoggedIn } = useAuth();

  useEffect(() => {
    if (!isLoggedIn) return;

    // Initialize FCM token + service worker registration
    initPushNotifications();

    // Register foreground handler: dispatches custom event for every FCM message received while app is open
    // The handler in pushService.js also shows a browser notification when the tab is hidden.
    const unsubscribe = setupForegroundHandler((payload) => {
      console.log('[FCM] Foreground message received:', payload?.data?.type || 'unknown');
      window.dispatchEvent(new CustomEvent('gva-fcm-message', { detail: payload }));
    });

    return () => { if (typeof unsubscribe === 'function') unsubscribe(); };
  }, [isLoggedIn]);

  return null;
};

// Lightweight in-app notification permission prompt (permission UX pass).
// Shown ONLY when: logged in, browser permission is still 'default' (undecided),
// and the user has not dismissed it within the last 7 days. The native browser
// permission request is triggered ONLY by the explicit "Allow" click — never
// automatically on page load. Never shown to granted/healthy or denied users.
const NotificationPermissionPrompt = () => {
  const { isLoggedIn } = useAuth();
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isLoggedIn) return;

    const maybeShow = () => {
      try {
        if (typeof Notification === 'undefined' || Notification.permission !== 'default') return;
        // Never stack two prompts: the admin-initiated pending reminder takes precedence
        if (sessionStorage.getItem('gvaEnableReminderActive') === 'true') return;
        const dismissedAt = Number(localStorage.getItem('gvaNotifPromptDismissedAt') || 0);
        if (Date.now() - dismissedAt < 7 * 24 * 60 * 60 * 1000) return; // suppressed
        setVisible(true);
      } catch (e) {
        // Never let prompt logic break the app
      }
    };

    const handler = () => maybeShow();
    window.addEventListener('gva-push-permission-needed', handler);
    return () => window.removeEventListener('gva-push-permission-needed', handler);
  }, [isLoggedIn]);

  const handleEnable = async () => {
    setBusy(true);
    try {
      await enablePushNotifications();
    } catch (err) {
      // Denied or failed — hide prompt; Profile settings keep re-enable guidance
      console.warn('[Push] Enable from prompt failed:', err.message);
    } finally {
      setBusy(false);
      setVisible(false);
    }
  };

  const handleLater = () => {
    try { localStorage.setItem('gvaNotifPromptDismissedAt', String(Date.now())); } catch (e) {}
    setVisible(false);
  };

  if (!visible || !isLoggedIn) return null;

  return (
    <div data-order-alert-blocker style={{
      position: 'fixed', bottom: '20px', right: '20px', zIndex: 1200,
      maxWidth: '340px', backgroundColor: '#fff', borderRadius: '16px',
      boxShadow: '0 12px 32px rgba(15, 23, 42, 0.18)', border: '1px solid #e2e8f0',
      padding: '18px',
    }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px' }}>
        <div style={{
          width: '38px', height: '38px', borderRadius: '12px', flexShrink: 0,
          background: 'linear-gradient(135deg, #6366f1, #8b5cf6)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '18px'
        }}>🔔</div>
        <div style={{ flex: 1 }}>
          <p style={{ margin: '0 0 4px 0', fontSize: '14px', fontWeight: '700', color: '#0f172a' }}>Stay on top of your projects</p>
          <p style={{ margin: '0 0 12px 0', fontSize: '12.5px', lineHeight: '1.5', color: '#64748b' }}>
            Get instant updates for orders, tasks, payments and reminders — even when this tab is closed.
          </p>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              onClick={handleEnable}
              disabled={busy}
              style={{
                padding: '8px 16px', borderRadius: '10px', border: 'none',
                background: 'linear-gradient(135deg, #6366f1, #8b5cf6)',
                color: '#fff', fontSize: '12.5px', fontWeight: '700',
                cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.7 : 1,
              }}
            >
              {busy ? 'Enabling...' : 'Allow Notifications'}
            </button>
            <button
              onClick={handleLater}
              disabled={busy}
              style={{
                padding: '8px 14px', borderRadius: '10px', border: '1px solid #e2e8f0',
                backgroundColor: '#fff', color: '#64748b', fontSize: '12.5px', fontWeight: '600',
                cursor: 'pointer',
              }}
            >
              Later
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

// Pending "enable notifications" reminder from the admin (server-side pending
// state — never depends on push delivery). ONE lightweight check per session,
// post-auth only, fire-and-forget. Shown only when delivery is NOT healthy.
// "Turn On" reuses the existing trusted enable flow (browser permission is
// requested ONLY from this explicit tap). "Later" suppresses for the rest of
// this session; the reminder persists server-side until resolved.
let enableReminderCheckedThisSession = false;
const EnableNotificationsReminder = () => {
  const { isLoggedIn } = useAuth();
  const [reminder, setReminder] = useState(null);
  const [busy, setBusy] = useState(false);
  const [deniedHint, setDeniedHint] = useState(false);

  useEffect(() => {
    if (!isLoggedIn || enableReminderCheckedThisSession) return;
    enableReminderCheckedThisSession = true;
    let cancelled = false;
    (async () => {
      try {
        if (getNotificationStatus() === 'healthy') return; // already healthy — never nag
        const pending = await fetchPendingEnableReminder();
        if (!cancelled && pending) {
          try { sessionStorage.setItem('gvaEnableReminderActive', 'true'); } catch (e) {}
          setReminder(pending);
        }
      } catch (e) {
        // Reminder check must never break the app
      }
    })();
    return () => { cancelled = true; };
  }, [isLoggedIn]);

  const hideForSession = () => {
    try { sessionStorage.setItem('gvaEnableReminderDismissed', 'true'); } catch (e) {}
    try { sessionStorage.removeItem('gvaEnableReminderActive'); } catch (e) {}
    setReminder(null);
  };

  const handleTurnOn = async () => {
    setBusy(true);
    try {
      await enablePushNotifications(); // existing flow: permission (user gesture) + token + healthy report
      if (reminder?.reminderId) resolveEnableReminder(reminder.reminderId);
      try { sessionStorage.removeItem('gvaEnableReminderActive'); } catch (e) {}
      setReminder(null);
    } catch (err) {
      if (typeof Notification !== 'undefined' && Notification.permission === 'denied') {
        setDeniedHint(true); // guidance only — never re-request a denied permission
      } else {
        hideForSession(); // transient failure — don't nag again this session
      }
    } finally {
      setBusy(false);
    }
  };

  if (!reminder || !isLoggedIn) return null;
  try { if (sessionStorage.getItem('gvaEnableReminderDismissed') === 'true') return null; } catch (e) {}

  return (
    <div data-order-alert-blocker style={{
      position: 'fixed', bottom: '20px', right: '20px', zIndex: 1201,
      maxWidth: '340px', backgroundColor: '#fff', borderRadius: '16px',
      boxShadow: '0 12px 32px rgba(15, 23, 42, 0.18)', border: '1px solid #fde68a',
      padding: '18px',
    }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px' }}>
        <div style={{
          width: '38px', height: '38px', borderRadius: '12px', flexShrink: 0,
          background: 'linear-gradient(135deg, #f59e0b, #d97706)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '18px'
        }}>🔕</div>
        <div style={{ flex: 1 }}>
          <p style={{ margin: '0 0 4px 0', fontSize: '14px', fontWeight: '700', color: '#0f172a' }}>Notifications are off</p>
          <p style={{ margin: '0 0 12px 0', fontSize: '12.5px', lineHeight: '1.5', color: '#64748b' }}>
            Turn them on so you don't miss important updates.
          </p>
          {deniedHint && (
            <p style={{ margin: '0 0 12px 0', fontSize: '11.5px', lineHeight: '1.5', color: '#b91c1c', backgroundColor: '#fef2f2', border: '1px solid #fecaca', borderRadius: '10px', padding: '8px 10px' }}>
              Your browser is blocking notifications. Click the lock/tune icon in the address bar →
              Site settings → Notifications → Allow, then reload this page.
            </p>
          )}
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              onClick={handleTurnOn}
              disabled={busy}
              style={{
                padding: '8px 16px', borderRadius: '10px', border: 'none',
                background: 'linear-gradient(135deg, #f59e0b, #d97706)',
                color: '#fff', fontSize: '12.5px', fontWeight: '700',
                cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.7 : 1,
              }}
            >
              {busy ? 'Enabling...' : 'Turn On Notifications'}
            </button>
            <button
              onClick={hideForSession}
              disabled={busy}
              style={{
                padding: '8px 14px', borderRadius: '10px', border: '1px solid #e2e8f0',
                backgroundColor: '#fff', color: '#64748b', fontSize: '12.5px', fontWeight: '600',
                cursor: 'pointer',
              }}
            >
              Later
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

// Root entry — there is no separate marketing page. A signed-in client lands on
// their Office; everyone else lands on the public marketplace, which is the ad
// destination and exposes plans, prices and inclusions without a login.
const HomeEntry = () => {
  const { isReady, isLoggedIn, userRole } = useAuth();
  if (!isReady) return <RouteLoadingFallback />;
  return isLoggedIn && userRole === 'CLIENT' ? <Navigate to="/dashboard" replace /> : <Navigate to="/plans" replace />;
};
// Office stays publicly viewable. Dashboard already requests /public/office-config
// and returns empty private sections when no session exists, so a guest never
// triggers a client-scoped read.
const DashboardEntry = () => {
  const { isReady, isLoggedIn } = useAuth();
  if (!isReady) return <RouteLoadingFallback />;
  if (!isLoggedIn) return <Dashboard />;
  return <ProtectedRoute allowedRoles={['CLIENT']}><Dashboard /></ProtectedRoute>;
};
// One footer for public browsing pages. /login and /register render this same
// component inside their own full-height layout, and LegalPage relies on it too,
// so every surface shows exactly one identical footer.
const PUBLIC_FOOTER_PATHS = ['/', '/plans', '/support'];
const PublicLegalFooter = () => {
  const { pathname } = useLocation();
  const isPublic = PUBLIC_FOOTER_PATHS.includes(pathname)
    || pathname.startsWith('/plans/')
    || pathname.startsWith('/legal/');
  if (!isPublic) return null;
  // The fixed bottom navigation is 64px tall; the extra space keeps the last
  // footer line clear of it on every viewport.
  const clearsBottomNav = pathname === '/plans' || pathname.startsWith('/plans/') || pathname === '/support';
  return <SiteFooter style={clearsBottomNav ? { paddingBottom: 'calc(96px + env(safe-area-inset-bottom))' } : undefined} />;
};

// App shell — renders Router immediately so public routes (login) are never blocked
const AppShell = () => {
  const { isReady, isLoggedIn, userRole, userId } = useAuth();
  return (
    <CartProvider>
      <Router>
        <OrderNotificationsProvider>
        <NotificationClickHandler />
        <PushNotificationManager />
        <div className="App">
          <Suspense fallback={<RouteLoadingFallback />}>
          <Routes>
            {/* Public Routes */}
            <Route path="/login" element={<LoginForm />} />
            <Route path="/register" element={<Register />} />
            <Route path="/legal/:slug" element={<LegalPage />} />
            <Route path="/unauthorized" element={<Unauthorized />} />
            
            {/* Public Browsing Routes (no auth required) */}
            <Route path="/dashboard" element={<DashboardEntry />} />
            <Route path="/plans" element={<Plans />} />
            <Route path="/plans/:planId" element={<PlanDetail />} />
            {/* Private sections: tasks, credits and their transactions stay behind login. */}
            <Route path="/tasks" element={
              <ProtectedRoute allowedRoles={['CLIENT']}>
                <Tasks />
              </ProtectedRoute>
            } />
            <Route path="/wallet" element={
              <ProtectedRoute allowedRoles={['CLIENT']}>
                <Wallet />
              </ProtectedRoute>
            } />
            <Route path="/support" element={<Support />} />
            
            {/* Protected CLIENT Routes */}
          <Route path="/tasks/:taskId" element={
            <ProtectedRoute allowedRoles={['CLIENT']}>
              <TaskDetail />
            </ProtectedRoute>
          } />
          <Route path="/subscriptions" element={
            <ProtectedRoute allowedRoles={['CLIENT']}>
              <Subscriptions />
            </ProtectedRoute>
          } />
          <Route path="/profile" element={
            <ProtectedRoute allowedRoles={['CLIENT']}>
              <Profile />
            </ProtectedRoute>
          } />
          <Route path="/tickets" element={
            <ProtectedRoute allowedRoles={['CLIENT']}>
              <Tickets />
            </ProtectedRoute>
          } />
          <Route path="/tickets/:ticketId" element={
            <ProtectedRoute allowedRoles={['CLIENT']}>
              <TicketDetail />
            </ProtectedRoute>
          } />
          <Route path="/notifications" element={
            <ProtectedRoute allowedRoles={['CLIENT']}>
              <Notifications />
            </ProtectedRoute>
          } />
          <Route path="/cart" element={
            <ProtectedRoute allowedRoles={['CLIENT']}>
              <Cart />
            </ProtectedRoute>
          } />
          <Route path="/orders" element={
            <ProtectedRoute allowedRoles={['CLIENT']}>
              <Orders />
            </ProtectedRoute>
          } />
          <Route path="/earnings" element={
            <ProtectedRoute allowedRoles={['CLIENT']}>
              <Earnings />
            </ProtectedRoute>
          } />
          <Route path="/earnings-ledger" element={
            <ProtectedRoute allowedRoles={['CLIENT']}>
              <EarningsLedgerPage />
            </ProtectedRoute>
          } />
          
          <Route path="/" element={<HomeEntry />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
          </Suspense>
          <PublicLegalFooter />
          <OrderNotificationPopup />
          <AppDownloadPopup authReady={isReady} isLoggedIn={isLoggedIn} userRole={userRole} userId={userId} />
          <CookieConsent />
          <NotificationPermissionPrompt />
          <EnableNotificationsReminder />
        </div>
        </OrderNotificationsProvider>
      </Router>
    </CartProvider>
  );
};

// Main App Component
const App = () => {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <AppShell />
      </AuthProvider>
    </ErrorBoundary>
  );
};

export default App;