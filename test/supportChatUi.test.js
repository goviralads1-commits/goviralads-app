'use strict';

// Offline contracts for the final Admin Support chat UI improvements:
//  - A: the three Support composers auto-grow with the typed text, stop at a
//    sensible cap and scroll inside, reset to their minimum once sent, keep the
//    send button bottom-aligned and never introduce horizontal overflow
//  - B: Plan Support and Task Support chat headers expose a Full View toggle that
//    only adds a class to the existing chat root, so history, the unsent draft,
//    scrolling, close/minimise and navigation keep working
//  - C: the change is UI-only - no API, database, prompt, permission or budget
//    surface is touched

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');
const srcDir = 'frontend/admin-panel/src';

const growSource = read(`${srcDir}/components/chat/composerGrow.js`);
const fullViewSource = read(`${srcDir}/components/chat/useChatFullView.js`);
const toggleSource = read(`${srcDir}/components/chat/FullViewToggle.jsx`);
const support = read(`${srcDir}/pages/Support.jsx`);
const planSupport = read(`${srcDir}/components/PlanSupport.jsx`);
const managerChat = read(`${srcDir}/components/ManagerAiChat.jsx`);
const chatCss = read(`${srcDir}/components/ManagerAiChat.css`);
const styleCss = read(`${srcDir}/style.css`);

// Load composerGrow.js as a plain script: it only imports useEffect from React,
// so stripping the module keywords is enough to exercise the real functions.
function loadComposerGrow({ innerHeight = 900, visualViewportHeight = 0 } = {}) {
  const source = growSource
    .replace(/^import .*$/gm, '')
    .replace(/^export (const|function) /gm, '$1 ');
  const sandbox = {
    useEffect: () => {},
    window: {
      innerHeight,
      addEventListener: () => {},
      removeEventListener: () => {},
      getComputedStyle: (el) => el.__computed || { borderTopWidth: '1px', borderBottomWidth: '1px' },
    },
    computed: null,
  };
  if (visualViewportHeight) sandbox.window.visualViewport = { height: visualViewportHeight };
  vm.createContext(sandbox);
  vm.runInNewContext(`${source}\nthis.api = { computeGrowHeight, computeLimitBottom, shrinkToFit, applyAutoGrow, COMPOSER_MIN_HEIGHT, COMPOSER_MAX_HEIGHT, COMPOSER_VIEWPORT_RATIO, COMPOSER_VIEWPORT_FLOOR };`, sandbox);
  return { ...sandbox.api, window: sandbox.window };
}

// A textarea fake that reports real geometry, so the fit-to-viewport loop can run offline.
function measurable({ scrollHeight = 400, hostBottom, elTop = 400, nav = null, closest = true }) {
  const el = {
    scrollHeight,
    style: {},
    getBoundingClientRect: () => ({ top: elTop, bottom: elTop + 140, height: 140 }),
  };
  const host = { getBoundingClientRect: () => ({ bottom: hostBottom }) };
  el.parentElement = host;
  if (closest) {
    el.closest = (selector) => {
      if (selector === '.gva-chat-root') {
        return nav ? { querySelector: (s) => (s === ':scope > nav' ? nav : null) } : null;
      }
      return selector === '.gva-composer-bar, .ma-composer' ? host : null;
    };
  }
  return el;
}

test('computeGrowHeight grows with the content and clamps to the cap', () => {
  const { computeGrowHeight } = loadComposerGrow();
  // One short line stays at the minimum height.
  assert.deepEqual({ ...computeGrowHeight({ scrollHeight: 20, borders: 2, minHeight: 44, maxHeight: 140 }) }, { height: 44, capped: false });
  // Several lines grow exactly to their natural height.
  assert.deepEqual({ ...computeGrowHeight({ scrollHeight: 90, borders: 2, minHeight: 44, maxHeight: 140 }) }, { height: 92, capped: false });
  // Past the cap the box stops growing and reports it must scroll inside.
  assert.deepEqual({ ...computeGrowHeight({ scrollHeight: 400, borders: 2, minHeight: 44, maxHeight: 140 }) }, { height: 140, capped: true });
});

test('computeGrowHeight keeps a usable cap on short viewports', () => {
  const { computeGrowHeight, COMPOSER_VIEWPORT_RATIO, COMPOSER_VIEWPORT_FLOOR } = loadComposerGrow();
  assert.equal(COMPOSER_VIEWPORT_RATIO, 0.3);
  assert.equal(COMPOSER_VIEWPORT_FLOOR, 96);
  // 500px viewport -> 150px ratio cap, above the 140px composer cap.
  assert.equal(computeGrowHeight({ scrollHeight: 500, minHeight: 44, maxHeight: 140, viewportHeight: 500 }).height, 140);
  // 390px viewport -> 117px cap, so the composer never eats a phone screen.
  const phone = computeGrowHeight({ scrollHeight: 500, minHeight: 44, maxHeight: 140, viewportHeight: 390 });
  assert.equal(phone.height, 117);
  assert.equal(phone.capped, true);
  // The viewport clamp never drops below the floor or the minimum height.
  assert.equal(computeGrowHeight({ scrollHeight: 500, minHeight: 44, maxHeight: 140, viewportHeight: 200 }).height, 96);
  assert.equal(computeGrowHeight({ scrollHeight: 10, minHeight: 44, maxHeight: 140, viewportHeight: 200 }).height, 44);
});

test('computeGrowHeight falls back to the shared defaults for missing input', () => {
  const { computeGrowHeight, COMPOSER_MIN_HEIGHT, COMPOSER_MAX_HEIGHT } = loadComposerGrow();
  assert.equal(COMPOSER_MIN_HEIGHT, 44);
  assert.equal(COMPOSER_MAX_HEIGHT, 140);
  assert.deepEqual({ ...computeGrowHeight() }, { height: 44, capped: false });
  assert.deepEqual({ ...computeGrowHeight({ scrollHeight: 999 }) }, { height: 140, capped: true });
  // Garbage values must not produce NaN or a zero-height composer.
  assert.equal(computeGrowHeight({ scrollHeight: 'abc', minHeight: -5, maxHeight: null, borders: NaN }).height, 44);
});

test('applyAutoGrow releases, measures and writes the height back', () => {
  const { applyAutoGrow } = loadComposerGrow();
  const writes = [];
  const el = {
    scrollHeight: 120,
    style: {
      set height(value) { writes.push(value); },
      get height() { return '200px'; },
    },
  };
  const result = applyAutoGrow(el, { minHeight: 44, maxHeight: 140 });
  // First released to auto so a tall box can shrink back down, then set explicitly.
  assert.deepEqual(writes, ['auto', '122px']);
  assert.deepEqual({ ...result }, { height: 122, capped: false });
  assert.equal(el.style.overflowY, 'hidden');
});

test('applyAutoGrow enables inner scrolling once capped and shrinks after send', () => {
  const { applyAutoGrow } = loadComposerGrow({ innerHeight: 900 });
  const capped = { scrollHeight: 600, style: {} };
  assert.deepEqual({ ...applyAutoGrow(capped, { minHeight: 44, maxHeight: 140 }) }, { height: 140, capped: true });
  assert.equal(capped.style.height, '140px');
  assert.equal(capped.style.overflowY, 'auto');
  // The moment the composer is emptied (message sent) it returns to the minimum.
  const emptied = { scrollHeight: 20, style: {} };
  assert.deepEqual({ ...applyAutoGrow(emptied, { minHeight: 44, maxHeight: 140 }) }, { height: 44, capped: false });
  assert.equal(emptied.style.height, '44px');
  assert.equal(emptied.style.overflowY, 'hidden');
});

test('applyAutoGrow ignores missing or non-textarea targets', () => {
  const { applyAutoGrow } = loadComposerGrow();
  assert.equal(applyAutoGrow(null), null);
  assert.equal(applyAutoGrow(undefined), null);
  assert.equal(applyAutoGrow({}), null);
});

test('computeLimitBottom stops at the visible bottom navigation, else the viewport', () => {
  const { computeLimitBottom } = loadComposerGrow();
  // No navigation on screen (Task Support, or Full View where it is hidden).
  assert.equal(computeLimitBottom({ viewportHeight: 844, navTop: 0, navHeight: 0 }), 844);
  // A visible fixed bottom bar wins: the composer must sit above it.
  assert.equal(computeLimitBottom({ viewportHeight: 626, navTop: 554, navHeight: 72 }), 554);
  // The edge is the usable area itself, never a shortened version of it: a composer bar
  // already sits flush on it, and an invented margin would cancel every grown row.
  assert.equal(computeLimitBottom({ viewportHeight: 900, navTop: 828, navHeight: 72 }), 828);
  // Nothing measurable means no clamp at all.
  assert.equal(computeLimitBottom({ viewportHeight: 0, navTop: 0, navHeight: 0 }), 0);
  assert.equal(computeLimitBottom(), 0);
});

test('shrinkToFit takes back only the overlap and never the minimum row', () => {
  const { shrinkToFit } = loadComposerGrow();
  // Sitting exactly on the edge is not an overlap.
  assert.deepEqual({ ...shrinkToFit({ height: 140, barBottom: 554, limitBottom: 554, minHeight: 44 }) }, { height: 140, excess: 0, adjusted: false });
  assert.deepEqual({ ...shrinkToFit({ height: 140, barBottom: 500, limitBottom: 554, minHeight: 44 }) }, { height: 140, excess: 0, adjusted: false });
  assert.deepEqual({ ...shrinkToFit({ height: 140, barBottom: 636, limitBottom: 554, minHeight: 44 }) }, { height: 58, excess: 82, adjusted: true });
  // A composer can never be squeezed below its single readable row.
  assert.equal(shrinkToFit({ height: 140, barBottom: 900, limitBottom: 554, minHeight: 44 }).height, 44);
  // Missing or bogus measurements leave the height alone.
  assert.deepEqual({ ...shrinkToFit({ height: 120, barBottom: NaN, limitBottom: 554 }) }, { height: 120, excess: 0, adjusted: false });
  assert.deepEqual({ ...shrinkToFit({ height: 120, barBottom: 900, limitBottom: 0 }) }, { height: 120, excess: 0, adjusted: false });
});

test('applyAutoGrow keeps the send button inside the usable viewport on short screens', () => {
  const { applyAutoGrow } = loadComposerGrow({ innerHeight: 626 });
  // Reproduce the live Plan Support case: the tall wrapped header pushes the composer
  // bar to 636 while the fixed navigation starts at 554.
  const nav = {
    getBoundingClientRect: () => ({ top: 554, height: 72 }),
    __computed: { display: 'block', visibility: 'visible' },
  };
  const el = measurable({ hostBottom: 636, nav });
  const result = applyAutoGrow(el, { minHeight: 44, maxHeight: 140 });
  assert.ok(result.height < 140, `composer must shrink below the cap, got ${result.height}`);
  assert.ok(result.height >= 44, `composer must keep its minimum row, got ${result.height}`);
  assert.equal(el.style.height, `${result.height}px`);
  // The box stopped growing before its content, so the text scrolls inside it.
  assert.equal(result.capped, true);
  assert.equal(el.style.overflowY, 'auto');
});

test('applyAutoGrow leaves a composer alone when the viewport has room', () => {
  const { applyAutoGrow } = loadComposerGrow({ innerHeight: 900 });
  const el = measurable({ hostBottom: 636, nav: { getBoundingClientRect: () => ({ top: 828, height: 72 }), __computed: { display: 'block' } } });
  assert.equal(applyAutoGrow(el, { minHeight: 44, maxHeight: 140 }).height, 140);
  // The healthy desktop case: the bar ends exactly on the navigation edge, so growth
  // must stay untouched - this is what must never be mistaken for an overflow.
  const flush = measurable({ hostBottom: 828, nav: { getBoundingClientRect: () => ({ top: 828, height: 72 }), __computed: { display: 'block' } } });
  assert.deepEqual({ ...applyAutoGrow(flush, { minHeight: 44, maxHeight: 140 }) }, { height: 140, capped: true });
  // Full View hides the navigation, so only the viewport edge applies.
  const hidden = measurable({ hostBottom: 636, nav: { getBoundingClientRect: () => ({ top: 554, height: 72 }), __computed: { display: 'none' } } });
  assert.equal(applyAutoGrow(hidden, { minHeight: 44, maxHeight: 140 }).height, 140);
});

test('the fit logic reads the real composer host and the chat root navigation', () => {
  assert.match(growSource, /closest\('\.gva-composer-bar, \.ma-composer'\)/);
  assert.match(growSource, /closest\('\.gva-chat-root'\)/);
  assert.match(growSource, /querySelector\(':scope > nav'\)/);
  // A hidden navigation (Full View) must not clamp the composer.
  assert.match(growSource, /navStyles\.display !== 'none'/);
  // The visual viewport is the reference, so a keyboard shortens the usable area.
  assert.match(growSource, /window\.visualViewport/);
});

test('all three Support composers are wired to the shared auto-grow hook', () => {
  for (const [name, source] of [['Support.jsx', support], ['PlanSupport.jsx', planSupport], ['ManagerAiChat.jsx', managerChat]]) {
    assert.match(source, /useAutoGrowTextarea\(/, `${name} must auto-grow its composer`);
    assert.match(source, /from '.*chat\/composerGrow'/, `${name} must import the shared hook`);
    assert.match(source, /gva-composer-grow/, `${name} composer needs the overflow guards`);
    // rows={1} is what lets a released textarea rest on a single line: with the
    // default rows=2 an empty composer would already be two lines tall.
    assert.match(source, /rows=\{1\}/, `${name} composer must start on one row`);
    assert.doesNotMatch(source, /rows=\{[2-9]\}/, `${name} composer must not start on multiple rows`);
  }
  // None of the composers may be dragged bigger by hand (Manager AI sets it in CSS).
  assert.match(support, /resize: 'none'/);
  assert.match(planSupport, /resize: 'none'/);
  assert.match(chatCss, /\.ma-input\s*\{[\s\S]*?resize: none;/);
  // Every composer textarea is bound to the ref the hook measures.
  assert.match(support, /<textarea ref=\{composerInputRef\}/);
  assert.match(planSupport, /<textarea[\s\S]{0,80}ref=\{composerRef\}/);
  assert.match(managerChat, /ref=\{inputRef\}/);
});

test('Enter sends and Shift+Enter adds a newline in every Support composer', () => {
  for (const [name, source] of [['Support.jsx', support], ['PlanSupport.jsx', planSupport], ['ManagerAiChat.jsx', managerChat]]) {
    assert.equal((source.match(/e\.key === 'Enter' && !e\.shiftKey|event\.key === 'Enter' && !event\.shiftKey/g) || []).length, 1, `${name} must keep exactly one Enter rule`);
    assert.match(source, /preventDefault\(\)/, `${name} must block the raw newline on send`);
    // The intent is discoverable, so the behaviour never feels accidental.
    assert.match(source, /title="Enter sends .* · Shift\+Enter starts a new line"/, `${name} composer must document Enter / Shift+Enter`);
  }
});

test('composers are capped, border-box sized and cannot overflow horizontally', () => {
  for (const [name, source] of [['Support.jsx task composer', support], ['PlanSupport.jsx composer', planSupport]]) {
    assert.match(source, /minHeight: '44px', maxHeight: '140px'/, `${name} must grow from 44px to 140px`);
    assert.match(source, /boxSizing: 'border-box'/, `${name} must include padding in its declared height`);
  }
  assert.match(managerChat, /useAutoGrowTextarea\(inputRef, input, 42, 140\)/);
  assert.match(styleCss, /\.gva-composer-grow\s*\{[\s\S]*?box-sizing: border-box;[\s\S]*?min-width: 0;[\s\S]*?max-width: 100%;[\s\S]*?overflow-y: hidden;/);
  // The Plan Support composer row keeps the send button bottom-aligned as the box grows.
  assert.match(planSupport, /alignItems: 'flex-end'/);
  // Task Support keeps the shared mobile row-stacking classes.
  assert.match(support, /className="gva-composer-row gva-chat-col"/);
  assert.match(support, /gva-composer-input gva-composer-grow/);
  assert.match(planSupport, /className="gva-composer-bar"/);
});

test('Plan Support and Task Support chat headers expose a Full View toggle', () => {
  for (const [name, source] of [['Support.jsx', support], ['PlanSupport.jsx', planSupport]]) {
    assert.match(source, /import FullViewToggle from '.*chat\/FullViewToggle';/, `${name} must render the toggle`);
    assert.match(source, /import useChatFullView from '.*chat\/useChatFullView';/, `${name} must own full-view state`);
    assert.match(source, /<FullViewToggle fullView=\{fullView\} onToggle=\{toggleFullView\} \/>/, `${name} must wire the toggle`);
    assert.match(source, /const chatRootRef = useRef\(null\);/, `${name} needs a chat root ref`);
    assert.match(source, /useChatFullView\(chatRootRef\)/);
    assert.match(source, /className=\{`gva-chat-root/);
  }
  // The toggle sits in the conversation header, ahead of the scrolling messages -
  // never inside the message list itself.
  assert.match(support, /<FullViewToggle fullView=\{fullView\} onToggle=\{toggleFullView\} \/>[\s\S]*?<div ref=\{scrollContainerRef\}/);
  assert.match(planSupport, /<FullViewToggle fullView=\{fullView\} onToggle=\{toggleFullView\} \/>[\s\S]*?<div ref=\{scrollRef\}/);
  assert.match(toggleSource, /aria-pressed=\{fullView\}/);
  assert.match(toggleSource, /Restore normal view/);
  assert.match(toggleSource, /Open full view/);
  assert.match(toggleSource, /if \(typeof onToggle !== 'function'\) return null;/);
});

test('Full View only toggles a class so history, draft and scroll survive', () => {
  // No remount, no new route, no state reset: the hook is purely a class toggle.
  assert.match(fullViewSource, /const \[fullView, setFullView\] = useState\(false\);/);
  assert.match(fullViewSource, /className: fullView \? ' gva-full-view' : ''/);
  assert.doesNotMatch(fullViewSource, /key=\{|ReactDOM|createPortal|unmountComponentAtNode/);
  // Escape is the documented restore shortcut.
  assert.match(fullViewSource, /event\.key === 'Escape'/);
  // The root is pinned to the visual viewport while full view is on and while a
  // composer field has focus, so a mobile keyboard pushes the composer up instead
  // of covering it.
  assert.match(fullViewSource, /window\.visualViewport/);
  assert.match(fullViewSource, /if \(\(fullView \|\| typingRef\.current\) && height > 0\) el\.style\.height = `\$\{height\}px`;/);
  assert.match(fullViewSource, /document\.addEventListener\('focusin', sync\)/);
  assert.match(fullViewSource, /document\.addEventListener\('focusout', sync\)/);
  assert.match(fullViewSource, /viewport\.addEventListener\('resize', sync\)/);
  assert.match(fullViewSource, /viewport\.removeEventListener\('resize', sync\)/);
  // File pickers and toggles must not count as typing.
  assert.match(fullViewSource, /\/\^\(file\|checkbox\|radio\|hidden\|submit\|button\|range\)\$\/i/);
  // Leaving full view (or the chat) clears the inline height again.
  assert.match(fullViewSource, /el\.style\.height = '';/);
});

test('full view covers the viewport above the bottom nav but under the chat modals', () => {
  assert.match(styleCss, /\.gva-chat-root\.gva-full-view\s*\{[\s\S]*?position: fixed;[\s\S]*?z-index: 60;[\s\S]*?height: 100vh;[\s\S]*?height: 100dvh;[\s\S]*?padding-bottom: 0;[\s\S]*?overflow: hidden;/);
  // Above the fixed bottom navigation (z-index 50) and below lightboxes/modals (9999).
  assert.match(styleCss, /\.gva-full-btn\s*\{/);
  assert.match(styleCss, /\.gva-full-btn-active\s*\{/);
});

test('the reading column is centred in normal view and released in full view', () => {
  assert.match(styleCss, /\.gva-chat-col\s*\{[\s\S]*?width: 100%;[\s\S]*?margin-left: auto;[\s\S]*?margin-right: auto;[\s\S]*?max-width: var\(--gva-chat-col, 900px\);/);
  assert.match(styleCss, /\.gva-chat-root\.gva-full-view \.gva-chat-col\s*\{\s*max-width: none;/);
  // Both conversations wrap their messages and composer in the shared column.
  assert.match(support, /<div className="gva-chat-col">\s*\{renderChatContent\(\)\}/);
  assert.match(support, /className="gva-composer-row gva-chat-col"/);
  assert.match(planSupport, /<div ref=\{scrollRef\}[\s\S]*?<div className="gva-chat-col" style=\{\{ '--gva-chat-col': '820px' \}\}/);
  assert.match(planSupport, /gva-composer-bar[\s\S]*?<div className="gva-chat-col" style=\{\{ '--gva-chat-col': '820px', display: 'flex'/);
});

test('Plan Support keeps clear of the fixed bottom navigation in normal view', () => {
  // Plan Support renders the app Header, so its root reserves the 72px nav band.
  assert.match(planSupport, /className=\{`gva-chat-root gva-chat-root--nav\$\{fullViewClass\}`\}/);
  assert.match(styleCss, /\.gva-chat-root--nav\s*\{[\s\S]*?box-sizing: border-box;[\s\S]*?padding-bottom: 72px;/);
  // Task Support has no Header of its own, so it must not reserve the band.
  assert.doesNotMatch(support, /gva-chat-root--nav/);
  // Full view hides only that bottom navigation - the top-bar nav stays usable.
  assert.match(styleCss, /\.gva-chat-root\.gva-full-view > nav\s*\{\s*display: none;/);
  assert.doesNotMatch(styleCss, /\.gva-chat-root\.gva-full-view nav\s*\{/);
});

test('closing or navigating away leaves no full view behind', () => {
  // Task Support: leaving the chat resets it, and the scroll pin is re-applied.
  assert.match(support, /if \(!selectedTask\) \{\s*setFullView\(false\);\s*return;\s*\}/);
  assert.match(support, /if \(isNearBottomRef\.current\) scrollToBottom\(true\);/);
  // Plan Support: the back-to-list control resets it too.
  assert.match(planSupport, /setFullView\(false\); fetchList\(\);/);
  // Both detail views are viewport-constrained flex columns, so the composer stays visible.
  assert.match(support, /className={`gva-chat-root\$\{fullViewClass\}`} style=\{\{ backgroundColor: '#f8fafc', display: 'flex', flexDirection: 'column', overflow: 'hidden' \}\}/);
  assert.match(planSupport, /style=\{\{ backgroundColor: '#f8fafc', display: 'flex', flexDirection: 'column', overflow: 'hidden' \}\}/);
});

test('the UI-only scope leaves API, prompt, permission and budget wiring untouched', () => {
  const growFiles = [growSource, fullViewSource, toggleSource];
  for (const source of growFiles) {
    assert.doesNotMatch(source, /api\.|fetch\(|axios/, 'composer/full-view helpers must not call the backend');
    assert.doesNotMatch(source, /dangerouslySetInnerHTML/);
    assert.doesNotMatch(source, /localStorage|sessionStorage/);
    assert.doesNotMatch(source, /openai|OPENAI_API_KEY|api_key/i);
    assert.doesNotMatch(source, /console\.(log|warn|error|debug)/);
  }
  // No new or changed backend contract is reachable from these files.
  const backend = read('src/routes/adminAiManager.js');
  assert.match(backend, /router\.post\('\/chat'/);
  assert.match(backend, /router\.patch\('\/conversations\/:conversationId\/context'/);
  // The Support components keep exactly the endpoints they already had - this UI
  // change adds none, and removes none.
  const endpointLiterals = (source) => [...new Set((source.match(/['`](?:\/admin\/|\/upload\/|\/public\/)[^'`]*['`]/g) || [])
    .map((literal) => literal.slice(1, -1).replace(/\$\{[^}]*\}/g, ':id')))].sort();
  assert.deepEqual(endpointLiterals(support), [
    '/admin/tasks',
    '/admin/tasks/:id',
    '/admin/tasks/:id/approvals',
    '/admin/tasks/:id/approvals/:id',
    '/admin/tasks/:id/media/upload-url',
    '/admin/tasks/:id/message',
    '/admin/tasks/:id/messages?page=0&limit=50',
    '/admin/tasks/:id/messages?since=:id',
    '/upload/chat',
  ]);
  assert.deepEqual(endpointLiterals(planSupport), [
    '/admin/plan-inquiries',
    '/admin/plan-inquiries/:id',
    '/admin/plan-inquiries/:id/reply',
    '/admin/plan-inquiries/:id/status',
  ]);
  // No permission gate or budget knob was introduced in the UI layer.
  for (const [name, source] of [['Support.jsx', support], ['PlanSupport.jsx', planSupport], ['ManagerAiChat.jsx', managerChat]]) {
    assert.doesNotMatch(source, /permissions\?\.canAccess|isMainAdmin/, `${name} must not gain permission logic`);
    assert.doesNotMatch(source, /\/admin\/ai-manager\/(settings|budget)/, `${name} must not touch budget settings`);
  }
});
