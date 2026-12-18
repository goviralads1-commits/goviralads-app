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
  const { height, capped } = computeGrowHeight({
    scrollHeight: el.scrollHeight,
    borders,
    minHeight: options.minHeight,
    maxHeight: options.maxHeight,
    viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 0,
  });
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
