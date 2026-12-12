import React, { useEffect, useState } from 'react';
import api from '../services/api';

const money = value => value == null ? 'Cost Unavailable' : `₹${value.toLocaleString('en-IN', { maximumFractionDigits: 4 })}`;
export default function OrderFinancePanel({ orderId }) {
  const [data, setData] = useState(null);
  const [form, setForm] = useState({ adSpend: '', serviceCosts: '', reason: '' });
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const load = async () => {
    const res = await api.get(`/admin/orders/${orderId}/finance`);
    setData(res.data);
    setForm({ adSpend: res.data.actualCosts?.adSpend ?? '', serviceCosts: res.data.actualCosts?.serviceCosts ?? '', reason: res.data.actualCosts?.reason || '' });
  };
  useEffect(() => { load().catch(err => setMessage(err.response?.data?.error || 'Financial details unavailable.')); }, [orderId]);
  const save = async event => {
    event.preventDefault();
    if (!window.confirm('Record these actual INR expenses? This updates internal reporting only, not client balances or payment status.')) return;
    setBusy(true);
    try {
      await api.patch(`/admin/orders/${orderId}/finance`, {
        adSpend: Number(form.adSpend), serviceCosts: Number(form.serviceCosts), reason: form.reason,
        recordedAt: data.actualCosts?.recordedAt || null,
      });
      await load();
      setMessage('Actual costs recorded. No balances, payments or revenue postings changed.');
    } catch (err) { setMessage(err.response?.data?.error || 'Could not save actual costs.'); }
    finally { setBusy(false); }
  };
  return <section style={{ padding: 16, border: '1px solid #cbd5e1', borderRadius: 12, marginBottom: 24 }}>
    <h3>Internal order finances — Main Admin only</h3>
    {message && <p role="status">{message}</p>}
    {data && <>
      <dl>
        <dt>Payment method</dt><dd>{data.paymentMethod}</dd>
        <dt>New money received for this order</dt><dd>{data.moneyReceived == null ? 'Unverified / unavailable' : money(data.moneyReceived)}</dd>
        <dt>Credits consumed</dt><dd>{data.creditsConsumed} · Wallet: {data.walletCreditsUsed ?? 'Unknown'} · Subscription: {data.subscriptionCreditsUsed ?? 'Unknown'}</dd>
        <dt>Original consumption acquisition value (not revenue)</dt><dd>{money(data.allocatedPurchaseValue)}</dd>
        <dt>Effective order credit cost</dt><dd>{data.creditCostStatus} · {money(data.effectiveCreditCost)} per credit</dd>
        <dt>Credit reversals / net consumption</dt><dd>{data.creditsReversed ?? 'UNKNOWN'} / {data.netCreditsConsumed ?? 'UNKNOWN'}</dd>
        <dt>Bonus-credit allocation</dt><dd>{data.bonusAllocation}</dd>
        <dt>Actual total costs</dt><dd>{money(data.totalCosts)}</dd>
        <dt>Verified UPI cash contribution (before tax allocation)</dt><dd>{money(data.cashContribution)}{data.cashContributionMargin != null ? ` (${data.cashContributionMargin.toFixed(2)}%)` : ''}</dd>
        <dt>Recognized revenue / gross profit / margin</dt><dd>Unavailable — CA confirmation required; acquisition evidence is not revenue recognition</dd>
      </dl>
      <ul>{data.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>
      <form onSubmit={save} style={{ display: 'grid', gap: 10 }}>
        <label>Actual campaign advertising expenditure (INR) <input required type="number" min="0" step="0.01" value={form.adSpend} onChange={e => setForm({ ...form, adSpend: e.target.value })} /></label>
        <label>Other actual service costs (INR) <input required type="number" min="0" step="0.01" value={form.serviceCosts} onChange={e => setForm({ ...form, serviceCosts: e.target.value })} /></label>
        <label>Reason and evidence/reference <textarea required maxLength={2000} value={form.reason} onChange={e => setForm({ ...form, reason: e.target.value })} /></label>
        <button disabled={busy} type="submit">Record actual costs only</button>
      </form>
      <details style={{ marginTop: 16 }}><summary>Prospective allocation and reversal evidence</summary>
        <p>Unsupported or historical movements remain UNKNOWN. FIFO applies only to proven lots; unknown residual credits are consumed first within each pool. Subscription expiry follows the current pool expiry.</p>
        {!data.allocationEvidence?.length && <p>No traceable allocation recorded for this order.</p>}
        {data.allocationEvidence?.map(a => <div key={a._id}>
          <p>{a.kind} · ledger {a.ledgerId} · Wallet {a.walletCredits}, Subscription {a.subscriptionCredits} · UNKNOWN {a.unknownWalletCredits} wallet / {a.unknownSubscriptionCredits} subscription{a.originalAllocationId ? ` · reverses ${a.originalAllocationId}` : ''}</p>
          <ul>{a.lots.map(p => <li key={p.lotId}>{p.pool} lot {p.lotId}: {p.credits} credits; acquisition value {money(p.acquisitionValue)}</li>)}</ul>
        </div>)}
        {data.acquisitionLots?.map(lot => <p key={lot._id}>Lot {lot._id} · {lot.pool} · {lot.sourceModel} {lot.sourceId} · issue ledger {lot.ledgerId}: paid {money(lot.paidAmount)}; base {lot.baseCredits}, bonus {lot.bonusCredits}, total {lot.totalCredits}. Initial expiry: {lot.initialExpiresAt ? new Date(lot.initialExpiresAt).toLocaleString() : 'None'}.</p>)}
      </details>
      <details style={{ marginTop: 16 }}><summary>Purchase-level acquisition evidence (not order allocation)</summary>
        <p>Latest approved credit-plan purchases only (pool from purchase snapshot). Custom recharge acquisition cost is unavailable without issued-credit evidence. No wallet snapshots are used.</p>
        {data.acquisitionHistory?.map(p => <p key={p.id}>{p.reference || p.id} ({p.pool}): paid {money(p.paid)} / {p.credits ?? 'Unknown'} total credits (base {p.baseCredits ?? 'Unknown'}, plan bonus {p.planBonusCredits ?? 'Unknown'}, additional bonus {p.additionalBonusCredits ?? 'Unknown'}); effective cost {money(p.effectiveUnitCost)} per credit. {p.warning}</p>)}
      </details>
    </>}
  </section>;
}
