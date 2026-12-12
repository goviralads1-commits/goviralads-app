import React from 'react';

export const DirectUpiPrice = ({ plan }) => (
  <p style={{ fontSize: 13, color: '#475569', margin: '8px 0' }}>
    {typeof plan.upiPrice === 'number' && plan.upiPrice > 0
      ? `Direct UPI: ₹${plan.upiPrice.toLocaleString('en-IN', { maximumFractionDigits: 2 })} final price`
      : 'Direct UPI price awaiting confirmation; credit purchase available.'}
  </p>
);

export default function PlanTerms({ plan, showScope = false }) {
  return (
    <section aria-label="Campaign scope and conditions" style={{ fontSize: 13, lineHeight: 1.6, color: '#475569', margin: '12px 0' }}>
      {plan.estimatedResults && <p><strong>Estimated results:</strong> {plan.estimatedResults}</p>}
      {plan.campaignDurationDays && <p>Campaign duration: {plan.campaignDurationDays} calendar days</p>}
      {showScope && plan.deliveryDuration && <p>Delivery: {plan.deliveryDuration} working days</p>}
      {showScope && plan.planIncluded?.length > 0 && <p><strong>Included:</strong> {plan.planIncluded.join('; ')}</p>}
      {showScope && plan.planExcluded?.length > 0 && <p><strong>Excluded:</strong> {plan.planExcluded.join('; ')}</p>}
      <p>{plan.allInclusive === true
        ? 'All-inclusive for the stated scope. Included campaign promotion requires no additional recharge.'
        : plan.allInclusive === false
          ? 'Not all-inclusive. Review the exclusions and service conditions before ordering.'
          : 'Package inclusions are awaiting confirmation. Contact us before ordering if the scope is unclear.'}</p>
      <p>Numerical campaign outcomes are estimates, not guarantees. Results depend on the audience, competition, creative quality and campaign performance. Followers, likes, engagement, leads and sales are not guaranteed.</p>
      {plan.serviceConditions && <p><strong>Service conditions:</strong> {plan.serviceConditions}</p>}
      {plan.shortfallPolicy && <p><strong>Shortfall policy:</strong> {plan.shortfallPolicy}</p>}
      <p>No normal cash refund after work starts. Eligible exchanges, replacements and exceptional refunds require Admin review; unused purchased credits are normally non-refundable. Shortfalls do not automatically qualify for full refunds.</p>
      <p><a href="/legal/terms-of-service" target="_blank" rel="noreferrer">Terms</a> · <a href="/legal/privacy-policy" target="_blank" rel="noreferrer">Privacy</a> · <a href="/legal/refund-policy" target="_blank" rel="noreferrer">Cancellation and refunds</a></p>
    </section>
  );
}
