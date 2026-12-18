import React from 'react';
import './SupportTabs.css';

/**
 * SupportTabs — primary tab switcher for the Admin Support section.
 * Manager AI is the primary Support experience; Task Support and Plan Support
 * stay one click away. The legacy AI draft approval inbox is reached through
 * the discreet secondary entry in SupportShell, never as a competing tab.
 * Purely presentational.
 */
export const SUPPORT_TABS = [
  { key: 'manager', label: 'Manager AI' },
  { key: 'task', label: 'Task Support' },
  { key: 'plan', label: 'Plan Support' },
];

const SupportTabs = ({ value, onChange, unreadPlan = 0 }) => {
  return (
    <div className="st-tabs" role="tablist" aria-label="Support sections">
      {SUPPORT_TABS.map((tab) => {
        const active = value === tab.key;
        const showBadge = tab.key === 'plan' && unreadPlan > 0;
        return (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(tab.key)}
            className={`st-tab ${active ? 'st-tab-active' : ''}`}
          >
            {tab.label}
            {showBadge && (
              <span className="st-badge">{unreadPlan > 99 ? '99+' : unreadPlan}</span>
            )}
          </button>
        );
      })}
    </div>
  );
};

export default SupportTabs;
