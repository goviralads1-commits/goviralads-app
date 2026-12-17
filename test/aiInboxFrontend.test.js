'use strict';

// Offline contracts for the Phase 2 Admin AI Approval Inbox frontend:
//  - AI Inbox route is ADMIN-protected and only exists in the admin panel
//  - Navigation entry + pending badge are gated strictly by canAccessAiInbox
//  - No client-facing AI chat surface exists
//  - The page never renders raw HTML or calls client messaging endpoints directly

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

const header = read('frontend/admin-panel/src/components/Header.jsx');
const app = read('frontend/admin-panel/src/App.jsx');
const inbox = read('frontend/admin-panel/src/pages/AiInbox.jsx');
const notificationsPage = read('frontend/admin-panel/src/pages/Notifications.jsx');
const clientApp = read('frontend/client-app/src/App.jsx');

test('admin /ai-inbox route is protected and lazy-loads the AI Inbox page', () => {
  assert.match(app, /const AiInbox = lazyWithReload\(\(\) => import\('\.\/pages\/AiInbox'\)\);/);
  assert.match(
    app,
    /<Route path="\/ai-inbox" element=\{\s*<ProtectedRoute allowedRoles=\{\['ADMIN'\]\}>\s*<AiInbox \/>\s*<\/ProtectedRoute>\s*\} \/>/
  );
});

test('AI Inbox navigation entry and badge are rendered only when canAccessAiInbox is true', () => {
  assert.match(header, /const canAccessAiInbox = permissions\?\.canAccessAiInbox === true;/);
  const navStart = header.indexOf('admin-main-nav');
  assert.ok(navStart > 0, 'main nav must exist');
  const navBlock = header.slice(navStart, header.indexOf('</nav>', navStart));
  assert.match(
    navBlock,
    /\.\.\.\(canAccessAiInbox \? \[\{ to: '\/ai-inbox', label: 'AI Inbox',[^\]]*badge: aiPendingCount \}\] : \[\]\)/
  );
  // Badge fetch is guarded by the same strict flag.
  assert.match(header, /if \(getPermissions\(\)\?\.canAccessAiInbox !== true\) \{\s*setAiPendingCount\(0\);\s*return;\s*\}/);
  assert.match(header, /api\.get\('\/admin\/ai-drafts\/counts'\)/);
});

test('AI draft notifications deep-link to the admin inbox', () => {
  assert.match(
    header,
    /if \(entityType === 'AI_DRAFT' \|\| notif\.type === 'AI_DRAFT_READY'\) \{\s*navigate\(entityId \? `\/ai-inbox\?draftId=\$\{encodeURIComponent\(entityId\)\}` : '\/ai-inbox'\);/
  );
  assert.match(
    notificationsPage,
    /if \(entityType === 'AI_DRAFT' \|\| notification\.type === 'AI_DRAFT_READY'\) \{\s*navigate\(entityId \? `\/ai-inbox\?draftId=\$\{encodeURIComponent\(entityId\)\}` : '\/ai-inbox'\);/
  );
});

test('AI Inbox page double-checks Main Admin permission and stays on admin review APIs', () => {
  assert.match(inbox, /api\.get\('\/admin\/me\/permissions'\)/);
  assert.match(inbox, /res\.data\?\.canAccessAiInbox === true \? 'allowed' : 'denied'/);
  for (const endpoint of ['/admin/ai-drafts/counts', '/admin/ai-drafts', '/audit', '/approve', '/edit-approve', '/reject', '/retry-delivery']) {
    assert.ok(inbox.includes(endpoint), `AiInbox must use ${endpoint}`);
  }
  // Never renders unescaped HTML and never talks to client chat endpoints directly.
  assert.doesNotMatch(inbox, /dangerouslySetInnerHTML/);
  assert.doesNotMatch(inbox, /['"`]\/client\//);
  assert.doesNotMatch(inbox, /openai|OPENAI_API_KEY|apiKey|api_key/i);
});

test('no client-facing AI chat or AI inbox surface exists', () => {
  assert.doesNotMatch(clientApp, /ai-inbox|AiInbox|ai-drafts|AI Approval Inbox/i);
  const clientSrc = path.join(root, 'frontend', 'client-app', 'src');
  const stack = [clientSrc];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (/\.(js|jsx|ts|tsx)$/.test(entry.name)) {
        const content = fs.readFileSync(full, 'utf8');
        assert.doesNotMatch(content, /ai-inbox|ai-drafts|AiInbox/i, `${full} must not reference the AI inbox`);
      }
    }
  }
});
