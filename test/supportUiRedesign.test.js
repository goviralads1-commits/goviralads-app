'use strict';

// Offline contracts for the Support UI redesign:
//  - Manager AI is the primary Support experience; AI draft approval is a
//    discreet, permission-gated secondary view
//  - Focus selector context is wired to the conversation API (chat + PATCH)
//    and never mixes clients/tasks
//  - Existing routes, deep links, permissions and AI draft workflows remain

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

const tabs = read('frontend/admin-panel/src/components/SupportTabs.jsx');
const tabsCss = read('frontend/admin-panel/src/components/SupportTabs.css');
const shell = read('frontend/admin-panel/src/components/SupportShell.jsx');
const shellCss = read('frontend/admin-panel/src/components/SupportShell.css');
const support = read('frontend/admin-panel/src/pages/Support.jsx');
const planSupport = read('frontend/admin-panel/src/components/PlanSupport.jsx');
const context = read('frontend/admin-panel/src/components/ManagerAiContext.jsx');
const contextCss = read('frontend/admin-panel/src/components/ManagerAiContext.css');
const chat = read('frontend/admin-panel/src/components/ManagerAiChat.jsx');
const chatCss = read('frontend/admin-panel/src/components/ManagerAiChat.css');
const inbox = read('frontend/admin-panel/src/pages/AiInbox.jsx');
const app = read('frontend/admin-panel/src/App.jsx');

test('Support primary tabs put Manager AI first and remove the competing AI Manager tab', () => {
  assert.match(tabs, /\{ key: 'manager', label: 'Manager AI' \}/);
  assert.match(tabs, /\{ key: 'task', label: 'Task Support' \}/);
  assert.match(tabs, /\{ key: 'plan', label: 'Plan Support' \}/);
  assert.doesNotMatch(tabs, /key: 'ai'/);
  assert.doesNotMatch(tabs, /AI Manager/);
  assert.ok(tabs.indexOf("key: 'manager'") < tabs.indexOf("key: 'task'"));
  assert.ok(tabs.indexOf("key: 'task'") < tabs.indexOf("key: 'plan'"));
  assert.match(tabsCss, /\.st-tab-active/);
  assert.match(tabsCss, /@media \(max-width: 640px\)/);
});

test('SupportShell renders one Header, primary tabs and a gated discreet AI Drafts entry', () => {
  assert.match(shell, /<Header title="Support" \/>/);
  assert.match(shell, /<SupportTabs value=\{tab\} onChange=\{onTabChange\} unreadPlan=\{unreadPlan\} \/>/);
  assert.match(shell, /const canAccessAiInbox = permissions\?\.canAccessAiInbox === true;/);
  assert.match(shell, /if \(getPermissions\(\)\?\.canAccessAiInbox !== true\) \{\s*setAiPending\(0\);\s*return;\s*\}/);
  assert.match(shell, /api\.get\('\/admin\/ai-drafts\/counts'\)/);
  assert.match(shell, /window\.addEventListener\('gva-ai-draft-updated'/);
  assert.match(shell, /onTabChange\('ai'\)/);
  assert.match(shell, /AI Drafts/);
  assert.match(shellCss, /\.ss-drafts-link/);
  assert.match(shellCss, /@media \(max-width: 640px\)/);
});

test('Support defaults to Manager AI and keeps task/plan/AI deep links working', () => {
  assert.match(support, /const \[supportTab, setSupportTab\] = useState\('manager'\);/);
  assert.match(support, /import SupportShell from '\.\.\/components\/SupportShell';/);
  assert.doesNotMatch(support, /SupportTabs/);
  // Task deep link opens the task tab and keeps the taskId in the URL so the
  // preloader hand-off remount re-opens the same conversation.
  assert.match(support, /setSupportTab\('task'\);\s*setPendingTaskId\(taskIdFromUrl\);/);
  assert.match(support, /const nextSearch = `\?tab=task&taskId=\$\{encodeURIComponent\(taskIdFromUrl\)\}`;/);
  // Query-driven tab switching still covers every legacy link, bare ?taskId= included.
  assert.match(support, /else if \(tab === 'task' \|\| params\.get\('taskId'\)\) \{/);
  assert.match(support, /if \(taskId\) setPendingTaskId\(taskId\);/);
  // The pending chat open runs immediately instead of inside a timer this same
  // effect cancels when it consumes pendingTaskId.
  assert.match(support, /const taskId = pendingTaskId;\s*setPendingTaskId\(null\); \/\/ Clear to prevent re-triggering\s*openChatByTaskId\(taskId\);/);
  assert.match(support, /if \(tab === 'plan' \|\| inquiryId\) \{/);
  // Plan deep link keeps tab=plan (and inquiryId) in the URL so the deep link
  // survives the preloader hand-off remount and a refresh.
  assert.match(support, /const nextSearch = inquiryId \? `\?tab=plan&inquiryId=\$\{encodeURIComponent\(inquiryId\)\}` : '\?tab=plan';/);
  assert.match(support, /if \(location\.search !== nextSearch\) \{\s*navigate\(`\/support\$\{nextSearch\}`, \{ replace: true \}\);/);
  assert.doesNotMatch(support, /navigate\('\/support', \{ replace: true \}\);/);
  assert.match(support, /else if \(tab === 'ai'\) \{/);
  assert.match(support, /else if \(tab === 'manager'\) \{/);
  // AI draft deep link preserves draftId.
  assert.match(support, /const draftId = params\.get\('draftId'\);/);
  assert.match(support, /`\?tab=ai&draftId=\$\{encodeURIComponent\(draftId\)\}`/);
  // AI draft and Manager AI branches are wrapped by the shared shell.
  assert.match(support, /<SupportShell tab="ai" onTabChange=\{setSupportTab\}>\s*<AiInbox embedded \/>\s*<\/SupportShell>/);
  assert.match(support, /<SupportShell tab="manager" onTabChange=\{setSupportTab\}>\s*<ManagerAiChat onSwitchTab=\{setSupportTab\} \/>\s*<\/SupportShell>/);
  // Task Support client/task/chat views still exist.
  assert.match(support, /==================== LEVEL 1: CLIENT LIST ====================/);
  assert.match(support, /==================== LEVEL 2: TASK LIST ====================/);
  assert.match(support, /==================== LEVEL 3: CHAT VIEW ====================/);
});

test('Plan Support list uses the shared shell while its detail view stays unchanged', () => {
  assert.match(planSupport, /import SupportShell from '\.\/SupportShell';/);
  assert.doesNotMatch(planSupport, /SupportTabs/);
  assert.match(planSupport, /<SupportShell tab="plan" onTabChange=\{onSwitchTab\} unreadPlan=\{unreadCount\}>/);
  assert.match(planSupport, /<Header title="Plan Support" \/>/);
  assert.match(planSupport, /\/admin\/plan-inquiries/);
  assert.match(planSupport, /\/reply/);
  assert.match(planSupport, /\/status/);
});

test('Focus context helper normalizes, links tasks to clients and never mixes records', () => {
  assert.match(context, /export const EMPTY_FOCUS = Object\.freeze\(\{ clientId: null, planId: null, taskId: null \}\);/);
  assert.match(context, /export function normalizeFocus/);
  assert.match(context, /export function hasFocus/);
  assert.match(context, /export function focusPayload/);
  assert.match(context, /export function applyFocusPatch/);
  assert.match(context, /export function useManagerContextData/);
  assert.match(context, /export const FocusBar/);
  // Selecting a task adopts the task client.
  assert.match(context, /if \(task\.clientId && !clientChanged\) \{\s*next\.clientId = task\.clientId;/);
  // Explicit client change is applied before task adoption so it cannot be overridden.
  assert.ok(context.indexOf('if (clientChanged && next.taskId)') < context.indexOf('next.clientId = task.clientId;'));
  // Changing the client clears a task from a different client.
  assert.match(context, /if \(task && task\.clientId !== next\.clientId\) \{\s*next\.taskId = null;/);
  // Focus options are read-only existing admin list endpoints.
  assert.match(context, /api\.get\('\/admin\/assignable-clients'\)/);
  assert.match(context, /api\.get\('\/admin\/plans'\)/);
  assert.match(context, /api\.get\('\/admin\/tasks'\)/);
  assert.doesNotMatch(context, /api\.(post|patch|put|delete)\(/);
  // Context chips open the existing full detail routes in a new tab.
  assert.match(context, /href=\{`\/clients\/\$\{encodeURIComponent\(normalized\.clientId\)\}`\}/);
  assert.match(context, /href=\{`\/plans\/\$\{encodeURIComponent\(normalized\.planId\)\}`\}/);
  assert.match(context, /href=\{`\/tasks\/\$\{encodeURIComponent\(normalized\.taskId\)\}`\}/);
  assert.match(context, /target="_blank"/);
  assert.match(context, /rel="noopener noreferrer"/);
  // Suggestions only offer explicit focus while no focus is selected.
  assert.match(context, /if \(!trimmed \|\| hasFocus\(focus\)\) return \[\];/);
  assert.match(context, /\.slice\(0, 3\)/);
  assert.match(contextCss, /\.fc-selects/);
  assert.match(contextCss, /@media \(max-width: 820px\)/);
});

test('applyFocusPatch lets an explicit client switch win over a previously focused task', () => {
  const vm = require('node:vm');
  const start = context.indexOf('export const EMPTY_FOCUS');
  const end = context.indexOf('export function useManagerContextData');
  assert.ok(start > -1 && end > start, 'pure focus helpers must be extractable');
  const helperSource = context.slice(start, end).replace(/export\s+/g, '');
  const sandbox = {};
  vm.runInNewContext(`${helperSource}\nthis.helpers = { EMPTY_FOCUS, normalizeFocus, applyFocusPatch };`, sandbox);
  const { EMPTY_FOCUS, applyFocusPatch } = sandbox.helpers;
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const data = {
    tasks: [
      { id: 't1', clientId: 'c2' },
      { id: 't2', clientId: 'c1' },
      { id: 't4', clientId: null },
    ],
  };
  const focusedTask = { clientId: 'c2', planId: null, taskId: 't1' };
  const clientOnly = { clientId: 'c3', planId: null, taskId: null };

  // Regression: switching the client while its task is focused must switch cleanly
  // instead of snapping back to the previous client through task adoption.
  assert.deepEqual(plain(applyFocusPatch(focusedTask, { clientId: 'c3' }, data)), { clientId: 'c3', planId: null, taskId: null });
  assert.deepEqual(plain(applyFocusPatch(focusedTask, { clientId: null }, data)), { clientId: null, planId: null, taskId: null });
  // Selecting a task alone still adopts the task's client.
  assert.deepEqual(plain(applyFocusPatch(clientOnly, { taskId: 't2' }, data)), { clientId: 'c1', planId: null, taskId: 't2' });
  // An unassigned task clears the client; an explicit client drops the unassigned task.
  assert.deepEqual(plain(applyFocusPatch(clientOnly, { taskId: 't4' }, data)), { clientId: null, planId: null, taskId: 't4' });
  assert.deepEqual(plain(applyFocusPatch(EMPTY_FOCUS, { clientId: 'c1', taskId: 't4' }, data)), { clientId: 'c1', planId: null, taskId: null });
  // Explicit client + task in one patch stays linked only when they match.
  assert.deepEqual(plain(applyFocusPatch(EMPTY_FOCUS, { clientId: 'c1', taskId: 't2' }, data)), { clientId: 'c1', planId: null, taskId: 't2' });
  assert.deepEqual(plain(applyFocusPatch(EMPTY_FOCUS, { clientId: 'c1', taskId: 't1' }, data)), { clientId: 'c1', planId: null, taskId: null });
  // Plan changes never disturb client/task linkage.
  assert.deepEqual(plain(applyFocusPatch(focusedTask, { planId: 'p1' }, data)), { clientId: 'c2', planId: 'p1', taskId: 't1' });
});

test('Manager AI chat persists Focus on the conversation and sends it with every follow-up', () => {
  // Focus is sent on chat: explicit null for existing conversations, omitted for an empty new chat.
  assert.match(chat, /payload\.context = hasFocus\(focusForSend\) \? focusPayload\(focusForSend\) : null;/);
  assert.match(chat, /const payload = \{ message: text \};/);
  // Existing conversation focus changes PATCH the conversation context.
  assert.match(chat, /\$\{MANAGER_BASE\}\/conversations\/\$\{encodeURIComponent\(conversationId\)\}\/context/);
  assert.match(chat, /\{ context: focusPayload\(next\) \}/);
  // Switching conversations restores saved focus; new chat clears it.
  assert.match(chat, /const stored = response\.data\?\.conversation\s*\?\s*normalizeFocus\(response\.data\.conversation\.context\)/);
  assert.match(chat, /focusSeqRef\.current \+= 1;/);
  assert.match(chat, /setFocus\(\{ \.\.\.EMPTY_FOCUS \}\);/);
  // Sending is blocked while a focus update is in flight.
  assert.match(chat, /if \(!text \|\| sending \|\| savingFocus\) return;/);
  // Focus errors revert the optimistic selection.
  assert.match(chat, /setFocus\(previous\);/);
  assert.match(chat, /setFocusError\(safeErrorMessage\(err, 'Unable to update focus for this conversation'\)\);/);
  // Compact info popover carries the read-only notice.
  assert.match(chat, /aria-label="About Manager AI"/);
  assert.match(chat, /showInfo/);
  assert.match(chatCss, /\.ma-info-pop/);
  assert.match(chatCss, /\.ma-info-btn/);
  // No raw HTML rendering.
  assert.doesNotMatch(chat, /dangerouslySetInnerHTML/);
  assert.doesNotMatch(context, /dangerouslySetInnerHTML/);
});

test('AI Drafts embedded view keeps its tab query and uses compact status/action UI', () => {
  // Embedded search params preserve tab=ai and optional draftId.
  assert.match(inbox, /if \(embedded\) next\.tab = 'ai';/);
  assert.match(inbox, /const updateSearchParams = useCallback\(\(\{ draftId \} = \{\}\) => \{/);
  assert.doesNotMatch(inbox, /setSearchParams\(\{ draftId: firstId \}/);
  assert.doesNotMatch(inbox, /setSearchParams\(id \? \{ draftId: id \} : \{\}/);
  assert.doesNotMatch(inbox, /setSearchParams\(\{\}, \{ replace: true \}\)/);
  assert.equal((inbox.match(/updateSearchParams\(/g) || []).length >= 4, true);
  // Embedded filter controls size to content so their labels never clip on a phone.
  assert.equal((inbox.match(/embedded \? 'flex-none' : 'flex-1 sm:flex-none'/g) || []).length >= 2, true);
  // Compact status chips + safety info popover.
  assert.match(inbox, /Compact status filters/);
  assert.match(inbox, /Compact safety hint with \(i\) details/);
  assert.match(inbox, /setShowSafetyInfo\(v => !v\)/);
  assert.match(inbox, /Nothing is sent automatically\./);
  assert.match(inbox, /Approve &amp; Send/);
  // Existing draft review logic and endpoints remain.
  for (const label of ['Pending AI Replies', 'Delivery Failed', 'Approved / Delivered']) {
    assert.ok(inbox.includes(label), `summary label ${label} must stay`);
  }
  for (const endpoint of ['/admin/ai-drafts/counts', '/admin/ai-drafts', '/audit', '/approve', '/edit-approve', '/reject', '/retry-delivery']) {
    assert.ok(inbox.includes(endpoint), `AiInbox must keep ${endpoint}`);
  }
  assert.match(inbox, /api\.get\('\/admin\/me\/permissions'\)/);
  assert.match(inbox, /res\.data\?\.canAccessAiInbox === true \? 'allowed' : 'denied'/);
  assert.doesNotMatch(inbox, /dangerouslySetInnerHTML/);
  assert.doesNotMatch(inbox, /openai|OPENAI_API_KEY|apiKey|api_key/i);
  assert.doesNotMatch(inbox, /['"`]\/client\//);
});

test('existing context detail routes and legacy AI inbox redirect are preserved', () => {
  assert.match(app, /path="\/clients\/:clientId"/);
  assert.match(app, /path="\/tasks\/:taskId"/);
  assert.match(app, /path="\/plans\/:planId"/);
  assert.match(app, /const LegacyAiInboxRedirect = \(\) => \{[\s\S]*?'\/support\?tab=ai'/);
  assert.match(app, /<Route path="\/ai-inbox" element=\{<LegacyAiInboxRedirect \/>\} \/>/);
});

test('no Manager AI Focus UI or API wiring leaks into the client app', () => {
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
        assert.doesNotMatch(content, /ManagerAi|ai-manager|ManagerAiContext|SupportShell/i, `${full} must not reference admin Support AI`);
      }
    }
  }
});
