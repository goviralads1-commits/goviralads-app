'use strict';

// Offline contracts for Admin Panel main navigation:
//  - Clients, Client Notifications, and User Manager are visible outside the profile dropdown
//  - My Profile and existing dropdown items remain intact
//  - User Manager reliably opens the User Manager view inside the existing Profile page
//  - Existing ADMIN-protected routes stay unchanged

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

const header = read('frontend/admin-panel/src/components/Header.jsx');
const profile = read('frontend/admin-panel/src/pages/Profile.jsx');
const app = read('frontend/admin-panel/src/App.jsx');

const navStart = header.indexOf('<nav className="admin-main-nav"');
const mainNav = navStart >= 0
  ? header.slice(navStart, header.indexOf('</nav>', navStart))
  : '';
const profileMenuStart = header.indexOf('{/* Profile Menu */}');
const profileMenuEnd = header.indexOf('handleLogout', profileMenuStart);
const profileMenu = header.slice(profileMenuStart, profileMenuEnd);

test('Admin main navigation exposes Clients, Client Notifications, and User Manager outside the profile dropdown', () => {
  assert.ok(mainNav.length > 0, 'main nav must exist');
  assert.match(mainNav, /to: '\/clients', label: 'Clients'/);
  assert.match(mainNav, /to: '\/client-notifications', label: 'Client Notifications'/);
  assert.match(mainNav, /to: '\/profile', state: \{ activeTab: 'users' \}, label: 'User Manager'/);
  assert.match(mainNav, /aria-label="Admin main navigation"/);
  // Navigation is rendered in the header before the profile menu block.
  assert.ok(navStart > 0 && navStart < profileMenuStart);
  // Desktop inline nav plus responsive mobile row.
  assert.match(header, /@media \(max-width: 900px\)/);
  assert.match(header, /overflow-x: auto/);
});

test('Moved items are removed from the profile dropdown while My Profile and existing menu items remain', () => {
  assert.doesNotMatch(profileMenu, /to="\/client-notifications"/);
  assert.match(profileMenu, /to="\/profile"/);
  assert.match(profileMenu, /My Profile/);
  ['/orders', '/settings', '/employees', '/earnings', '/earnings-redeems', '/billing', '/credit-plans', '/legal-pages'].forEach((route) => {
    assert.ok(profileMenu.includes(`to="${route}"`), `profile dropdown keeps ${route}`);
  });
  assert.match(profileMenu, /handlePushToggle/);
  assert.match(header.slice(profileMenuStart), /handleLogout/);
});

test('User Manager opens the existing Profile User Manager view even when Profile is already mounted', () => {
  assert.match(profile, /const resolveProfileView = \(loc\) => \(\s*loc\?\.state\?\.activeTab === 'users' \? 'userManager' : 'myProfile'\s*\);/);
  assert.match(profile, /useState\(\(\) => resolveProfileView\(location\)\)/);
  assert.match(profile, /useEffect\(\(\) => \{\s*setActiveView\(resolveProfileView\(location\)\);\s*\}, \[location\]\);/);
});

test('Clients, Client Notifications, and Profile routes remain ADMIN-protected', () => {
  assert.match(app, /<Route path="\/clients" element=\{\s*<ProtectedRoute allowedRoles=\{\['ADMIN'\]\}>\s*<Clients \/>/);
  assert.match(app, /<Route path="\/clients\/:clientId" element=\{\s*<ProtectedRoute allowedRoles=\{\['ADMIN'\]\}>\s*<ClientDetail \/>/);
  assert.match(app, /<Route path="\/client-notifications" element=\{\s*<ProtectedRoute allowedRoles=\{\['ADMIN'\]\}>\s*<ClientNotifications \/>/);
  assert.match(app, /<Route path="\/profile" element=\{\s*<ProtectedRoute allowedRoles=\{\['ADMIN'\]\}>\s*<Profile \/>/);
});
