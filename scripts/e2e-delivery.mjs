// Browser -> isolated HTTP server -> fixture CLI. Hold the original POST, not a mocked answer.
// node scripts/e2e-delivery.mjs [screenshot-dir]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { client, makeDirs, startApp, until } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const shots = process.argv[2];
if (shots) await mkdir(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: ['--disable-gpu'] });
const dirs = await makeDirs();
const ctx = await startApp(dirs, { durableRuns: false });
const c = await client(ctx);
const [name, value] = c.cookie.split('=');
const errors = [];

async function hold(page, pattern) {
  const seen = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(pattern, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    seen.resolve(route.request().postDataJSON());
    await release.promise;
    return route.continue();
  });
  return { posted: seen.promise, send: release.resolve };
}

async function exercise(width, height, touch) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  context.setDefaultTimeout(12000);
  await context.addCookies([{ name, value, url: ctx.origin }]);
  const open = async (id = '') => {
    const tab = await context.newPage();
    tab.on('pageerror', (err) => errors.push(err.message));
    tab.on('response', (r) => {
      if (r.status() >= 400 && !(r.status() === 409 && /\/(followups|conversations)$/.test(r.url()))) errors.push(r.status() + ' ' + r.url());
    });
    await tab.goto(ctx.origin + (id ? '#' + id : ''));
    await tab.waitForSelector('#input');
    return tab;
  };
  const page = await open();
  const modes = await page.evaluate(() => ['pointer: coarse', 'hover: none', 'pointer: fine', 'hover: hover'].map((q) => matchMedia('(' + q + ')').matches));
  assert.deepEqual(modes, [touch, touch, !touch, !touch]);
  const click = (selector) => touch ? page.tap(selector) : page.click(selector);
  const shot = async (label) => {
    const check = await page.evaluate(() => {
      const bad = [];
      if (document.documentElement.scrollWidth > innerWidth || document.documentElement.scrollHeight > innerHeight + 1) bad.push('overflow');
      for (const el of document.querySelectorAll('#input, #send, #stop, #composer-error')) {
        const r = el.getBoundingClientRect();
        if (!el.getClientRects().length) continue;
        if (r.width < 20 || r.height < 16 || r.left < 0 || r.right > innerWidth + 1 || r.top < 0 || r.bottom > innerHeight + 1) bad.push(el.id + ' clipped');
        if (!el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) bad.push(el.id + ' covered');
      }
      return bad;
    });
    if (shots) await page.screenshot({ path: join(shots, width + '-' + label + '.png') });
    assert.deepEqual(check, []);
  };
  const first = await hold(page, '**/api/conversations');
  await page.fill('#input', '核对项目进度');
  await click('#send');
  await first.posted;
  const next = '写给刚才那个项目的补充';
  await page.fill('#input', next);
  await page.setInputFiles('#file-input', { name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('keep') });
  await page.waitForFunction(() => !document.querySelector('.att.uploading') && document.querySelector('.att'));
  await page.waitForTimeout(550); // longer than the draft debounce
  const blank = await open();
  const leaked = await blank.inputValue('#input');
  const count = await blank.locator('.att').count();
  first.send();
  await page.waitForFunction(() => location.hash.length > 1);
  const id = new URL(page.url()).hash.slice(1);
  console.log(width, 'other new chat: text length, files', leaked.length, count);
  assert.deepEqual([leaked, count], ['', 0]);
  await blank.close();
  await page.reload();
  await page.waitForFunction((text) => document.querySelector('#input').value === text, next);
  assert.equal(await page.locator('#attach-list .att').count(), 1);
  await shot('next-draft');
  await until(async () => !(await c.conv(id)).run, 'initial reply');

  // Creating a chat for /btw may finish after the owner has moved on.
  const side = await open();
  const creation = await hold(side, '**/api/conversations');
  await side.fill('#input', '/btw 查询进度');
  await side.click('#send');
  await creation.posted;
  await side.goto(ctx.origin + '#' + id);
  await side.waitForFunction((t) => document.querySelector('#input').value === t, next);
  const asked = side.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/btw'));
  creation.send();
  const target = new URL((await asked).url()).pathname.split('/')[3];
  assert.notEqual(target, id);
  assert.equal(new URL(side.url()).hash.slice(1), id, 'late /btw creation kept the selected chat');
  assert.equal(await side.inputValue('#input'), next);
  await side.close();

  const rejected = await open();
  const gate = Promise.withResolvers();
  const requested = Promise.withResolvers();
  await rejected.route('**/api/conversations', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    requested.resolve();
    await gate.promise;
    await route.fulfill({ status: 409, json: { error: '未能发送' } });
  });
  await rejected.fill('#input', '第一条');
  await rejected.click('#send');
  await requested.promise;
  await rejected.fill('#input', '接着写的');
  await rejected.goto(ctx.origin + '#' + id);
  await rejected.waitForFunction((t) => document.querySelector('#input').value === t, next);
  await rejected.goto(ctx.origin + '/#');
  await rejected.waitForFunction(() => document.querySelector('#input').value === '');
  gate.resolve();
  await rejected.waitForFunction(() => document.querySelector('#input').value === '第一条\n\n接着写的');
  await rejected.reload();
  await rejected.waitForFunction(() => document.querySelector('#input').value === '第一条\n\n接着写的');
  await rejected.close();

  const a = await c.start('slow');
  const path = '/api/conversations/' + a.id;
  await page.goto(ctx.origin + '#' + a.id);
  await page.waitForSelector('#stop:not([disabled])');
  const follow = await hold(page, '**/followups');
  const text = '只补充给上一条回复';
  await page.fill('#input', text);
  await click('#send');
  const body = await follow.posted;
  assert.equal(body.replyId, a.assistantMessage.id);
  await c.api('POST', path + '/stop', { replyId: body.replyId });
  await until(async () => !(await c.conv(a.id)).run, 'stopped first turn');
  const b = await c.api('POST', path + '/messages', { text: 'slow', parentId: body.replyId });
  const response = page.waitForResponse((r) => r.url().endsWith('/followups'));
  follow.send();
  assert.equal((await response).status(), 409);
  await page.waitForFunction((t) => document.querySelector('#input').value === t && document.querySelector('#composer-error').textContent.includes('回复已切换'), text);
  const chat = await c.conv(a.id);
  assert.equal(chat.run.messageId, b.assistantMessage.id);
  assert.ok(!JSON.stringify(chat.messages).includes(text));
  await shot('late');
  const stopping = page.waitForRequest((r) => r.url().endsWith('/stop'));
  await click('#stop');
  assert.equal((await stopping).postDataJSON().replyId, b.assistantMessage.id);
  await until(async () => !(await c.conv(a.id)).run, 'stopped second turn');
  await page.reload();
  await page.waitForFunction((t) => document.querySelector('#input').value === t, text);
  await context.close();
  console.log(width, 'passed', modes);
}

try {
  await exercise(390, 844, true);
  await exercise(360, 780, true);
  await exercise(1440, 900, false);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await ctx.app.close();
  await dirs.cleanup();
}
