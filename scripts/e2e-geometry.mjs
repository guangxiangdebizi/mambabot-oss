#!/usr/bin/env node
// Geometry gate: starts an isolated MambaBot (fake backend) and checks in a real browser that what
// is on screen matches what the owner expects, on phone, keyboard, landscape and desktop sizes.
//   1. Sweep: opens every main surface at every size and looks for whole classes of defects.
//   2. Changes: keyboard, draft, image, panel and window changes while something is open.
//   node scripts/e2e-geometry.mjs [phone|small|…|changes …]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-ui-audit.mjs)
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { login, makeDirs, startApp } from '../test/helpers.js';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const c of [process.env.PLAYWRIGHT_PATH, 'playwright', path.join(os.homedir(), '.setup-tools/node_modules/playwright')].filter(Boolean)) {
    try { return require(c); } catch { /* try next */ }
  }
  throw new Error('Playwright not found. Install playwright or set PLAYWRIGHT_PATH.');
}

const SIZES = {
  phone: [390, 844, true], small: [320, 568, true], keyboard: [390, 430, true], landscape: [844, 390, true],
  tablet: [820, 1180, true], half: [780, 900, false], desktop: [1280, 800, false],
};

/* ---------- 1. the sweep: classes of defects, nothing about particular elements ---------- */

/** Runs in the page. Returns [kind, where, detail] for everything that is out of place. */
function inspect() {
  const found = [];
  const [vw, vh, root] = [innerWidth, innerHeight, document.documentElement];
  const label = (n) => `${n.tagName.toLowerCase()}${n.id ? `#${n.id}` : typeof n.className === 'string' && n.className ? `.${n.className.trim().split(/\s+/)[0]}` : ''}`;
  const where = (n) => { const p = []; for (let e = n; e && e !== document.body && p.length < 3; e = e.parentElement) p.unshift(label(e)); return p.join(' > '); };
  const css = (n) => getComputedStyle(n);
  const scrolls = (c) => /auto|scroll/.test(c.overflowX + c.overflowY);
  const contains = (c) => c.position !== 'static' || c.transform !== 'none' || /paint|layout/.test(c.contain);
  const all = [...document.body.querySelectorAll('*')].filter((n) => !n.closest('svg') && n.getClientRects().length && css(n).visibility !== 'hidden');
  const modal = [...document.querySelectorAll('dialog[open]')].at(-1);

  // The shell is not meant to scroll.
  if (css(document.body).overflowY === 'hidden' && root.scrollHeight > root.clientHeight + 1) found.push(['document scrolls', 'html', root.scrollHeight - root.clientHeight]);
  if (root.scrollWidth > root.clientWidth + 1) found.push(['page wider than screen', 'html', root.scrollWidth - root.clientWidth]);

  for (const n of all) {
    const c = css(n);
    // Positioned content that a scrolling pane does not contain: it neither scrolls nor is clipped with it.
    if (c.position === 'absolute') {
      for (let p = n.parentElement; p && p !== document.body; p = p.parentElement) {
        const pc = css(p);
        if (contains(pc)) break;
        if (scrolls(pc)) { found.push(['escapes its scroller', where(n), label(p)]); break; }
      }
    }
    // Hidden overflow can still be scrolled by focus or scrollIntoView, and nobody can scroll it back.
    const cut = c.textOverflow === 'ellipsis' || c.webkitLineClamp !== 'none' || n.classList.contains('sr-only');
    for (const [axis, size, max, pos] of [['overflowY', 'clientHeight', 'scrollHeight', 'scrollTop'], ['overflowX', 'clientWidth', 'scrollWidth', 'scrollLeft']]) {
      if (cut || c[axis] !== 'hidden' || n[size] < 40 || n[max] <= n[size] + 1) continue;
      const was = n[pos];
      n[pos] = 9999;
      if (n[pos] > 1) found.push(['can be pushed away', where(n), Math.round(n[pos])]);
      n[pos] = was;
    }
    // Layers off the screen (parked ones are thousands of pixels away).
    if (c.position === 'fixed' || (c.position === 'absolute' && Number(c.zIndex) > 9)) {
      const r = n.getBoundingClientRect();
      if (r.width > 20 && r.left > -5000 && (r.top < -1 || r.left < -1 || r.right > vw + 1 || r.bottom > vh + 1)) found.push(['layer off screen', where(n), `${Math.round(r.top)}..${Math.round(r.bottom)} of ${vh}`]);
    }
    // Controls that are cut off with no pane that could scroll to them.
    if (n.matches('button, a[href], input, textarea, select') && (!modal || modal.contains(n)) && c.opacity !== '0') {
      const r = n.getBoundingClientRect();
      const box = { l: 0, t: 0, r: vw, b: vh };
      let reachable = r.width < 2 || r.height < 2;
      let { position } = c;
      for (let p = n.parentElement; p && !reachable && position !== 'fixed'; p = p.parentElement) {
        const pc = css(p);
        if (position === 'absolute' && !contains(pc)) continue;
        ({ position } = pc);
        if (scrolls(pc)) reachable = true;
        else if (pc.overflowY !== 'visible') { const b = p.getBoundingClientRect(); Object.assign(box, { l: Math.max(box.l, b.left), t: Math.max(box.t, b.top), r: Math.min(box.r, b.right), b: Math.min(box.b, b.bottom) }); }
      }
      if (!reachable && (Math.min(r.right, box.r) - Math.max(r.left, box.l) < r.width * 0.6 || Math.min(r.bottom, box.b) - Math.max(r.top, box.t) < r.height * 0.6)) found.push(['control out of reach', where(n), (n.textContent || n.ariaLabel || '').trim().slice(0, 12)]);
    }
    // Text fields shorter than their text although they could still grow.
    if (n.matches('textarea') && n.scrollHeight > n.clientHeight + 2 && n.offsetHeight < (parseFloat(c.maxHeight) || 0) - 2) found.push(['field shorter than its text', where(n), `${n.clientHeight} < ${n.scrollHeight}`]);
    // Text squeezed into a column one or two characters wide.
    if (!n.matches('.fp-ln') && [...n.childNodes].some((t) => t.nodeType === 3 && t.data.trim().length > 1)) {
      const range = document.createRange();
      range.selectNodeContents(n);
      const rects = [...range.getClientRects()];
      const lines = new Set(rects.map((r) => Math.round(r.top))).size;
      if (Math.max(0, ...rects.map((r) => r.width)) < parseFloat(c.fontSize) * 2.6 && lines >= (n.closest('button') ? 2 : 4)) found.push(['text squeezed', where(n), `${n.textContent.trim().slice(0, 10)} on ${lines} lines`]);
    }
  }
  // One line per kind and place: a crushed table is one defect, not one per cell.
  const seen = new Map();
  for (const [kind, at, detail] of found) { const k = `${kind} | ${at}`; seen.set(k, { detail: seen.get(k)?.detail ?? detail, n: (seen.get(k)?.n || 0) + 1 }); }
  return [...seen].map(([k, { detail, n }]) => `${k} | ${detail}${n > 1 ? ` (x${n})` : ''}`);
}

const call = (file, fn, ...args) => `import('/${file}.js').then((m) => m.${fn}(${args.map((a) => JSON.stringify(a)).join()}))`;
const type = (text) => `(() => { const i = document.getElementById('input'); i.focus(); i.value = ${JSON.stringify(text)}; i.setSelectionRange(i.value.length, i.value.length); i.dispatchEvent(new Event('input')); })()`;
const click = (id) => `document.getElementById('${id}').click()`;
const surfaces = ({ root, share }) => ({
  chat: '0', 'plus menu': click('attach-btn'), 'chat menu': click('conv-menu-btn'), models: click('model-btn'), drawer: click('menu'),
  commands: type('/'), 'mention in a long draft': type(`${'一行\n'.repeat(8)}@d`),
  settings: call('extras', 'openSettings'), security: call('extras', 'openSettings', 'security'), usage: call('extras', 'openUsage'), 'layout editor': call('extras', 'openSettings', 'layout-editor'),
  'ai settings': call('extras', 'openSettings', 'ai'), 'ai titles': call('extras', 'openSettings', 'auto-title'),
  todos: call('center', 'openCenter', 'todos'), tasks: call('extras', 'openTasks'), memory: call('memory', 'openMemory'), monitor: call('monitor', 'openMonitor'), palette: call('palette', 'openPalette'),
  files: call('files', 'openFiles'), table: call('files', 'openPath', `${root}/data.csv`, null), terminal: call('terminal', 'openTerminal'), side: call('side', 'openSide'), browser: call('browser', 'open'),
  'share page': `location.assign('/s/${share}')`,
});

/* ---------- 2. changes while something is open ---------- */

const rect = (sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) }; };
const fromEnd = (sel) => { const s = document.querySelector(sel); return Math.round(s.scrollHeight - s.scrollTop - s.clientHeight); };
const near = (a, b, tol = 2) => Math.abs(a - b) <= tol;

const changes = (check) => ({
  async 'the newest message stays in view'(page) {
    await page.setViewportSize({ width: 390, height: 430 });
    await page.waitForTimeout(300);
    check('keyboard opens', near(await page.evaluate(fromEnd, '#scroller'), 0), await page.evaluate(fromEnd, '#scroller'));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(type('一行\n'.repeat(9)));
    await page.waitForTimeout(300);
    check('draft grows', near(await page.evaluate(fromEnd, '#scroller'), 0), await page.evaluate(fromEnd, '#scroller'));
    // Several, because the browser may or may not scroll by itself before the image has loaded.
    const gaps = [];
    for (let n = 0; n < 8; n++) {
      await page.evaluate((k) => { const i = new Image(); i.src = `/icon-512.png?${k}`; i.className = 'md-img'; document.querySelector('#messages .msg:last-child .msg-body').append(i); }, n);
      await page.waitForTimeout(250);
      gaps.push(await page.evaluate(fromEnd, '#scroller'));
    }
    check('images arrive late', gaps.every((g) => near(g, 0)), gaps.join());
  },
  async 'a reader is not moved'(page) {
    await page.evaluate(() => { document.getElementById('scroller').scrollTop = 200; });
    await page.waitForTimeout(150);
    await page.setViewportSize({ width: 390, height: 430 });
    await page.waitForTimeout(300);
    check('reading further up, keyboard opens', near(await page.evaluate(() => document.getElementById('scroller').scrollTop), 200), await page.evaluate(() => document.getElementById('scroller').scrollTop));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => { const s = document.getElementById('scroller'); s.scrollTop = s.scrollHeight; });
    await page.waitForTimeout(150);
    const before = await page.evaluate(() => { const s = [...document.querySelectorAll('.activity > summary')].at(-1); const { top } = s.getBoundingClientRect(); s.click(); return top; });
    await page.waitForTimeout(300);
    const after = await page.evaluate(() => [...document.querySelectorAll('.activity > summary')].at(-1).getBoundingClientRect().top);
    check('steps opened at the end stay under the finger', near(before, after), `${before} -> ${after}`);
  },
  async 'text fields fit their text'(page) {
    const fit = (sel) => { const f = document.querySelector(sel); return [f.clientHeight, f.scrollHeight]; };
    await page.evaluate(call('side', 'openSide'));
    await page.waitForTimeout(200);
    const side = await page.evaluate(fit, '#sd-input');
    check('提问 field sized while hidden', near(side[0], side[1]), side);
    await page.evaluate(call('side', 'closeSide'));
    await page.setViewportSize({ width: 844, height: 844 });
    await page.evaluate(type('这是一段比较长的草稿文字，横屏时一行放得下。'.repeat(3)));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    const draft = await page.evaluate(fit, '#input');
    check('draft after turning the phone', near(draft[0], draft[1]), draft);
  },
  async 'open layers follow their button'(page) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.click('#attach-btn');
    await page.setViewportSize({ width: 900, height: 560 });
    await page.waitForTimeout(200);
    const [menu, box] = [await page.evaluate(rect, '#menu-pop'), await page.evaluate(rect, '#composer')];
    check('menu', menu.top >= 0 && menu.bottom <= box.top && menu.right <= 900, JSON.stringify({ menu, box }));
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate("import('/notify-ui.js').then((m) => m.openNotifyInbox(document.querySelector('[data-widget-id=notify]')))");
    await page.setViewportSize({ width: 900, height: 700 });
    await page.waitForTimeout(200);
    check('notifications', (await page.evaluate(rect, '#notify-pop')).right <= 900, JSON.stringify(await page.evaluate(rect, '#notify-pop')));
  },
  async 'a layer outlives its button'(page) {
    // Lists and bars are redrawn all the time; the keyboard closing must not take the sheet along.
    const redrawn = { '#menu-pop': "import('/sidebar.js').then((m) => m.renderList())", '#ctx-pop': "import('/slot-renderer.js').then((m) => m.renderSlots())" };
    const opened = { '#menu-pop': "document.querySelector('.conv-more').click()", '#ctx-pop': "import('/context-meter.js').then((m) => m.openContextPopover(document.querySelector('#composer-slot button')))" };
    for (const pop of Object.keys(opened)) {
      await page.setViewportSize({ width: 390, height: 430 });
      await page.evaluate(opened[pop]);
      await page.evaluate(redrawn[pop]);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      const [open, at] = [await page.isVisible(pop), await page.evaluate(rect, pop)];
      check(pop, open && at.bottom === 844, open ? JSON.stringify(at) : 'closed');
      await page.evaluate("import('/popover-ui.js').then((m) => m.closePops())");
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.click('[data-widget-id=notify]');
    await page.waitForTimeout(200);
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.waitForTimeout(200);
    const [pop, bell] = [await page.evaluate(rect, '#notify-pop'), await page.evaluate(rect, '[data-widget-id=notify]')];
    check('the inbox stays under the bell', near(pop.right, bell.right), `${pop.right} and ${bell.right}`);
  },
  async 'the quote bar stays above the composer'(page) {
    await page.evaluate(() => { const r = document.createRange(); r.selectNodeContents(document.querySelector('#messages .msg:last-child .md')); getSelection().removeAllRanges(); getSelection().addRange(r); });
    await page.waitForTimeout(400);
    await page.setViewportSize({ width: 390, height: 430 });
    await page.waitForTimeout(400);
    const [bar, box] = [await page.evaluate(rect, '.quote-bar'), await page.evaluate(rect, '#composer')];
    check('keyboard opens', bar.top >= 0 && bar.bottom <= box.top, JSON.stringify({ bar, box }));
  },
  async 'wide tables scroll'(page) {
    const cut = await page.evaluate(async () => {
      const { renderMarkdown } = await import('/markdown.js');
      const box = document.createElement('div');
      box.className = 'md';
      box.append(renderMarkdown('| Package | Version | Environment | Description | Maintainer |\n|---|---|---|---|---|\n| express | 5.1.0 | production | Fast unopinionated framework | microsoft |', document, {}));
      document.querySelector('#messages .msg:last-child .msg-body').append(box);
      const words = [];
      const text = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
      while (text.nextNode()) for (const m of text.currentNode.data.matchAll(/\S+/g)) {
        const r = document.createRange();
        r.setStart(text.currentNode, m.index);
        r.setEnd(text.currentNode, m.index + m[0].length);
        if (new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size > 1) words.push(m[0]);
      }
      return words;
    });
    check('no word is cut in two', !cut.length, cut.join(', '));
  },
  async 'columns are as wide as what they show'(page) {
    await page.setViewportSize({ width: 1280, height: 800 });
    const cols = await page.evaluate(async () => {
      const { renderMarkdown } = await import('/markdown.js');
      const box = document.createElement('div');
      box.className = 'md';
      box.append(renderMarkdown(`| 名称 | 说明 |\n|---|---|\n| 位移 | ${'需要在真机上再确认一次才能下结论。'.repeat(4)} |\n\n| 文件 | 改动 | 链接 |\n|---|---|---|\n| a.js | 小 | [查看](https://example.com/a/very/long/path/to/a/file.html) |`, document, {}));
      document.querySelector('#messages .msg:last-child .msg-body').append(box);
      return [...box.querySelectorAll('table')].map((t) => [...t.rows[1].cells].map((c) => c.offsetWidth));
    });
    check('a two-letter column stays narrow', cols[0][0] < 80, cols[0].join());
    check('a short link does not count by its address', near(cols[1][0], cols[1][2], 40), cols[1].join());
  },
  async 'line numbers stand beside their lines'(page, { root }) {
    await page.evaluate(call('files', 'openPath', `${root}/long.js`, null));
    await page.waitForSelector('#fp-body .fp-code');
    const [a, b] = await page.evaluate(() => ['.fp-ln', '#fp-body .fp-code > .fp-src'].map((s) => Math.round(parseFloat(getComputedStyle(document.querySelector(s)).lineHeight) * 200)));
    check('line 200', near(a, b), `${a}px and ${b}px from the top`);
  },
  async 'the terminal line can be reached above a landscape keyboard'(page) {
    await page.setViewportSize({ width: 844, height: 200 });
    await page.evaluate(call('terminal', 'openTerminal'));
    await page.evaluate("document.querySelector('[data-tmode=pty]').click()");
    await page.waitForTimeout(600);
    const at = await page.evaluate(() => { const i = document.getElementById('pty-line-input'); document.activeElement.blur(); i.focus(); return i.getBoundingClientRect().bottom; });
    check('focused', at <= 200, at);
  },
});

/* ---------- run ---------- */

const dirs = await makeDirs();
const ctx = await startApp(dirs);
const cookie = (await login(ctx.port, ctx.password)).split('=');
const conv = await ctx.app.store.create({ provider: 'claude' });
conv.title = '几何门禁';
let parent = null;
for (let i = 0; i < 8; i += 1) {
  const at = new Date(Date.now() - (8 - i) * 60000).toISOString();
  const user = { id: `u${i}`, parentId: parent, role: 'user', createdAt: at, parts: [{ type: 'text', text: `问题 ${i}` }] };
  const tools = Array.from({ length: 6 }, (_, n) => ({ type: 'tool', id: `t${i}-${n}`, name: 'Bash', state: 'done', summary: `npm test -- ${'a'.repeat(120)}` }));
  const text = `第 ${i} 段回复。\n\n- 要点 \`${'b'.repeat(120)}\`\n\n| 机制 | 支持的证据 | 反对的证据 | 判断 | 下一步 |\n|---|---|---|---|---|\n| 文档被撑高 | 位移正好等于输入框居中的位移量 | 没有真机读数，仍需要确认 | 最可能 | 真机验证 |\n\n\`\`\`js\nconst x = "${'y'.repeat(160)}";\n\`\`\``;
  const reply = { id: `a${i}`, parentId: user.id, role: 'assistant', status: 'done', provider: 'claude', createdAt: at, finishedAt: at, parts: [...tools, { type: 'text', text }] };
  conv.messages.push(user, reply);
  parent = reply.id;
}
conv.leafId = parent;
await ctx.app.store.saveNow(conv);
const post = (url, body) => fetch(ctx.origin + url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ctx.origin, Cookie: cookie.join('=') }, body: JSON.stringify(body) }).then((r) => r.json());
for (let i = 0; i < 12; i += 1) await post('/api/todos', { text: `待办 ${i}`, note: '说明文字'.repeat(20) });
await fs.writeFile(path.join(dirs.claudeCwd, 'data.csv'), Array.from({ length: 30 }, (_, r) => Array.from({ length: 16 }, (__, c) => `r${r}c${c}`).join(',')).join('\n'));
await fs.writeFile(path.join(dirs.claudeCwd, 'long.js'), 'const x = 1;\n'.repeat(200));
for (let i = 0; i < 12; i += 1) await fs.writeFile(path.join(dirs.claudeCwd, `doc-${i}.txt`), 'x'); // enough for a full @ list
const { share } = await post(`/api/conversations/${conv.id}/share`, {});

const browser = await loadPlaywright().chromium.launch({ executablePath: process.env.CHROME_BIN || undefined });
const failures = [];
async function open(size) {
  const [width, height, touch] = SIZES[size];
  const context = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  await context.addCookies([{ name: cookie[0], value: cookie[1], url: ctx.origin }]);
  const page = await context.newPage();
  await page.goto(`${ctx.origin}/#${conv.id}`);
  await page.waitForSelector('#messages .msg');
  await page.waitForTimeout(300);
  return { page, close: () => context.close() };
}
try {
  const only = process.argv.slice(2);
  const wanted = (part) => !only.length || only.includes(part);
  for (const size of Object.keys(SIZES).filter(wanted)) {
    const bad = new Map();
    for (const [name, script] of Object.entries(surfaces({ root: dirs.claudeCwd, share: share.token }))) {
      const { page, close } = await open(size);
      await page.evaluate(script);
      await page.waitForTimeout(500);
      await page.waitForLoadState();
      for (const f of await page.evaluate(inspect)) bad.set(f, [...(bad.get(f) || []), name]);
      await close();
    }
    for (const [f, names] of bad) failures.push(`${size}: ${f}  [${names.join(', ')}]`);
    console.log(`${bad.size ? 'FAIL' : 'ok  '} sweep ${size} (${SIZES[size].slice(0, 2).join('x')})`);
  }
  let title = '';
  const steps = changes((what, ok, got) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${title}: ${what}`);
    if (!ok) failures.push(`${title}: ${what} (got ${got})`);
  });
  for (const [name, run] of wanted('changes') ? Object.entries(steps) : []) {
    title = name;
    const { page, close } = await open('phone');
    await run(page, { root: dirs.claudeCwd });
    await close();
  }
} finally {
  await browser.close();
  await ctx.app.close?.();
  await dirs.cleanup().catch(() => {});
}
if (failures.length) console.log(`\n${failures.length} problems\n${failures.join('\n')}`);
process.exit(failures.length ? 1 : 0);
