#!/usr/bin/env node
// The composer as the owner uses it on phones and on a desktop: the row of buttons at every width,
// voice input, attachments that fail, drafts that come back, two tabs, a chat that will not open.
//   node scripts/e2e-composer.mjs [part …] [--shots=dir]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
// Parts are independent of each other, so they can run side by side.
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { login, makeDirs, startApp, until } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const args = process.argv.slice(2);
const shots = args.find((a) => a.startsWith('--shots='))?.slice(8) || '';
const only = args.filter((a) => !a.startsWith('--'));
if (shots) await mkdir(shots, { recursive: true });
const dirs = await makeDirs();
const ctx = await startApp(dirs);
const [name, value] = (await login(ctx.port, ctx.password)).split('=');
const post = async (url, body, method = 'POST') => (await fetch(ctx.origin + url, { method, headers: { 'Content-Type': 'application/json', Origin: ctx.origin, Cookie: `${name}=${value}` }, body: JSON.stringify(body) })).json();
const pause = (ms) => new Promise((ok) => { setTimeout(ok, ms); });
/** A chat with its first reply done, or under way if that is a slow one. Parts share the limit on runs. */
async function newChat(text = 'echo 你好') {
  for (let n = 0; n < 100; n += 1) {
    const { conversation, error } = await post('/api/conversations', { message: { text } });
    if (!conversation) { if (!/上限/.test(error)) throw new Error(error); await pause(200); continue; }
    while (!text.includes('slow') && (await (await fetch(`${ctx.origin}/api/conversations/${conversation.id}?view=window`, { headers: { Cookie: `${name}=${value}` } })).json()).conversation.running) await pause(50);
    return conversation.id;
  }
  throw new Error('no run became free');
}
// The translation preference is validated against the asynchronously loaded model list.
await until(() => ctx.app.catalog.modelsFor('claude').length, 'Claude models');
const setup = await post('/api/prefs', { maxRuns: 6, translate: { lang: 'en', runtime: 'claude', model: 'haiku', effort: 'low' } }, 'PUT');
if (setup.error) throw new Error(setup.error);

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });
const PHONE = { width: 360, height: 780, touch: true };
const PHONE2 = { width: 390, height: 844, touch: true };
const DESKTOP = { width: 1440, height: 900, touch: false };
const sizeName = (s) => `${s.width}x${s.height}`;
const errors = [];
let failed = 0;

function checker(part) {
  return (what, ok, got = '') => {
    if (!ok) failed += 1;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${part}: ${what}${ok || got === '' ? '' : ` (got ${JSON.stringify(got)})`}`);
  };
}
async function context(size, init = null, arg = undefined) {
  const c = await browser.newContext({ viewport: { width: size.width, height: size.height }, isMobile: size.touch, hasTouch: size.touch, deviceScaleFactor: 2, colorScheme: size.dark ? 'dark' : 'light' });
  c.setDefaultTimeout(8000);
  await c.addCookies([{ name, value, url: ctx.origin }]);
  if (init) await c.addInitScript(init, arg);
  return c;
}
/** `expected`: statuses a case provokes on purpose; every other message in the console is a failure. */
async function open(c, hash = '', expected = null) {
  const page = await c.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !expected?.test(m.text())) errors.push(m.text()); });
  await page.goto(`${ctx.origin}/#${hash}`);
  if (hash) await page.waitForSelector('#messages .msg, #messages .load-failed');
  await page.waitForFunction(() => !document.getElementById('app-view').hidden && document.querySelector('#composer-slot button'));
  page.tapOn = (sel) => (page.viewportSize().width < 768 ? page.tap(sel) : page.click(sel));
  page.go = async (id) => { await page.evaluate((h) => { location.hash = h; }, id); await page.waitForFunction((h) => document.querySelector('#messages .msg') && !document.querySelector('#messages .empty') && location.hash === `#${h}`, id); await page.waitForTimeout(150); };
  page.shot = async (n) => { if (shots) { await page.waitForTimeout(250); await page.screenshot({ path: join(shots, `${n}.png`), scale: 'css' }); } };
  return page;
}
const live = (page) => page.waitForFunction(() => { const b = document.getElementById('stop'); return !b.hidden && !b.disabled; });

/** Runs in the page: what is wrong with the row of buttons, and with the page around it. */
function inspectBar() {
  const bad = [];
  const box = document.getElementById('composer').getBoundingClientRect();
  const bar = document.querySelector('.composer-bar');
  const slot = document.getElementById('composer-slot');
  const s = slot.getBoundingClientRect();
  const visible = (n) => n && n.getClientRects().length > 0;
  if (document.documentElement.scrollWidth > innerWidth) bad.push('page wider than the screen');
  const shown = [...bar.querySelectorAll('button')].filter((n) => visible(n) && !slot.contains(n));
  const rects = shown.map((n) => [n.id || n.dataset.mode, n.getBoundingClientRect()]);
  for (const [id, r] of rects) if (r.left < box.left - 0.5 || r.right > box.right - 4) bad.push(`${id} leaves the box: ${Math.round(r.right)} > ${Math.round(box.right)}`);
  if (visible(slot)) rects.push(['tools', s]);
  rects.forEach(([a, r], i) => rects.slice(i + 1).forEach(([b, q]) => {
    if (r.right - 0.5 > q.left && q.right - 0.5 > r.left && r.bottom - 0.5 > q.top && q.bottom - 0.5 > r.top) bad.push(`${a} over ${b}`);
  }));
  for (const id of ['send', 'stop']) {
    const n = document.getElementById(id);
    if (!visible(n)) continue;
    const r = n.getBoundingClientRect();
    if (Math.round(r.width) !== 36 || Math.round(r.height) !== 36) bad.push(`${id} is ${r.width}x${r.height}`);
  }
  for (const n of shown) {
    const r = n.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!n.contains(hit)) bad.push(`${n.id || n.dataset.mode} cannot be tapped`);
  }
  const tools = [...slot.children];
  if (tools.length) {
    const whole = tools.filter((n) => { const r = n.getBoundingClientRect(); return r.left >= s.left - 1 && r.right <= s.right + 1; });
    if (!whole.length) bad.push(`no tool in sight (${Math.round(s.width)} px)`);
    slot.scrollLeft = 9999;
    const last = tools.at(-1).getBoundingClientRect();
    if (last.right > s.right + 4) bad.push('the last tool cannot be scrolled to');
    slot.scrollLeft = 0;
    if (slot.scrollHeight > slot.clientHeight + 1) bad.push('the tools scroll up and down');
  }
  return bad;
}

const WIDTHS = [320, 340, 360, 375, 390, 393, 412, 430, 431, 768, 1280];
const parts = {
  /** A question can be the first thing typed, or outlive the reply it was about. */
  async ask(check) {
    for (const size of [PHONE, DESKTOP]) {
      const c = await context(size);
      const page = await open(c);
      const label = sizeName(size);
      const main = page.locator('#ask-mode [data-mode=add]');
      const pointer = await page.evaluate(() => matchMedia('(pointer:coarse) and (hover:none)').matches ? 'touch'
        : matchMedia('(pointer:fine) and (hover:hover)').matches ? 'mouse' : 'other');
      check(`${label}: pointer and hover`, pointer === (size.touch ? 'touch' : 'mouse'), pointer);
      const ask = page.locator('#ask-mode [data-mode=ask]');
      const bring = '#sd-feed [data-action=bring]';
      const submit = () => size.touch ? page.tap('#send') : page.press('#input', 'Enter');
      await page.waitForSelector('#messages .empty');
      check(`${label}: new chat defaults to 对话`, await main.isVisible() && await main.innerText() === '对话' && await main.getAttribute('aria-checked') === 'true');
      await page.fill('#input', '还没开始，可以先问吗？');
      if (size.touch) await page.tapOn('#ask-mode [data-mode=ask]');
      else await main.press('ArrowRight');
      await page.reload();
      await page.waitForFunction(() => document.querySelector('#input').value.includes('还没开始'));
      check(`${label}: restored draft is still a question`, await ask.getAttribute('aria-checked') === 'true');
      await page.shot(`ask-restored-${size.width}`);
      await submit();
      await page.waitForSelector(bring);
      await page.shot(`ask-answer-${size.width}`);
      check(`${label}: first question answered only in side panel`, await page.locator('#messages .msg').count() === 0 && (await page.innerText('#sd-feed')).includes('还没开始'));
      await page.tapOn(bring);
      check(`${label}: 带入对话 switches back to main`, await main.getAttribute('aria-checked') === 'true' && (await page.inputValue('#input')).includes('还没开始'));
      if (!size.touch) await page.click('#sd-close');
      await page.fill('#input', 'steps');
      await submit();
      await live(page);
      check(`${label}: 补充 while running`, await main.innerText() === '补充');
      await page.tapOn('#ask-mode [data-mode=ask]');
      await page.fill('#input', '结束后再问');
      await page.waitForSelector('#ask-mode [data-mode=add]:text-is("对话")');
      check(`${label}: idle keeps 提问 selected`, await ask.getAttribute('aria-checked') === 'true' && await page.getAttribute('#send', 'aria-label') === '旁路提问');
      await page.shot(`ask-idle-${size.width}`);
      await submit();
      await page.locator(bring).nth(1).waitFor();
      check(`${label}: idle question stays out of chat`, await page.locator('#messages .msg').count() === 2 && (await page.innerText('#sd-feed')).includes('结束后再问'));
      if (size.touch) await page.tap('#sd-back');
      else await page.click('#sd-close');
      await page.fill('#input', '不应自动发到主对话');
      await page.evaluate(async () => {
        const { getUiConfig, setUiConfig } = await import('/ui-prefs.js');
        const cfg = getUiConfig();
        setUiConfig({ ...cfg, modules: { ...cfg.modules, side: false } });
      });
      check(`${label}: disabling a nonempty question never reroutes it`, await ask.isHidden() && await page.isDisabled('#send') && await page.isVisible('#ask-unavailable'));
      await page.shot(`ask-unavailable-${size.width}`);
      await page.tapOn('#ask-unavailable button');
      check(`${label}: explicit conversion keeps the draft and does not submit`, await page.getAttribute('#send', 'aria-label') === '发送'
        && await page.inputValue('#input') === '不应自动发到主对话' && await page.locator('#messages .msg').count() === 2);
      await c.close();
    }
  },

  /** Every width, with and without the translate switch, in every state the row can be in. */
  async bar(check) {
    const plain = await newChat();
    await Promise.all([true, false].map(async (translate) => {
      const c = await context({ ...PHONE2 }, (on) => { if (on) localStorage.setItem('aw.translate.told', '1'); }, translate);
      const page = await open(c, plain, /status of 500/); // of an interruption held back below
      const id = await newChat('slow'); // a run of its own, so stopping one leaves the other alone
      const label = translate ? 'with 翻译' : 'without 翻译';
      if (translate) await page.evaluate((ids) => localStorage.setItem('aw.translate.chats', JSON.stringify(ids)), [`c:${id}`, `c:${plain}`]);
      await page.evaluate(async (on) => (await import('/widget-registry.js')).setWidgetState('translate', { available: on }), translate);
      const sweep = async (state) => {
        const bad = [];
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: width < 768 ? 780 : 900 });
          await page.evaluate(() => new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(r)); }));
          const found = await page.evaluate(inspectBar);
          if (found.length) bad.push(`${width}: ${found.join(', ')}`);
          if ([320, 360, 390].includes(width)) await page.shot(`bar-${translate ? 'tr' : 'plain'}-${state}-${width}`);
        }
        check(`${label}, ${state}: ${WIDTHS.length} widths`, !bad.length, bad);
      };
      await page.reload();
      await page.waitForSelector('#messages .msg');
      await page.evaluate(async (on) => (await import('/widget-registry.js')).setWidgetState('translate', { available: on }), translate);
      await page.waitForFunction((on) => Boolean(document.querySelector('.w-slot-btn[data-widget-id="translate"]')) === on, translate);
      await page.fill('#input', '');
      await sweep('idle');
      await page.fill('#input', '写一句');
      await sweep('idle-draft');
      await page.fill('#input', '');
      await page.go(id);
      await live(page);
      await sweep('running');
      await page.fill('#input', '补充一句');
      await sweep('add-draft');
      await page.click('#ask-mode [data-mode=queue]');
      await sweep('queue-draft');
      await page.click('#ask-mode [data-mode=ask]');
      await sweep('ask-draft');
      await page.click('#ask-mode [data-mode=add]');
      await page.fill('#input', '');
      // Queued ones come with the stream; the page is told as if they had.
      const queue = (n) => page.route('**/api/conversations/*/followups', (r) => r.fulfill({ status: 201, json: { followup: { id: `q${n}`, text: `排队 ${n}`, createdAt: new Date().toISOString() } } }));
      if (translate) await page.evaluate(() => { localStorage.setItem('aw.translate.chats', '[]'); });
      for (let n = 0; n < 2; n += 1) {
        await page.unroute('**/api/conversations/*/followups').catch(() => {});
        await queue(n);
        await page.route('**/api/translate', (r) => r.fulfill({ json: { text: 'EN' } }));
        await page.fill('#input', `排队 ${n}`);
        await page.evaluate(() => document.getElementById('composer').requestSubmit());
        await page.waitForFunction((k) => document.querySelectorAll('.followup.queued .link-btn').length > k && !document.getElementById('input').value, n);
      }
      await page.waitForFunction(() => document.getElementById('steer-btn').textContent.includes('立即发送 (2)'));
      await sweep('queued');
      await page.fill('#input', '再补一句');
      await sweep('queued-draft');
      let answer;
      await page.route('**/steer', async (r) => { await new Promise((ok) => { answer = ok; }); await r.fulfill({ status: 500, json: { error: '测试' } }); });
      await page.fill('#input', '');
      await page.setViewportSize({ width: 390, height: 780 });
      await page.tap('#steer-btn');
      await page.waitForFunction(() => document.getElementById('steer-btn').textContent.includes('打断中'));
      await sweep('interrupting');
      answer();
      await post(`/api/conversations/${id}/stop`, {});
      await c.close();
    }));
  },

  /** A browser with neither AbortSignal.any nor .timeout, a chat that fails, one that is gone. */
  async chat(check) {
    await Promise.all([[], ['any'], ['timeout'], ['any', 'timeout']].map(async (missing) => {
      const c = await context(PHONE, (names) => { for (const n of names) delete AbortSignal[n]; }, missing);
      const id = await newChat();
      const page = await open(c);
      let reads = 0;
      page.on('request', (r) => { if (r.url().includes(`/api/conversations/${id}?`)) reads += 1; });
      await page.go(id);
      const label = missing.length ? `without ${missing.join(' and ')}` : 'with both';
      check(`${label}: opens, with one read`, reads === 1 && (await page.textContent('#messages')).includes('echo'), reads);
      await page.fill('#input', 'echo 能发');
      await page.tap('#send');
      await page.waitForFunction(() => document.querySelector('.msg-assistant:last-child')?.textContent.includes('echo:echo 能发'));
      check(`${label}: and sends`, true);
      await c.close();
    }));
    await Promise.all([PHONE, PHONE2, DESKTOP, { ...PHONE2, dark: true }].map(async (size) => {
      const label = `${sizeName(size)}${size.dark ? ' dark' : ''}`;
      const [good, bad] = [await newChat(), await newChat('echo 打不开的那个')];
      const c = await context(size);
      const page = await open(c, good, /status of (500|404)/);
      let down = true;
      let reads = 0;
      await page.route(`**/api/conversations/${bad}?*`, (r) => { reads += 1; return down ? r.fulfill({ status: 500, json: { error: '读取失败：磁盘忙' } }) : r.continue(); });
      await page.evaluate((h) => { location.hash = h; }, bad);
      await page.waitForSelector('.load-failed');
      const at = () => page.evaluate(() => location.hash.slice(1));
      check(`${label}: a failure keeps the chat and says why`, await at() === bad && (await page.textContent('.load-failed')).includes('磁盘忙') && (await page.textContent('#chat-title')).includes('打不开的那个'), await page.textContent('#chat-title'));
      await page.fill('#input', '写到一半的话');
      check(`${label}: nothing can be sent into it`, await page.isDisabled('#send'));
      await page.shot(`chat-failed-${size.dark ? 'dark-' : ''}${size.width}`);
      const wide = await page.evaluate(() => { const r = document.querySelector('.load-failed button').getBoundingClientRect(); return [document.documentElement.scrollWidth - innerWidth, r.height]; });
      check(`${label}: fits, 重试 is big enough`, wide[0] <= 0 && wide[1] >= 40, wide);
      await page.waitForTimeout(600);
      check(`${label}: does not try again by itself`, reads === 1, reads);
      // What it runs on is not known here either: a choice made now would replace all of it.
      const settings = async () => (await (await fetch(`${ctx.origin}/api/conversations/${bad}?view=window`, { headers: { Cookie: `${name}=${value}` } })).json()).conversation.settings;
      await post(`/api/conversations/${bad}`, { settings: { runtime: 'claude', model: 'haiku', effort: 'low' } }, 'PATCH');
      await page.tapOn('#model-btn');
      await page.locator('#effort-seg button').last().click();
      await page.waitForTimeout(250);
      const kept = await settings();
      check(`${label}: its model cannot be changed unseen`, kept.model === 'haiku' && kept.effort === 'low' && (await page.textContent('#toast')).includes('先重试'), kept);
      await page.keyboard.press('Escape');
      await page.go(good);
      await page.evaluate((h) => { location.hash = h; }, bad);
      await page.waitForSelector('.load-failed');
      down = false;
      await page.tapOn('.load-failed button');
      await page.waitForSelector('#messages .msg');
      check(`${label}: 重试 opens it, the draft is still there`, await page.inputValue('#input') === '写到一半的话' && !await page.isDisabled('#send'));
      down = true;
      await page.go(good);
      await page.evaluate((h) => { location.hash = h; }, bad);
      await page.waitForSelector('.load-failed');
      down = false;
      if (size.touch) { await page.tap('#menu'); await page.waitForTimeout(350); }
      await page.tapOn(`#conv-groups .conv-item[data-id="${bad}"]`);
      check(`${label}: choosing it in the list tries again too`, await page.waitForSelector('#messages .msg').then(() => true, () => false));
      await page.waitForTimeout(350);
      let answer;
      await page.route(`**/api/conversations/${good}?*`, async (r) => { await new Promise((ok) => { answer = ok; }); await r.continue().catch(() => {}); });
      await page.evaluate((h) => { location.hash = h; }, good);
      await page.waitForTimeout(150);
      await page.go(bad);
      answer?.();
      await page.waitForTimeout(200);
      check(`${label}: left before it had loaded: no word about it`, await page.locator('.load-failed').count() === 0 && await page.isHidden('#banner') && await at() === bad);
      await page.evaluate(() => { location.hash = '00000000-0000-4000-8000-000000000000'; });
      await page.waitForFunction(() => document.getElementById('banner').textContent.includes('不存在'));
      check(`${label}: one that was deleted still says so`, true);
      await c.close();
    }));
  },

  /** Speech recognition as on Android, refused, and missing. */
  async voice(check) {
    const fake = (mode) => {
      if (mode === 'missing') { delete window.SpeechRecognition; delete window.webkitSpeechRecognition; return; }
      window.recs = [];
      window.webkitSpeechRecognition = class {
        constructor() { window.recs.push(this); }
        start() { setTimeout(() => (mode === 'refused' ? (this.onerror?.({ error: 'service-not-allowed' }), this.onend?.()) : this.onstart?.()), 30); }
        stop() { setTimeout(() => this.onend?.(), 30); }
        abort() {}
        say(list) { this.onresult?.({ resultIndex: list.length - 1, results: list.map(([t, f, c = 0.9]) => Object.assign([{ transcript: t, confidence: c }], { isFinal: f })) }); }
      };
      delete window.SpeechRecognition;
    };
    const mic = '.w-slot-btn[data-widget-id="voice"]';
    await Promise.all([PHONE, PHONE2, DESKTOP].map(async (size) => {
      const label = sizeName(size);
      const id = await newChat();
      const c = await context(size, fake, 'android');
      const page = await open(c, id);
      const say = (...list) => page.evaluate((l) => window.recs.at(-1).say(l), list);
      await page.evaluate(() => document.activeElement.blur());
      await page.tapOn(mic);
      await page.waitForSelector(`${mic}.is-active`);
      await say(['今天', true, 0], ['今天天气', true, 0], ['今天天气很好', true]);
      await say(['今天', true, 0], ['今天天气', true, 0], ['今天天气很好', true]);
      check(`${label}: repeated results count once`, await page.inputValue('#input') === '今天天气很好', await page.inputValue('#input'));
      check(`${label}: no keyboard opens while it listens`, await page.evaluate(() => document.activeElement.id !== 'input'));
      await page.shot(`voice-listening-${size.width}`);
      await page.evaluate(() => window.recs.at(-1).onend());
      await say(['明天呢', true]);
      check(`${label}: goes on after a pause`, await page.inputValue('#input') === '今天天气很好明天呢', await page.inputValue('#input'));
      await page.tapOn(mic);
      await page.waitForSelector(`${mic}:not(.is-active)`);
      await page.waitForTimeout(80);
      await page.tapOn(mic);
      await page.waitForSelector(`${mic}.is-active`);
      check(`${label}: can be tapped again`, true);
      await page.tapOn(mic);
      await page.fill('#input', 'slow');
      await page.evaluate(() => document.getElementById('composer').requestSubmit());
      await live(page);
      await page.fill('#input', '补充');
      const before = await page.evaluate(() => window.recs.length);
      await page.tapOn(mic);
      await page.waitForFunction((n) => window.recs.length > n, before);
      check(`${label}: works while a reply streams and a draft is written`, true);
      await page.shot(`voice-while-replying-${size.width}`);
      await page.tapOn('#stop');
      await c.close();
    }));
    await Promise.all([PHONE, PHONE2, DESKTOP, { ...PHONE, dark: true }].flatMap((size) => ['missing', 'refused'].map(async (mode) => {
      const label = `${sizeName(size)}${size.dark ? ' dark' : ''}, ${mode}`;
      const c = await context(size, fake, mode);
      const page = await open(c);
      await page.evaluate(() => document.activeElement.blur());
      for (let n = 0; n < 2; n += 1) {
        await page.tapOn(mic);
        await page.waitForFunction(() => !document.getElementById('toast').hidden && document.activeElement.id === 'input');
      }
      const t = await page.evaluate(() => { const r = document.getElementById('toast').getBoundingClientRect(); return { text: document.getElementById('toast').textContent, inside: r.left >= 0 && r.right <= innerWidth, wide: document.documentElement.scrollWidth > innerWidth }; });
      check(`${label}: says why each time, caret in the composer, button stays`, /自带的听写/.test(t.text) && t.inside && !t.wide && await page.isVisible(mic), t);
      await page.shot(`voice-${mode}-${size.dark ? 'dark-' : ''}${size.width}`);
      await c.close();
    })));
  },

  /** A file that fails, one that arrives late, and an interruption that fails. */
  async files(check) {
    const file = (n) => ({ name: n, mimeType: 'text/plain', buffer: Buffer.from('x') });
    await Promise.all([PHONE, PHONE2, DESKTOP].map(async (size) => {
      const label = sizeName(size);
      const [a, b] = [await newChat('slow'), await newChat()];
      const c = await context(size);
      const page = await open(c, a, /status of (400|413|500)/);
      const chips = () => page.locator('#attach-list .att').count();
      await live(page);
      const waiting = new Map();
      let broken = true;
      await page.route(/\/api\/uploads\?id=.*&at=/, async (r) => {
        const n = decodeURIComponent(r.request().headers()['x-file-name'] || '');
        if (n.startsWith('坏') && broken) { await r.fulfill({ status: 400, json: { error: '服务器没有收下' } }); return; }
        if (n.startsWith('慢')) await new Promise((ok) => { waiting.set(n, ok); });
        await r.continue().catch(() => {});
      });
      let steers = 0;
      page.on('request', (r) => { if (r.url().endsWith('/steer')) steers += 1; });

      await page.fill('#input', '看这两个文件');
      await page.setInputFiles('#file-input', [file('好.txt'), file('坏.txt')]);
      await page.waitForSelector('.att.error');
      check(`${label}: a failed file holds up 发送 and 打断并发送`, await page.isDisabled('#send') && await page.isDisabled('#steer-btn') && await page.isEnabled('#stop'));
      await page.focus('#input');
      if (!size.touch) {
        await page.keyboard.press('Control+Enter');
        await page.waitForFunction(() => document.getElementById('composer-error').textContent.includes('上传失败'));
        check(`${label}: ⌘/Ctrl+Enter says why`, true);
      }
      check(`${label}: nothing went out, everything is still there`, steers === 0 && await chips() === 2 && await page.inputValue('#input') === '看这两个文件' && await page.isVisible('.att.error .att-retry') && await page.isVisible('.att.error .att-x'));
      const row = await page.evaluate(inspectBar);
      check(`${label}: the row holds`, !row.length, row);
      await page.shot(`files-failed-${size.width}`);
      broken = false;
      await page.tapOn('.att.error .att-retry');
      await page.waitForFunction(() => !document.getElementById('steer-btn').disabled);
      check(`${label}: tried again: it can go`, await page.isEnabled('#send') && await page.isHidden('#composer-error'));

      // The interruption fails, and by then another chat is open with a draft of its own.
      let answer;
      await page.route('**/steer', async (r) => { await new Promise((ok) => { answer = ok; }); await r.fulfill({ status: 500, json: { error: '测试：没打断' } }); });
      await page.tapOn('#steer-btn');
      await page.waitForFunction(() => !document.getElementById('input').value);
      await page.fill('#input', '后来写的');
      await page.go(b);
      await page.fill('#input', '乙的草稿');
      answer();
      await page.waitForFunction(() => document.getElementById('toast').textContent.includes('放回原对话'));
      check(`${label}: the other chat’s composer is left alone`, await page.inputValue('#input') === '乙的草稿' && await chips() === 0 && await page.isHidden('#composer-error'));
      await page.shot(`return-other-${size.width}`);
      await page.go(a);
      check(`${label}: it is all in the chat it came from`, await page.inputValue('#input') === '看这两个文件\n\n后来写的' && await chips() === 2, await page.inputValue('#input'));

      // Uploads that end out of order while another chat is shown, one of them removed.
      await page.fill('#input', '三个慢的');
      while (await chips()) await page.locator('#attach-list .att-x').first().click();
      await page.setInputFiles('#file-input', [file('慢1.txt'), file('慢2.txt'), file('慢3.txt')]);
      for (let i = 0; i < 100 && waiting.size < 3; i += 1) await page.waitForTimeout(30);
      await page.locator('#attach-list .att-x').nth(1).click();
      await page.go(b);
      for (const n of ['慢3.txt', '慢2.txt', '慢1.txt']) { waiting.get(n)(); await page.waitForTimeout(150); }
      await page.waitForFunction((id) => JSON.parse(localStorage.getItem('aw.drafts/c:' + id))?.attachments?.length === 2, a);
      await page.unroute(/\/api\/uploads\?id=.*&at=/);
      await page.goto(`${ctx.origin}/?again#${a}`);
      await page.waitForSelector('#attach-list .att');
      const names = await page.locator('#attach-list .att-name').allTextContents();
      check(`${label}: after a reload both files are there, the removed one is not`, names.join() === '慢1.txt,慢3.txt' && await page.inputValue('#input') === '三个慢的', names);
      await page.shot(`files-parked-${size.width}`);
      await c.close();
    }));
  },

  /** One draft, two tabs. */
  async tabs(check) {
    await Promise.all([PHONE, PHONE2, DESKTOP, { ...PHONE, dark: true }].map(async (size) => {
      const label = `${sizeName(size)}${size.dark ? ' dark' : ''}`;
      const id = await newChat();
      const c = await context(size);
      const [one, two] = [await open(c, id), await open(c, id)];
      const aside = one.locator('.draft-aside');
      await two.fill('#input', '第二页写的');
      await one.waitForFunction(() => document.getElementById('input').value === '第二页写的');
      check(`${label}: nothing unsaved here: no extra control`, await aside.count() === 0);

      const typed = (page, text) => page.evaluate((t) => { const i = document.getElementById('input'); i.value = t; i.dispatchEvent(new Event('input', { bubbles: true })); }, text);
      // An input method keeps the text open in the first tab while the second one saves.
      await one.evaluate(() => { const i = document.getElementById('input'); i.focus(); i.dispatchEvent(new CompositionEvent('compositionstart')); });
      await typed(one, '第一页正在写 ni');
      await one.waitForTimeout(550);
      await two.setInputFiles('#file-input', { name: '第二页的.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
      await two.waitForSelector('#attach-list .att');
      await typed(two, '第二页的另一个想法');
      await aside.waitFor();
      await one.waitForTimeout(500);
      check(`${label}: the text being typed stays`, await one.inputValue('#input') === '第一页正在写 ni', await one.inputValue('#input'));
      await one.evaluate(() => { const i = document.getElementById('input'); i.value = '第一页正在写你'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new CompositionEvent('compositionend')); });
      await one.tapOn('.draft-aside > summary');
      const box = await one.evaluate(() => {
        const r = (s) => document.querySelector(s).getBoundingClientRect();
        const [n, comp, b] = [r('.draft-aside'), r('#composer'), r('.draft-aside .link-btn')];
        return { left: n.left - comp.left, right: n.right - comp.right, over: n.bottom > comp.top, button: b.height, wide: document.documentElement.scrollWidth - innerWidth, readOnly: document.querySelector('.draft-aside-text').readOnly, text: document.querySelector('.draft-aside-text').value, files: document.querySelector('.draft-aside-files')?.textContent };
      });
      check(`${label}: a read-only copy as wide as the composer`, Math.abs(box.left) < 1 && Math.abs(box.right) < 1 && !box.over && box.button >= 40 && box.wide <= 0 && box.readOnly && box.text === '第二页的另一个想法' && box.files === '附件：第二页的.txt', box);
      await one.shot(`tabs-${size.dark ? 'dark-' : ''}${size.width}`);
      await one.tapOn('.draft-aside .link-btn');
      check(`${label}: taken only when asked`, await one.inputValue('#input') === '第一页正在写你\n\n第二页的另一个想法' && await one.locator('#attach-list .att').count() === 1 && await aside.count() === 0, await one.inputValue('#input'));
      await two.waitForFunction(() => document.getElementById('input').value.startsWith('第一页正在写你'));
      // The first tab writes after the other one was emptied and before that is saved.
      await typed(two, '');
      await one.waitForTimeout(200);
      await typed(one, '第一页又在写');
      await one.waitForTimeout(700);
      check(`${label}: the other tab clears it: mine stays`, await one.inputValue('#input') === '第一页又在写', await one.inputValue('#input'));

      await one.fill('#input', 'echo 发出去');
      await one.tapOn('#send');
      await one.waitForFunction(() => !document.getElementById('input').value);
      await two.waitForFunction(() => !document.getElementById('input').value);
      await two.fill('#input', '下一条');
      await one.waitForFunction(() => document.getElementById('input').value === '下一条');
      check(`${label}: after sending, the tabs go together again`, await aside.count() === 0 && await two.locator('.draft-aside').count() === 0);
      await c.close();
    }));
  },
};

const LONG = ['bar', 'voice']; // these keep replies running
const wanted = Object.entries(parts).filter(([n]) => !only.length || only.includes(n));
try {
  // Together they would want more replies at once than the server allows (6): in two groups.
  for (const group of [wanted.filter(([n]) => LONG.includes(n)), wanted.filter(([n]) => !LONG.includes(n))]) {
    await Promise.all(group.map(async ([part, run]) => {
      const check = checker(part);
      try { await run(check); } catch (err) { check('ran to its end', false, err.message.split('\n').slice(0, 4).join(' ')); }
    }));
  }
} finally {
  await browser.close();
  await ctx.app.close?.();
  await dirs.cleanup().catch(() => {});
}
if (errors.length) console.log(`page errors: ${[...new Set(errors)].join(' | ')}`);
console.log(failed || errors.length ? `${failed} failed` : 'all passed');
process.exit(failed || errors.length ? 1 : 0);
