import React, { useEffect, useState } from 'react';
import DOMPurify from 'dompurify';
import api from '../services/api';

const planFields = {
  upiPrice: 'Final direct UPI price (INR, independent of credits; blank disables new UPI checkout)',
  estimatedResults: 'Estimated results (not guaranteed)',
  campaignDurationDays: 'Campaign duration (days)',
  serviceConditions: 'Service conditions and exclusions of guarantees',
  shortfallPolicy: 'Qualifying shortfalls: Admin-reviewed extension / eligible credit adjustment',
};
const inputStyle = { display: 'block', width: '100%', boxSizing: 'border-box', padding: 10, margin: '6px 0 14px', border: '1px solid #cbd5e1', borderRadius: 8 };
export default function PublicationPanel({ kind, id }) {
  const [data, setData] = useState(null);
  const [values, setValues] = useState({});
  const [reviewed, setReviewed] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const base = `/admin/publication/${kind}/${id}`;
  const load = async () => {
    setReviewed(false);
    try {
      const res = await api.get(base);
      setData(res.data);
      setValues(res.data.draft?.values || res.data.published);
      setDirty(false);
    } catch (err) { setMessage(err.response?.data?.error || 'Could not load publication review.'); }
  };
  useEffect(() => {
    setData(null);
    setMessage('');
    load();
    const refresh = () => load();
    window.addEventListener('content-draft-saved', refresh);
    return () => window.removeEventListener('content-draft-saved', refresh);
  }, [base]);
  const change = (key, value) => { setValues(prev => ({ ...prev, [key]: value })); setDirty(true); setReviewed(false); };
  const save = async () => {
    setBusy(true);
    try {
      const fields = kind === 'plan' ? [...Object.keys(planFields), 'allInclusive', 'isActivePlan'] : ['title', 'content', 'metaDescription', 'isPublished'];
      await api.patch(base, { ...Object.fromEntries(fields.map(key => [key, values[key] ?? null])), _contentVersion: data.version });
      await load();
      setMessage('Draft saved. Review it below; public content is unchanged.');
    } catch (err) { setMessage(err.response?.data?.error || 'Draft save failed.'); }
    finally { setBusy(false); }
  };
  const publish = async () => {
    if (!reviewed || dirty || !data?.draft) return;
    setBusy(true);
    try {
      await api.post(`${base}/publish`, { revision: data.draft.revision });
      await load();
      window.dispatchEvent(new CustomEvent('content-published', { detail: { kind, id } }));
      setMessage('Reviewed revision published. Reload the editor before making further changes.');
    } catch (err) { setReviewed(false); setMessage(err.response?.data?.error || 'Publication failed.'); }
    finally { setBusy(false); }
  };
  return <section style={{ maxWidth: 1000, margin: '20px auto', padding: 20, border: '1px solid #c7d2fe', borderRadius: 12, background: '#fff' }}>
    <h3>Draft, review and publish</h3>
    {kind === 'legal' && id === 'about' && <p>This published content supplies the public homepage introduction, services, process and genuine work samples. Review claims and permissions before publishing.</p>}
    <p>Only a Main Admin can publish. Saving public content does not update the website. Operational settings and internal commission settings use their existing save behavior.</p>
    {message && <p role="status">{message}</p>}
    {data && <>
      {kind === 'plan' && <>
        {Object.entries(planFields).map(([key, label]) => <label key={key}>{label}
          {['upiPrice', 'campaignDurationDays'].includes(key)
            ? <input type="number" min={key === 'upiPrice' ? '1' : '1'} step={key === 'upiPrice' ? '0.01' : '1'} style={inputStyle} value={values[key] ?? ''} onChange={e => change(key, e.target.value === '' ? null : Number(e.target.value))} />
            : <textarea style={inputStyle} value={values[key] || ''} onChange={e => change(key, e.target.value)} />}
        </label>)}
        <label>All-inclusive package
          <select style={inputStyle} value={values.allInclusive == null ? '' : String(values.allInclusive)} onChange={e => change('allInclusive', e.target.value === '' ? null : e.target.value === 'true')}>
            <option value="">Not confirmed</option><option value="true">Yes — no additional promotion/recharge payment</option><option value="false">No — disclose exclusions and obtain agreement before purchase</option>
          </select>
        </label>
        <label><input type="checkbox" checked={values.isActivePlan === true} onChange={e => change('isActivePlan', e.target.checked)} /> Active after publication</label>
      </>}
      {kind === 'legal' && <>
        <button type="button" onClick={() => { setValues({ ...values, ...data.suggested }); setDirty(true); setReviewed(false); }}>Load suggested policy for editing (does not publish)</button>
        {['title', 'content', 'metaDescription'].map(key => <label key={key} style={{ display: 'block' }}>{key === 'content' ? 'Policy / marketing content (HTML)' : key}
          <textarea rows={key === 'content' ? 14 : 2} style={inputStyle} value={values[key] || ''} onChange={e => change(key, e.target.value)} />
        </label>)}
        <label><input type="checkbox" checked={values.isPublished === true} onChange={e => change('isPublished', e.target.checked)} /> Public after publication</label>
        <h4>Content preview — not yet published</h4>
        <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(values.content || '') }} />
      </>}
      {['plan', 'legal'].includes(kind) && <p><button type="button" disabled={busy || !dirty} onClick={save}>Save draft</button></p>}
      <details><summary>Compare published content and saved draft</summary>
        <h4>Currently published values</h4><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(data.published, null, 2)}</pre>
        <h4>Saved draft</h4><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(data.draft?.values || null, null, 2)}</pre>
      </details>
      <p><label><input type="checkbox" disabled={dirty || !data.draft} checked={reviewed} onChange={e => setReviewed(e.target.checked)} /> I reviewed the saved draft, identity, prices, claims and conditions.</label></p>
      <button type="button" disabled={busy || dirty || !reviewed || !data.draft} onClick={publish}>Publish reviewed revision</button>{' '}
      <button type="button" disabled={busy} onClick={load}>Reload saved draft</button>
    </>}
  </section>;
}
