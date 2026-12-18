import React from 'react';

/**
 * SupportTabs — shared two-tab switcher for the Admin Support section.
 * Keeps Task Support (existing) and Plan Support (new) inside the SAME Support
 * screen without adding a new sidebar entry. Purely presentational.
 */
const TABS = [
  { key: 'task', label: 'Task Support' },
  { key: 'plan', label: 'Plan Support' },
  { key: 'ai', label: 'AI Manager' },
];

const SupportTabs = ({ value, onChange, unreadPlan = 0, aiPending = 0 }) => {
  return (
    <div style={{
      display: 'flex', gap: '8px', marginBottom: '18px',
      backgroundColor: '#eef2f7', padding: '5px', borderRadius: '12px',
    }}>
      {TABS.map((tab) => {
        const active = value === tab.key;
        const showBadge = tab.key === 'plan' && unreadPlan > 0;
        const showAiBadge = tab.key === 'ai' && aiPending > 0;
        return (
          <button
            key={tab.key}
            onClick={() => onChange(tab.key)}
            style={{
              flex: 1, padding: '9px 12px', border: 'none', borderRadius: '9px',
              cursor: 'pointer', fontSize: '13px', fontWeight: '600',
              backgroundColor: active ? '#fff' : 'transparent',
              color: active ? '#0f172a' : '#64748b',
              boxShadow: active ? '0 1px 3px rgba(0,0,0,0.08)' : 'none',
              transition: 'all 0.15s', display: 'flex', alignItems: 'center',
              justifyContent: 'center', gap: '6px',
            }}
          >
            {tab.label}
            {showBadge && (
              <span style={{
                minWidth: '18px', height: '18px', padding: '0 5px', borderRadius: '9px',
                backgroundColor: '#ef4444', color: '#fff', fontSize: '11px', fontWeight: '700',
                display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              }}>
                {unreadPlan > 99 ? '99+' : unreadPlan}
              </span>
            )}
            {showAiBadge && (
              <span style={{
                minWidth: '18px', height: '18px', padding: '0 5px', borderRadius: '9px',
                backgroundColor: '#f59e0b', color: '#fff', fontSize: '11px', fontWeight: '700',
                display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              }}>
                {aiPending > 99 ? '99+' : aiPending}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
};

export default SupportTabs;
