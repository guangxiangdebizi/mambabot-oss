#!/usr/bin/env node
// 回复语言 and AI 自动生成会话标题, the way the owner uses them: found in Settings, changed on one page
// and followed by another, and a new chat that gets its title while it is open. On two phones and a
// desktop, each with its own server; the main pages in the dark theme too.
//   node scripts/e2e-prefs.mjs [folder for screenshots]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import path from 'node:path';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { client, makeDirs, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const SHOTS = process.argv[2] || '';
if (SHOTS) await mkdir(SHOTS, { recursive: true });
const ONLY = process.env.ONLY || '';
const SCREENS = {
  'phone-360': { viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  'phone-390': { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
};
const FIXTURE = (name) => fileURLToPath(new URL(`../test/fixtures/${name}`, import.meta.url));
const CHATS = ['给妈妈挑生日礼物', '整理搬家清单', '把周报改得短一点', '西安三日游怎么排', '修一下打印机', '比较两款显示器', '合同里的违约条款'];
const ASK = '哥们，在吗？帮我看一下为什么定时任务昨天没跑，我早上起来没收到早报';
const TITLE = '定时任务昨天没跑';

let failed = 0;
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });

async function onScreen(name, screen) {
  const dirs = await makeDirs();
  const homes = { codexHome: path.join(dirs.root, 'codex'), geminiDir: path.join(dirs.root, 'agy') };
  await Promise.all(Object.values(homes).map((d) => mkdir(d)));
  const gate = process.env.FAKE_TITLE_GATE = path.join(dirs.root, 'gate');
  const log = process.env.FAKE_TITLE_LOG = path.join(dirs.root, 'titles.log');
  await writeFile(log, '');
  process.env.FAKE_TITLE_HOLD = '1';
  process.env.FAKE_TITLE_ANSWER = TITLE;
  const ctx = await startApp(dirs, {
    ...homes, codexBin: process.execPath, codexPrefixArgs: [FIXTURE('fake-codex.mjs')], geminiBin: process.execPath, geminiPrefixArgs: [FIXTURE('fake-gemini.mjs')],
  });
  const c = await client(ctx);
  for (const title of CHATS) {
    const conv = await ctx.app.store.create({ provider: 'claude' });
    const [at, u, a] = [new Date(Date.now() - 3600e3 * (1 + CHATS.indexOf(title))).toISOString(), crypto.randomUUID(), crypto.randomUUID()];
    conv.messages.push({ id: u, parentId: null, role: 'user', status: 'done', createdAt: at, attachments: [], parts: [{ type: 'text', text: title }] },
      { id: a, parentId: u, role: 'assistant', status: 'done', provider: 'claude', createdAt: at, finishedAt: at, parts: [{ type: 'text', text: '好了。' }] });
    Object.assign(conv, { title, leafId: a, updatedAt: at, lastReplyAt: at, lastReadAt: at });
    await ctx.app.store.saveNow(conv);
  }
  const prefs = async () => (await c.api('GET', '/api/models')).prefs;
  for (let i = 0; i < 200 && (await c.api('GET', '/api/models')).runtimes.filter((r) => r.models.length).length < 3; i += 1) await new Promise((r) => { setTimeout(r, 50); });

  const context = await browser.newContext({ ...screen, colorScheme: 'light' });
  context.setDefaultTimeout(6000);
  const [cookie, value] = c.cookie.split('=');
  await context.addCookies([{ name: cookie, value, url: ctx.origin }]);
  const phone = Boolean(screen.hasTouch);
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok || got === '' ? '' : ` (${JSON.stringify(got)})`}`); };
  const open = async () => {
    const page = await context.newPage();
    page.on('pageerror', (e) => check('no page error', false, e.message));
    page.on('console', (m) => { if (m.type() === 'error') check('no console error', false, m.text()); });
    await page.goto(ctx.origin);
    await page.waitForSelector('#conv-groups .conv-item[data-id]', { state: 'attached' });
    return page;
  };
  const tap = (page, selector, hasText) => { const l = page.locator(selector, { hasText }).first(); return phone ? l.tap() : l.click(); };
  const wait = (page, what, fn, arg) => page.waitForFunction(fn, arg).then(() => check(what, true), async () => check(what, false, await page.evaluate(() => document.querySelector('dialog[open]')?.innerText.slice(0, 300) || document.title)));
  const drawer = async (page) => {
    if (phone && !await page.evaluate(() => document.body.classList.contains('drawer-open'))) { await page.tap('#menu'); await page.waitForTimeout(350); }
  };
  const settings = async (page) => {
    await drawer(page);
    await tap(page, '#account-btn');
    await tap(page, `${phone ? '#settings-body .set-dir-row' : '#settings-nav .set-nav-item'}[data-tab="ai"]`);
    await page.waitForSelector('#reply-language');
  };
  const titles = async (page) => {
    await tap(page, '#settings-body .dd-row-main', 'AI 自动生成会话标题');
    await page.waitForSelector('#settings-body .set-stack .ui-toggle-row');
  };
  const show = (page, selector) => page.locator(selector).first().evaluate((n) => n.scrollIntoView({ block: 'center' }));
  const shot = async (page, what) => {
    await page.waitForTimeout(300);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}-${what}.png`) });
  };
  /** Nothing sideways or cut off, and what is touched is large enough. */
  const layout = async (page, what) => {
    const bad = await page.evaluate((touch) => {
      const out = [];
      const visible = (n) => n.getClientRects().length > 0;
      const body = document.querySelector('#settings-body');
      if (document.documentElement.scrollWidth > innerWidth || body.scrollWidth > body.clientWidth) out.push('sideways');
      const pen = document.createElement('canvas').getContext('2d');
      const own = ['#reply-language', '.set-fields select', '.set-stack .ui-toggle-row', '.dd-row-main'].flatMap((s) => [...body.querySelectorAll(s)]).filter(visible);
      for (const n of own) {
        const r = n.getBoundingClientRect();
        if (r.left < -1 || r.right > innerWidth + 1) out.push(`${n.id || n.className} outside`);
        if (touch && r.height < 44) out.push(`${n.id || n.className} only ${r.height} high`);
        if (n.tagName !== 'SELECT') continue;
        const style = getComputedStyle(n);
        pen.font = style.font;
        const text = n.selectedOptions[0]?.textContent || '';
        if (pen.measureText(text).width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + 18 > r.width) out.push(`「${text}」 does not fit`);
      }
      for (const n of body.querySelectorAll('.ui-toggle-title, .ui-toggle-desc, .set-warn, .sheet-muted, .dd-row-title, .field-label')) if (visible(n) && n.scrollWidth > n.clientWidth + 1) out.push(`「${n.textContent.slice(0, 12)}」 cut`);
      return [...new Set(out)];
    }, phone);
    check(`layout, ${what}`, !bad.length, bad);
  };
  const values = (page) => page.evaluate(() => ['runtime', 'model', 'effort'].map((k) => document.getElementById(`at-${k}`).value));
  const focus = (page) => page.evaluate(() => document.activeElement?.id);

  try {
    /* ---- 回复语言 ---- */
    const [page, other] = [await open(), await open()];
    await page.bringToFront();
    await settings(page);
    await show(page, '#reply-language');
    const offered = await page.$$eval('#reply-language option', (els) => els.map((e) => e.textContent));
    check('简体中文 unless somebody chooses, eleven to choose from', await page.inputValue('#reply-language') === 'zh-Hans' && offered.length === 11 && offered[1] === '跟随我的消息', offered);
    await layout(page, 'AI 服务与记忆');
    await shot(page, 'ai');
    await settings(other);
    await other.focus('#max-runs');
    await page.selectOption('#reply-language', 'en');
    await wait(page, 'a change is confirmed', () => document.getElementById('toast').textContent.includes('回复语言：英语'));
    check('and saved', (await prefs()).replyLanguage === 'en');
    await wait(other, 'the other page follows', () => document.getElementById('reply-language').value === 'en');
    check('without losing its place', await focus(other) === 'max-runs', await focus(other));
    await ctx.app.taskMcp.call('set_cli_setting', { tool: 'all', key: 'replyLanguage', value: '跟随我的消息' });
    for (const p of [page, other]) await wait(p, 'a change made by the AI shows on both', () => document.getElementById('reply-language').value === 'follow' && document.querySelector('#reply-language + p').textContent.startsWith('每条消息用什么语言写'));
    await layout(page, '跟随我的消息');

    /* ---- the page of the titles ---- */
    await show(page, '#settings-body .dd-row:has(.dd-value)');
    await titles(page);
    check('off, with a small model ready', !await page.isChecked('.set-stack input[type=checkbox]') && JSON.stringify(await values(page)) === '["claude","haiku","low"]', await values(page));
    check('nothing is saved by looking', (await prefs()).autoTitle === undefined);
    await layout(page, 'titles off');
    await shot(page, 'titles-off');
    await tap(page, '.set-stack .ui-toggle-row');
    await wait(other, 'switched on: the row on the other page says so', () => [...document.querySelectorAll('.dd-row-main')].some((r) => r.textContent.includes('AI 自动生成会话标题') && r.textContent.includes('已开启')));
    check('and uses what was shown', JSON.stringify((await prefs()).autoTitle) === '{"enabled":true,"runtime":"claude","model":"haiku","effort":"low"}', (await prefs()).autoTitle);
    await titles(other);
    await other.focus('#at-model');
    await page.selectOption('#at-runtime', 'codex');
    await wait(other, 'another account: the other page follows', () => document.getElementById('at-runtime').value === 'codex' && document.getElementById('at-model').value === 'codex-test');
    check('without losing its place there', await focus(other) === 'at-model', await focus(other));
    check('saved with its small model', JSON.stringify((await prefs()).autoTitle) === '{"enabled":true,"runtime":"codex","model":"codex-test","effort":"low"}', (await prefs()).autoTitle);
    await page.selectOption('#at-runtime', 'claude');
    await wait(other, 'and back', () => document.getElementById('at-model').value === 'haiku');
    await layout(page, 'titles on');
    await shot(page, 'titles-on');
    await page.emulateMedia({ colorScheme: 'dark' });
    await shot(page, 'titles-on-dark');
    await tap(page, '#settings-back');
    await show(page, '#reply-language');
    await layout(page, 'AI 服务与记忆, titles on');
    await shot(page, 'ai-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    for (const p of [page, other]) await tap(p, '#settings-dialog [data-close]');

    /* ---- a new chat gets its title ---- */
    await page.evaluate(() => document.body.classList.remove('drawer-open'));
    if (phone && await page.locator('#scrim').isVisible()) await page.touchscreen.tap(screen.viewport.width - 10, 300);
    await page.fill('#input', ASK);
    if (phone) await page.tap('#send'); else await page.press('#input', 'Enter');
    await wait(page, 'the reply comes without waiting', () => document.querySelector('#messages .msg-assistant')?.textContent.includes('世界'));
    check('meanwhile the title is the message', await page.textContent('#chat-title') === ASK, await page.textContent('#chat-title'));
    if (!phone) await shot(page, 'before-title');
    await page.fill('#input', '顺便看看明天的');
    await page.evaluate(() => { const i = document.getElementById('input'); i.focus(); i.setSelectionRange(2, 2); });
    await writeFile(gate, '');
    await wait(page, 'the header changes by itself', (t) => document.getElementById('chat-title').textContent === t && document.title.startsWith(t), TITLE);
    check('what is being typed is left alone', await page.evaluate(() => { const i = document.getElementById('input'); return i.value === '顺便看看明天的' && i.selectionStart === 2 && document.activeElement === i; }));
    await wait(page, 'so does the sidebar', (t) => [...document.querySelectorAll('#conv-groups .conv-item .conv-title')].some((n) => n.textContent.includes(t)), TITLE);
    await wait(other, 'and the sidebar of the other page', (t) => [...document.querySelectorAll('#conv-groups .conv-item .conv-title')].some((n) => n.textContent.includes(t)), TITLE);
    check('one call was made', (await readFile(log, 'utf8')).trim().split('\n').length === 1);
    await shot(page, 'titled');
    await drawer(page);
    const row = page.locator('#conv-groups .conv-item', { hasText: TITLE }).locator('.conv-title').first();
    check('the row shows all of it', await row.evaluate((n) => n.scrollWidth <= n.clientWidth + 1));
    if (phone) await shot(page, 'titled-list');
    await page.fill('#search', '昨天没跑');
    await wait(page, 'search finds it', (t) => { const rows = [...document.querySelectorAll('#conv-groups .conv-item')].filter((n) => n.getClientRects().length); return rows.length === 1 && rows[0].textContent.includes(t); }, TITLE);
    await page.fill('#search', '');

    /* ---- when it cannot be done ---- */
    await c.start('echo title-limit');
    for (let i = 0; i < 100 && !(await c.api('GET', '/api/chat-titles')).last?.error; i += 1) await page.waitForTimeout(50);
    await settings(page);
    await titles(page);
    await wait(page, 'the last failure is told', () => /最近一次没有生成出来：You've hit your limit/.test(document.querySelector('.set-warn').textContent));
    await layout(page, 'a failure');
    await shot(page, 'titles-failed');

    let change = (r) => r;
    await context.route('**/api/models', async (route) => {
      const res = await route.fetch();
      const data = await res.json();
      await route.fulfill({ response: res, json: { ...data, runtimes: change(data.runtimes) } });
    });
    const again = async (fn) => { change = fn; await page.reload(); await page.waitForSelector('#conv-groups .conv-item[data-id]', { state: 'attached' }); await settings(page); await titles(page); };
    await again((all) => all.filter((r) => r.id !== 'claude'));
    await wait(page, 'an account that is gone is not replaced silently', () => document.getElementById('at-runtime').selectedOptions[0].textContent === '原来选的账号（已不可用）' && /已经不在了，请重新选择/.test(document.querySelector('.set-warn').textContent));
    await layout(page, 'account gone');
    await shot(page, 'titles-gone');
    await again((all) => all.map((r) => ({ ...r, available: false, message: r.id === 'claude' ? 'Claude 还没有登录' : '' })));
    await wait(page, 'one that cannot be used now says why', () => /Claude.* 现在不可用：Claude 还没有登录/.test(document.querySelector('.set-warn').textContent));
    await tap(page, '.set-stack .ui-toggle-row');
    await wait(page, 'it can be switched off, and not on again without an account', () => { const box = document.querySelector('.set-stack input[type=checkbox]'); return !box.checked && box.disabled && /现在没有可用的账号：Claude 还没有登录/.test(document.querySelector('.set-warn').textContent); });
    await layout(page, 'no account');
    await shot(page, 'titles-nobody');
  } catch (err) {
    check('the whole way through', false, err.message.split('\n').slice(0, 3).join(' '));
  } finally {
    await context.close();
    await writeFile(gate, '');
    await ctx.app.close();
    await rm(gate, { force: true });
    await dirs.cleanup().catch(() => {});
  }
}

for (const [name, screen] of Object.entries(SCREENS)) if (!ONLY || ONLY === name) await onScreen(name, screen);
await browser.close();
console.log(failed ? `${failed} failed` : 'all good');
process.exit(failed ? 1 : 0);
