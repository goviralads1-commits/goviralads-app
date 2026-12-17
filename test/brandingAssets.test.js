'use strict';

// Offline contracts for official Go Viral Ads branding assets:
//  - favicon, manifest, and touch icons reference the official logo assets
//  - both frontend apps ship icon files derived from the official header logo
//  - the App Download popup uses the official logo and "Go Viral Ads" copy

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');
const readBuffer = (relativePath) => fs.readFileSync(path.join(root, relativePath));
const exists = (relativePath) => fs.existsSync(path.join(root, relativePath));

// Exact SHA-256 of the official Go Viral Ads header logo configured in
// GET /public/branding (goviralads-assets/VID_20261201_142552_1.gif).
const OFFICIAL_LOGO_GIF_SHA256 = '352251d1be4717dfd08c64b9bb651b15c6e0e66701564beb716223ab272b9bc3';

const pngSize = (buffer) => {
  assert.equal(buffer.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
};

const icoSizes = (buffer) => {
  assert.equal(buffer.readUInt16LE(0), 0, 'ICO reserved');
  assert.equal(buffer.readUInt16LE(2), 1, 'ICO type');
  const count = buffer.readUInt16LE(4);
  return Array.from({ length: count }, (_, index) => {
    const entry = 6 + index * 16;
    return { width: buffer[entry], height: buffer[entry + 1] };
  });
};

test('both frontend index pages reference the official favicon, app icons, touch icon, and manifest', () => {
  for (const app of ['client-app', 'admin-panel']) {
    const html = read(`frontend/${app}/index.html`);
    assert.match(html, /<link rel="icon" href="\/favicon\.ico" sizes="any" \/>/);
    assert.match(html, /<link rel="icon" type="image\/png" sizes="192x192" href="\/gva-logo-192\.png" \/>/);
    assert.match(html, /<link rel="icon" type="image\/png" sizes="512x512" href="\/gva-logo-512\.png" \/>/);
    assert.match(html, /<link rel="apple-touch-icon" sizes="192x192" href="\/gva-logo-192\.png" \/>/);
    assert.match(html, /<link rel="manifest" href="\/manifest\.json" \/>/);
    assert.doesNotMatch(html, /gva-icon-/);
  }
});

test('both manifests reference the official logo icons', () => {
  for (const app of ['client-app', 'admin-panel']) {
    const manifest = JSON.parse(read(`frontend/${app}/public/manifest.json`));
    assert.deepEqual(manifest.icons.map((icon) => icon.src), ['/gva-logo-192.png', '/gva-logo-512.png']);
    assert.deepEqual(manifest.icons.map((icon) => icon.sizes), ['192x192', '512x512']);
    for (const icon of manifest.icons) {
      assert.equal(icon.type, 'image/png');
      assert.equal(icon.purpose, 'any');
    }
    for (const shortcut of manifest.shortcuts || []) {
      assert.equal(shortcut.icons[0].src, '/gva-logo-192.png');
    }
    assert.doesNotMatch(JSON.stringify(manifest), /gva-icon-/);
  }
});

test('App Download popup uses the official logo asset and "Go Viral Ads" copy', () => {
  const component = read('frontend/client-app/src/components/AppDownloadPopup.jsx');
  assert.match(component, /<img\s+src="\/gva-logo\.gif"\s+alt="Go Viral Ads logo"/);
  assert.match(component, /Go Viral Ads in your pocket/);
  assert.match(component, /Download the Go Viral Ads app and manage your plans, tasks and updates wherever you are\./);
  assert.doesNotMatch(component, /GoViralAds/);
  assert.doesNotMatch(component, /viewBox="0 0 24 24" fill="none" aria-hidden="true">\s*<rect x="6" y="2\.5"/);
});

test('client fallback logo and service worker use the official logo assets', () => {
  const login = read('frontend/client-app/src/components/LoginForm.jsx');
  assert.match(login, /const DEFAULT_LOGO_URL = '\/gva-logo-512\.png';/);
  assert.doesNotMatch(login, /gva-icon-/);

  const sw = read('frontend/client-app/public/sw.js');
  assert.match(sw, /const CACHE_NAME = 'goviralads-v4';/);
  assert.match(sw, /icon: '\/gva-logo-192\.png'/);
  assert.match(sw, /badge: '\/gva-logo-192\.png'/);
  assert.match(sw, /'\/favicon\.ico'/);
  assert.match(sw, /'\/gva-logo-192\.png'/);
  assert.match(sw, /'\/gva-logo-512\.png'/);
  assert.doesNotMatch(sw, /gva-icon-/);

  const adminSw = read('frontend/admin-panel/public/sw.js');
  assert.match(adminSw, /const CACHE_NAME = 'gva-admin-v3';/);
  assert.match(adminSw, /'\/favicon\.ico'/);
  assert.match(adminSw, /'\/gva-logo-192\.png'/);
  assert.match(adminSw, /'\/gva-logo-512\.png'/);
  assert.doesNotMatch(adminSw, /gva-icon-/);
});

test('shipped icon files are valid official-logo assets', () => {
  const official = readBuffer('frontend/client-app/public/gva-logo.gif');
  assert.equal(crypto.createHash('sha256').update(official).digest('hex'), OFFICIAL_LOGO_GIF_SHA256);
  assert.equal(official.slice(0, 6).toString(), 'GIF89a');

  for (const app of ['client-app', 'admin-panel']) {
    const icon192 = readBuffer(`frontend/${app}/public/gva-logo-192.png`);
    const icon512 = readBuffer(`frontend/${app}/public/gva-logo-512.png`);
    assert.deepEqual(pngSize(icon192), { width: 192, height: 192 });
    assert.deepEqual(pngSize(icon512), { width: 512, height: 512 });

    // Legacy filenames keep pointing at the official logo so stale cached pages
    // cannot keep rendering the old purple RSS-style placeholder.
    assert.deepEqual(readBuffer(`frontend/${app}/public/gva-icon-192.png`), icon192);
    assert.deepEqual(readBuffer(`frontend/${app}/public/gva-icon-512.png`), icon512);

    const ico = readBuffer(`frontend/${app}/public/favicon.ico`);
    assert.deepEqual(icoSizes(ico), [
      { width: 16, height: 16 },
      { width: 32, height: 32 },
      { width: 48, height: 48 },
    ]);
  }

  assert.ok(exists('frontend/client-app/public/gva-logo.gif'));
});
