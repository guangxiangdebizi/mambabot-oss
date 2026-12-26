#!/usr/bin/env node
// What a chat runs on, in a real browser, on two phones and a desktop: 默认 effort stays 默认 whatever
// new chats start with, and a change that fails is taken back in the chat it was made in only.
//   node scripts/e2e-models.mjs [folder for screenshots]     (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { client, makeDirs, startApp, until } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const shots = process.argv[2] || '';
const phone = { isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const SIZES = { '360x780': { viewport: { width: 360, height: 780 }, ...phone }, '390x844': { viewport: { width: 390, height: 844 }, ...phone }, '1440x900': { viewport: { width: 1440, height: 900 } } };
let failed = 0;

async function shard(browser, size) {
  const touch = size !== '1440x900';
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, { durableRuns: false });
  const c = await client(ctx);
  const models = await until(async () => {
    const list = (await c.api('GET', '/api/models')).runtimes[0].models.filter((m) => m.efforts.includes('high'));
    return list.length > 1 && list;
  }, 'the models');
  const [first, second] = models;
  // As the header names them: the default goes by the model behind it.
  for (const m of [first, second]) m.displayName = m.value === 'default' ? m.description.split('·')[0].trim() : m.displayName;
  const add = async (title, settings) => {
    const { conversation } = await c.api('POST', '/api/conversations', settings);
    await c.api('PATCH', `/api/conversations/${conversation.id}`, { title });
    return conversation.id;
  };
  const a = await add('整理清单', { model: first.value, effort: null });
  const b = await add('周报', { model: second.value, effort: null });
  await c.api('PUT', '/api/prefs', { model: first.value, effort: 'high' }); // chosen for some other new chat

  const [name, value] = c.cookie.split('=');
  const context = await browser.newContext(SIZES[size]);
  context.setDefaultTimeout(6000);
  await context.addCookies([{ name, value, url: ctx.origin }]);
  const page = await context.newPage();
  const errors = [];
  let refused = 0;
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !(refused && /ERR_FAILED/.test(m.text()) && refused--)) errors.push(m.text()); });
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${size} ${what}${ok || got === '' ? '' : ` (got ${JSON.stringify(got)})`}`); };
  const shot = (n) => shots && page.screenshot({ path: path.join(shots, `${n}-${size}.png`) });
  const press = (sel) => (touch ? page.tap(sel) : page.click(sel));
  const settings = async (id) => (await c.conv(id)).settings;
  const header = () => page.textContent('#model-btn-name');
  const open = async (id, model) => {
    await page.evaluate((to) => { location.hash = to; }, id);
    await page.waitForFunction((t) => document.querySelector('#model-btn-name').textContent.includes(t), model.displayName);
  };
  const effortShown = async () => {
    await press('#model-btn');
    const shown = await page.textContent('#effort-seg [aria-checked="true"]');
    return shown.trim();
  };

  try {
    await page.goto(`${ctx.origin}/#${a}`);
    await page.waitForFunction((t) => document.querySelector('#model-btn-name').textContent.includes(t), first.displayName);
    const shown = await effortShown();
    await shot('1-default');
    check('the menu says 默认', shown === '默认', shown);
    await page.keyboard.press('Escape');
    const asked = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith(`/${a}/messages`));
    await page.fill('#input', 'echo 你好');
    await press('#send');
    const sent = await asked;
    check('and that is what is sent', sent.postDataJSON().effort === null);
    await c.follow(a, (await (await sent.response()).json()).run.id);
    const reply = await c.reply(a);
    check('the engine got no effort', !reply.requested.effort, reply.requested.effort);
    check('the chat is still on 默认', (await settings(a)).effort === null, await settings(a));

    // A change of the first chat is on its way when the second one is opened, and then fails.
    let fail;
    await page.route((u) => u.pathname === `/api/conversations/${a}`, async (r) => {
      if (r.request().method() !== 'PATCH') { await r.continue(); return; }
      await new Promise((ok) => { fail = ok; });
      refused += 1;
      await r.abort();
    });
    await press('#model-btn');
    await press(`#model-pop [data-model="${second.value}"]`);
    await page.waitForFunction((t) => document.querySelector('#model-btn-name').textContent.includes(t), second.displayName);
    if (await page.isVisible('#model-pop')) await page.keyboard.press('Escape');
    await c.api('PATCH', `/api/conversations/${b}`, { settings: { runtime: 'claude', model: first.value, effort: 'low' } });
    await open(b, first);
    fail();
    await page.waitForSelector('#toast:not([hidden])');
    const said = await page.textContent('#toast');
    await shot('2-failed-elsewhere');
    check('the failure names its chat', /「整理清单」/.test(said), said);
    check('the chat now open keeps its model', (await header()).includes(first.displayName));
    const kept = await settings(b);
    check('on the server as well', kept.model === first.value && kept.effort === 'low', kept);
    await page.unroute((u) => u.pathname === `/api/conversations/${a}`);
    await open(a, first);
    check('the first one is what the server has', (await settings(a)).model === first.value);
    check('no console errors', !errors.length, errors);
  } catch (err) {
    check('ran to its end', false, err.message.split('\n').slice(0, 3).join(' | '));
    await shot('failed');
  } finally {
    await context.close();
    await ctx.app.close?.();
    await dirs.cleanup().catch(() => {});
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });
try {
  if (shots) await fs.mkdir(shots, { recursive: true });
  await Promise.all(Object.keys(SIZES).map((size) => shard(browser, size)));
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
