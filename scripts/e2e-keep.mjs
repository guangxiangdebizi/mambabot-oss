#!/usr/bin/env node
// Nothing the owner wrote or opened is lost when something else happens: the AI changes the file,
// a send fails, another tab types, the reply goes on, a stray tap lands beside the sheet.
//   node scripts/e2e-keep.mjs          (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { login, makeDirs, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const dirs = await makeDirs();
const ctx = await startApp(dirs);
const [name, value] = (await login(ctx.port, ctx.password)).split('=');
const conv = await ctx.app.store.create({ provider: 'claude' });
let parent = null;
for (let i = 0; i < 30; i += 1) {
  const createdAt = new Date(Date.now() - (30 - i) * 60000).toISOString();
  conv.messages.push({ id: `u${i}`, parentId: parent, role: 'user', createdAt, parts: [{ type: 'text', text: `问题 ${i}` }] },
    { id: `a${i}`, parentId: `u${i}`, role: 'assistant', status: 'done', provider: 'claude', createdAt, finishedAt: createdAt, parts: [{ type: 'text', text: `回答 ${i}` }] });
  parent = `a${i}`;
}
conv.leafId = parent;
await ctx.app.store.saveNow(conv);
await fs.writeFile(path.join(dirs.root, 'note.md'), 'hello');
await fs.writeFile(path.join(dirs.root, 'other.md'), 'other');
const post = (url, body) => fetch(ctx.origin + url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ctx.origin, Cookie: `${name}=${value}` }, body: JSON.stringify(body) }).then((r) => r.json());
await post('/api/todos', { text: '买菜' });
const other = (await post('/api/conversations', { message: { text: 'echo b' } })).conversation;

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });
let failed = 0;
const errors = [];
async function open(context, hash = conv.id) {
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${ctx.origin}/#${hash}`);
  await page.waitForSelector('#messages .msg');
  await page.waitForTimeout(300);
  return page;
}
const asked = (page) => page.isVisible('#confirm-dialog');
const EDITOR = '.fe-textarea';
async function edit(page) {
  await page.evaluate("import('/files.js').then((m) => m.openFiles())");
  await page.click('.fp-item[data-path="note.md"]');
  await page.click('#fp-edit');
  await page.fill(EDITOR, '写到一半');
}

const checks = {
  async 'a file being edited'(page, check) {
    await edit(page);
    await fs.writeFile(path.join(dirs.root, 'note.md'), 'changed by the AI');
    await page.evaluate("import('/files.js').then((m) => m.refreshFilesSoon())");
    await page.waitForTimeout(1500);
    check('the AI changes it', await page.isVisible(EDITOR) && await page.inputValue(EDITOR) === '写到一半');
    if (!await page.isVisible(EDITOR)) await edit(page);
    await page.click('#fp-up');
    check('back arrow asks', await asked(page));
    if (await asked(page)) await page.click('#confirm-dialog [value=cancel]');
    if (!await page.isVisible(EDITOR)) await edit(page);
    await page.evaluate(`import('/files.js').then((m) => { m.openPath(${JSON.stringify(path.join(dirs.root, 'other.md'))}); })`);
    await page.waitForTimeout(400);
    check('a file link asks', await asked(page));
    if (await asked(page)) await page.click('#confirm-ok');
    await page.waitForTimeout(400);
    check('and goes on once agreed', (await page.textContent('#fp-body')).includes('other'));
  },
  async 'a long text in a sheet'(page, check) {
    const go = async () => {
      if (!await page.isVisible('#center-dialog')) await page.evaluate("import('/center.js').then((m) => m.openCenter('todos'))");
      if (!await page.isVisible('.td-detail-note')) await page.click('.td-row-btn');
      await page.fill('.td-detail-note', `写到一半 ${Math.random()}`);
    };
    const ways = {
      back: () => page.click('#center-back'), close: () => page.click('#center-dialog .sheet-head [data-close]'), Escape: () => page.keyboard.press('Escape'), backdrop: () => page.mouse.click(20, 400),
    };
    for (const [way, leave] of Object.entries(ways)) {
      await go();
      await leave();
      await page.waitForTimeout(150);
      const ok = await asked(page);
      if (ok) await page.click('#confirm-ok');
      await page.waitForTimeout(250);
      check(way, ok && !await page.isVisible('.td-detail-note'), ok ? 'still open after 放弃' : 'left without a word');
    }
    await go();
    const field = await page.locator('.td-detail-note').boundingBox();
    await page.mouse.move(field.x + 60, field.y + 15);
    await page.mouse.down();
    await page.mouse.move(20, field.y + 15, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(150);
    check('selecting text past the edge of the sheet', await page.isVisible('.td-detail-note') && !await asked(page));
    if (!await page.isVisible('.td-detail-note')) await go();
    await page.click('.td-detail-form [type=submit]');
    await page.waitForTimeout(400);
    check('saved: no question', !await asked(page) && !await page.isVisible('.td-detail-note'));
  },
  async 'a send that fails'(page, check) {
    await page.route(/\/(messages|btw)$/, async (r) => { await new Promise((ok) => { setTimeout(ok, 400); }); await r.fulfill({ status: 500, json: { error: '服务器出错' } }); });
    await page.fill('#input', '第一条');
    await page.click('#send');
    await page.fill('#input', '第二条');
    await page.waitForTimeout(800);
    check('both texts are there', await page.inputValue('#input') === '第一条\n\n第二条', await page.inputValue('#input'));
    await page.evaluate("import('/side.js').then((m) => m.openSide())");
    await page.fill('#sd-input', '侧栏草稿');
    await page.fill('#input', '/btw 问题');
    await page.click('#send');
    await page.waitForTimeout(800);
    check('a side question too', await page.inputValue('#sd-input') === '问题\n\n侧栏草稿', await page.inputValue('#sd-input'));
  },
  async 'two tabs'(page, check, context) {
    const second = await open(context, other.id);
    await page.setInputFiles('#file-input', { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
    await page.waitForTimeout(500);
    await second.fill('#input', '另一个标签页在另一个对话里打字');
    await second.waitForTimeout(700);
    check('a file added here stays while the other tab types', await page.locator('#attach-list .att').count() === 1);
    await page.fill('#input', '');
    await page.click('#attach-list .att-x').catch(() => {});
    await second.close();
  },
  async 'editing a sent message'(page, check) {
    let sent = 0;
    await page.route(/\/messages$/, async (r) => { sent += 1; await new Promise((ok) => { setTimeout(ok, 300); }); await r.continue(); });
    await page.locator('[data-action=edit]').last().click();
    await page.fill('.edit-box textarea', '改到一半');
    await page.evaluate(() => document.querySelector('.load-earlier').click());
    await page.waitForTimeout(600);
    check('older messages load', await page.inputValue('.edit-box textarea') === '改到一半', await page.inputValue('.edit-box textarea'));
    await page.evaluate(() => { const b = document.querySelector('.edit-box .btn-primary'); b.click(); b.click(); });
    await page.waitForTimeout(900);
    check('a double tap sends once', sent === 1, `${sent} requests`);
  },
  async 'a running reply'(page, check) {
    await page.fill('#input', 'steps');
    await page.keyboard.press('Enter');
    await page.click('.activity.running > summary');
    await page.click('.activity.running .tool-lazy-detail > summary');
    await page.waitForFunction(() => !document.querySelector('.activity.running'), null, { timeout: 9000 });
    await page.waitForTimeout(400);
    check('step details stay open', await page.evaluate(() => [...document.querySelectorAll('.tool-lazy-detail')].at(-1)?.open === true));
    await page.fill('#input', 'slow');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(900);
    await page.evaluate(() => { const r = document.createRange(); r.selectNodeContents([...document.querySelectorAll('.msg-assistant .md')].at(-1).firstChild); getSelection().removeAllRanges(); getSelection().addRange(r); });
    await page.waitForTimeout(500);
    check('selected text stays selected', await page.evaluate(() => getSelection().toString().length > 0));
    await page.click('#stop');
    await page.waitForTimeout(400);
  },
  async 'lists that arrive late'(page, check) {
    await page.route(/search\?mode=files/, async (r) => { await new Promise((ok) => { setTimeout(ok, 400); }); await r.continue(); });
    await page.locator('#input').pressSequentially('echo @note');
    await page.waitForTimeout(150);
    await page.click('#send');
    await page.waitForTimeout(900);
    check('no @ list over an emptied composer', !await page.isVisible('#mention-pop'));
    await page.evaluate("import('/palette.js').then((m) => m.openPalette())");
    await page.fill('#pal-input', '问题');
    await page.fill('#pal-input', '');
    await page.waitForTimeout(500);
    check('no hits for a search that was cleared', !(await page.textContent('#pal-list')).includes('历史对话命中'));
  },
};

try {
  for (const [title, run] of Object.entries(checks)) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    context.setDefaultTimeout(6000);
    await context.addCookies([{ name, value, url: ctx.origin }]);
    const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${title}: ${what}${ok || got === '' ? '' : ` (got ${JSON.stringify(got)})`}`); };
    try { await run(await open(context), check, context); } catch (err) { check('ran to its end', false, err.message.split('\n')[0]); }
    await context.close();
  }
} finally {
  await browser.close();
  await ctx.app.close?.();
  await dirs.cleanup().catch(() => {});
}
if (errors.length) console.log(`page errors: ${[...new Set(errors)].join(' | ')}`);
process.exit(failed || errors.length ? 1 : 0);
