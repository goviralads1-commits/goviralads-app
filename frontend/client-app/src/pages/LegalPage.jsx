import React, { useState, useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import DOMPurify from 'dompurify';
import api from '../services/api';
import { colors, radius, shadows, spacing, typography } from '../styles';

// Bracketed markers left in seeded legal content by the business owner.
// Matches [CONFIRM: ...], [CONFIRM REQUIRED: ...], [Your ...], [Placeholder ...],
// [Address], [Phone ...] and [WhatsApp ...].
const LEGAL_PLACEHOLDER = /\[(?:CONFIRM(?:\s+REQUIRED)?|Your|Placeholder|Address|Phone|WhatsApp)[^[\]]*\]/gi;
// Block elements that must be dropped once placeholder removal leaves them empty.
const LEGAL_EMPTY_ELEMENT =
  /<(p|li|h1|h2|h3|h4|h5|h6|div|span|strong|em|b|i|ol|ul)\b[^>]*>(?:\s|&nbsp;|<br\s*\/?>)*<\/\1\s*>/gi;

const ADDRESS_HINT = /address|city|state|pin\s*code|postal|country|registered office/i;
const PHONE_HINT = /phone|mobile|call/i;
const WHATSAPP_HINT = /whatsapp/i;

// Seeded legal content carries its own "Last updated: <date>" line while the page
// renders the system-managed date (LegalPage.lastUpdated, rewritten on publish).
// When the stored line is stale the page showed two different dates, so drop it
// only when it disagrees with the system date. Pages whose dates already agree
// render exactly as before.
const STORED_UPDATED_LINE = /<p\b[^>]*>\s*Last updated:\s*([^<]*?)\s*<\/p>/i;
const STORED_UPDATED_WINDOW = 800;

const withoutStaleContentDate = (content, systemDate) => {
  if (!content || !systemDate) return content;
  const match = content.slice(0, STORED_UPDATED_WINDOW).match(STORED_UPDATED_LINE);
  if (!match) return content;
  const stored = new Date(match[1]);
  const system = new Date(systemDate);
  if (Number.isNaN(stored.getTime()) || Number.isNaN(system.getTime())) return content;
  const sameDay =
    stored.getFullYear() === system.getFullYear() &&
    stored.getMonth() === system.getMonth() &&
    stored.getDate() === system.getDate();
  if (sameDay) return content;
  return content.replace(match[0], '');
};

const LegalPage = () => {
  const { slug } = useParams();
  const navigate = useNavigate();
  const [page, setPage] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [agencyInfo, setAgencyInfo] = useState(null);

  useEffect(() => {
    fetchPage();
    fetchAgencyInfo();
  }, [slug]);

  const fetchAgencyInfo = async () => {
    try {
      const response = await api.get('/public/agency-info');
      if (response.data) setAgencyInfo(response.data);
    } catch (err) {
      // Silent fail: the legal text itself is the page's primary content.
    }
  };

  const fetchPage = async () => {
    setLoading(true);
    setError(null);
    try {
      // Use the shared API client. Reading import.meta.env here made every legal
      // page fail with "Failed to load page" on any build where VITE_API_URL is
      // not inlined, even though api.js already resolves the correct base URL.
      const response = await api.get(`/public/legal/${slug}`);
      setPage(response.data);
    } catch (err) {
      if (err.response?.status === 404) {
        setError('Page not found');
      } else if (err.response) {
        setError('Failed to load page');
      } else {
        setError('Failed to load page. Please try again.');
      }
    } finally {
      setLoading(false);
    }
  };

  if (loading) {
    return (
      <div style={styles.container}>
        <div style={styles.loadingContainer}>
          <div style={styles.spinner} />
          <p style={styles.loadingText}>Loading...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div style={styles.container}>
        <div style={styles.errorContainer}>
          <span style={styles.errorIcon}>📄</span>
          <h2 style={styles.errorTitle}>{error}</h2>
          <button onClick={() => navigate('/')} style={styles.backButton}>
            Go Back
          </button>
        </div>
      </div>
    );
  }

  // Clean legal content before rendering:
  //  - replace every legacy "TaskFlow Pro" brand / domain / email reference
  //  - substitute agency values into bracketed placeholders
  //  - remove any placeholder with no known value, plus the element it empties
  //  - sanitize, because the content is rendered with dangerouslySetInnerHTML
  const processedContent = (() => {
    let content = page?.content || '';
    if (!content) return '';

    const info = agencyInfo || {};
    const websiteUrl = info.websiteUrl || 'https://goviralads.com';
    const siteHost = websiteUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '');

    // Legacy domain cleanup MUST run before the bare brand-name replacement,
    // otherwise "help@taskflowpro.com" would become "help@<Agency Name>.com".
    content = content.replace(
      /[a-z0-9._%+-]+@taskflowpro\.com/gi,
      info.supportEmail || 'support@goviralads.com'
    );
    content = content.replace(
      /https?:\/\/[^\s"'<>()]*taskflowpro\.com[^\s"'<>()]*/gi,
      websiteUrl
    );
    content = content.replace(/(?:[a-z0-9-]+\.)*taskflowpro\.com/gi, siteHost);
    content = content.replace(/TaskFlow\s*[-_]?\s*Pro/gi, info.agencyName || 'Go Viral Ads');

    content = content.replace(LEGAL_PLACEHOLDER, (marker) => {
      if (WHATSAPP_HINT.test(marker)) return info.whatsappNumber || '';
      if (PHONE_HINT.test(marker)) return info.phoneNumber || '';
      if (ADDRESS_HINT.test(marker)) return info.agencyAddress || '';
      return '';
    });

    // The page header already renders the title. The seeded content opens with the
    // same words as an <h1>/<h2>, which printed the title twice on every legal page.
    content = content.replace(
      /^\s*<h([12])[^>]*>([\s\S]*?)<\/h\1>/i,
      (match, _level, heading) => (
        heading.replace(/<[^>]+>/g, '').trim().toLowerCase()
          === String(page?.title || '').trim().toLowerCase() ? '' : match
      )
    );

    content = withoutStaleContentDate(content, page?.lastUpdated);

    for (let i = 0; i < 6; i += 1) {
      const next = content.replace(LEGAL_EMPTY_ELEMENT, '');
      if (next === content) break;
      content = next;
    }

    return DOMPurify.sanitize(content);
  })();

  return (
    <div style={styles.container}>
      <header style={styles.header}>
        <button onClick={() => navigate(-1)} style={styles.backBtn}>
          <span>←</span>
        </button>
        <h1 style={styles.headerTitle}>{page?.title}</h1>
        <div style={{ width: 44 }} />
      </header>
      
      <main style={styles.main}>
        <article style={styles.article}>
          <div 
            style={styles.content}
            dangerouslySetInnerHTML={{ __html: processedContent }}
          />
          
          {page?.lastUpdated && (
            <p style={styles.lastUpdated}>
              Last updated: {new Date(page.lastUpdated).toLocaleDateString()}
            </p>
          )}
        </article>

        {slug === 'contact-us' && agencyInfo && (
          <div style={{ marginTop: spacing[6], padding: spacing[6], background: colors.background.tertiary, borderRadius: radius.xl }}>
            <h3 style={{ margin: '0 0 16px', fontSize: typography.fontSize.lg, fontWeight: typography.fontWeight.semibold, color: colors.text.primary, fontFamily: typography.fontFamily.sans }}>
              {agencyInfo.agencyName || 'Contact Us'}
            </h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {agencyInfo.agencyAddress && (
                <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
                  <span style={{ fontSize: '18px' }}>📍</span>
                  <span style={{ fontSize: typography.fontSize.base, color: colors.text.secondary, lineHeight: 1.6, fontFamily: typography.fontFamily.sans }}>{agencyInfo.agencyAddress}</span>
                </div>
              )}
              {agencyInfo.supportEmail && (
                <a href={`mailto:${agencyInfo.supportEmail}`} style={{ display: 'flex', gap: '10px', alignItems: 'center', textDecoration: 'none' }}>
                  <span style={{ fontSize: '18px' }}>✉️</span>
                  <span style={{ fontSize: typography.fontSize.base, color: colors.primary[500], fontFamily: typography.fontFamily.sans }}>{agencyInfo.supportEmail}</span>
                </a>
              )}
              {agencyInfo.phoneNumber && (
                <a href={`tel:${agencyInfo.phoneNumber}`} style={{ display: 'flex', gap: '10px', alignItems: 'center', textDecoration: 'none' }}>
                  <span style={{ fontSize: '18px' }}>📞</span>
                  <span style={{ fontSize: typography.fontSize.base, color: colors.primary[500], fontFamily: typography.fontFamily.sans }}>{agencyInfo.phoneNumber}</span>
                </a>
              )}
              {agencyInfo.whatsappNumber && (
                <a href={`https://wa.me/${agencyInfo.whatsappNumber.replace(/[^0-9]/g, '')}`} target="_blank" rel="noopener noreferrer" style={{ display: 'flex', gap: '10px', alignItems: 'center', textDecoration: 'none' }}>
                  <span style={{ fontSize: '18px' }}>💬</span>
                  <span style={{ fontSize: typography.fontSize.base, color: colors.primary[500], fontFamily: typography.fontFamily.sans }}>{agencyInfo.whatsappNumber}</span>
                </a>
              )}
              {agencyInfo.websiteUrl && (
                <a href={agencyInfo.websiteUrl} target="_blank" rel="noopener noreferrer" style={{ display: 'flex', gap: '10px', alignItems: 'center', textDecoration: 'none' }}>
                  <span style={{ fontSize: '18px' }}>🌐</span>
                  <span style={{ fontSize: typography.fontSize.base, color: colors.primary[500], fontFamily: typography.fontFamily.sans }}>{agencyInfo.websiteUrl}</span>
                </a>
              )}
              {agencyInfo.socialLinks && Object.keys(agencyInfo.socialLinks).length > 0 && (
                <div style={{ display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap', marginTop: '8px' }}>
                  {agencyInfo.socialLinks.facebook && <a href={agencyInfo.socialLinks.facebook} target="_blank" rel="noopener noreferrer" style={{ fontSize: '24px', textDecoration: 'none' }}>📘</a>}
                  {agencyInfo.socialLinks.instagram && <a href={agencyInfo.socialLinks.instagram} target="_blank" rel="noopener noreferrer" style={{ fontSize: '24px', textDecoration: 'none' }}>📷</a>}
                  {agencyInfo.socialLinks.twitter && <a href={agencyInfo.socialLinks.twitter} target="_blank" rel="noopener noreferrer" style={{ fontSize: '24px', textDecoration: 'none' }}>🐦</a>}
                  {agencyInfo.socialLinks.linkedin && <a href={agencyInfo.socialLinks.linkedin} target="_blank" rel="noopener noreferrer" style={{ fontSize: '24px', textDecoration: 'none' }}>💼</a>}
                  {agencyInfo.socialLinks.youtube && <a href={agencyInfo.socialLinks.youtube} target="_blank" rel="noopener noreferrer" style={{ fontSize: '24px', textDecoration: 'none' }}>▶️</a>}
                </div>
              )}
            </div>
          </div>
        )}
      </main>

      {/* No footer here: the app shell renders the single shared SiteFooter for
          /legal/* routes, so this page cannot drift out of sync with it. */}
    </div>
  );
};

const styles = {
  container: {
    minHeight: '100vh',
    background: colors.background.primary,
    display: 'flex',
    flexDirection: 'column',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: `${spacing[3]} ${spacing[4]}`,
    paddingTop: `calc(${spacing[3]} + env(safe-area-inset-top))`,
    background: colors.background.secondary,
    borderBottom: `1px solid ${colors.border.primary}`,
    position: 'sticky',
    top: 0,
    zIndex: 100,
  },
  backBtn: {
    width: '44px',
    height: '44px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: colors.background.tertiary,
    border: 'none',
    borderRadius: radius.lg,
    cursor: 'pointer',
    fontSize: '20px',
    color: colors.text.primary,
  },
  headerTitle: {
    margin: 0,
    fontSize: typography.fontSize.lg,
    fontWeight: typography.fontWeight.semibold,
    color: colors.text.primary,
    fontFamily: typography.fontFamily.sans,
  },
  main: {
    flex: 1,
    padding: spacing[4],
    maxWidth: '800px',
    width: '100%',
    margin: '0 auto',
  },
  article: {
    background: colors.background.secondary,
    borderRadius: radius.xl,
    padding: spacing[6],
    boxShadow: shadows.card,
  },
  content: {
    color: colors.text.primary,
    fontSize: typography.fontSize.base,
    lineHeight: typography.lineHeight.relaxed,
    fontFamily: typography.fontFamily.sans,
  },
  lastUpdated: {
    marginTop: spacing[6],
    paddingTop: spacing[4],
    borderTop: `1px solid ${colors.border.primary}`,
    fontSize: typography.fontSize.sm,
    color: colors.text.tertiary,
    fontFamily: typography.fontFamily.sans,
  },
  loadingContainer: {
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing[4],
  },
  spinner: {
    width: '40px',
    height: '40px',
    border: `3px solid ${colors.border.primary}`,
    borderTopColor: colors.primary[500],
    borderRadius: '50%',
    animation: 'spin 1s linear infinite',
  },
  loadingText: {
    color: colors.text.secondary,
    fontSize: typography.fontSize.base,
    fontFamily: typography.fontFamily.sans,
  },
  errorContainer: {
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing[4],
    padding: spacing[6],
    textAlign: 'center',
  },
  errorIcon: {
    fontSize: '64px',
    marginBottom: spacing[2],
  },
  errorTitle: {
    margin: 0,
    fontSize: typography.fontSize.xl,
    fontWeight: typography.fontWeight.semibold,
    color: colors.text.primary,
    fontFamily: typography.fontFamily.sans,
  },
  backButton: {
    marginTop: spacing[4],
    padding: `${spacing[3]} ${spacing[6]}`,
    background: `linear-gradient(135deg, ${colors.primary[500]}, ${colors.primary[600]})`,
    color: '#fff',
    border: 'none',
    borderRadius: radius.button,
    fontSize: typography.fontSize.base,
    fontWeight: typography.fontWeight.semibold,
    cursor: 'pointer',
    fontFamily: typography.fontFamily.sans,
  },
};

// Add spinner animation
const styleSheet = document.createElement('style');
styleSheet.textContent = `
  @keyframes spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
`;
if (!document.querySelector('#legal-page-styles')) {
  styleSheet.id = 'legal-page-styles';
  document.head.appendChild(styleSheet);
}

export default LegalPage;
