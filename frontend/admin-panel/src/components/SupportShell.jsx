import React, { useState, useEffect, useCallback } from 'react';
import Header from './Header';
import SupportTabs from './SupportTabs';
import api from '../services/api';
import { getPermissions, savePermissions } from '../services/authService';
import './SupportShell.css';

/**
 * SupportShell — shared chrome for every Support view.
 * Renders the single page Header, the compact primary Support tabs (Manager AI,
 * Task Support, Plan Support) and a discreet secondary entry for the existing
 * AI draft approval inbox. The secondary entry stays strictly gated by the
 * Main Admin-only `canAccessAiInbox` permission; the backend independently
 * enforces the same permission on every AI draft endpoint.
 */
const SupportShell = ({ tab, onTabChange, unreadPlan = 0, children }) => {
  const [permissions, setPermissions] = useState(() => getPermissions());
  const [aiPending, setAiPending] = useState(0);
  const canAccessAiInbox = permissions?.canAccessAiInbox === true;

  const refreshPermissions = useCallback(async () => {
    const cached = getPermissions();
    if (cached?.isMainAdmin === true && cached.canAccessAiInbox === undefined) {
      try {
        const res = await api.get('/admin/me/permissions');
        savePermissions(res.data);
        setPermissions(res.data);
      } catch (err) {
        // Permission refresh is non-fatal; the secondary entry stays hidden.
      }
      return;
    }
    if (cached) setPermissions(cached);
  }, []);

  const fetchAiCounts = useCallback(async () => {
    if (getPermissions()?.canAccessAiInbox !== true) {
      setAiPending(0);
      return;
    }
    try {
      const res = await api.get('/admin/ai-drafts/counts');
      setAiPending(Number(res.data?.counts?.pendingReview) || 0);
    } catch (err) {
      // Main Admin-only endpoint: silently ignore for other roles.
    }
  }, []);

  useEffect(() => {
    refreshPermissions();
    fetchAiCounts();
    const handleDraftUpdated = () => {
      fetchAiCounts();
    };
    window.addEventListener('gva-ai-draft-updated', handleDraftUpdated);
    return () => window.removeEventListener('gva-ai-draft-updated', handleDraftUpdated);
  }, [refreshPermissions, fetchAiCounts]);

  return (
    <div className="ss-page">
      <Header title="Support" />
      <div className="ss-wrap">
        <div className="ss-bar">
          <SupportTabs value={tab} onChange={onTabChange} unreadPlan={unreadPlan} />
          {canAccessAiInbox ? (
            <button
              type="button"
              className={`ss-drafts-link ${tab === 'ai' ? 'ss-drafts-link-active' : ''}`}
              onClick={() => onTabChange('ai')}
              title="AI draft approval inbox"
            >
              AI Drafts
              {aiPending > 0 && (
                <span className="ss-drafts-badge">{aiPending > 99 ? '99+' : aiPending}</span>
              )}
            </button>
          ) : null}
        </div>
        <div className="ss-content">{children}</div>
      </div>
    </div>
  );
};

export default SupportShell;
