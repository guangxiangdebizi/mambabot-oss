#!/usr/bin/env node
// Back in a real browser: on two phones it closes what is open on top of the chat, one layer at a
// time, before it leaves the chat; on a desktop nothing changes.
//   node scripts/e2e-back.mjs [folder for screenshots]     (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { login, makeDirs, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const shots = process.argv[2] || '';
if (shots) await fs.mkdir(shots, { recursive: true });
const phone = { isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const SIZES = { '360x780': { viewport: { width: 360, height: 780 }, ...phone }, '390x844': { viewport: { width: 390, height: 844 }, ...phone }, '1440x900': { viewport: { width: 1440, height: 900 } } };

const dirs = await makeDirs();
const ctx = await startApp(dirs);
const [name, value] = (await login(ctx.port, ctx.password)).split('=');
const chats = [];
for (const title of ['第一个对话', '第二个对话']) {
  const conv = await ctx.app.store.create({ provider: 'claude' });
  const at = new Date().toISOString();
  conv.title = title;
  conv.messages.push({ id: `u${title}`, parentId: null, role: 'user', createdAt: at, parts: [{ type: 'text', text: title }] },
    { id: `a${title}`, parentId: `u${title}`, role: 'assistant', status: 'done', provider: 'claude', createdAt: at, finishedAt: at, parts: [{ type: 'text', text: '好的' }] });
  conv.leafId = `a${title}`;
  await ctx.app.store.saveNow(conv);
  chats.push(conv.id);
}
await fs.writeFile(path.join(dirs.root, 'note.md'), '# 标题\n内容');

const DRAFT = '没写完的话';
const LAYERS = {
  文件面板: ['#files-panel', (p) => p.evaluate("import('/files.js').then((m) => m.openFiles())")],
  终端: ['#term-panel', (p) => p.evaluate("import('/terminal.js').then((m) => m.openTerminal())")],
  提问: ['#side-panel', (p) => p.evaluate("import('/side.js').then((m) => m.openSide())")],
  侧栏: ['body.drawer-open #sidebar', (p) => p.tap('#menu')],
  模型菜单: ['#model-pop', (p) => p.tap('#model-btn')],
  加号菜单: ['#menu-pop', (p) => p.tap('#attach-btn')],
  设置: ['#settings-dialog', (p) => p.evaluate("document.dispatchEvent(new CustomEvent('mb-open-settings'))")],
  工作台: ['#center-dialog', (p) => p.evaluate("import('/center.js').then((m) => m.openCenter())")],
};

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });
let failed = 0;
const errors = [];

async function shard(size) {
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${size} ${what}${ok || got === '' ? '' : ` (got ${JSON.stringify(got)})`}`); };
  /** A tab that came from another page, with the first chat open and a draft in the composer. */
  const start = async (hash = chats[0]) => {
    const context = await browser.newContext(SIZES[size]); // its own drafts: checks run side by side
    context.setDefaultTimeout(6000);
    context.setDefaultNavigationTimeout(20000); // the first loads are slow next to other scripts
    await context.addCookies([{ name, value, url: ctx.origin }]);
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !m.location().url.endsWith('/favicon.ico')) errors.push(m.text()); }); // /healthz has none
    await page.goto(`${ctx.origin}/healthz`);
    await page.goto(`${ctx.origin}/#${hash}`);
    await page.waitForSelector('#messages .msg');
    await page.fill('#input', DRAFT);
    await page.waitForTimeout(200);
    return page;
  };
  const go = async (page, n = -1) => { await page.evaluate((k) => history.go(k), n).catch(() => {}); await page.waitForTimeout(250); };
  const left = (page) => page.url().endsWith('/healthz');
  const leaves = (page) => page.waitForURL('**/healthz', { timeout: 3000, waitUntil: 'commit' }).then(() => true, () => false);
  const inChat = async (page, id = chats[0]) => !left(page) && page.url().endsWith(`#${id}`) && await page.inputValue('#input') === DRAFT;
  const open = async (page, layer) => { await LAYERS[layer][1](page); await page.waitForSelector(LAYERS[layer][0], { state: 'visible' }); await page.waitForTimeout(80); };
  const visible = (page, layer) => page.isVisible(LAYERS[layer][0]);
  const openMention = async (page) => { await page.focus('#input'); await page.keyboard.press('End'); await page.keyboard.type(' @'); await page.waitForSelector('#mention-pop button'); };
  /** A link was followed and left again, a new chat started there: Forward, then Back to it. */
  const backToNew = async (page) => {
    const shows = (text) => page.waitForFunction((t) => document.querySelector('#messages').textContent.includes(t), text).then(() => true, () => false);
    await page.evaluate((id) => { location.hash = id; }, chats[1]);
    await shows('第二个对话');
    await go(page);
    await page.evaluate(() => document.getElementById('new-chat').click());
    await page.fill('#input', '新的一句');
    await go(page, 1);
    check('Forward: the chat that was linked to', await shows('第二个对话') && page.url().endsWith(chats[1]));
    await go(page);
    check('Back to the new chat: it is shown, with its draft', await page.textContent('#chat-title') === '新对话' && !await page.locator('#messages .msg').count() && await page.inputValue('#input') === '新的一句', await page.textContent('#chat-title'));
  };
  const checks = size === '1440x900' ? {
    async desktop(page) {
      const before = await page.evaluate(() => history.length);
      await open(page, '文件面板');
      await open(page, '设置');
      check('nothing is added to the history', await page.evaluate(() => history.length) === before);
      await go(page);
      check('Back leaves at once, as before', await leaves(page));
    },
    async 'another chat with the @ list open'(page) {
      await page.evaluate((id) => { location.hash = id; }, chats[1]);
      await page.waitForFunction(() => document.querySelector('#messages').textContent.includes('第二个对话'));
      await openMention(page);
      await go(page);
      check('the @ list does not go along into the chat before', !await page.isVisible('#mention-pop') && await inChat(page), await page.inputValue('#input'));
    },
    'Back to a new chat': backToNew,
  } : {
    async 'each layer'(page) {
      for (const layer of Object.keys(LAYERS)) {
        await open(page, layer);
        if (shots && layer === '模型菜单') await page.screenshot({ path: path.join(shots, `3-model-menu-${size}.png`) });
        await go(page);
        check(`${layer}: Back closes it, the chat and the draft stay`, !left(page) && !await visible(page, layer) && await inChat(page), page.url());
        if (left(page)) { await go(page, 1); await page.waitForSelector('#messages .msg'); await page.fill('#input', DRAFT); }
      }
      await go(page);
      check('then Back leaves', await leaves(page));
    },
    async 'the @ list'(page) {
      await openMention(page);
      if (shots) await page.screenshot({ path: path.join(shots, `3-mention-${size}.png`) });
      await go(page);
      check('@ list: Back closes it, the chat and the text stay', !left(page) && !await page.isVisible('#mention-pop') && await page.inputValue('#input') === `${DRAFT} @`, page.url());
      await page.keyboard.type('第');
      await page.waitForSelector('#mention-pop button');
      await page.tap('#mention-pop .cmd-chat');
      await page.waitForTimeout(250);
      check('@ list: picking from it leaves no empty Back', (await page.inputValue('#input')).includes(`#${chats[1]})`));
      await go(page);
      check('then Back leaves', await leaves(page));
    },
    async 'closed by hand'(page) {
      await open(page, '文件面板');
      await page.tap('#fp-back');
      await open(page, '模型菜单');
      await page.touchscreen.tap(20, 60);
      await open(page, '设置');
      await page.keyboard.press('Escape'); // the same close request Android sends to a dialog
      await page.waitForTimeout(250);
      check('all are closed', !await visible(page, '文件面板') && !await visible(page, '模型菜单') && !await visible(page, '设置'));
      await go(page);
      check('no empty Back is left', await leaves(page));
    },
    async 'on top of each other'(page) {
      await open(page, '文件面板');
      await page.tap('.fp-item[data-path="note.md"]');
      await page.waitForSelector('.fp-md');
      await page.tap('#fp-edit');
      await page.fill('.fe-textarea', '改到一半');
      await go(page);
      check('unsaved text: asks first', await page.isVisible('#confirm-dialog') && await page.inputValue('.fe-textarea') === '改到一半');
      if (shots) await page.screenshot({ path: path.join(shots, `3-unsaved-${size}.png`) });
      await go(page);
      check('Back on the question keeps the text', !await page.isVisible('#confirm-dialog') && await page.inputValue('.fe-textarea') === '改到一半');
      await go(page);
      await page.tap('#confirm-ok');
      await page.waitForTimeout(300);
      check('agreed: the editor closes, the file stays', !await page.isVisible('.fe-textarea') && await page.isVisible('.fp-md'));
      await go(page);
      check('then the tree', await page.isVisible('#fp-tree') && await visible(page, '文件面板'));
      await go(page);
      check('then the chat', !await visible(page, '文件面板') && await inChat(page));
      await go(page);
      check('then Back leaves', await leaves(page));
    },
    async 'a file from a reply'(page) {
      await page.evaluate((f) => { import('/files.js').then((m) => m.openPath(f)); }, path.join(dirs.root, 'note.md'));
      await page.waitForSelector('.fp-md');
      await go(page);
      check('Back returns to the chat, not to the tree', !await visible(page, '文件面板') && await inChat(page));
    },
    async 'pages inside 设置'(page) {
      await open(page, '设置');
      await page.locator('#settings-body .set-dir-row').first().tap();
      await page.waitForSelector('#settings-back', { state: 'visible' });
      await go(page);
      check('Back goes up one page', await visible(page, '设置') && !await page.isVisible('#settings-back'));
      await go(page);
      check('then closes it', !await visible(page, '设置') && await inChat(page));
      await go(page);
      check('then leaves', await leaves(page));
    },
    async 'another chat chosen in the drawer'(page) {
      await open(page, '侧栏');
      await page.locator('.conv-item', { hasText: '第二个对话' }).tap();
      await page.waitForFunction((id) => location.hash === `#${id}`, chats[1]);
      await page.waitForTimeout(400);
      check('it is open', page.url().endsWith(chats[1]) && (await page.textContent('#messages')).includes('第二个对话'));
      await go(page);
      check('Back leaves, not through the first chat', await leaves(page));
      await go(page, 1);
      await page.waitForSelector('#messages .msg');
      check('Forward comes back to it', page.url().endsWith(chats[1]));
    },
    async 'quick presses'(page) {
      await open(page, '文件面板');
      await open(page, '设置');
      await page.evaluate(() => { history.back(); history.back(); });
      await page.waitForTimeout(400);
      check('two presses close two layers', !left(page) && !await visible(page, '文件面板') && !await visible(page, '设置') && await inChat(page));
      for (let i = 0; i < 6; i += 1) await page.evaluate("Promise.all([import('/files.js')]).then(([m]) => { m.openFiles(); m.closeFiles(); m.openFiles(); })").then(() => page.evaluate("import('/files.js').then((m) => m.closeFiles())"));
      await page.waitForTimeout(400);
      await go(page);
      check('opened and closed many times: one Back leaves', await leaves(page));
    },
    async 'Forward, reload, turning'(page) {
      await open(page, '文件面板');
      await go(page);
      await go(page, 1);
      check('Forward opens nothing', !await visible(page, '文件面板') && await inChat(page));
      await open(page, '文件面板');
      await page.reload();
      await page.waitForSelector('#messages .msg');
      await page.waitForTimeout(300);
      check('reload: same chat', page.url().endsWith(chats[0]));
      await open(page, '文件面板');
      const { width, height } = SIZES[size].viewport;
      await page.setViewportSize({ width: height, height: width });
      await page.waitForTimeout(200);
      check('turned: the panel stays', await visible(page, '文件面板'));
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(200);
      await go(page);
      check('turned back: Back closes it', !left(page) && !await visible(page, '文件面板'));
      await go(page);
      check('then leaves', await leaves(page));
    },
    async 'a link to another chat'(page) {
      await page.evaluate((id) => { location.hash = id; }, chats[1]);
      await page.waitForFunction(() => document.querySelector('#messages').textContent.includes('第二个对话'));
      await open(page, '文件面板');
      await go(page);
      check('Back closes the panel over it', !await visible(page, '文件面板') && page.url().endsWith(chats[1]));
      await go(page);
      await page.waitForTimeout(200);
      check('then returns to the chat before', page.url().endsWith(chats[0]) && (await page.textContent('#messages')).includes('第一个对话'));
    },
  };
  if (size !== '1440x900') {
    checks['Back to a new chat'] = backToNew;
  }
  const queue = Object.entries(checks);
  const work = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const page = await start();
      try { await next[1](page); } catch (err) { check(`${next[0]} ran to its end`, false, err.message.split('\n')[0]); }
      await page.context().close();
    }
  };
  await Promise.all([work(), work()]);
}

try {
  await Promise.all(Object.keys(SIZES).map(shard));
} finally {
  await browser.close();
  await ctx.app.close?.();
  await dirs.cleanup().catch(() => {});
}
if (errors.length) console.log(`FAIL console: ${[...new Set(errors)].join(' | ')}`);
process.exit(failed || errors.length ? 1 : 0);
