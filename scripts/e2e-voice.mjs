#!/usr/bin/env node
// Voice input by recording, for browsers that cannot recognise speech themselves, on two phones and
// a desktop: a real recording from a pretended microphone, written down by the stand-in for
// Antigravity. (The browser's own way is in e2e-composer.mjs, part voice.)
//   node scripts/e2e-voice.mjs [folder for screenshots]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { client, makeDirs, startApp, until } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const SHOTS = process.argv[2] || '';
const SCREENS = {
  'phone-360': { viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  'phone-390': { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, colorScheme: 'dark' },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
};
const WORDS = '帮我看一下 git rebase 为什么冲突。';
const MIC = '.w-slot-btn[data-widget-id="voice"]';
const STRIP = '#voice-strip';

let failed = 0;
if (SHOTS) await mkdir(SHOTS, { recursive: true });
process.env.FAKE_HEARD_ANSWER = WORDS;
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || undefined,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])],
});

/** What is wrong with the strip and the page around it. */
function inspect(sel) {
  const bad = [];
  const strip = document.querySelector(sel);
  const r = strip.getBoundingClientRect();
  const composer = document.getElementById('composer').getBoundingClientRect();
  if (document.documentElement.scrollWidth > innerWidth) bad.push('page wider than the screen');
  if (r.left < 0 || r.right > innerWidth || r.bottom > composer.top + 1) bad.push(`strip out of place: ${Math.round(r.left)}–${Math.round(r.right)}, ${Math.round(r.bottom)} > ${Math.round(composer.top)}`);
  if (composer.bottom > innerHeight + 1) bad.push('composer pushed off the screen');
  for (const n of strip.querySelectorAll('*')) if (n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).display !== 'inline') bad.push(`cut off: ${n.textContent}`);
  const boxes = [...strip.querySelectorAll('button')].map((b) => b.getBoundingClientRect());
  if (boxes.some((b) => b.height < 40)) bad.push(`button only ${Math.min(...boxes.map((b) => b.height))} high`);
  if (boxes.some((b, i) => i && b.left < boxes[i - 1].right + 8 && Math.abs(b.top - boxes[i - 1].top) < 5)) bad.push('buttons too close');
  return bad;
}

async function onScreen(name, screen) {
  const dirs = await makeDirs();
  const gate = join(dirs.root, 'gate');
  const ctx = await startApp(dirs, { geminiBin: process.execPath, geminiPrefixArgs: [fileURLToPath(new URL('../test/fixtures/fake-gemini.mjs', import.meta.url))], geminiDir: dirs.root });
  const c = await client(ctx);
  await until(async () => (await c.api('GET', '/api/models')).serverFeatures.hearing, 'the account that can listen');
  const chats = [];
  for (const text of ['echo 甲', 'echo 乙']) {
    const { id } = await c.start(text);
    await until(async () => (await c.reply(id))?.status === 'done', 'a reply');
    chats.push(id);
  }
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok || got === '' ? '' : ` (${JSON.stringify(got)})`}`); };
  const [cookie, value] = c.cookie.split('=');
  /** A page whose browser has `mode` of speech recognition: missing | refused | deaf. */
  const open = async (mode, hash = '') => {
    const context = await browser.newContext({ ...screen, permissions: ['microphone'] });
    context.setDefaultTimeout(8000);
    await context.addCookies([{ name: cookie, value, url: ctx.origin }]);
    await context.addInitScript((m) => {
      delete window.SpeechRecognition;
      delete window.webkitSpeechRecognition;
      if (m === 'missing') return;
      window.webkitSpeechRecognition = class {
        start() { setTimeout(() => { if (m === 'refused') { this.onerror?.({ error: 'service-not-allowed' }); this.onend?.(); } else { this.onstart?.(); setTimeout(() => this.onend?.(), 300); } }, 30); }
        stop() { this.onend?.(); }
        abort() {}
      };
    }, mode);
    const page = await context.newPage();
    page.errors = [];
    page.on('pageerror', (e) => page.errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/status of 422/.test(m.text())) page.errors.push(m.text()); });
    await page.goto(`${ctx.origin}/#${hash}`);
    await page.waitForFunction((sel) => !document.getElementById('app-view').hidden && document.querySelector(sel), MIC);
    page.press = (sel) => (screen.hasTouch ? page.tap(sel) : page.click(sel));
    page.said = () => page.inputValue('#input');
    page.shot = async (n) => { if (SHOTS) { await page.waitForTimeout(250); await page.screenshot({ path: join(SHOTS, `${name}-${n}.png`) }); } };
    page.done = async () => { check(`${mode}: no page errors`, !page.errors.length, page.errors); await context.close(); };
    return page;
  };
  try {
    let page = await open('missing', chats[0]);
    await page.fill('#input', '先说一句：');
    await page.evaluate(() => document.activeElement.blur());
    await page.press(MIC);
    await page.waitForFunction((s) => /正在录音 0:0[1-9]/.test(document.querySelector(s).textContent), STRIP);
    check('records, and the time runs', await page.locator(`${MIC}.is-active`).count() === 1);
    check('the strip stands above the composer', !(await page.evaluate(inspect, STRIP)).length, await page.evaluate(inspect, STRIP));
    await page.shot('recording');
    await page.press(`${STRIP} button:has-text("说完了")`);
    await page.waitForFunction((s) => /正在转成文字/.test(document.querySelector(s).textContent), STRIP);
    await page.shot('writing');
    await page.waitForFunction((w) => document.getElementById('input').value.includes(w), WORDS);
    check('the words follow what was typed', await page.said() === `先说一句：${WORDS}`, await page.said());
    check('no keyboard opened for it', await page.evaluate(() => document.activeElement.id !== 'input'));
    check('the strip is gone', await page.locator(STRIP).isHidden());
    await page.shot('done');

    // Another chat is shown while the words are on their way.
    process.env.FAKE_HEARD_GATE = gate;
    await page.press(MIC);
    await page.waitForFunction((s) => /正在录音/.test(document.querySelector(s).textContent), STRIP);
    await page.waitForTimeout(300);
    await page.evaluate((h) => { location.hash = h; }, chats[1]);
    await page.waitForFunction(() => document.getElementById('input').value === '');
    check('the other chat shows no recording', await page.locator(STRIP).isHidden());
    await writeFile(gate, '');
    await page.waitForFunction(() => /放进了原来那个对话/.test(document.getElementById('toast').textContent));
    check('and gets none of the words', await page.said() === '');
    await page.evaluate((h) => { location.hash = h; }, chats[0]);
    await page.waitForFunction((w) => document.getElementById('input').value.split(w).length === 3, WORDS);
    check('they are in the draft they were said for', true);
    delete process.env.FAKE_HEARD_GATE;

    // It fails, is tried again, fails for good.
    let broken = true;
    await page.route('**/api/voice', (route) => (broken ? route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ error: 'Antigravity 的额度用完了，18:00 恢复' }) }) : route.continue()));
    await page.fill('#input', '');
    await page.press(MIC);
    await page.waitForFunction((s) => /正在录音/.test(document.querySelector(s).textContent), STRIP);
    await page.waitForTimeout(300);
    await page.press(MIC);
    await page.waitForSelector(`${STRIP}.is-failed`);
    check('a failure says why', /额度用完了，18:00 恢复/.test(await page.innerText(STRIP)) && !(await page.evaluate(inspect, STRIP)).length, [await page.innerText(STRIP), await page.evaluate(inspect, STRIP)]);
    await page.shot('failed');
    broken = false;
    await page.press(`${STRIP} button:has-text("重试")`);
    await page.waitForFunction((w) => document.getElementById('input').value === w, WORDS);
    check('and the same recording can be tried again', true);
    await page.done();

    // Refused by the browser: goes on by itself. Deaf: with the next tap.
    page = await open('refused');
    await page.press(MIC);
    await page.waitForFunction((s) => /改为录音。正在录音 0:0/.test(document.querySelector(s).textContent), STRIP);
    check('refused: goes on as a recording', !(await page.evaluate(inspect, STRIP)).length, await page.evaluate(inspect, STRIP));
    await page.shot('refused');
    await page.press(`${STRIP} button:has-text("取消")`);
    check('cancelled: nothing is left of it', await page.locator(STRIP).isHidden() && await page.said() === '');
    await page.done();
    page = await open('deaf');
    await page.press(MIC);
    await page.waitForFunction(() => /再点一次话筒，会改为录音/.test(document.getElementById('toast').textContent));
    await page.shot('deaf');
    await page.press(MIC);
    await page.waitForFunction((s) => /正在录音/.test(document.querySelector(s).textContent), STRIP);
    check('deaf: records with the next tap', true);
    await page.press(`${STRIP} button:has-text("取消")`);

    // Its settings.
    if (screen.hasTouch) { await page.tap('#menu'); await page.waitForTimeout(350); }
    await page.press('#account-btn');
    await page.press(`${screen.hasTouch ? '#settings-body .set-dir-row' : '#settings-nav .set-nav-item'}[data-tab="ai"]`);
    const row = page.locator('#settings-body .dd-row', { hasText: '语音输入' }).first();
    await row.waitFor();
    await row.evaluate((n) => n.scrollIntoView({ block: 'center' }));
    await page.shot('settings-row');
    await page.press('#settings-body .dd-row-main:has-text("语音输入")');
    await page.waitForSelector('#vo-runtime');
    const cut = await page.evaluate(() => [...document.querySelectorAll('dialog[open] .set-stack *')].filter((n) => n.getClientRects().length && (n.getBoundingClientRect().right > innerWidth + 1)).map((n) => n.className || n.tagName));
    check('settings: nothing outside the screen', !cut.length, cut);
    await page.shot('settings');
    await page.press('dialog[open] [role="radio"]:has-text("录音转文字")');
    await until(async () => (await c.api('GET', '/api/models')).prefs.voice?.by === 'server', 'the choice');
    await page.waitForFunction(() => /每次都录音/.test(document.querySelector('#settings-body .set-stack').innerText));
    check('settings: the way is saved', true);
    await page.done();
  } catch (err) {
    check('the run', false, String(err.message).split('\n').slice(0, 3).join(' '));
  } finally {
    await ctx.app.close();
    await rm(gate, { force: true });
    await dirs.cleanup().catch(() => {}); // Windows may still hold the folder of a process that just ended
  }
}

const only = process.env.ONLY?.split(',') || Object.keys(SCREENS);
for (const name of only) await onScreen(name, SCREENS[name]); // one after the other: they share the stand-in's switches
await browser.close();
console.log(failed ? `${failed} failed` : 'all good');
process.exit(failed ? 1 : 0);
