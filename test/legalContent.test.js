'use strict';

/**
 * Offline legal-content safety tests.
 * No .env, database, network or deployment access required.
 *
 * Covers Google Play Store readiness Phase 1:
 *  - no obsolete "TaskFlow Pro" branding anywhere in the published output
 *  - every unresolved [CONFIRM ...] marker is hidden from the public page
 *  - the published HTML document works with JavaScript disabled
 *  - required compliance content is present (18+, children's privacy,
 *    data retention and deletion, third-party processor disclosure, contact email)
 *  - stored content can never inject active markup
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { buildLegalDefaults, ACCOUNT_DELETION_URL, PRIVACY_POLICY_URL } = require('../src/config/legalDefaults');
const {
  normalizeLegalContent,
  renderLegalPageHtml,
  removeUnresolvedPlaceholders,
} = require('../src/services/legalContentService');

const SLUGS = [
  'privacy-policy',
  'terms-of-service',
  'refund-policy',
  'account-deletion',
  'contact-us',
  'about',
];

const defaults = buildLegalDefaults();
const bySlug = Object.fromEntries(defaults.map((p) => [p.slug, p]));

// ---------------------------------------------------------------------------
// Source content integrity
// ---------------------------------------------------------------------------

test('legal defaults expose exactly the known slugs', () => {
  assert.deepEqual(defaults.map((p) => p.slug).sort(), [...SLUGS].sort());
  for (const page of defaults) {
    assert.ok(page.title && page.title.trim(), `${page.slug} needs a title`);
    assert.ok(page.content && page.content.length > 500, `${page.slug} needs real content`);
    assert.ok(
      page.metaDescription && page.metaDescription.length > 20,
      `${page.slug} needs a meta description`
    );
  }
});

test('no legal default carries obsolete TaskFlow branding', () => {
  for (const page of defaults) {
    const blob = `${page.title} ${page.content} ${page.metaDescription}`;
    assert.doesNotMatch(blob, /taskflow/i, `${page.slug} still references TaskFlow`);
  }
});

test('legal defaults are regenerated fresh on every call', () => {
  const a = buildLegalDefaults();
  const b = buildLegalDefaults();
  assert.equal(a.length, b.length);
  assert.equal(a[0].content, b[0].content);
});

// ---------------------------------------------------------------------------
// Placeholder resolution
// ---------------------------------------------------------------------------

test('unresolved [CONFIRM] markers never reach the published page', () => {
  for (const page of defaults) {
    const published = normalizeLegalContent(page.content);
    assert.doesNotMatch(published, /\[CONFIRM/i, `${page.slug} leaked a CONFIRM marker`);
    assert.doesNotMatch(published, /\[Your /i, `${page.slug} leaked a [Your ...] marker`);
    assert.doesNotMatch(published, /\[Placeholder/i, `${page.slug} leaked a placeholder`);
  }
});

test('placeholder removal leaves no empty elements behind', () => {
  const dirty =
    '<h3>Office</h3><p><strong>[CONFIRM REQUIRED: address]</strong></p><p>Kept.</p>';
  const clean = removeUnresolvedPlaceholders(dirty);
  assert.doesNotMatch(clean, /<p>\s*<\/p>/i);
  assert.doesNotMatch(clean, /<strong>\s*<\/strong>/i);
  assert.match(clean, /<p>Kept\.<\/p>/);
  assert.match(clean, /<h3>Office<\/h3>/);
});

test('published legal text contains no broken punctuation from stripping', () => {
  for (const page of defaults) {
    const published = normalizeLegalContent(page.content);
    assert.doesNotMatch(published, /\s,/, `${page.slug} produced "word ," after stripping`);
    assert.doesNotMatch(published, /\.\./, `${page.slug} produced ".." after stripping`);
    assert.doesNotMatch(published, /\(\s*\)/, `${page.slug} produced "()" after stripping`);
    assert.doesNotMatch(published, /:\s*\./, `${page.slug} produced ":." after stripping`);
  }
});

test('agency settings substitute into address and phone placeholders', () => {
  const withAgency = normalizeLegalContent(bySlug['contact-us'].content, {
    agencyAddress: '12 Demo Road, Pune, Maharashtra 411001, India',
    phoneNumber: '+91 90000 00000',
    whatsappNumber: '+91 90000 00001',
  });
  assert.match(withAgency, /12 Demo Road, Pune/);
  assert.match(withAgency, /\+91 90000 00000/);
  assert.match(withAgency, /\+91 90000 00001/);
  assert.doesNotMatch(withAgency, /\[CONFIRM/i);
});

test('legacy brand strings are rewritten to the live brand', () => {
  const legacy =
    '<p>TaskFlow Pro and TaskFlowPro both appear.</p>' +
    '<p>Contact help@taskflowpro.com or visit https://app.taskflowpro.com/terms.</p>' +
    '<p>Bare domain taskflowpro.com is mentioned too.</p>';
  const clean = normalizeLegalContent(legacy, { agencyName: 'Go Viral Ads' });
  assert.doesNotMatch(clean, /taskflow/i);
  assert.match(clean, /Go Viral Ads/);
  assert.match(clean, /support@goviralads\.com/);
  assert.match(clean, /https:\/\/goviralads\.com/);
  // The domain rewrite must run before the brand rewrite, never producing
  // "help@Go Viral Ads.com".
  assert.doesNotMatch(clean, /Go Viral Ads\.com/);
  assert.doesNotMatch(clean, /@Go Viral Ads/i);
});

// ---------------------------------------------------------------------------
// Injection safety
// ---------------------------------------------------------------------------

test('active markup in stored content is stripped', () => {
  const hostile =
    '<p>Legit</p><script>alert(1)</script><iframe src="//evil.test"></iframe>' +
    '<img src="x" onerror="alert(2)"><a href="javascript:alert(3)">click</a>' +
    '<button type="button">no</button><form action="//evil.test"></form>';
  const clean = normalizeLegalContent(hostile);
  assert.match(clean, /<p>Legit<\/p>/);
  assert.doesNotMatch(clean, /<script/i);
  assert.doesNotMatch(clean, /<iframe/i);
  assert.doesNotMatch(clean, /onerror/i);
  assert.doesNotMatch(clean, /javascript:/i);
  assert.doesNotMatch(clean, /<button/i);
  assert.doesNotMatch(clean, /<form/i);
});

// ---------------------------------------------------------------------------
// Compliance content required by Google Play
// ---------------------------------------------------------------------------

test('privacy policy states the 18+ audience and children\'s privacy position', () => {
  const published = normalizeLegalContent(bySlug['privacy-policy'].content);
  assert.match(published, /Children's Privacy/);
  assert.match(published, /18 years of age or older/);
  assert.match(published, /not directed at children/);
  assert.match(published, /delete that account/);
});

test('privacy policy documents data retention and account deletion', () => {
  const published = normalizeLegalContent(bySlug['privacy-policy'].content);
  assert.match(published, /Data Retention and Deletion/);
  assert.match(published, /When you delete your account/);
  assert.match(published, /How to delete your account/);
  assert.match(published, /issued invoice billing snapshots remain unchanged and may contain identifying information/);
  assert.match(published, /provider-held copies and files may remain/i);
  assert.match(published, /Profile &rarr; Delete Account/);
  assert.match(published, /public\/legal\/account-deletion\/view/);
});

test('the public account-deletion page states both deletion paths and the retention rule', () => {
  const published = normalizeLegalContent(bySlug['account-deletion'].content);
  // In-app path and the exact confirmation phrase the endpoint enforces.
  assert.match(published, /Profile/);
  assert.match(published, /DELETE MY ACCOUNT/);
  assert.match(published, /current password/);
  // Email path with the real business contact.
  assert.match(published, /support@goviralads\.com/);
  assert.match(published, /Support verifies ownership/);
  assert.doesNotMatch(published, /within 30 days/);
  // Protected financial records can still identify the former account holder.
  assert.match(published, /not complete erasure or anonymization/);
  assert.match(published, /Issued invoices, including their existing billing snapshots/);
  assert.match(published, /What We Retain/);
  // The rendered page must be warning-stamped as irreversible.
  const html = renderLegalPageHtml(bySlug['account-deletion'], { isAccountDeletion: true });
  assert.match(html, /cannot be undone|irreversible/i);
});

test('privacy policy discloses every third-party processor actually used', () => {
  const published = normalizeLegalContent(bySlug['privacy-policy'].content);
  for (const processor of [
    'MongoDB Atlas',
    'Render',
    'Vercel',
    'Cloudflare',
    'Cloudinary',
    'Resend',
    'Google Firebase Cloud Messaging',
    'Google Fonts',
  ]) {
    assert.match(published, new RegExp(processor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      `missing processor disclosure: ${processor}`);
  }
  assert.match(published, /do not sell or rent it/);
  assert.doesNotMatch(published, /advertising SDKs?[^.]*are used/i);
});

test('privacy policy publishes the real business contact email', () => {
  const published = normalizeLegalContent(bySlug['privacy-policy'].content);
  assert.match(published, /support@goviralads\.com/);
  assert.match(published, /Privacy contact/);
  assert.doesNotMatch(published, /contact us at the email below/i);
});

test('privacy policy lists the data actually collected and the data not collected', () => {
  const published = normalizeLegalContent(bySlug['privacy-policy'].content);
  assert.match(published, /push-notification registration tokens/);
  assert.match(published, /IP addresses/);
  assert.match(published, /bcrypt/);
  assert.match(published, /Application permissions and tracking/);
  assert.match(published, /does not request location/);
  assert.match(published, /advertising identifiers/);
});

test('terms of service state there is no auto-renewal and credits do not expire', () => {
  const published = normalizeLegalContent(bySlug['terms-of-service'].content);
  assert.match(published, /No auto-renewal/);
  assert.match(published, /no recurring charge/);
  assert.match(published, /Wallet credits do not expire/);
  assert.match(published, /not a fixed INR exchange rate/);
  assert.match(published, /including any bonus/);
  assert.doesNotMatch(published, /1 credit per &#8377;1/);
  assert.match(published, /18 years of age/);
});

test('terms preserve invoices without inventing GST treatment', () => {
  const published = normalizeLegalContent(bySlug['terms-of-service'].content);
  assert.match(published, /GST/);
  assert.match(published, /applicable treatment/);
  assert.doesNotMatch(published, /18%|CGST and SGST|valid GSTIN/);
  assert.match(bySlug['terms-of-service'].content, /CONFIRM REQUIRED: CA/);
  assert.match(published, /An invoice is generated/);
  assert.match(published, /does not process payment card data/);
});

test('terms of service disclaim guaranteed virality outcomes', () => {
  const published = normalizeLegalContent(bySlug['terms-of-service'].content);
  assert.match(published, /estimates, not guarantees/);
  assert.match(published, /do not guarantee followers, likes, engagement, leads or sales/);
});

test('refund policy distinguishes verified reversals, cash and shortfall review', () => {
  const published = normalizeLegalContent(bySlug['refund-policy'].content);
  assert.match(published, /original deduction is reliably recorded/);
  assert.match(published, /subscription and wallet source pools/);
  assert.match(published, /Direct UPI rejection does not automatically issue a cash refund/);
  assert.match(published, /do not create an automatic full-refund entitlement/);
  assert.match(published, /Deleting your account permanently removes access/);
});

// ---------------------------------------------------------------------------
// JavaScript-free published document
// ---------------------------------------------------------------------------

test('rendered legal document is complete HTML with zero JavaScript', () => {
  const html = renderLegalPageHtml(bySlug['privacy-policy'], {
    siblingPages: defaults.map((p) => ({ slug: p.slug, title: p.title })),
  });
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<meta charset="utf-8" \/>/);
  assert.match(html, /name="viewport"/);
  assert.match(html, /<title>Privacy Policy \| Go Viral Ads<\/title>/);
  assert.match(html, /name="description"/);
  assert.match(html, /name="robots" content="index, follow"/);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /\[CONFIRM/i);
  assert.doesNotMatch(html, /taskflow/i);
});

test('rendered document contains the policy body and last-updated date', () => {
  const html = renderLegalPageHtml(
    { ...bySlug['privacy-policy'], lastUpdated: new Date('2026-11-22T00:00:00Z') },
    {}
  );
  assert.match(html, /Last updated: 2026-11-22/);
  assert.match(html, /Third-Party Processors We Use/);
  assert.match(html, /support@goviralads\.com/);
});

test('a stale stored last-updated line is replaced by the system date', () => {
  const html = renderLegalPageHtml(
    {
      slug: 'terms-of-service',
      title: 'Terms of Service',
      content: '<h2>Terms of Service</h2><p>Last updated: 2/19/2026</p><h3>1. Acceptance</h3><p>Body.</p>',
      lastUpdated: new Date('2026-12-12T13:39:09.791Z'),
    },
    {}
  );
  assert.equal((html.match(/Last updated:/gi) || []).length, 1);
  assert.match(html, /Last updated: 2026-12-12/);
  assert.doesNotMatch(html, /2\/19\/2026/);
  assert.match(html, /1\. Acceptance/);
});

test('a stored last-updated line that matches the system date is left untouched', () => {
  const html = renderLegalPageHtml(
    {
      slug: 'privacy-policy',
      title: 'Privacy Policy',
      content: '<h2>Privacy Policy</h2><p>Last updated: 2/19/2026</p><h3>1. Information We Collect</h3><p>Body.</p>',
      lastUpdated: new Date(2026, 1, 19, 12, 0, 0),
    },
    {}
  );
  assert.match(html, /Last updated: 2\/19\/2026/);
  assert.match(html, /1\. Information We Collect/);
});

test('rendered document links the sibling legal pages and the deletion page', () => {
  const html = renderLegalPageHtml(bySlug['privacy-policy'], {
    siblingPages: defaults.map((p) => ({ slug: p.slug, title: p.title })),
  });
  const nav = html.match(/<nav>([\s\S]*?)<\/nav>/);
  assert.ok(nav, 'footer nav must exist');
  assert.match(nav[1], /\/public\/legal\/terms-of-service\/view/);
  assert.match(nav[1], /\/public\/legal\/refund-policy\/view/);
  assert.match(nav[1], /\/public\/legal\/account-deletion\/view/);
  // The page must not link to itself in the footer nav.
  assert.doesNotMatch(nav[1], /\/public\/legal\/privacy-policy\/view/);
  // Play requires the deletion request path to be a public, JavaScript-free URL.
  assert.equal(ACCOUNT_DELETION_URL, 'https://api.goviralads.com/public/legal/account-deletion/view');
  assert.match(html, /api\.goviralads\.com\/public\/legal\/account-deletion\/view/);
});

test('the Play Console URLs are public, server-rendered and JavaScript-free', () => {
  assert.equal(PRIVACY_POLICY_URL, 'https://api.goviralads.com/public/legal/privacy-policy/view');
  assert.equal(ACCOUNT_DELETION_URL, 'https://api.goviralads.com/public/legal/account-deletion/view');

  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  // The HTML route must be declared before the JSON route so it is never shadowed.
  const htmlAt = server.indexOf("app.get('/public/legal/:slug/view'");
  const jsonAt = server.indexOf("app.get('/public/legal/:slug'");
  assert.ok(htmlAt > -1, 'the no-JS HTML legal route must exist in server.js');
  assert.ok(jsonAt > -1, 'the JSON legal route must still exist in server.js');
  assert.ok(htmlAt < jsonAt, 'the HTML route must be registered before the JSON route');
});

test('published legal documents are pure ASCII so any WebView renders them identically', () => {
  for (const page of defaults) {
    const html = renderLegalPageHtml(page, { siblingPages: defaults });
    const nonAscii = html.match(/[^\x00-\x7F]/g);
    assert.equal(
      nonAscii,
      null,
      `${page.slug} emitted non-ASCII characters: ${JSON.stringify([...new Set(nonAscii || [])])}`
    );
  }
});

test('rendered document falls back safely when the page is missing', () => {
  const html = renderLegalPageHtml({ slug: 'nope', title: 'Page not found', content: '' });
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /Page not found/);
  assert.doesNotMatch(html, /<script/i);
});

test('account deletion notice is added only for the deletion page', () => {
  const withNotice = renderLegalPageHtml(
    { slug: 'account-deletion', title: 'Delete Your Account', content: '<p>Steps.</p>' },
    { isAccountDeletion: true }
  );
  const without = renderLegalPageHtml(bySlug['privacy-policy'], {});
  assert.match(withNotice, /How to delete your account/);
  assert.doesNotMatch(without, /class="notice"/);
});

test('rendered HTML escapes interpolated settings values', () => {
  const html = renderLegalPageHtml(bySlug['about'], {
    agencyInfo: { agencyName: '<img src=x onerror=alert(1)>Go Viral' },
  });
  assert.doesNotMatch(html, /<img src=x/i);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;Go Viral/);
});

// ---------------------------------------------------------------------------
// Server integration: route resolution and file integrity
// ---------------------------------------------------------------------------

const ROOT = path.resolve(__dirname, '..');

test('server.js still compiles after the legal HTML route was added', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(source, { filename: 'src/server.js' }));
  assert.match(source, /app\.get\('\/public\/legal\/:slug\/view'/);
  assert.match(source, /renderLegalPageHtml/);
  // The HTML route must be registered before the JSON route so Express 5
  // resolves /view requests to HTML instead of matching :slug="privacy-policy/view".
  const htmlAt = source.indexOf("app.get('/public/legal/:slug/view'");
  const jsonAt = source.indexOf("app.get('/public/legal/:slug'");
  assert.ok(htmlAt > -1 && jsonAt > -1, 'both legal routes must exist');
  assert.ok(htmlAt < jsonAt, 'the HTML route must be registered first');
});

test('legal model and migration script compile and share one content source', () => {
  for (const file of ['src/models/LegalPage.js', 'src/scripts/refreshLegalPages.js']) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.doesNotThrow(() => new vm.Script(source, { filename: file }), `${file} failed to parse`);
  }
  const model = fs.readFileSync(path.join(ROOT, 'src/models/LegalPage.js'), 'utf8');
  const script = fs.readFileSync(path.join(ROOT, 'src/scripts/refreshLegalPages.js'), 'utf8');
  assert.match(model, /require\('\.\.\/config\/legalDefaults'\)/);
  assert.match(script, /LegalPage\.getDefaults\(\)/);
  // The migration must stay dry-run by default so it cannot silently rewrite
  // production legal content.
  assert.match(script, /--apply/);
  assert.match(script, /const APPLY = argv\.includes\('--apply'\)/);
  // Content now lives only in src/config/legalDefaults.js — the migration must
  // not carry its own duplicate copy of the legal text.
  assert.doesNotMatch(script, /<h2>Privacy Policy<\/h2>/);
  assert.doesNotMatch(script, /<h2>Terms of Service<\/h2>/);
});

test('Express 5 resolves the legal HTML and JSON routes independently', async (t) => {
  let express;
  try {
    express = require('express');
  } catch {
    t.skip('express is not installed in this local workspace; route order is asserted statically above');
    return;
  }

  const app = express();

  // Registered in the same order as src/server.js.
  app.get('/public/legal/:slug/view', (req, res) => {
    res.type('html').send(`HTML:${req.params.slug}`);
  });
  app.get('/public/legal/:slug', (req, res) => {
    res.json({ slug: req.params.slug, kind: 'json' });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const base = `http://127.0.0.1:${server.address().port}`;

    const htmlRes = await fetch(`${base}/public/legal/privacy-policy/view`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
    assert.equal((await htmlRes.text()).trim(), 'HTML:privacy-policy');

    const jsonRes = await fetch(`${base}/public/legal/privacy-policy`);
    assert.equal(jsonRes.status, 200);
    assert.match(jsonRes.headers.get('content-type') || '', /application\/json/);
    assert.deepEqual(await jsonRes.json(), { slug: 'privacy-policy', kind: 'json' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
