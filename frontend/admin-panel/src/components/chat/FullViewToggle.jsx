import React from 'react';

/**
 * FullViewToggle — the expand / restore control shown in the Plan Support and
 * Task Support chat headers.
 *
 * Purely presentational: the parent owns the state through useChatFullView, so
 * toggling only adds or removes a class on the chat root. Nothing is remounted,
 * which is what keeps the conversation history, the unsent draft and the scroll
 * position intact when the Admin enters or leaves full view.
 */
const FullViewToggle = ({ fullView = false, onToggle }) => {
  if (typeof onToggle !== 'function') return null;
  return (
    <button
      type="button"
      className={`gva-full-btn${fullView ? ' gva-full-btn-active' : ''}`}
      onClick={onToggle}
      aria-pressed={fullView}
      aria-label={fullView ? 'Restore normal view' : 'Open full view'}
      title={fullView ? 'Restore normal view (Esc)' : 'Full view'}
    >
      {fullView ? (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </button>
  );
};

export default FullViewToggle;
