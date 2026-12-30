#!/usr/bin/env node
// A browser handed to the owner (public/takeover.js), in a real browser on three screens, with a
// stand-in for the far one:
// - the page comes up by itself, a tap on it reaches the page
// - no picture: the reason, trying again, another page, giving up; "page closed" only when it is
// - a script in the server's own browser asks for the owner: in its chat, and gone when handed back
// Usage: node scripts/e2e-takeover.mjs [folder for pictures]   (ONLY=phone-390|phone-360|desktop)
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fakeDevtools } from '../test/fake-devtools.js';
import { client, makeDirs, startApp, until } from '../test/helpers.js';
import { helpOf } from '../src/browser-help.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const out = process.argv[2] || '';
if (out) await mkdir(out, { recursive: true });
const SIZES = { 'phone-390': [390, 844], 'phone-360': [360, 780], desktop: [1440, 900] };
const sizes = Object.entries(SIZES).filter(([name]) => !process.env.ONLY || process.env.ONLY === name);

let bad = 0;
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined });

/** What the far browser shows: a sign-in page, as a real picture. */
async function farPicture() {
  const p = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await p.setContent('<body style="margin:0;display:grid;place-items:center;height:100vh;font:28px sans-serif;background:#eef"><form style="background:#fff;padding:40px;border-radius:12px"><h1>Sign in</h1><input placeholder="Code" style="font-size:28px"><button style="font-size:28px">Next</button></form>');
  const jpeg = await p.screenshot({ type: 'jpeg', quality: 60 });
  await p.close();
  return jpeg;
}
const picture = await farPicture();

async function run(size, [width, height]) {
  const touch = width < 600;
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, { monitorEnabled: false, browserEnabled: true, browserBin: 'none' });
  const c = await client(ctx);
  const far = await fakeDevtools({ ports: 2, picture: () => picture });
  far.pages.push({ type: 'page', id: 'P2', url: 'https://accounts.example.test/verify/a/rather/long/path/that/does/not/fit/on/a/phone?token=1', title: '另一个标签页，标题很长很长很长很长很长很长很长很长' });
  const hub = ctx.app.taskMcp.takeover;
  hub.limits = { command: 1500, shot: 200, first: 1500 };
  hub.tunnels.discover = async () => [{ pid: 1, name: 'electron', ports: far.ports }];
  const ask = (more = {}) => hub.toolCall('request_takeover', { host: null, url_contains: 'example.test/login', reason: '登录后继续导出报表', kind: 'login', ...more });
  const [cookie, value] = c.cookie.split('=');
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, serviceWorkers: 'block', locale: 'zh-CN' });
  await context.addCookies([{ name: cookie, value, url: ctx.origin }]);
  const p = await context.newPage();
  p.setDefaultTimeout(12000);
  const check = (ok, what) => { console.log(`${ok ? 'ok' : 'not ok'} - ${size}: ${what}`); if (!ok) bad += 1; };
  p.on('pageerror', (e) => check(false, `page error: ${e.message}`));
  const wait = (ms) => p.waitForTimeout(ms);
  const tap = (s) => { const l = typeof s === 'string' ? p.locator(s).first() : s; return touch ? l.tap() : l.click(); };
  const button = (text) => p.locator('.tk button:visible', { hasText: text }).first();
  const shot = async (name) => { if (out) { await wait(250); await p.screenshot({ path: join(out, `${size}-${name}.png`) }); } };
  const shown = () => p.waitForFunction(() => document.querySelector('.tk-canvas')?.width === 800 && document.querySelector('.tk-note').hidden && !document.querySelector('.tk-stage').hidden);
  /** Every control that can be seen is whole, on the screen, tall enough for a thumb, and under nothing else. */
  const usable = () => p.evaluate(() => [...document.querySelectorAll('.tk button, .tk input:not([type=checkbox])')].filter((b) => b.checkVisibility()).flatMap((b) => {
    b.scrollIntoView({ block: 'nearest' });
    const r = b.getBoundingClientRect();
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    const ok = r.x >= 0 && r.right <= innerWidth + 0.5 && r.y >= 0 && r.bottom <= innerHeight + 0.5 && r.height >= 40 && b.contains(top);
    return ok ? [] : [`${b.textContent || b.placeholder} ${[r.x, r.y, r.width, r.height].map(Math.round)}`];
  }));
  const whole = async (what) => {
    const wrong = await usable();
    check(!wrong.length && await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${what}: every control can be reached${wrong.length ? ` (${wrong.join('; ')})` : ''}`);
  };

  try {
    await p.goto(ctx.origin);
    await p.waitForSelector('#input');

    /* A page that shows itself */
    const first = await ask();
    await shown();
    check(true, 'the page comes up by itself');
    await whole('with a picture');
    await shot('picture');
    const box = await p.locator('.tk-canvas').boundingBox();
    const at = [box.x + box.width / 2, box.y + box.height / 2];
    await (touch ? p.touchscreen.tap(...at) : p.mouse.click(...at));
    await until(() => far.calls.some((m) => m.params?.type === 'mouseReleased'), 'the tap to reach the page');
    const pressed = far.calls.find((m) => m.params?.type === 'mousePressed').params;
    check(Math.abs(pressed.x - 400) < 8 && Math.abs(pressed.y - 300) < 8, `a tap lands where it was made (${Math.round(pressed.x)}, ${Math.round(pressed.y)})`);

    /* No picture */
    far.mute.add('Page.captureScreenshot');
    far.still = true;
    await ask({ restart: true });
    await p.waitForSelector('.tk-choices');
    check(/停在「等第一张画面」/.test(await p.innerText('.tk-trouble')), 'no picture: the reason is on the screen');
    check(!await p.isVisible('.tk-stage') && !await p.isVisible('.tk-typing') && await button('我弄好了').isVisible(), 'what needs a picture is gone, ending the request is not');
    check(!await p.getByText('浏览器页面已关闭').count(), 'and nobody says that the page was closed');
    await whole('no picture');
    await shot('no-picture');

    far.still = false;
    await tap(button('重新选页'));
    await p.waitForSelector('.tk-page');
    check(await p.locator('.tk-page').count() === 2, 'each page is offered once, though two ports show it');
    await whole('choosing a page');
    await shot('choose');
    await tap('.tk-page:nth-of-type(2)');
    await shown();
    check(/verify/.test(await p.innerText('.tk-sub')), 'the chosen page is on the screen, without the still picture');

    far.still = true;
    await ask({ restart: true });
    await p.waitForSelector('.tk-choices');
    far.still = false;
    await tap(button('重试取画面'));
    await shown();
    check(true, 'trying again brings the picture');
    await tap(button('取消'));
    await p.waitForSelector('.tk', { state: 'hidden' });
    check([...hub.items.values()].every((i) => i.state !== 'waiting') && hub.items.get(first.id).state === 'replaced', 'giving up ends the request');

    /* The page is closed on the far computer */
    await ask();
    await shown();
    far.pages.shift();
    far.hangUp();
    await p.getByText('浏览器页面已关闭').first().waitFor();
    check(await p.isHidden('.tk'), 'a closed page is said to be closed');
    await shot('closed');

    /* neo.requestHelp inside `run` (src/browser-help.js); its browser is not there, only its request */
    const { id } = await c.start('slow');
    const server = ctx.app.browser;
    server.state = 'ready';
    await p.goto(`${ctx.origin}/#${id}`);
    await p.reload();
    await p.waitForSelector('#messages .msg');
    server.showHelp({ convId: id, upstream: 'S1' }, helpOf({ requestId: 'help-1', reason: '点一下图片验证', kind: 'captcha', details: '三张红绿灯' }));
    await p.waitForSelector('#bp-help:visible');
    check(/人机验证：点一下图片验证/.test(await p.innerText('#bp-help-reason')), 'the panel comes up with what is asked');
    await shot('help-panel');
    await tap(touch ? '#bp-back' : '#bp-close');
    await p.waitForSelector('.handoff.pending');
    check(/点一下图片验证/.test(await p.innerText('.handoff.pending')), 'the chat shows it too');
    await shot('help-chat');
    await tap('.handoff.pending button');
    check(await p.isVisible('#bp-help'), 'and leads back to it');
    server.endHelp();
    await p.waitForSelector('.handoff.pending', { state: 'detached' });
    check(!await p.isVisible('#bp-help'), 'handed back, it is gone everywhere');
    server.state = 'off';
  } catch (err) {
    check(false, err.message.split('\n').slice(0, 6).join(' | '));
    await shot('failed');
  } finally {
    await context.close();
    await ctx.app.close();
    far.close();
    await dirs.cleanup().catch(() => {});
  }
}

try { await Promise.all(sizes.map(([name, wh]) => run(name, wh))); } finally { await browser.close(); }
console.log(bad ? `${bad} failed` : 'all passed');
process.exit(bad ? 1 : 0);
