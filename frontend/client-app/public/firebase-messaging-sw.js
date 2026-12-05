// Firebase Cloud Messaging Service Worker
// Handles background push notifications when app is closed or in background

// Import Firebase scripts (must use importScripts in service worker)
importScripts('https://www.gstatic.com/firebasejs/10.8.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.8.0/firebase-messaging-compat.js');

// Firebase config will be set by the main app when registering the service worker
let firebaseInitialized = false;

// Listen for config message from main app
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'FIREBASE_CONFIG' && !firebaseInitialized) {
    try {
      firebase.initializeApp(event.data.config);
      firebaseInitialized = true;
      console.log('[SW] Firebase initialized with config from main app');
    } catch (error) {
      console.warn('[SW] Firebase init error:', error.message);
    }
  }
});

// Handle push messages - ALWAYS show our custom notification
self.addEventListener('push', (event) => {
  console.log('[SW] Push event received');
  
  // Parse the payload
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
    console.log('[SW] Push payload:', JSON.stringify(payload));
  } catch (e) {
    console.warn('[SW] Failed to parse push data:', e);
    return;
  }
  
  // Get notification text from data field (backend sends data-only messages)
  const title = payload.notification?.title || payload.data?.title || 'New Message - Go Viral Ads';
  const body = payload.notification?.body || payload.data?.body || 'You have a new message';
  const taskId = payload.data?.taskId || (payload.data?.entityType === 'TASK' ? payload.data.entityId : '') || '';
  const orderId = payload.data?.orderId || (payload.data?.entityType === 'ORDER' ? payload.data.entityId : '') || '';
  const noticeId = payload.data?.entityType === 'NOTICE' ? payload.data.entityId : '';
  const ticketId = payload.data?.entityType === 'TICKET' ? payload.data.entityId : '';

  // Deep link URL: taskId → task page, orderId → orders page, fallback → support
  const deepLinkUrl = noticeId ? `/dashboard?noticeId=${encodeURIComponent(noticeId)}`
    : taskId ? `/tasks/${encodeURIComponent(taskId)}?scrollToChat=true`
    : orderId ? `/orders?orderId=${encodeURIComponent(orderId)}`
    : ticketId ? `/tickets/${encodeURIComponent(ticketId)}`
    : payload.data?.url || '/support';

  console.log('[SW] Showing notification:', { title, body, deepLinkUrl, taskId, orderId });
  
  // Use logo from payload (injected by backend) with a reliable fallback
  const FALLBACK_ICON = 'https://raw.githubusercontent.com/goviralads1-commits/goviralads-assets/main/logo.png';
  const iconUrl = (payload.data?.icon && payload.data.icon.startsWith('https://'))
    ? payload.data.icon
    : FALLBACK_ICON;

  const notificationOptions = {
    body: body,
    icon: iconUrl,
    badge: iconUrl,
    tag: taskId ? ('gva-message-' + taskId) : (orderId ? ('gva-order-' + orderId) : ('gva-' + Date.now())),
    renotify: true,
    requireInteraction: true,
    vibrate: [200, 100, 200],
    data: {
      taskId: taskId,
      orderId: orderId,
      url: deepLinkUrl
    }
  };

  event.waitUntil(
    self.registration.showNotification(title, notificationOptions)
  );
});

// Handle notification click - open the chat directly
self.addEventListener('notificationclick', (event) => {
  console.log('[SW] ========== NOTIFICATION CLICK ==========');
  event.notification.close();

  const data = event.notification.data || {};
  const taskId = data.taskId;
  const orderId = data.orderId;

  // Deep link: taskId → task page, orderId → orders page, fallback → support
  const relativePath = taskId
    ? `/tasks/${taskId}?scrollToChat=true`
    : (orderId ? (data.url || `/orders?orderId=${orderId}`) : (data.url || '/support'));
  
  // Build full URL with origin for reliable navigation
  const fullUrl = new URL(relativePath, self.location.origin).href;
  console.log('[SW] TaskId:', taskId, 'OrderId:', orderId);
  console.log('[SW] Relative path:', relativePath);
  console.log('[SW] Full URL to open:', fullUrl);

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      console.log('[SW] Found', clientList.length, 'client(s)');
      
      // Check if there's already an open window
      for (const client of clientList) {
        console.log('[SW] Client URL:', client.url);
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          console.log('[SW] Found existing window, posting message and focusing');
          client.postMessage({
            type: 'NOTIFICATION_CLICK',
            url: relativePath,
            taskId: taskId,
            orderId: orderId
          });
          return client.focus();
        }
      }
      
      // No existing window, open new one with FULL URL
      // ProtectedRoute + LoginForm handle the intendedUrl redirect if not logged in
      console.log('[SW] No existing window, opening new tab with full URL');
      if (clients.openWindow) {
        return clients.openWindow(fullUrl);
      }
    })
  );
  console.log('[SW] =====================================');
});
