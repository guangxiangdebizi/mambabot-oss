#!/usr/bin/env node
// A link to another chat in the owner's bubble: shown as that chat's title, opened in this page, and
// still the text as written for copy, quote, edit, search and export. Two phones and a desktop, each with its
// own server.
//   node scripts/e2e-chat-link.mjs [folder for screenshots]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import path from 'node:path';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { client, makeDirs, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const SHOTS = process.argv[2] || '';
const SCREENS = {
  'phone-360': { viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  'phone-390': { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
};
const EVIL = '<img src=x onerror="window.hacked=1"> 价格表';

let failed = 0;
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });

async function onScreen(name, screen) {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, { durableRuns: false });
  const c = await client(ctx);
  const phone = Boolean(screen.hasTouch);
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : ` (${JSON.stringify(got)})`}`); };
  const context = await browser.newContext({ ...screen, acceptDownloads: true });
  context.setDefaultTimeout(6000);
  const [cookie, value] = c.cookie.split('=');
  // What would be on the clipboard. The real one is shared by the pages of all the screens.
  await context.addInitScript(() => {
    navigator.clipboard.writeText = async (t) => { window.copied = t; };
    addEventListener('copy', (e) => { window.copied = e.defaultPrevented ? e.clipboardData.getData('text/plain') : document.getSelection().toString(); });
  });
  await context.addCookies([{ name: cookie, value, url: ctx.origin }]);

  try {
    const say = async (text, title) => {
      const { id, run } = await c.start(text);
      await c.follow(id, run.id);
      if (title) await c.api('PATCH', `/api/conversations/${id}`, { title });
      return id;
    };
    const target = await say('echo 端口是 8123', 'compass 上线 [第二版]');
    const evil = await say('echo 价格', EVIL);
    const url = (id) => `${ctx.origin}/#${id}`;
    const foreign = `https://other.example.com/#${target}`;
    const text = `参考 [compass 上线 【第二版】](${url(target)}) 和 ${url(evil)}，**别的**照旧：[文档](https://example.com/a) ${foreign}\n第二行`;
    const here = await say(text, '接着做');

    const page = await context.newPage();
    page.on('pageerror', (e) => check('no page error', false, e.message));
    page.on('console', (m) => { if (m.type() === 'error') check('no console error', false, m.text()); });
    const tap = (selector) => (phone ? page.tap(selector) : page.click(selector));
    const shot = (what) => SHOTS && page.screenshot({ path: path.join(SHOTS, `chat-link-${name}-${what}.png`) });
    const BUBBLE = '.msg-user .bubble';
    const clipboard = () => page.evaluate(() => window.copied);

    await page.goto(url(here));
    await page.waitForFunction((sel) => document.querySelectorAll(`${sel} .chat-link`).length === 2, BUBBLE);
    await page.waitForFunction((t) => document.querySelector('.bubble .chat-link').textContent === t, 'compass 上线 [第二版]');
    const shown = await page.textContent(BUBBLE);
    check('titles in place of the two links, the rest as typed', shown === `参考 compass 上线 [第二版] 和 ${EVIL}，**别的**照旧：[文档](https://example.com/a) ${foreign}\n第二行`, shown);
    check('a title is text', !await page.locator(`${BUBBLE} img`).count() && !await page.evaluate(() => window.hacked));
    check('nothing else is a link', await page.locator(`${BUBBLE} a`).count() === 2);
    const bad = await page.evaluate((touch) => {
      const out = [];
      if (document.documentElement.scrollWidth > innerWidth) out.push('overflow');
      const box = document.querySelector('.msg-user .bubble').getBoundingClientRect();
      for (const a of document.querySelectorAll('.bubble .chat-link')) {
        for (const r of a.getClientRects()) {
          if (r.left < box.left || r.right > box.right) out.push('out of the bubble');
          if (touch && r.height < 40) out.push(`small ${r.height}`);
        }
      }
      return out;
    }, phone);
    check('layout', !bad.length, bad);
    await shot('light');

    // Copying: the button, everything selected, a title alone. Quoting.
    if (!phone) await page.hover('.msg-user');
    await tap('.msg-user [data-action="copy-msg"]');
    check('the copy button gives the text as written', await clipboard() === text, await clipboard());
    const copySelection = async (selector) => {
      await page.evaluate((sel) => {
        const range = document.createRange();
        range.selectNodeContents(document.querySelector(sel));
        const s = document.getSelection();
        s.removeAllRanges();
        s.addRange(range);
      }, selector);
      await page.keyboard.press('Control+c');
      return clipboard();
    };
    check('so does selecting it', await copySelection(BUBBLE) === text, await clipboard());
    await page.waitForSelector('.quote-bar:not([hidden])');
    check('and a title alone', await copySelection(`${BUBBLE} .chat-link`) === `[compass 上线 【第二版】](${url(target)})`, await clipboard());
    await copySelection(BUBBLE);
    await page.waitForTimeout(400); // the bar follows the selection a little later
    await tap('.quote-bar button');
    const quoted = await page.inputValue('#input');
    check('and quoting it', quoted.startsWith(`> 参考 [compass 上线 【第二版】](${url(target)}) 和 ${url(evil)}，`), quoted);
    await page.fill('#input', '');

    // Editing and what is kept.
    if (!phone) await page.hover('.msg-user');
    await tap('.msg-user [data-action="edit"]');
    check('editing has the text as written', await page.inputValue('.edit-box textarea') === text);
    await tap('.edit-box .btn-ghost');
    check('the stored message is not changed', (await c.conv(here)).messages[0].parts[0].text === text);
    const { conversations } = await c.api('GET', `/api/conversations?q=${encodeURIComponent('第二版】](http')}`);
    check('search finds the text as written', conversations.some((x) => x.id === here));
    const download = page.waitForEvent('download');
    await page.evaluate(() => document.querySelector('#input').focus());
    await page.keyboard.type('/export');
    await page.keyboard.press('Enter');
    const exported = await readFile(await (await download).path(), 'utf8');
    check('so has the export', JSON.parse(exported).messages[0].parts[0].text === text, exported);

    // Another tab renames the chat; then the link opens it here.
    await page.fill('#input', '');
    await c.api('PATCH', `/api/conversations/${target}`, { title: 'compass 上线' });
    await page.waitForFunction(() => document.querySelector('.bubble .chat-link').textContent === 'compass 上线');
    check('a rename shows', true);
    await page.emulateMedia({ colorScheme: 'dark' });
    await shot('dark');
    const pages = context.pages().length;
    await page.evaluate(() => { window.samePage = true; });
    await tap(`${BUBBLE} .chat-link`);
    await page.getByText('echo:echo 端口是 8123').waitFor();
    check('the chat opens in this page', await page.evaluate(() => window.samePage) && page.url() === url(target) && context.pages().length === pages);
    await page.goBack();
    await page.waitForSelector(`${BUBBLE} .chat-link`);
    check('back returns', page.url() === url(here));

    // A deleted chat: the text as written.
    await c.api('DELETE', `/api/conversations/${target}`);
    await page.reload();
    await page.waitForFunction((t) => document.querySelector('.msg-user .bubble')?.textContent.includes(t), `[compass 上线 【第二版】](${url(target)})`);
    check('a deleted chat is shown as written', await page.locator(`${BUBBLE} a`).count() === 1);

    // Added while a reply runs: queued, then taken in.
    await page.fill('#input', 'slow 一下');
    await tap('#send');
    await page.getByText('第2行').waitFor();
    await page.fill('#input', `再看 ${url(evil)}`);
    await page.keyboard.press('Enter');
    if (phone) await tap('#send').catch(() => {});
    await page.waitForSelector('.followup .chat-link');
    check('an addition to a running reply too', (await page.textContent('.followup .bubble')).trim() === `再看 ${EVIL}`, await page.textContent('.followup .bubble'));
  } catch (err) {
    check('finished', false, err.message);
    const page = context.pages()[0];
    if (SHOTS && page) await page.screenshot({ path: path.join(SHOTS, `chat-link-${name}-failed.png`) }).catch(() => {});
  } finally {
    await context.close();
    await ctx.app.close();
    await dirs.cleanup();
  }
}

await Promise.all(Object.entries(SCREENS).map(([name, screen]) => onScreen(name, screen)));
await browser.close();
console.log(failed ? `${failed} FAILED` : 'all ok');
process.exit(failed ? 1 : 0);
