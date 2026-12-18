import { useEffect } from 'react';

/**
 * composerGrow — shared auto-expanding behaviour for the Support chat composers.
 *
 * Task Support, Plan Support and Manager AI all need the same behaviour: the
 * composer grows with the typed text so nothing the Admin typed is hidden, up to
 * a sensible maximum, after which the text scrolls inside the box and the send
 * button stays bottom-aligned.
 *
 * The height is written from JavaScript rather than with a CSS-only trick because
 * a <textarea> has an intrinsic `rows` height: `height: auto` does not resolve to
 * the content height, so the element must be released to auto, measured and then
 * clamped. The measurement order here is what lets the box shrink back to its
 * minimum after the message is sent.
 *
 * The cap is not a single constant: it is clamped to the viewport, and after the box
 * is sized the real layout is measured so a composer can never push its own send
 * button below the visible area or behind the fixed bottom navigation on a short screen.
 * That measurement stops at the usable edge rather than shortening it, because a
 * composer bar already sits flush against it on a healthy layout.
 */

export const COMPOSER_MIN_HEIGHT = 44;
export const COMPOSER_MAX_HEIGHT = 140;
// A composer must never eat the conversation, especially while a mobile keyboard
// is open, so the cap is additionally clamped to this share of the viewport.
export const COMPOSER_VIEWPORT_RATIO = 0.3;
export const COMPOSER_VIEWPORT_FLOOR = 96;

/**
 * Pure height maths, kept separate from the DOM so it can be unit tested.
 * `scrollHeight` is the content box (padding included, borders excluded).
 */
export function computeGrowHeight(input = {}) {
  const minHeight = Number(input.minHeight) > 0 ? Number(input.minHeight) : COMPOSER_MIN_HEIGHT;
  const requestedMax = Number(input.maxHeight) > 0 ? Number(input.maxHeight) : COMPOSER_MAX_HEIGHT;
  const borders = Number(input.borders) > 0 ? Number(input.borders) : 0;
  const natural = Math.max(0, Number(input.scrollHeight) || 0) + borders;
  let cap = Math.max(minHeight, requestedMax);
  const viewportHeight = Number(input.viewportHeight) || 0;
  if (viewportHeight > 0) {
    const viewportCap = Math.max(COMPOSER_VIEWPORT_FLOOR, Math.floor(viewportHeight * COMPOSER_VIEWPORT_RATIO));
    cap = Math.max(minHeight, Math.min(cap, viewportCap));
  }
  return { height: Math.max(minHeight, Math.min(natural, cap)), capped: natural > cap };
}

/**
 * Lowest viewport edge the composer bar is allowed to reach.
 *
 * Normally that is the bottom of the visual viewport (a mobile keyboard shrinks it),
 * but on the surfaces that still render the fixed bottom navigation the nav's own top
 * edge wins, because a composer sliding behind it would hide the send button. The bar
 * is allowed to sit exactly on that edge - it always has - and only real overlap is
 * taken back. Returns 0 when there is nothing measurable, so callers can skip the clamp.
 */
export function computeLimitBottom(input = {}) {
  const viewportHeight = Number(input.viewportHeight) > 0 ? Number(input.viewportHeight) : 0;
  const navHeight = Number(input.navHeight) > 0 ? Number(input.navHeight) : 0;
  const navTop = Number(input.navTop);
  let bottom = viewportHeight;
  if (navHeight > 0 && Number.isFinite(navTop) && navTop > 0) {
    bottom = bottom > 0 ? Math.min(bottom, navTop) : navTop;
  }
  return bottom > 0 ? bottom : 0;
}

/**
 * Pull the composer back up when its own bar would cross the usable edge. The
 * layout is measured rather than modelled, so it behaves correctly whether the
 * surrounding flex column absorbs the growth or the composer pushes past it.
 */
export function shrinkToFit(input = {}) {
  const min = Number(input.minHeight) > 0 ? Number(input.minHeight) : COMPOSER_MIN_HEIGHT;
  const height = Number(input.height) > 0 ? Number(input.height) : min;
  const limit = Number(input.limitBottom);
  const barBottom = Number(input.barBottom);
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(barBottom)) {
    return { height, excess: 0, adjusted: false };
  }
  const excess = Math.ceil(barBottom - limit);
  if (excess <= 0) return { height, excess: 0, adjusted: false };
  return { height: Math.max(min, height - excess), excess, adjusted: true };
}

/** Viewport edge the composer bar may not cross, measured from the live DOM. */
function measureLimitBottom(el) {
  if (typeof window === 'undefined') return 0;
  const viewport = window.visualViewport;
  const viewportHeight = viewport && viewport.height ? viewport.height : window.innerHeight;
  const root = typeof el.closest === 'function' ? el.closest('.gva-chat-root') : null;
  const nav = root && typeof root.querySelector === 'function' ? root.querySelector(':scope > nav') : null;
  let navTop = 0;
  let navHeight = 0;
  // Only a navigation bar that is actually on screen counts: Full View hides it.
  if (nav && window.getComputedStyle && typeof nav.getBoundingClientRect === 'function') {
    const navStyles = window.getComputedStyle(nav);
    if (navStyles && navStyles.display !== 'none' && navStyles.visibility !== 'hidden') {
      const rect = nav.getBoundingClientRect();
      navTop = rect.top;
      navHeight = rect.height;
    }
  }
  return computeLimitBottom({ viewportHeight, navTop, navHeight });
}

/** The scrolling host row the textarea sits in, used to measure the real bottom edge. */
function composerHost(el) {
  if (typeof el.closest === 'function') {
    const host = el.closest('.gva-composer-bar, .ma-composer');
    if (host) return host;
  }
  return el.parentElement || el;
}

/** Reads one textarea and writes its new height (plus inner scrolling when capped). */
export function applyAutoGrow(el, options = {}) {
  if (!el || typeof el.scrollHeight !== 'number') return null;
  // Release the fixed height first, otherwise a tall box keeps reporting its own
  // client height as the content height and never shrinks back down.
  el.style.height = 'auto';
  const styles = typeof window !== 'undefined' && window.getComputedStyle ? window.getComputedStyle(el) : null;
  const borders = styles
    ? (parseFloat(styles.borderTopWidth) || 0) + (parseFloat(styles.borderBottomWidth) || 0)
    : 0;
  const minHeight = Number(options.minHeight) > 0 ? Number(options.minHeight) : COMPOSER_MIN_HEIGHT;
  const contentHeight = Math.max(0, Number(el.scrollHeight) || 0) + borders;
  const natural = computeGrowHeight({
    scrollHeight: el.scrollHeight,
    borders,
    minHeight: options.minHeight,
    maxHeight: options.maxHeight,
    viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 0,
  });
  let height = natural.height;
  let capped = natural.capped;
  // Grow, then fit: a composer on a short screen must still leave its send button
  // inside the usable viewport, so any overlap is taken back off the box itself.
  if (typeof el.getBoundingClientRect === 'function') {
    const limit = measureLimitBottom(el);
    const host = composerHost(el);
    for (let pass = 0; pass < 3 && limit > 0; pass++) {
      el.style.height = `${height}px`;
      const barBottom = typeof host.getBoundingClientRect === 'function'
        ? host.getBoundingClientRect().bottom
        : el.getBoundingClientRect().bottom;
      const fit = shrinkToFit({ height, barBottom, limitBottom: limit, minHeight });
      height = fit.height;
      if (!fit.adjusted || fit.height <= minHeight) break;
    }
    capped = contentHeight > height;
  }
  el.style.height = `${height}px`;
  el.style.overflowY = capped ? 'auto' : 'hidden';
  return { height, capped };
}

/**
 * Keeps a textarea sized to its content while the value changes and when the
 * viewport is resized (rotation, keyboard, window drag).
 */
export function useAutoGrowTextarea(ref, value, minHeight = COMPOSER_MIN_HEIGHT, maxHeight = COMPOSER_MAX_HEIGHT) {
  useEffect(() => {
    const grow = () => {
      if (ref && ref.current) applyAutoGrow(ref.current, { minHeight, maxHeight });
    };
    grow();
    window.addEventListener('resize', grow);
    return () => window.removeEventListener('resize', grow);
  }, [ref, value, minHeight, maxHeight]);
}
