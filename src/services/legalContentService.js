/**
 * Legal Content Service
 *
 * Two responsibilities:
 *
 *  1. normalizeLegalContent()
 *     Cleans legal page HTML before it is shown to a user:
 *       - replaces every legacy "TaskFlow Pro" brand / domain / email reference
 *       - substitutes known agency values into bracketed placeholders
 *       - removes any placeholder that has no known value, together with the
 *         element that becomes empty as a result
 *       - strips active/embedded markup so stored content can never execute
 *     This matters because the production database may still hold older seeded
 *     content: cleaning at render time fixes the public page without rewriting
 *     production data.
 *
 *  2. renderLegalPageHtml()
 *     Produces a complete, self-contained HTML document with inline CSS and
 *     ZERO JavaScript. This is what Google Play (and any reviewer, crawler or
 *     user with JS disabled) loads for the public Privacy Policy URL.
 */

const {
  SUPPORT_EMAIL,
  BUSINESS_EMAIL,
  SITE,
  PRIVACY_POLICY_URL,
  ACCOUNT_DELETION_URL,
} = require('../config/legalDefaults');

const DEFAULT_AGENCY_NAME = 'Go Viral Ads';
const DEFAULT_WEBSITE = `https://${SITE}`;

// Any bracketed marker the seeded content may contain.
// Covers [CONFIRM: ...], [CONFIRM REQUIRED: ...], [Your ...], [Placeholder ...], [Address], ...
const PLACEHOLDER = /\[(?:CONFIRM(?:\s+REQUIRED)?|Your|Placeholder|Address|Phone|WhatsApp)[^\[\]]*\]/gi;

// Elements that are removed entirely when they end up empty after placeholder stripping.
const EMPTY_ELEMENT =
  /<(p|li|h1|h2|h3|h4|h5|h6|div|span|strong|em|b|i|ol|ul|table|tr|td|th)\b[^>]*>(?:\s|&nbsp;|<br\s*\/?>)*<\/\1\s*>/gi;

// Active or externally-embedded markup that must never be emitted into a public page.
const FORBIDDEN_BLOCKS =
  /<\s*(script|iframe|object|embed|applet|form|input|button|link|meta|base|style)\b[\s\S]*?<\s*\/\s*\1\s*>/gi;
const FORBIDDEN_SELF_CLOSING = /<\s*(script|iframe|object|embed|applet|input|button|link|meta|base)\b[^>]*\/?\s*>/gi;
const EVENT_HANDLER_ATTR = /\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi;
const JS_URL = /(href|src|action)\s*=\s*(["']?)\s*javascript:[^"'>\s]*\2/gi;

const ADDRESS_HINT = /address|city|state|pin\s*code|postal|country|registered office/i;
const PHONE_HINT = /phone|mobile|call/i;
const WHATSAPP_HINT = /whatsapp/i;

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Remove bracketed placeholders that have no substitutable value, then delete
 * any element left empty as a result.
 */
function removeUnresolvedPlaceholders(html) {
  let out = html.replace(PLACEHOLDER, '');
  // Repeat so nested wrappers (<p><strong></strong></p>) collapse fully.
  for (let i = 0; i < 6; i += 1) {
    const next = out.replace(EMPTY_ELEMENT, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

function sanitize(html) {
  return String(html || '')
    .replace(FORBIDDEN_BLOCKS, '')
    .replace(FORBIDDEN_SELF_CLOSING, '')
    .replace(EVENT_HANDLER_ATTR, '')
    .replace(JS_URL, '$1="#"');
}

// Seeded/generated legal content carries its own "Last updated: <date>" line while
// renderLegalPageHtml() prints the system-managed date above the body. When the
// stored line is stale (for example after an Admin publish that only rewrote
// lastUpdated) the page showed two different dates. Drop the stored line only when
// it disagrees with the system date, so pages whose dates already agree render
// exactly as before.
const STORED_UPDATED_LINE = /<p\b[^>]*>\s*Last updated:\s*([^<]*?)\s*<\/p>/i;
const STORED_UPDATED_WINDOW = 800;

function stripStaleUpdatedLine(html, systemDate) {
  if (!html || !systemDate) return html;
  const match = html.slice(0, STORED_UPDATED_WINDOW).match(STORED_UPDATED_LINE);
  if (!match) return html;
  const stored = new Date(match[1]);
  const system = new Date(systemDate);
  if (Number.isNaN(stored.getTime()) || Number.isNaN(system.getTime())) return html;
  const sameDay =
    stored.getFullYear() === system.getFullYear() &&
    stored.getMonth() === system.getMonth() &&
    stored.getDate() === system.getDate();
  if (sameDay) return html;
  return html.replace(match[0], '');
}

/**
 * Clean legal page HTML for public display.
 *
 * @param {string} content Raw HTML stored on the LegalPage document
 * @param {object} [agencyInfo] Values from GET /public/agency-info (Settings)
 * @returns {string} Publish-safe HTML
 */
function normalizeLegalContent(content, agencyInfo = {}) {
  let html = sanitize(content);
  if (!html) return '';

  const agencyName = (agencyInfo.agencyName || '').trim() || DEFAULT_AGENCY_NAME;
  const supportEmail = (agencyInfo.supportEmail || '').trim() || SUPPORT_EMAIL;
  const websiteUrl = (agencyInfo.websiteUrl || '').trim() || DEFAULT_WEBSITE;
  const siteHost = websiteUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const agencyAddress = (agencyInfo.agencyAddress || '').trim();
  const phoneNumber = (agencyInfo.phoneNumber || '').trim();
  const whatsappNumber = (agencyInfo.whatsappNumber || '').trim();

  // 1. Legacy domain cleanup MUST run before the bare brand-name replacement,
  //    otherwise "help@taskflowpro.com" would become "help@<Agency Name>.com".
  html = html.replace(
    /[a-z0-9._%+-]+@taskflowpro\.com/gi,
    escapeHtml(supportEmail)
  );
  html = html.replace(
    /https?:\/\/[^\s"'<>()]*taskflowpro\.com[^\s"'<>()]*/gi,
    escapeHtml(websiteUrl)
  );
  html = html.replace(/(?:[a-z0-9-]+\.)*taskflowpro\.com/gi, escapeHtml(siteHost));

  // 2. Legacy brand name — matches "TaskFlowPro", "TaskFlow Pro", "TaskFlow-Pro".
  html = html.replace(/TaskFlow\s*[-_]?\s*Pro/gi, escapeHtml(agencyName));

  // 3. Substitute placeholders we can actually resolve from agency settings.
  html = html.replace(PLACEHOLDER, (marker) => {
    if (WHATSAPP_HINT.test(marker)) {
      return whatsappNumber ? escapeHtml(whatsappNumber) : '';
    }
    if (PHONE_HINT.test(marker)) {
      return phoneNumber ? escapeHtml(phoneNumber) : '';
    }
    if (ADDRESS_HINT.test(marker)) {
      return agencyAddress ? escapeHtml(agencyAddress) : '';
    }
    return '';
  });

  // 4. Drop whatever is left, plus the elements that became empty.
  html = removeUnresolvedPlaceholders(html);

  // 5. Collapse the whitespace left behind by removed block elements.
  html = html.replace(/(\r?\n){3,}/g, '\n\n').trim();

  return html;
}

/**
 * Plain-text variant of the same publish-safe transform, for non-HTML fields such
 * as metaDescription. The legacy brand and domain substitutions have to apply to
 * every public field, not only to the rendered body.
 *
 * @param {string} text Raw field value stored on the LegalPage document
 * @param {object} [agencyInfo] Values from GET /public/agency-info (Settings)
 * @returns {string} Publish-safe plain text
 */
function normalizeLegalText(text, agencyInfo = {}) {
  let value = String(text == null ? '' : text);
  if (!value.trim()) return '';

  const agencyName = (agencyInfo.agencyName || '').trim() || DEFAULT_AGENCY_NAME;
  const supportEmail = (agencyInfo.supportEmail || '').trim() || SUPPORT_EMAIL;
  const websiteUrl = (agencyInfo.websiteUrl || '').trim() || DEFAULT_WEBSITE;
  const siteHost = websiteUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '');

  value = value.replace(/[a-z0-9._%+-]+@taskflowpro\.com/gi, supportEmail);
  value = value.replace(/https?:\/\/[^\s"'<>()]*taskflowpro\.com[^\s"'<>()]*/gi, websiteUrl);
  value = value.replace(/(?:[a-z0-9-]+\.)*taskflowpro\.com/gi, siteHost);
  value = value.replace(/TaskFlow\s*[-_]?\s*Pro/gi, agencyName);
  value = value.replace(PLACEHOLDER, '');

  return value.replace(/\s{2,}/g, ' ').trim();
}

const PAGE_STYLES = `
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: #f6f7fb;
      color: #111827;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      line-height: 1.65;
      font-size: 16px;
    }
    a { color: #4f46e5; }
    header.site {
      background: #111827;
      color: #ffffff;
      padding: 18px 20px;
    }
    header.site .inner { max-width: 820px; margin: 0 auto; display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    header.site .brand { font-size: 18px; font-weight: 700; letter-spacing: .2px; }
    header.site a { color: #c7d2fe; text-decoration: none; font-size: 14px; }
    main { max-width: 820px; margin: 0 auto; padding: 24px 20px 56px; }
    article.doc {
      background: #ffffff;
      border: 1px solid #e5e7eb;
      border-radius: 12px;
      padding: 28px 26px;
    }
    article.doc h1 { font-size: 26px; margin: 0 0 4px; line-height: 1.25; }
    article.doc h2 { font-size: 21px; margin: 28px 0 8px; }
    article.doc h3 { font-size: 17px; margin: 24px 0 6px; }
    article.doc h2:first-child { margin-top: 0; }
    article.doc p { margin: 8px 0; }
    article.doc ul, article.doc ol { margin: 8px 0 8px 22px; padding: 0; }
    article.doc li { margin: 5px 0; }
    .updated { color: #6b7280; font-size: 14px; margin: 0 0 20px; }
    footer.site { max-width: 820px; margin: 0 auto; padding: 0 20px 40px; color: #6b7280; font-size: 14px; }
    footer.site nav { display: flex; flex-wrap: wrap; gap: 14px; margin-bottom: 10px; }
    footer.site nav a { color: #4f46e5; text-decoration: none; }
    .notice { background: #eef2ff; border: 1px solid #c7d2fe; border-radius: 10px; padding: 12px 14px; font-size: 14px; margin-bottom: 20px; }
    @media (prefers-color-scheme: dark) {
      body { background: #0b1020; color: #e5e7eb; }
      article.doc { background: #111827; border-color: #1f2937; }
      .updated { color: #9ca3af; }
      footer.site { color: #9ca3af; }
      a { color: #a5b4fc; }
    }
    @media print {
      body { background: #fff; }
      header.site, footer.site { display: none; }
      article.doc { border: 0; padding: 0; }
    }
`;

/**
 * Render a complete, JavaScript-free HTML document for a legal page.
 *
 * @param {object} page
 * @param {string} page.slug
 * @param {string} page.title
 * @param {string} page.content      Raw stored HTML
 * @param {Date|string} [page.lastUpdated]
 * @param {string} [page.metaDescription]
 * @param {object} [options]
 * @param {object} [options.agencyInfo]
 * @param {Array<{slug:string,title:string}>} [options.siblingPages] Footer links
 * @param {boolean} [options.isAccountDeletion] Adds the sign-in guidance notice
 * @returns {string} Full HTML document
 */
function renderLegalPageHtml(page, options = {}) {
  const { agencyInfo = {}, siblingPages = [], isAccountDeletion = false } = options;

  const agencyName = (agencyInfo.agencyName || '').trim() || DEFAULT_AGENCY_NAME;
  const websiteUrl = (agencyInfo.websiteUrl || '').trim() || DEFAULT_WEBSITE;
  const supportEmail = (agencyInfo.supportEmail || '').trim() || SUPPORT_EMAIL;

  const title = escapeHtml(page.title || 'Legal');
  const description = escapeHtml(
    normalizeLegalText(page.metaDescription, agencyInfo) || `${page.title || 'Legal'} for ${agencyName}`
  );
  const body = stripStaleUpdatedLine(
    normalizeLegalContent(page.content, agencyInfo),
    page.lastUpdated
  );
  const canonical = `https://${SITE}/legal/${escapeHtml(page.slug || '')}`;

  const updatedLabel = page.lastUpdated
    ? new Date(page.lastUpdated).toISOString().slice(0, 10)
    : new Date().toISOString().slice(0, 10);

  const footerLinks = siblingPages
    .filter((p) => p && p.slug && p.slug !== page.slug)
    .map(
      (p) =>
        `      <a href="/public/legal/${escapeHtml(p.slug)}/view">${escapeHtml(
          p.title || p.slug
        )}</a>`
    )
    .join('\n');

  const deletionNotice = isAccountDeletion
    ? `    <div class="notice">
      <strong>How to delete your account:</strong> sign in to ${escapeHtml(
        agencyName
      )} and open <strong>Profile &rarr; Delete Account</strong>, or email
      <a href="mailto:${escapeHtml(supportEmail)}">${escapeHtml(
        supportEmail
      )}</a> from the address registered on your account.
    </div>
`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title} | ${escapeHtml(agencyName)}</title>
    <meta name="description" content="${description}" />
    <meta name="robots" content="index, follow" />
    <link rel="canonical" href="${canonical}" />
    <meta property="og:type" content="article" />
    <meta property="og:title" content="${title} | ${escapeHtml(agencyName)}" />
    <meta property="og:description" content="${description}" />
    <meta property="og:url" content="${canonical}" />
    <meta property="og:site_name" content="${escapeHtml(agencyName)}" />
    <style>${PAGE_STYLES}</style>
  </head>
  <body>
    <header class="site">
      <div class="inner">
        <span class="brand">${escapeHtml(agencyName)}</span>
        <a href="${escapeHtml(websiteUrl)}">${escapeHtml(websiteUrl.replace(/^https?:\/\//, ''))}</a>
      </div>
    </header>
    <main>
${deletionNotice}      <article class="doc">
        <p class="updated">Last updated: ${escapeHtml(updatedLabel)}</p>
${body}
      </article>
    </main>
    <footer class="site">
      <nav>
${footerLinks || `      <a href="${escapeHtml(PRIVACY_POLICY_URL)}">Privacy Policy</a>`}
      </nav>
      <p>Questions? Email <a href="mailto:${escapeHtml(supportEmail)}">${escapeHtml(
    supportEmail
  )}</a> or <a href="mailto:${escapeHtml(BUSINESS_EMAIL)}">${escapeHtml(BUSINESS_EMAIL)}</a>.</p>
      <p>Delete your account: <a href="${escapeHtml(ACCOUNT_DELETION_URL)}">${escapeHtml(
    ACCOUNT_DELETION_URL
  )}</a></p>
      <p>&copy; ${new Date().getFullYear()} ${escapeHtml(agencyName)}. All rights reserved.</p>
    </footer>
  </body>
</html>
`;
}

module.exports = {
  normalizeLegalContent,
  normalizeLegalText,
  renderLegalPageHtml,
  escapeHtml,
  removeUnresolvedPlaceholders,
};
