#!/usr/bin/env node
// 额度与用量 the way the owner meets it: the numbers in the list of services on two devices, a service
// that refuses to give any, a reply that brings its own, the warnings and where they lead, and
// signing in again to Claude before the login ends: as a command to run, and on the page where the
// owner turned that on. On two phones and a desktop.
//   node scripts/e2e-usage.mjs [folder for screenshots]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs; ONLY=<screen>)
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { client, makeDirs, startApp, until } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const SHOTS = process.argv[2] || '';
if (SHOTS) await mkdir(SHOTS, { recursive: true });
const SCREENS = {
  'phone-360': { viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, colorScheme: 'dark' },
  'phone-390': { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
};
const HOUR = 3600_000;
const FIXTURE = (name) => fileURLToPath(new URL(`../test/fixtures/fake-${name}.mjs`, import.meta.url));
const inHours = (h) => new Date(Date.now() + h * HOUR).toISOString();

let failed = 0;
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });

/** The numbers, the warnings, and signing in again on the page (the owner turned that on). */
async function everyday({ app, c, file, say, asked, phone, check, open, tap, wait, close, settings, shown, shot, picker, quotas, later }) {
  /* ---- two devices, one question ---- */
  const [page, other] = [await open(), await open()];
  check('a page that is only open asks nobody', await asked() === 0, await asked());
  await page.bringToFront();
  await picker(page);
  await wait(page, 'the list of services says what is left of each', quotas, 3);
  const said = await page.$$eval('#runtime-list .model-opt-quota', (els) => els.map((e) => e.textContent.trim()));
  check('the fullest window of each', said[0].includes('额度剩 39%') && said[1].includes('额度剩 88%') && said[2].includes('额度剩 72%'), said);
  await shot(page, 'picker');
  await page.keyboard.press('Escape');
  await other.bringToFront();
  await picker(other);
  await wait(other, 'the other device has the same numbers', quotas, 3);
  await other.close();
  await settings(page, 'usage');
  await page.waitForSelector('.us-panel .us-big');
  let now = await shown(page);
  check('the page shows them at once', now.big.join() === '剩 62%,剩 39%' && !now.note, now);
  check('one question for all of it', await asked() === 1, await asked());
  check('when the login ends stands with the account', /^登录 .+ 到期（4 天 \d+ 小时后） ?重新登录$/.test(now.signIn), now.signIn);
  await shot(page, 'page');

  /* ---- a service that gives no numbers ---- */
  await say(null);
  later(20);
  await tap(page, '.us-id-right button', '刷新');
  await wait(page, 'a refused read says so', () => /^额度这次没有读到，下面是 .+ 的数。服务暂时不给查，.+ 后才会再读。$/.test(document.querySelector('.us-panel .sheet-error')?.textContent || ''));
  now = await shown(page);
  check('the old numbers stay', now.big.join() === '剩 62%,剩 39%', now.big);
  check('nothing claims the plan has none', !/未提供|暂未返回|没有可以显示/.test(now.all), now.all);
  await shot(page, 'refused');
  await tap(page, '.us-id-right button', '刷新');
  await page.waitForTimeout(400);
  check('pressing again does not ask again', await asked() === 2, await asked());
  app.planUsage.expire('claude');
  await tap(page, '.usage-pill', 'Codex');
  await wait(page, 'another service is fine', () => document.querySelector('.us-panel .us-big')?.textContent === '剩 88%');
  await tap(page, '.usage-pill', 'Claude');
  await wait(page, 'without any earlier numbers it says that too', () => (document.querySelector('.us-panel .sheet-error')?.textContent || '').startsWith('额度没有读到，也没有以前的数可以显示。'));
  now = await shown(page);
  check('and that the cards were not read', now.big.length === 0 && now.all.includes('重置卡信息这次没有读到。') && !/未提供|暂未返回/.test(now.all), now.all);
  await shot(page, 'refused-nothing');

  /* ---- a reply brings its own numbers ---- */
  const sec = (h) => Math.floor((Date.now() + h * HOUR) / 1000);
  await writeFile(file('rate.json'), JSON.stringify({ status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: sec(2),
    unifiedWindows: { five_hour: { utilization: 0.88, resetsAt: sec(2), status: 'allowed_warning' }, seven_day: { utilization: 0.62, resetsAt: sec(50), status: 'allowed' } } }));
  process.env.FAKE_CLAUDE_RATE = file('rate.json');
  const before = await asked();
  const reply = await c.start('hello', { runtime: 'claude' });
  await c.follow(reply.id, reply.run.id);
  await wait(page, 'the open page follows the reply', () => document.querySelector('.us-panel .us-big')?.textContent === '剩 12%');
  check('the failure is over', !(await shown(page)).note, await shown(page));
  check('without asking', await asked() === before, [before, await asked()]);
  check('what no reply tells is not called missing', (await shown(page)).all.includes('重置卡信息还没有读到。'), (await shown(page)).all);
  await shot(page, 'from-a-reply');
  await close(page);
  await wait(page, 'the way into Settings warns', () => /额度已用 88%/.test(document.getElementById('account-sub').textContent));

  /* ---- the notices lead there ---- */
  await app.claudeLogins.watch.check();
  const inbox = async () => {
    if (phone) await page.evaluate(() => document.body.classList.contains('drawer-open') && document.querySelector('#scrim, .scrim')?.click());
    await page.waitForTimeout(350);
    const bell = page.locator('[data-widget-id="notify"]:visible').first();
    if (await bell.count()) await (phone ? bell.tap() : bell.click());
    else { await tap(page, '[data-widget-id="overflow"]:visible, #more-btn:visible'); await tap(page, '[data-widget-id="notify"]:visible'); }
    await page.waitForSelector('#notify-pop:not([hidden]) .ni-item');
  };
  await inbox();
  const notices = await page.$$eval('#notify-pop .ni-item', (els) => els.map((e) => e.innerText.replace(/\s+/g, ' ')));
  check('both are told', notices.some((n) => /Claude 5 小时额度已用 88%/.test(n)) && notices.some((n) => /Claude 的登录 .+ 到期/.test(n) && /还有 4 天/.test(n)), notices);
  await shot(page, 'notices');
  await tap(page, '#notify-pop .ni-item', '的登录');
  await page.waitForSelector('#settings-dialog[open] .us-signin');
  check('the notice opens the page of that account', await page.$eval('.usage-pill[aria-selected="true"]', (n) => n.textContent.includes('Claude')));

  /* ---- signing in again ---- */
  await tap(page, '.us-signin button', '重新登录');
  await page.waitForSelector('.glogin-sheet[open] .glogin-open');
  check('the address opens Claude, in a tab of its own', await page.$eval('.glogin-sheet[open] .glogin-open', (a) => a.href.startsWith('https://claude.ai/oauth/authorize') && a.target === '_blank'));
  await shot(page, 'sign-in');
  await page.fill('.glogin-sheet[open] .glogin-code', 'half-a-code');
  await tap(page, '.glogin-sheet[open] .glogin-form .btn');
  await wait(page, 'half a code is noticed', () => /中间的 #/.test(document.querySelector('.glogin-sheet[open] .glogin-error')?.textContent || ''));
  await page.fill('.glogin-sheet[open] .glogin-code', 'good-code#state');
  await tap(page, '.glogin-sheet[open] .glogin-form .btn');
  await wait(page, 'signed in again', () => /已重新登录 owner@example.test/.test(document.querySelector('.glogin-sheet[open]')?.innerText || ''));
  await shot(page, 'signed-in');
  await tap(page, '.glogin-sheet[open] .btn', '好的');
  await wait(page, 'the new date shows', () => /（(29|30) 天.*后）/.test(document.querySelector('.us-signin')?.textContent || '') && !document.querySelector('.us-signin.is-soon'));
  await until(() => app.notifications.list().items.filter((n) => n.kind === 'sign_in_ends').every((n) => n.read), 'taken back').then(() => check('the notice is taken back', true), () => check('the notice is taken back', false));
  await shot(page, 'new-date');
  await close(page);

  /* ---- other ways in ---- */
  await settings(page, 'ai');
  await tap(page, '#settings-body .link-btn', '登录到期与重新登录');
  await page.waitForSelector('#settings-dialog[open] .us-signin');
  check('Settings › AI 服务 leads there too', true);
  await page.close();
  const direct = await open('#~usage/codex');
  await direct.waitForSelector('#settings-dialog[open] .us-panel .us-big');
  check('an address from a push opens that service', await direct.$eval('.usage-pill[aria-selected="true"]', (n) => n.textContent.includes('Codex')) && !new URL(direct.url()).hash.includes('~'), direct.url());
}

/** As it comes: how to sign in again is said, not done on the page. */
async function guide({ app, check, open, tap, wait, shot }) {
  await app.claudeLogins.watch.check();
  const page = await open('#~usage/claude');
  await page.waitForSelector('#settings-dialog[open] .us-signin');
  const box = '#us-signin-how';
  check('the page names the date and offers to explain', /^登录 .+ 到期（4 天 \d+ 小时后） ?怎么重新登录$/.test(await page.$eval('.us-signin', (n) => n.innerText.replace(/\s+/g, ' '))) && await page.locator(box).isHidden(), await page.$eval('.us-signin', (n) => n.innerText));
  await tap(page, '.us-signin .link-btn', '怎么重新登录');
  await page.waitForSelector(box);
  const said = await page.$eval(box, (n) => n.innerText);
  check('the command, where to run it and what happens meanwhile', / auth login/.test(said) && /终端|PowerShell/.test(said) && said.includes('现在的登录照常可用'), said);
  await shot(page, 'guide');
  await tap(page, `${box} .cli-copy`);
  await wait(page, 'copying says so', () => /已复制登录命令/.test(document.body.innerText));
  check('what was copied is the command', await page.evaluate(() => navigator.clipboard.readText()) === await page.$eval(`${box} code`, (n) => n.textContent));
  await tap(page, '.us-id-right button', '刷新');
  await page.waitForTimeout(700);
  check('it stays open when the page is drawn again', await page.locator(box).isVisible() && await page.getAttribute('.us-signin .link-btn', 'aria-expanded') === 'true');
  await tap(page, '.us-signin .link-btn', '怎么重新登录');
  check('and closes', await page.locator(box).isHidden() && !await page.locator('.glogin-sheet[open]').count());
  const notice = app.notifications.list().items.find((n) => n.kind === 'sign_in_ends');
  check('the notice promises no more than that', notice?.body.includes('点开看怎么重新登录'), notice?.body);
  check('nothing on the page can start a login', await page.evaluate(async () => {
    const res = await fetch('/api/claude-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'start', runtime: 'claude' }) });
    return res.status;
  }) === 400);
}

/** One screen with a server of its own; `steps` get what they need to use it. */
async function onScreen(name, screen, steps, cfg = {}) {
  const dirs = await makeDirs();
  const file = (f) => path.join(dirs.root, f);
  const say = (limits) => writeFile(file('usage.json'), JSON.stringify(limits));
  const limits = (session, week) => [
    { kind: 'session', group: 'session', percent: session, resets_at: inHours(2.4) }, { kind: 'weekly_all', group: 'weekly', percent: week, resets_at: inHours(50) },
  ];
  await say(limits(38, 61));
  await writeFile(file('log'), '');
  await writeFile(file('ends'), inHours(4 * 24 + 1));
  await mkdir(file('codex'));
  await writeFile(path.join(dirs.root, 'codex', 'fake-codex-usage.json'), JSON.stringify({ usedPercent: 12, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 7200 }));
  delete process.env.FAKE_CLAUDE_RATE;
  Object.assign(process.env, { FAKE_CLAUDE_USAGE: file('usage.json'), FAKE_CLAUDE_LOG: file('log'), FAKE_CLAUDE_ENDS: file('ends') });
  const ctx = await startApp(dirs, {
    durableRuns: false, codexHome: file('codex'), codexBin: process.execPath, codexPrefixArgs: [FIXTURE('codex')],
    geminiBin: process.execPath, geminiPrefixArgs: [FIXTURE('gemini')], geminiDir: file('agy'), geminiEmail: 'fake@example.test', ...cfg,
  });
  const { app } = ctx;
  const c = await client(ctx);
  await until(async () => (await c.api('GET', '/api/models')).runtimes.filter((r) => r.models.length).length === 3, 'three services');
  const asked = async () => (await readFile(file('log'), 'utf8')).split('\n').filter((l) => l.startsWith('get_usage')).length;

  const context = await browser.newContext({ ...screen, permissions: ['clipboard-read', 'clipboard-write'] });
  context.setDefaultTimeout(15000);
  const [cookie, value] = c.cookie.split('=');
  await context.addCookies([{ name: cookie, value, url: ctx.origin }]);
  const phone = Boolean(screen.hasTouch);
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok || got === '' ? '' : ` (${JSON.stringify(got)})`}`); };
  const open = async (hash = '') => {
    const page = await context.newPage();
    page.on('pageerror', (e) => check('no page error', false, e.message));
    // The half code below is turned down with a 400, which the browser notes too.
    page.on('console', (m) => { if (m.type() === 'error' && !/status of 400/.test(m.text())) check('no console error', false, m.text()); });
    await page.goto(`${ctx.origin}/${hash}`);
    await page.waitForSelector('#app-view:not([hidden])');
    return page;
  };
  const tap = (page, selector, hasText) => { const l = page.locator(selector, { hasText }).first(); return phone ? l.tap() : l.click(); };
  const wait = (page, what, fn, arg) => page.waitForFunction(fn, arg).then(() => check(what, true), async () => check(what, false, await page.evaluate(() => (document.querySelector('dialog[open]') || document.body).innerText.slice(0, 500))));
  const drawer = async (page) => {
    if (phone && !await page.evaluate(() => document.body.classList.contains('drawer-open'))) { await page.tap('#menu'); await page.waitForTimeout(350); }
  };
  const close = async (page) => { await tap(page, '#settings-dialog [data-close]'); await page.waitForSelector('#settings-dialog:not([open])', { state: 'attached' }); };
  const settings = async (page, tab) => {
    await drawer(page);
    await tap(page, '#account-btn');
    await tap(page, `${phone ? '#settings-body .set-dir-row' : '#settings-nav .set-nav-item'}[data-tab="${tab}"]`);
  };
  /** The page as it reads, one line per part. */
  const shown = (page) => page.evaluate(() => ({
    note: document.querySelector('.us-panel .sheet-error')?.textContent || '',
    big: [...document.querySelectorAll('.us-panel .us-big')].map((n) => n.textContent),
    all: document.querySelector('.us-quota-zone')?.innerText || '',
    signIn: document.querySelector('.us-signin')?.innerText.replace(/\s+/g, ' ') || '',
  }));
  /** Nothing sideways, cut or on top of each other, and what is touched is large enough. */
  const shot = async (page, what) => {
    await page.waitForTimeout(300);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}-${what}.png`) });
    const bad = await page.evaluate((touch) => {
      const out = [];
      const root = [...document.querySelectorAll('dialog[open]')].at(-1) || document.body;
      const seen = (n) => n.getClientRects().length > 0;
      if (document.documentElement.scrollWidth > innerWidth) out.push('the page is sideways');
      for (const n of root.querySelectorAll('.sheet-body, .us-identity, .us-signin, .us-panel, .us-card, .glogin-body, .ni-item')) {
        if (!seen(n)) continue;
        const r = n.getBoundingClientRect();
        if (n.scrollWidth > n.clientWidth + 1 || r.left < -1 || r.right > innerWidth + 1) out.push(`${n.className} does not fit`);
      }
      if (touch) for (const n of root.querySelectorAll('.us-signin button, .us-id-right button, .glogin-body .btn, .glogin-body input')) if (seen(n) && n.getBoundingClientRect().height < 43.5) out.push(`「${n.textContent || n.placeholder}」 only ${Math.round(n.getBoundingClientRect().height)} high`);
      const parts = [...root.querySelectorAll('.us-quota-zone .us-id-main, .us-id-right, .us-signin, .us-panel > *')].filter(seen).map((n) => [n.className, n.getBoundingClientRect()]);
      for (const [i, [a, x]] of parts.entries()) for (const [b, y] of parts.slice(i + 1)) if (Math.min(x.right, y.right) - Math.max(x.left, y.left) > 2 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 2) out.push(`${a} over ${b}`);
      return out;
    }, phone);
    check(`layout, ${what}`, !bad.length, bad);
  };
  const picker = async (page) => { await tap(page, '#model-btn'); await page.waitForSelector('#model-pop:not([hidden]) #runtime-list .model-opt'); };
  const quotas = (n) => [...document.querySelectorAll('#runtime-list .model-opt-quota')].length >= n;
  const later = (min) => { app.planUsage.now = () => Date.now() + min * 60_000; };

  try {
    await steps({ app, c, file, say, asked, phone, check, open, tap, wait, close, settings, shown, shot, picker, quotas, later });
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}: ${err.message.split('\n').slice(0, 3).join(' | ')}`);
    const page = context.pages().at(-1);
    if (SHOTS && page) await page.screenshot({ path: path.join(SHOTS, `${name}-broken.png`) }).catch(() => {});
  } finally {
    await context.close();
    await ctx.app.close();
    await dirs.cleanup();
  }
}

for (const [name, screen] of Object.entries(SCREENS)) {
  if (process.env.ONLY && process.env.ONLY !== name) continue;
  await onScreen(name, screen, everyday, { claudeWebLogin: true });
  await onScreen(name, screen, guide);
}
await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
