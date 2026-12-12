import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import DOMPurify from 'dompurify';
import api from '../services/api';

export default function Home() {
  const [agency, setAgency] = useState({});
  const [about, setAbout] = useState('');
  useEffect(() => {
    let active = true;
    api.get('/public/agency-info').then(res => { if (active) setAgency(res.data || {}); }).catch(() => {});
    api.get('/public/legal/about').then(res => { if (active) setAbout(res.data.content || ''); }).catch(() => {});
    return () => { active = false; };
  }, []);
  const whatsapp = String(agency.whatsappNumber || '').replace(/\D/g, '');
  const card = { padding: 24, borderRadius: 16, background: '#fff', border: '1px solid #e2e8f0' };
  return <div style={{ minHeight: '80vh', background: '#f8fafc', color: '#0f172a', fontFamily: 'Inter, sans-serif' }}>
    <header style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 16, padding: '24px max(20px, 5vw)', background: '#fff' }}>
      <Link to="/" style={{ fontWeight: 800, color: '#0f172a', textDecoration: 'none' }}>{agency.agencyName || 'Go Viral Ads'}</Link>
      <nav style={{ display: 'flex', gap: 20 }}><Link to="/plans">Plans &amp; pricing</Link><Link to="/legal/contact-us">Contact</Link><Link to="/login">Client login</Link></nav>
    </header>
    <main style={{ maxWidth: 1080, margin: 'auto', padding: '48px 20px' }}>
      <section style={{ marginBottom: 36 }}>
        <p style={{ color: '#6366f1', fontWeight: 700 }}>Go Viral Ads</p>
        <h1 style={{ fontSize: 'clamp(30px, 5vw, 52px)', lineHeight: 1.15 }}>Creative services and paid advertising for your business</h1>
        <p style={{ maxWidth: 700, lineHeight: 1.8 }}>Explore our service plans, review the scope and pricing, and share your brief. Track approved work through your client account.</p>
        <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap' }}><Link to="/plans">Explore plans and prices →</Link><Link to="/legal/contact-us">Discuss your requirements</Link></div>
      </section>
      <section aria-label="Services" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 16 }}>
        {['Social Media Marketing', 'Video Editing and Reels', 'SEO Posting', 'Paid Advertising'].map(service => <article key={service} style={card}><h2 style={{ fontSize: 19 }}>{service}</h2><Link to="/plans">View available service scope</Link></article>)}
      </section>
      <section style={{ ...card, marginTop: 28 }}>
        <h2>How it works</h2>
        <ol style={{ lineHeight: 2 }}><li>Review the plan's deliverables, exclusions, estimates and final price.</li><li>Choose credits or a configured direct UPI price. UPI payments require verification.</li><li>After Admin approval, share content and follow delivery in your account.</li></ol>
        <p>Campaign results are estimates, not guarantees. Audience, competition, creative quality and campaign performance affect results. Followers, likes, leads and sales are not guaranteed.</p>
      </section>
      {/* About content is an additional section. It must never replace the hero,
          the plans call-to-action or the estimates/How-it-works disclosures,
          which are the landing page a paid campaign points at. */}
      {about && <section style={{ ...card, marginTop: 28 }} aria-label="About Go Viral Ads" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(about) }} />}
      <section style={{ ...card, marginTop: 28 }}>
        <h2>Work samples and contact</h2>
        <p>Ask for relevant work samples and discuss your service requirements before ordering.</p>
        {agency.supportEmail && <p><a href={`mailto:${agency.supportEmail}`}>{agency.supportEmail}</a></p>}
        {agency.agencyAddress && <p>{agency.agencyAddress}</p>}
        {whatsapp.length >= 7 && whatsapp.length <= 15 && <a href={`https://wa.me/${whatsapp}`} target="_blank" rel="noopener noreferrer">Contact on WhatsApp</a>}
        <p><Link to="/legal/contact-us">Contact Us</Link></p>
      </section>
    </main>
  </div>;
}
