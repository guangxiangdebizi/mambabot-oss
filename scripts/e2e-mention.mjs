#!/usr/bin/env node
// @ in the composer lists the owner's other chats below the files: on two phones and a desktop, each
// with its own server, from typing `@compass` to the AI reading the chat that was picked.
//   node scripts/e2e-mention.mjs [folder for screenshots]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import path from 'node:path';
import { createRequire } from 'node:module';
import { writeFile } from 'node:fs/promises';
import { client, makeDirs, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const SHOTS = process.argv[2] || '';
const SCREENS = {
  'phone-360': { viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  'phone-390': { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
};
const LONG = 'compass 迁移到新服务器之后登录页偶尔打不开的排查过程和结论';

let failed = 0;
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });

async function onScreen(name, screen) {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  const c = await client(ctx);
  const phone = Boolean(screen.hasTouch);
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok && got === '' ? '' : ` (${JSON.stringify(got)})`}`); };
  const context = await browser.newContext(screen);
  context.setDefaultTimeout(6000);
  const [cookie, value] = c.cookie.split('=');
  await context.addCookies([{ name: cookie, value, url: ctx.origin }]);

  try {
    const { project } = await c.api('POST', '/api/projects', { name: '家里的服务器' });
    const say = async (text, title, body) => {
      const { id, run } = await c.start(text, body);
      await c.follow(id, run.id);
      await c.api('PATCH', `/api/conversations/${id}`, { title });
      return id;
    };
    const target = await say('echo compass 的端口是 8123', 'compass 上线 [第二版]');
    await say('echo 排查', LONG, { projectId: project.id });
    await say('echo 正文里才有 compass', '周末去哪');
    const here = await say('echo 这个对话', 'compass 的后续');
    // More files than the list has room for: the chats are below them.
    for (let i = 1; i <= 12; i += 1) await writeFile(path.join(dirs.claudeCwd, `compass-notes-${i}.md`), 'x');

    const page = await context.newPage();
    page.on('pageerror', (e) => check('no page error', false, e.message));
    page.on('console', (m) => { if (m.type() === 'error') check('no console error', false, m.text()); });
    const tap = (selector) => (phone ? page.tap(selector) : page.click(selector));
    const shot = (what) => SHOTS && page.screenshot({ path: path.join(SHOTS, `mention-${name}-${what}.png`) });
    const chats = () => page.$$eval('#mention-pop .cmd-chat .cmd-name', (all) => all.map((n) => n.textContent));
    const type = async (text) => { await tap('#input'); await page.fill('#input', ''); await page.keyboard.type(text); };
    const listed = () => page.waitForSelector('#mention-pop:not([hidden]) .cmd-item');
    const layout = async (what) => {
      const bad = await page.evaluate((touch) => {
        const out = [];
        const pop = document.getElementById('mention-pop');
        const box = pop.getBoundingClientRect();
        if (pop.scrollWidth > pop.clientWidth || document.documentElement.scrollWidth > innerWidth) out.push('overflow');
        if (box.top < 0 || box.left < 0 || box.right > innerWidth) out.push('off screen');
        if (box.bottom > document.getElementById('composer').getBoundingClientRect().top) out.push('over the composer');
        for (const b of pop.children) {
          const r = b.getBoundingClientRect();
          if (touch && r.height < 40) out.push(`small ${b.textContent} ${r.height}`);
          const [n, d] = [...b.children].map((x) => x.getBoundingClientRect());
          if (d && d.width && n.right > d.left + 0.5) out.push(`overlap ${b.textContent}`);
        }
        const rows = [...pop.querySelectorAll('.cmd-item')].map((x) => x.getBoundingClientRect());
        if (rows.some((r, i) => i && r.top < rows[i - 1].bottom - 0.5)) out.push('rows overlap');
        return out;
      }, phone);
      check(`${what}: layout`, !bad.length, bad.length ? bad : '');
    };
    const inView = (selector) => page.$eval(selector, (n) => {
      const r = n.getBoundingClientRect();
      const p = document.getElementById('mention-pop').getBoundingClientRect();
      return r.top >= p.top && r.bottom <= p.bottom && n.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    });

    await page.goto(`${ctx.origin}/#${here}`);
    await page.getByText('echo:echo 这个对话').waitFor();
    await type('参考 @compass');
    await listed();
    check('files first, then the chats by title, without this one', JSON.stringify(await chats()) === JSON.stringify([LONG, 'compass 上线 [第二版]'])
      && await page.$eval('#mention-pop .cmd-item', (n) => !n.classList.contains('cmd-chat')), await chats());
    check('ten files, as before', await page.locator('#mention-pop .cmd-item:not(.cmd-chat)').count() === 10);
    check('the group is in view below the files', await inView('#mention-pop .cmd-group'));
    await layout('list');
    await shot('files');
    await tap('#mention-pop .cmd-group');
    check('its name goes to it', await inView('#mention-pop .cmd-chat'));
    check('the text field keeps the focus', await page.evaluate(() => document.activeElement.id === 'input'));
    await layout('chats');
    await shot('chats');
    if (phone) {
      // Touching a row to scroll the list picks nothing.
      const box = await (await page.$('#mention-pop .cmd-chat')).boundingBox();
      const cdp = await context.newCDPSession(page);
      const at = { x: box.x + 80, y: box.y + 20 };
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
      for (let i = 1; i <= 6; i += 1) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: at.x, y: at.y + i * 15 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      check('scrolling picks nothing', await page.inputValue('#input') === '参考 @compass' && await page.isVisible('#mention-pop'));
      await tap('#mention-pop .cmd-group');
    }
    await tap('#mention-pop .cmd-chat:nth-last-child(1)');
    const text = `参考 [compass 上线 【第二版】](${ctx.origin}/#${target}) `;
    check('a link to the chat goes in', await page.inputValue('#input') === text, await page.inputValue('#input'));
    check('the list is gone', !await page.isVisible('#mention-pop'));
    await shot('inserted');
    await page.keyboard.type('echo 接着做');
    await tap('#send');
    await page.getByText('消息里的链接指向所有者在 MambaBot 里的其他对话').waitFor();
    check('the AI is told which chat it is', (await c.text(here)).includes(`「compass 上线 [第二版]」，id：${target}`));
    const bubble = await page.locator('.bubble').last().textContent();
    check('the message shows the title of the chat', bubble === '参考 compass 上线 [第二版] echo 接着做', bubble);
    await shot('sent');

    // The keyboard: down past the files, Enter. Nothing typed: the latest chats.
    if (!phone) {
      await type('@compass');
      await listed();
      for (let i = 0; i < 10; i += 1) await page.keyboard.press('ArrowDown');
      check('arrows reach the chats, in view', await inView('#mention-pop .cmd-chat.active'));
      await page.keyboard.press('Enter');
      check('Enter takes one', (await page.inputValue('#input')).startsWith(`[${LONG}](`), await page.inputValue('#input'));
    }
    await type('@');
    await listed();
    check('@ alone: the latest chats', (await chats()).length === 3 && (await chats())[0] === '周末去哪', await chats());
    await type('@周末');
    await page.waitForFunction(() => document.querySelectorAll('#mention-pop .cmd-item').length === 1);
    check('only chats match', (await chats()).join() === '周末去哪', await chats());
    await layout('one chat');
    await page.emulateMedia({ colorScheme: 'dark' });
    await type('@compass');
    await page.waitForFunction(() => document.querySelectorAll('#mention-pop .cmd-item').length === 12);
    await tap('#mention-pop .cmd-group');
    await shot('dark');

    // The project's files cannot be searched: its chats still can.
    await page.route('**/search?mode=files**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: 'not json' }));
    await type('@compass');
    await page.waitForFunction(() => document.querySelectorAll('#mention-pop .cmd-item').length === 2);
    check('chats without the files', (await chats()).length === 2);
    await type('#compass');
    await page.waitForTimeout(400);
    check('# lists no chats', !await page.isVisible('#mention-pop .cmd-chat'));
  } catch (err) {
    check('finished', false, err.message);
    const page = context.pages()[0];
    if (SHOTS && page) await page.screenshot({ path: path.join(SHOTS, `mention-${name}-failed.png`) }).catch(() => {});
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
