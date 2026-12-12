import React from 'react';

// The single footer implementation for every public surface: marketplace, Office,
// Support, the auth screens and the legal pages. Keeping one link list here is what
// prevents the duplicated, differently-styled link groups that used to render on
// /login and /register (one inside the card, one from the app shell).
const LINKS = [
  { href: '/legal/about', label: 'About' },
  { href: '/legal/privacy-policy', label: 'Privacy Policy' },
  { href: '/legal/terms-of-service', label: 'Terms of Service' },
  { href: '/legal/refund-policy', label: 'Cancellation & Refunds' },
  { href: '/legal/contact-us', label: 'Contact Us' },
  { href: '/legal/account-deletion', label: 'Delete Account' },
];

const SiteFooter = ({ style }) => (
  <footer style={{ borderTop: '1px solid #e2e8f0', backgroundColor: '#f8fafc', padding: '28px 20px 26px', textAlign: 'center', ...style }}>
    <style>{`
      .gva-footer-link {
        color: #64748b;
        font-size: 13px;
        font-weight: 500;
        line-height: 1.6;
        text-decoration: none;
        transition: color 0.15s ease;
      }
      .gva-footer-link:hover { color: #0f172a; text-decoration: underline; }
    `}</style>
    <nav
      aria-label="Legal and account links"
      style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: '6px 24px', maxWidth: '760px', margin: '0 auto' }}
    >
      {LINKS.map((link) => (
        <a key={link.href} href={link.href} className="gva-footer-link">{link.label}</a>
      ))}
    </nav>
    <p style={{ margin: '14px 0 0', fontSize: '12px', color: '#94a3b8' }}>
      © {new Date().getFullYear()} Go Viral Ads. All rights reserved.
    </p>
  </footer>
);

export default SiteFooter;
