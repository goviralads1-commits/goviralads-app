// Browser-side helpers for the anonymous first-visit "Download App" popup.
// The marker contains only a timestamp — no account, token or private data.

export const ANON_POPUP_STORAGE_KEY = 'gva_app_download_popup_anon_seen_v1';
export const ANON_POPUP_LOCK_NAME = 'gva-app-download-popup-anon';

// Same validation contract as the existing login-page Download App link:
// only an enabled, absolute http/https URL may ever be used.
export function normalizeDownloadAppLink(downloadApp) {
  if (!downloadApp || !downloadApp.enabled) return null;
  const url = String(downloadApp.url || '').trim();
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return url;
}

function resolveStorage(storage) {
  if (storage) return storage;
  try {
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) return globalThis.localStorage;
  } catch {
    return null;
  }
  return null;
}

// Fail closed: if browser storage cannot be read, do not risk showing the
// one-time visitor popup on every page load.
export function hasSeenAnonymousPopup(storage) {
  const target = resolveStorage(storage);
  if (!target) return true;
  try {
    return Boolean(target.getItem(ANON_POPUP_STORAGE_KEY));
  } catch {
    return true;
  }
}

export function markAnonymousPopupSeen(storage, now = () => new Date().toISOString()) {
  const target = resolveStorage(storage);
  if (!target) return false;
  try {
    target.setItem(ANON_POPUP_STORAGE_KEY, now());
    return true;
  } catch {
    return false;
  }
}

// Claims the one-time anonymous display. When Web Locks are available only one
// tab can win; the localStorage marker is still the durable one-time guard and
// the storage event hides any momentary duplicate in another tab.
export async function claimAnonymousPopupDisplay(options = {}) {
  const storage = resolveStorage(options.storage);
  const locks = options.locks !== undefined
    ? options.locks
    : (typeof navigator !== 'undefined' ? navigator.locks : null);

  if (hasSeenAnonymousPopup(storage)) return false;

  const claimNow = () => {
    if (hasSeenAnonymousPopup(storage)) return false;
    return markAnonymousPopupSeen(storage, options.now);
  };

  if (locks && typeof locks.request === 'function') {
    try {
      const result = await locks.request(
        options.lockName || ANON_POPUP_LOCK_NAME,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) return false;
          return claimNow();
        }
      );
      return result === true;
    } catch {
      return claimNow();
    }
  }

  return claimNow();
}
