import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * useChatFullView — "Full View" for the Support chat surfaces.
 *
 * The chat root is never re-mounted: only a class is toggled on the same element,
 * so the message history, the unsent draft, the scroll position, the close /
 * minimise buttons and normal navigation keep behaving exactly as before.
 *
 * While full view is active the root is pinned to the *visual* viewport height so
 * a mobile keyboard pushes the composer up instead of hiding it behind the
 * keyboard, and Escape restores the normal view.
 */
export default function useChatFullView(rootRef) {
  const [fullView, setFullView] = useState(false);
  const typingRef = useRef(false);
  const toggleFullView = useCallback(() => setFullView((value) => !value), []);

  useEffect(() => {
    if (!fullView) return undefined;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setFullView(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fullView]);

  // Full View is a whole-viewport workspace: the page behind must not scroll,
  // and its scrollbar must not narrow the overlay by a gutter. The global
  // stylesheet forces overflow on html/body with !important, so the lock has to
  // be inline !important too, and the previous inline values are handed back on
  // exit.
  useEffect(() => {
    if (!fullView) return undefined;
    const nodes = [document.documentElement, document.body];
    const previous = nodes.map((node) => ({
      node,
      value: node.style.getPropertyValue('overflow'),
      priority: node.style.getPropertyPriority('overflow'),
    }));
    nodes.forEach((node) => node.style.setProperty('overflow', 'hidden', 'important'));
    return () => {
      previous.forEach(({ node, value, priority }) => {
        if (value) node.style.setProperty('overflow', value, priority);
        else node.style.removeProperty('overflow');
      });
    };
  }, [fullView]);

  // The root is kept as tall as the *visual* viewport whenever that matters: while
  // full view is on, and while a text field inside the chat is focused. A mobile
  // keyboard does not shrink 100dvh on iOS, so without the pin the composer would
  // sit behind the keyboard; with it the chat shrinks to the visible area and the
  // composer and send button stay above the keyboard. The state is recomputed from
  // document.activeElement instead of counters, so unmounting a field can never
  // leave the root pinned.
  useEffect(() => {
    const viewport = window.visualViewport;
    const isTextField = (node) => !!node
      && (node.tagName === 'TEXTAREA' || node.tagName === 'INPUT')
      && !/^(file|checkbox|radio|hidden|submit|button|range)$/i.test(node.type || '');
    const sync = () => {
      const el = rootRef && rootRef.current;
      if (!el) return;
      const active = document.activeElement;
      typingRef.current = !!(active && isTextField(active) && el.contains(active));
      const height = viewport && viewport.height ? Math.round(viewport.height) : window.innerHeight;
      if ((fullView || typingRef.current) && height > 0) el.style.height = `${height}px`;
      // Leaving full view (or blurring the composer) hands the height back to CSS.
      else el.style.height = '';
    };
    document.addEventListener('focusin', sync);
    document.addEventListener('focusout', sync);
    if (viewport) viewport.addEventListener('resize', sync);
    window.addEventListener('resize', sync);
    sync();
    return () => {
      document.removeEventListener('focusin', sync);
      document.removeEventListener('focusout', sync);
      if (viewport) viewport.removeEventListener('resize', sync);
      window.removeEventListener('resize', sync);
      typingRef.current = false;
      const el = rootRef && rootRef.current;
      if (el) el.style.height = '';
    };
  }, [fullView, rootRef]);

  return {
    fullView,
    setFullView,
    toggleFullView,
    // Appended to the chat root's own class list; empty unless full view is on.
    className: fullView ? ' gva-full-view' : '',
  };
}
