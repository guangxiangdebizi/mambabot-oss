#!/usr/bin/env node
// 「上下文额度」 in a real browser, on two phones (one dark) and a desktop: the sizes offered are the
// engine's, the choice reaches it with the next reply, and the ring shows what it confirmed.
//   node scripts/e2e-context.mjs [folder for screenshots]     (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { login, makeDirs, request, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const shots = process.argv[2] || '';
if (shots) await fs.mkdir(shots, { recursive: true });
const phone = { isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const SIZES = {
  '360x780': { viewport: { width: 360, height: 780 }, ...phone },
  '390x844': { viewport: { width: 390, height: 844 }, ...phone, colorScheme: 'dark' },
  '1440x900': { viewport: { width: 1440, height: 900 } },
};

const dirs = await makeDirs();
const ctx = await startApp(dirs, {
  maxRuns: 6,
  codexEmail: '', codexHome: dirs.root, codexBin: process.execPath, codexPrefixArgs: [fileURLToPath(new URL('../test/fixtures/fake-codex.mjs', import.meta.url))],
});
const cookie = await login(ctx.port, ctx.password);
const [name, value] = cookie.split('=');
await request(ctx.port, 'PUT', '/api/ui-config', { cookie, body: { preset: 'pro' } }); // the ring is in its composer
/** A chat whose last reply used `used` of the 1M the model has. */
async function chat(used) {
  const conv = await ctx.app.store.create({ provider: 'claude', model: 'default' });
  const at = new Date().toISOString();
  conv.title = '额度';
  conv.messages.push({ id: 'u', parentId: null, role: 'user', createdAt: at, parts: [{ type: 'text', text: '你好' }] },
    { id: 'a', parentId: 'u', role: 'assistant', status: 'done', provider: 'claude', requested: { provider: 'claude', model: 'default' }, createdAt: at, finishedAt: at,
      parts: [{ type: 'text', text: '好的' }], claudeContext: { totalTokens: used, maxTokens: 1000000 } });
  conv.leafId = 'a';
  await ctx.app.store.saveNow(conv);
  return conv;
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });
let failed = 0;
const errors = [];

async function shard(size) {
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${size} ${what}${ok || got === '' ? '' : ` (got ${JSON.stringify(got)})`}`); };
  const context = await browser.newContext(SIZES[size]);
  context.setDefaultTimeout(8000);
  await context.addCookies([{ name, value, url: ctx.origin }]);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  const press = (sel) => (SIZES[size].hasTouch ? page.locator(sel).tap() : page.locator(sel).click());
  const row = '#ctx-pop .ctx-pop-limit';
  const shot = async (what) => { if (shots) { await page.waitForTimeout(250); await page.screenshot({ path: path.join(shots, `4-${what}-${size}.png`) }); } };
  const open = async () => {
    if (await page.isVisible('#ctx-pop')) { await page.keyboard.press('Escape'); await page.waitForSelector('#ctx-pop', { state: 'hidden' }); }
    await press('[data-widget-id="context"]:visible');
    await page.waitForFunction((s) => { const n = document.querySelector(s); return n && !n.textContent.includes('正在核实'); }, row);
  };
  const view = () => page.evaluate((s) => {
    const n = document.querySelector(s);
    return { sizes: [...n.querySelectorAll('.seg button')].map((b) => b.textContent), on: n.querySelector('[aria-checked="true"]')?.textContent, note: n.querySelector('.ctx-pop-meta')?.textContent, reset: n.querySelector('.cli-link')?.textContent };
  }, row);
  const noted = (text) => page.waitForFunction(([s, t]) => document.querySelector(s)?.querySelector('.ctx-pop-meta')?.textContent.includes(t), [row, text]).then(() => true, () => false);
  const send = async (text) => {
    await page.fill('#input', text);
    const settled = page.waitForResponse((r) => r.url().includes('view=window'), { timeout: 3000 }).catch(() => {}); // read again after a reply
    await press('#send');
    const sent = () => ctx.app.store.get(page.url().split('#')[1])?.messages.slice(-2);
    for (const end = Date.now() + 8000; Date.now() < end; await page.waitForTimeout(50)) {
      const [u, a] = sent() || [];
      if (a?.status === 'done' && u.parts[0].text === text) break;
    }
    await settled;
    await page.waitForTimeout(300);
    return sent().at(-1);
  };

  const conv = await chat(400000);
  await page.goto(`${ctx.origin}/#${conv.id}`);
  await page.waitForSelector('#messages .msg');
  await open();
  let v = await view();
  check('the engine\'s sizes, its default chosen', v.sizes.join() === '200k,默认 1M' && v.on === '默认 1M' && !v.reset, v);
  check('the limit the engine confirmed', v.note === '引擎确认上限 1M', v.note);
  const box = await page.evaluate((s) => {
    const pop = document.querySelector('#ctx-pop').getBoundingClientRect();
    return { wide: document.documentElement.scrollWidth - innerWidth, inside: pop.left >= 0 && pop.right <= innerWidth && pop.top >= 0 && pop.bottom <= innerHeight + 1,
      small: [...document.querySelectorAll(`${s} button`)].filter((b) => b.getBoundingClientRect().height < 40).length, spills: [...document.querySelectorAll('#ctx-pop *')].filter((n) => n.getBoundingClientRect().right > pop.right || (n.tagName === 'BUTTON' && n.scrollWidth > n.clientWidth + 1)).map((n) => n.className) };
  }, row);
  check('fits the window, no horizontal overflow', box.wide <= 0 && box.inside && !box.spills.length, box);
  if (SIZES[size].hasTouch) check('touch targets are 40 px', box.small === 0, box);
  await shot('limit');

  await press(`${row} .seg button >> nth=0`);
  await page.waitForSelector('#confirm-dialog[open]');
  const asked = await page.textContent('#confirm-text');
  check('below what is used: says what will happen', asked.includes('已用 400k') && asked.includes('压缩成摘要'), asked);
  await shot('below-used');
  await press('#confirm-dialog button[value="cancel"]');
  await page.waitForTimeout(200);
  check('cancelled: nothing changes', (await view()).on === '默认 1M' && !ctx.app.store.get(conv.id).settings.contextLimit);
  await press(`${row} .seg button >> nth=0`);
  await press('#confirm-ok');
  check('says when it applies', await noted('下一条消息起改为 200k'), await view());
  check('the ring still shows what the engine reported', (await page.textContent('#ctx-pop .ctx-pop-sub')).includes('/ 1M'));
  await shot('chosen');
  await page.reload();
  await page.waitForSelector('#messages .msg');
  await open();
  check('kept with the chat', (await view()).on === '200k');
  await page.keyboard.press('Escape');
  const last = await send('args-settings');
  check('the engine got it', JSON.stringify(last.parts).includes('CLAUDE_CODE_DISABLE_1M_CONTEXT'), last.parts);
  await open();
  v = await view();
  check('and confirms it', v.note === '引擎确认上限 200k' && (await page.textContent('#ctx-pop .ctx-pop-sub')).includes('/ 200k'), v);
  await shot('confirmed');
  await press(`${row} .cli-link`);
  check('one tap back to the default', await noted('下一条消息起改为 1M') && !(await view()).reset && !ctx.app.store.get(conv.id).settings.contextLimit, await view());

  // The same row in 上下文与花费, where every layout has it.
  await page.keyboard.press('Escape');
  await page.evaluate("import('/extras.js').then((m) => m.openStatus())");
  await page.waitForFunction(() => document.querySelectorAll('#status-body .kv').length > 1 && document.querySelector('#status-body .ctx-pop-limit .seg'));
  const sheet = await page.evaluate(() => { const n = document.querySelector('#status-body'); return { over: n.scrollWidth - n.clientWidth, sizes: n.querySelector('.seg').textContent }; });
  check('also in 上下文与花费', sheet.over <= 0 && sheet.sizes === '200k默认 1M', sheet);
  await page.locator('#status-body .ctx-pop-limit').scrollIntoViewIfNeeded();
  await shot('status');
  await page.keyboard.press('Escape');
  await open();

  // Another model is asked again.
  await press(`${row} .seg button >> nth=0`);
  await noted('引擎确认上限 200k');
  await page.keyboard.press('Escape');
  const pick = (runtime, model) => page.evaluate(([r, m]) => import('/model-picker.js').then((x) => x.setSelection(m, null, r)), [runtime, model]);
  await pick('claude', 'haiku');
  check('a model with the same size keeps it', ctx.app.store.get(conv.id).settings.contextLimit === 200000, ctx.app.store.get(conv.id).settings);
  await pick('claude', 'claude-haiku-4-5-20251001');
  check('one without it goes back to its default, and says so', !ctx.app.store.get(conv.id).settings.contextLimit && (await page.textContent('#toast')).includes('已恢复模型默认'));
  await open();
  v = await view();
  check('a single size is said, not offered', !v.sizes.length && v.note === '这个模型只有 200k 一档，不能调', v);
  await shot('one-size');
  await page.keyboard.press('Escape');

  // A new chat on Codex, chosen before the first message.
  await page.goto(`${ctx.origin}/`);
  await page.reload();
  await page.waitForSelector('#input');
  await page.waitForTimeout(400);
  await pick('codex', 'codex-test');
  await open();
  v = await view();
  check('Codex: the sizes in its catalogue', v.sizes.join() === '默认 110k,400k', v);
  await press(`${row} .seg button >> nth=1`);
  check('before the first message', await noted('从下一条消息起生效'), await view());
  await page.keyboard.press('Escape');
  await send('你好');
  await open();
  v = await view();
  check('Codex confirms the larger one', v.on === '400k' && v.note === '引擎确认上限 400k', v);
  await shot('codex');
  await context.close();
}

try {
  await Promise.all(Object.keys(SIZES).map((size) => shard(size).catch((err) => { failed += 1; console.log(`FAIL ${size} ${err.stack}`); })));
  if (errors.length) { failed += 1; console.log('FAIL console errors', errors); }
} finally {
  await browser.close();
  await ctx.app.close();
  await dirs.cleanup();
}
console.log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
