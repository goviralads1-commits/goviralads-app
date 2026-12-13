import React, { useEffect, useState } from 'react';
import DOMPurify from 'dompurify';
import api from '../services/api';
import { getPermissions } from '../services/authService';

// Human-readable names for every field a plan draft can contain. The plan form
// owns these inputs; this panel only reviews and publishes what was saved.
const planLabels = {
  title: 'Plan title',
  description: 'Description',
  creditCost: 'Base price (credits)',
  offerPrice: 'Offer price (credits)',
  originalPrice: 'Strike-through reference',
  upiPrice: 'Direct UPI price (INR)',
  estimatedResults: 'Estimated results',
  campaignDurationDays: 'Campaign duration (days)',
  allInclusive: 'All-inclusive package',
  serviceConditions: 'Service conditions',
  shortfallPolicy: 'Shortfall policy',
  deliveryDuration: 'Delivery time (working days)',
  planIncluded: 'Included items',
  planExcluded: 'Excluded items',
  planRevisions: 'Revisions',
  visibility: 'Visibility',
  publicNotes: 'Extra plan notes',
  quantity: 'Quantity',
  showQuantityToClient: 'Show quantity',
  showCreditsToClient: 'Show credit price',
  progressTarget: 'Target goal',
  milestones: 'Milestones',
  planMedia: 'Media gallery',
  countdownEndDate: 'Sale countdown end',
  isFeatured: 'Featured',
  isPopular: 'Popular',
  isNew: 'New arrival',
  allowedClients: 'Selected clients',
  targetClients: 'Target clients',
  requireLink: 'Require link',
  requireCustomInput: 'Require custom input',
  customInputLabel: 'Custom input label',
  customInputPlaceholder: 'Custom input placeholder',
  featureImage: 'Cover image',
  deliveryDurationUnit: 'Delivery unit',
};
const inputStyle = { display: 'block', width: '100%', boxSizing: 'border-box', padding: 10, margin: '6px 0 14px', border: '1px solid #cbd5e1', borderRadius: 8 };
const hintStyle = { fontSize: 13, color: '#475569', lineHeight: 1.55, margin: '0 0 12px' };

const summarize = (value) => {
  if (value == null || value === '') return 'empty';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.length ? `${value.length} item${value.length === 1 ? '' : 's'}` : 'empty';
  if (typeof value === 'object') return 'set';
  const text = String(value).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > 90 ? `${text.slice(0, 90)}…` : (text || 'empty');
};

export default function PublicationPanel({ kind, id }) {
  const [data, setData] = useState(null);
  const [values, setValues] = useState({});
  const [reviewed, setReviewed] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  // The publish permission notice must not be shown to a Main Admin, who can
  // publish. Permissions live in localStorage and are refreshed by the header,
  // so re-read them after mount instead of snapshotting them once.
  const [isMainAdmin, setIsMainAdmin] = useState(() => getPermissions()?.isMainAdmin === true);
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
    const syncRole = () => setIsMainAdmin(getPermissions()?.isMainAdmin === true);
    syncRole();
    window.addEventListener('focus', syncRole);
    return () => window.removeEventListener('focus', syncRole);
  }, []);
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
      await api.patch(base, { ...Object.fromEntries(['title', 'content', 'metaDescription', 'isPublished'].map(key => [key, values[key] ?? null])), _contentVersion: data.version });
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
  const planChanges = kind === 'plan' && data?.draft?.values
    ? Object.keys(planLabels).filter(key => JSON.stringify(data.published?.[key] ?? null) !== JSON.stringify(data.draft.values[key] ?? null))
    : [];
  return <section style={{ maxWidth: 1000, margin: '20px auto', padding: 20, border: '1px solid #c7d2fe', borderRadius: 12, background: '#fff', boxSizing: 'border-box' }}>
    <h3>Draft, review and publish</h3>
    {kind === 'legal' && id === 'about' && <p>This published content supplies the public homepage introduction, services, process and genuine work samples. Review claims and permissions before publishing.</p>}
    <p>{isMainAdmin ? '' : 'Only a Main Admin can publish. '}Saving public content does not update the website. Operational settings and internal commission settings use their existing save behavior.</p>
    {message && <p role="status">{message}</p>}
    {data && <>
      {kind === 'plan' && <>
        <p style={hintStyle}>
          Prices, campaign details, service terms, visibility and media are edited in the plan form below. Saving the form stores public edits as a draft; review them here, then publish. Category and live status apply immediately when the form is saved.
        </p>
        <p style={{ margin: '0 0 10px', fontSize: 13 }}>
          <strong>Published status:</strong> {data.published?.isActivePlan ? 'Live on Marketplace' : 'Not live'}
          {' · '}<strong>Saved draft:</strong> {data.draft ? 'Waiting for review' : 'None'}
        </p>
        {data.draft ? <>
          <h4 style={{ margin: '0 0 6px', fontSize: 14 }}>Changes waiting for publication ({planChanges.length})</h4>
          {planChanges.length === 0
            ? <p style={hintStyle}>No differences from the published plan.</p>
            : <ul style={{ margin: '0 0 12px', paddingLeft: 22, fontSize: 13, lineHeight: 1.6 }}>
                {planChanges.map(key => <li key={key}>
                  <strong>{planLabels[key] || key}</strong>: {summarize(data.published?.[key])} → {summarize(data.draft.values[key])}
                </li>)}
              </ul>}
        </> : <p style={hintStyle}>No saved draft yet. Edit the plan below and save to create one.</p>}
        <p style={{ ...hintStyle, fontSize: 12, color: '#94a3b8' }}>
          Active plans require a title, description, all-inclusive confirmation, service conditions and — when an estimate is set — a shortfall policy.
        </p>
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
      {kind === 'legal' && <p><button type="button" disabled={busy || !dirty} onClick={save}>Save draft</button></p>}
      {kind === 'legal' && <details><summary>Compare published content and saved draft</summary>
        <h4>Currently published values</h4><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(data.published, null, 2)}</pre>
        <h4>Saved draft</h4><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(data.draft?.values || null, null, 2)}</pre>
      </details>}
      <p><label><input type="checkbox" disabled={dirty || !data.draft} checked={reviewed} onChange={e => setReviewed(e.target.checked)} /> I reviewed the saved draft, identity, prices, claims and conditions.</label></p>
      <button type="button" disabled={busy || dirty || !reviewed || !data.draft} onClick={publish}>Publish reviewed revision</button>{' '}
      <button type="button" disabled={busy} onClick={load}>{kind === 'plan' ? 'Reload plan draft' : 'Reload saved draft'}</button>
    </>}
  </section>;
}
