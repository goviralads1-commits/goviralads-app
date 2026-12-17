// Wiring checks for the signup notification Review button deep link.
// The email URL must open the protected Admin Panel Pending Clients view for
// the exact client id, survive the login redirect, and never expose approval
// as a public action.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (relativePath) => fs.readFileSync(path.join(__dirname, relativePath), 'utf8');

const authSource = read('../src/routes/auth.js');
const appSource = read('../frontend/admin-panel/src/App.jsx');
const loginSource = read('../frontend/admin-panel/src/components/LoginForm.jsx');
const dashboardSource = read('../frontend/admin-panel/src/pages/Dashboard.jsx');

test('email Review URL targets the protected dashboard pending view with the client id', () => {
  const registerHandler = authSource.slice(0, authSource.indexOf("router.post('/login'"));
  assert.match(registerHandler, /const buildPendingClientReviewUrl = \(clientId\) =>/);
  const buildStart = registerHandler.indexOf('const buildPendingClientReviewUrl');
  const buildExpr = registerHandler.slice(buildStart, registerHandler.indexOf(';', buildStart));
  assert.match(buildExpr, /\/dashboard\?section=pending&clientId=\$\{encodeURIComponent\(String\(clientId\)\)\}/);
  assert.match(registerHandler, /adminUrl: buildPendingClientReviewUrl\(user\._id\)/);
  // The URL builder never encodes an approval or rejection action.
  assert.doesNotMatch(buildExpr, /approve|reject/i);
  assert.doesNotMatch(registerHandler, /router\.post\('\/pending-clients/);
});

test('Admin Panel /dashboard route stays ADMIN-protected', () => {
  const start = appSource.indexOf('<Route path="/dashboard"');
  const end = appSource.indexOf('<Route path="/clients"', start);
  assert.ok(start > 0 && end > start, 'dashboard route must exist');
  const dashboardRoute = appSource.slice(start, end);
  assert.match(dashboardRoute, /ProtectedRoute allowedRoles=\{\['ADMIN'\]\}/);
  assert.match(dashboardRoute, /<Dashboard \/>/);
  assert.doesNotMatch(appSource, /<Route path="[^"]*(approve|reject)[^"]*"/i);
});

test('unauthenticated Review link keeps the full pending URL through login', () => {
  // ProtectedRoute stores pathname + search before redirecting to /login.
  assert.match(appSource, /const intendedUrl = location\.pathname \+ location\.search;/);
  assert.match(appSource, /sessionStorage\.setItem\('intendedUrl', intendedUrl\);/);
  assert.match(appSource, /return <Navigate to="\/login" replace \/>;/);
  // LoginForm restores that exact URL after a successful ADMIN login.
  assert.match(loginSource, /const intendedUrl = sessionStorage\.getItem\('intendedUrl'\);/);
  assert.match(loginSource, /sessionStorage\.removeItem\('intendedUrl'\);/);
  assert.match(loginSource, /const targetUrl = \(intendedUrl && intendedUrl !== '\/login' && intendedUrl !== '\/'\)/);
  assert.match(loginSource, /navigate\(targetUrl\);/);
  assert.match(loginSource, /user\.role !== 'ADMIN'/);
});

test('Dashboard opens Pending Clients and highlights the linked client card', () => {
  assert.match(dashboardSource, /import \{ useNavigate, useSearchParams \} from 'react-router-dom';/);
  assert.match(dashboardSource, /const \[searchParams\] = useSearchParams\(\);/);
  assert.match(dashboardSource, /const linkedSection = searchParams\.get\('section'\);/);
  assert.match(dashboardSource, /const linkedPendingClientId = \(searchParams\.get\('clientId'\) \|\| ''\)\.trim\(\);/);
  assert.match(dashboardSource, /useState\(\(\) => \(linkedSection === 'pending' \? 'pending' : 'updates'\)\)/);
  assert.match(dashboardSource, /if \(linkedSection === 'pending'\) setActiveSection\('pending'\);/);
  assert.match(dashboardSource, /id=\{`pending-client-\$\{client\.id\}`\}/);
  assert.match(dashboardSource, /data-client-id=\{client\.id\}/);
  assert.match(dashboardSource, /const isLinkedClient = Boolean\(linkedPendingClientId\) && String\(client\.id\) === linkedPendingClientId;/);
  assert.match(dashboardSource, /scrollIntoView\(\{ behavior: 'smooth', block: 'center' \}\)/);
  // The existing review actions stay on the same admin-only endpoints.
  assert.match(dashboardSource, /onClick=\{\(\) => handleApproveClient\(client\.id\)\}/);
  assert.match(dashboardSource, /onClick=\{\(\) => handleRejectClient\(client\.id\)\}/);
  assert.match(dashboardSource, /api\.post\(`\/admin\/pending-clients\/\$\{clientId\}\/approve`\)/);
  assert.match(dashboardSource, /api\.post\(`\/admin\/pending-clients\/\$\{clientId\}\/reject`\)/);
});
