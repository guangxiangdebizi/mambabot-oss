#!/usr/bin/env node
// What the owner sees when something goes wrong underneath: a reload in the middle of a send, a
// service that restarts, a login that ran out under an open dialog, a panel opened while offline.
// On a phone and on a desktop.
//   node scripts/e2e-reliability.mjs [screenshot dir] [phone|desktop]     (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { login, makeDirs, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const shots = process.argv[2];
if (shots) await fs.mkdir(shots, { recursive: true });
const dirs = await makeDirs();
const ctx = await startApp(dirs);
const [name, value] = (await login(ctx.port, ctx.password)).split('=');
await fs.writeFile(path.join(dirs.root, 'note.md'), 'hello');

// In front of the app, as nginx is: `hold` takes a request and says nothing; while the service is
// away (`leave`) everything open breaks and new requests get 502.
const gate = {
  down: false, hold: null, open: new Set(),
  leave() { gate.down = true; for (const res of gate.open) res.destroy(); },
  back() { gate.down = false; },
};
const proxy = http.createServer((req, res) => {
  if (gate.hold?.test(req.url) && req.method === 'POST') { req.resume(); return; }
  if (gate.down) { res.writeHead(502).end('bad gateway'); return; }
  gate.open.add(res);
  res.on('close', () => gate.open.delete(res));
  const up = http.request({ host: '127.0.0.1', port: ctx.port, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${ctx.port}`, ...(req.headers.origin ? { origin: ctx.origin } : {}) } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on('error', () => res.destroy());
  res.on('close', () => up.destroy());
  req.pipe(up);
});
await new Promise((r) => { proxy.listen(0, '127.0.0.1', r); });
const origin = `http://127.0.0.1:${proxy.address().port}`;

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, channel: process.env.CHROME_CHANNEL || undefined, args: ['--disable-gpu', ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])] });
let failed = 0;
const ok = (cond, what) => { console.log(`${cond ? 'ok' : 'NOT OK'} - ${what}`); if (!cond) failed += 1; };
const SIZES = { phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, desktop: { viewport: { width: 1280, height: 820 } } };

const copies = (text) => ctx.app.store.list().flatMap((c) => c.messages).filter((m) => m.role === 'user' && m.parts.some((p) => p.text === text)).length;
const drafts = (page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('aw.drafts')).map((k) => localStorage.getItem(k)).join(''));
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight + 1);

async function run(size) {
  const context = await browser.newContext(SIZES[size]);
  await context.addCookies([{ name, value, url: origin }]);
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const shot = (n) => (shots ? page.screenshot({ path: path.join(shots, `${size}-${n}.png`) }) : null);
  const say = async (text) => { await page.fill('#input', text); await page.click('#send'); };
  const ready = () => page.waitForSelector('#input', { state: 'visible' });
  await page.goto(origin);
  await ready();

  // 1. Reloaded while the message is on its way, in a new chat.
  const first = `${size} 第一条，发到一半刷新`;
  gate.hold = /\/api\/conversations(\/|$)/;
  await say(first);
  const more = `${size} 第一条发出前写的补充`;
  await page.fill('#input', more);
  await page.setInputFiles('#file-input', { name: 'more.txt', mimeType: 'text/plain', buffer: Buffer.from('next') });
  await page.waitForFunction(() => Object.entries(localStorage).some(([k, v]) => k.startsWith('aw.drafts/pending:') && JSON.parse(v).attachments?.length));
  await page.waitForTimeout(400);
  gate.hold = null;
  await page.reload();
  await page.waitForSelector('#messages .msg');
  await page.waitForTimeout(1200);
  ok(copies(first) === 1, `${size}: a message whose page was reloaded in the middle of the send arrives once (${copies(first)})`);
  ok((await page.textContent('#messages')).includes(first), `${size}: and its chat is open`);
  ok((await page.inputValue('#input')) === more && await page.locator('#attach-list .att').count() === 1, `${size}: the next text and file moved to the recovered chat`);
  ok(!await page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('aw.drafts/pending:'))), `${size}: the temporary draft was retired`);
  await shot('1-resent');
  await page.click('#attach-list .att-x');

  // 2. The service restarts during a send in an existing chat: nothing to do for the owner.
  const second = `${size} 第二条，服务正在重启`;
  gate.leave();
  await say(second);
  await page.waitForTimeout(2500);
  await shot('2-restarting');
  ok(await fits(page), `${size}: the notice of the lost connection leaves the page in one piece`);
  gate.back();
  for (let i = 0; i < 100 && !copies(second); i += 1) await page.waitForTimeout(250);
  await page.waitForTimeout(1500);
  ok(await page.isHidden('#banner'), `${size}: the notice goes away by itself`);
  ok(copies(second) === 1, `${size}: a message sent while the service restarts arrives once (${copies(second)})`);

  // 3. Sent, then the page is closed for hours: the text is back in the draft, nothing is sent behind the owner's back.
  const third = `${size} 第三条，很久以后才回来`;
  gate.hold = /\/messages$/;
  await say(third);
  await page.waitForTimeout(400);
  gate.hold = null;
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('aw.outbox/'));
    const item = JSON.parse(localStorage.getItem(key));
    item.at -= 5 * 3600 * 1000;
    localStorage.setItem(key, JSON.stringify(item));
  });
  await page.reload();
  await page.waitForFunction((t) => document.querySelector('#input').value.includes(t), third, { timeout: 10000 }).catch(() => {});
  ok((await page.inputValue('#input')).includes(third) && copies(third) === 0, `${size}: one from hours ago is back in the composer instead`);
  await shot('3-back-in-draft');
  await page.fill('#input', '');

  // 4. The file panel, opened while the service is away, loads by itself.
  gate.leave();
  await page.evaluate("import('/files.js').then((m) => m.openFiles())");
  await page.waitForTimeout(1500);
  gate.back();
  const loaded = await page.waitForSelector('.fp-item[data-path="note.md"]', { timeout: 20000 }).then(() => true, () => false);
  ok(loaded, `${size}: a file panel that could not load does so once the connection is back`);
  await shot('4-files');
  await page.evaluate("import('/files.js').then((m) => m.closeFiles())");

  // 5. The login runs out while a dialog with typed text is open.
  await page.evaluate(() => { const d = document.createElement('dialog'); d.id = 'probe'; d.innerHTML = '<textarea id="probe-text"></textarea>'; document.body.append(d); d.showModal(); document.getElementById('probe-text').value = '写到一半的内容'; });
  await context.clearCookies();
  gate.leave();
  await page.waitForTimeout(500);
  gate.back();
  await page.waitForSelector('#password', { state: 'visible', timeout: 20000 });
  await page.waitForTimeout(400);
  const reachable = await page.evaluate(() => { const r = document.getElementById('password').getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.id; });
  ok(reachable === 'password', `${size}: the login page is on top of the open dialog (${reachable})`);
  await shot('5-login-over-dialog');
  await page.click('#password');
  await page.keyboard.type(ctx.password);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.getElementById('app-view').hidden, null, { timeout: 10000 })
    .catch(async () => ok(false, `${size}: signing in works there (${await page.textContent('#login-error')}, key ${(await page.inputValue('#password')).length} characters)`));
  await page.waitForTimeout(500);
  ok(await page.evaluate(() => document.getElementById('probe')?.open && document.getElementById('probe-text').value) === '写到一半的内容', `${size}: and the dialog is there again with its text`);
  await shot('6-dialog-again');
  await page.evaluate(() => document.getElementById('probe').remove());
  ok(!(await drafts(page)).includes(first), `${size}: nothing sent is left in a draft`);
  ok(errors.length === 0, `${size}: no errors on the page ${errors.join(' | ')}`);
  await context.close();
}

try { for (const size of process.argv[3] ? [process.argv[3]] : Object.keys(SIZES)) await run(size); } catch (err) { failed += 1; console.log('NOT OK -', err.stack); }
await browser.close();
proxy.close();
proxy.closeAllConnections();
await ctx.app.close();
await dirs.cleanup();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
