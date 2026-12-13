import React from 'react';

// UPI is an optional second payment option. When Admin has not configured a final
// UPI price there is nothing to advertise, so the line is omitted instead of
// repeating "awaiting confirmation" on every plan.
// Credits and rupees are independent: the UPI amount is its own configured rupee
// price and is never converted from, compared with or discounted against credits.
export const DirectUpiPrice = ({ plan }) => {
  if (typeof plan.upiPrice !== 'number' || !(plan.upiPrice >= 1)) return null;
  return (
    <p style={{ fontSize: 13, color: '#475569', margin: '8px 0' }}>
      <strong style={{ color: '#0f172a' }}>UPI Payment:</strong>{' '}
      {`₹${plan.upiPrice.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`}
    </p>
  );
};

// Renders only facts that Admin has actually configured. Absent fields are left
// out entirely — an unset field is not a promise and not a warning. The estimates
// and refund position lives where it belongs: the plan's own service conditions
// when Admin has set one, and the Terms and Refund Policy linked below.
export default function PlanTerms({ plan, showScope = false }) {
  const included = plan.planIncluded || [];
  const excluded = plan.planExcluded || [];
  return (
    <section aria-label="Campaign scope and conditions" style={{ fontSize: 13, lineHeight: 1.6, color: '#475569', margin: '12px 0' }}>
      <p>Campaigns are tailored to your selected goals, audience and service package.</p>
      {plan.estimatedResults && <p><strong>Estimated results:</strong> {plan.estimatedResults}</p>}
      {plan.campaignDurationDays && <p>Campaign duration: {plan.campaignDurationDays} calendar days</p>}
      {showScope && plan.deliveryDuration && <p>Delivery: {plan.deliveryDuration} working days</p>}
      {showScope && included.length > 0 && <p><strong>Included:</strong> {included.join('; ')}</p>}
      {showScope && excluded.length > 0 && <p><strong>Excluded:</strong> {excluded.join('; ')}</p>}
      {plan.allInclusive === true && <p>All-inclusive for the stated scope — included campaign promotion requires no additional recharge.</p>}
      {plan.serviceConditions && <p><strong>Service conditions:</strong> {plan.serviceConditions}</p>}
      {plan.shortfallPolicy && <p><strong>Shortfall policy:</strong> {plan.shortfallPolicy}</p>}
      <p style={{ color: '#94a3b8' }}>
        <a href="/legal/refund-policy">Cancellation and refund conditions</a>
        {' · '}
        <a href="/legal/terms-of-service">Terms</a>
        {' · '}
        <a href="/legal/privacy-policy">Privacy</a>
      </p>
    </section>
  );
}
