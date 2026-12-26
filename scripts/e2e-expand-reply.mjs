#!/usr/bin/env node
// Regression: full text was fetched but the renderer tried to patch its child collector.
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { login, makeDirs, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const out = process.argv[2];
if (out) await mkdir(out, { recursive: true });
const dirs = await makeDirs();
const ctx = await startApp(dirs);
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: ['--disable-gpu'] });
const [name, value] = (await login(ctx.port, ctx.password)).split('=');
const conv = await ctx.app.store.create({ provider: 'claude' });
const user = randomUUID();
const id = randomUUID();
const createdAt = new Date().toISOString();
const end = '这行是长回复的最后一句。';
const intro = '前文的段落。'.repeat(100) + '\n\n';
const table = '|项目|状态|\n|---|---|\n' + Array.from({ length: 75 }, (_, i) => '|工作项 ' + (i + 1) + '|已检查|').join('\n');
const text = intro.repeat(25) + table + '\n\n' + end;
conv.messages.push(
  { id: user, role: 'user', parentId: null, createdAt, parts: [{ type: 'text', text: '展示长回复的完整表格' }] },
  { id, role: 'assistant', parentId: user, status: 'done', provider: 'claude', createdAt, finishedAt: createdAt,
    parts: [{ type: 'text', text }, { type: 'text', text: '附注：第二个文本块。' }] },
);
conv.leafId = id;
await ctx.app.store.saveNow(conv);

async function run(width, height, touch) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  await context.addCookies([{ name, value, url: ctx.origin }]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('response', (r) => { if (r.status() >= 400) errors.push(r.status()); });
  page.setDefaultTimeout(8000);
  await page.goto(ctx.origin + '/#' + conv.id);
  const article = page.locator('article.msg-assistant[data-id="' + id + '"]');
  const more = article.getByRole('button', { name: '展开完整回复' });
  const shot = async (suffix) => {
    if (out) await page.screenshot({ path: join(out, width + '-' + suffix + '.png') });
  };
  await more.waitFor();
  assert.ok(!(await article.textContent()).includes(end));
  await page.waitForTimeout(250);
  await shot('preview');
  const read = page.waitForResponse((r) => r.url().endsWith('/messages/' + id));
  if (touch) await more.tap(); else await more.click();
  const result = await read;
  assert.equal(result.status(), 200);
  assert.equal((await result.json()).message.parts[0].text, text);
  await page.waitForFunction((s) => document.getElementById('messages').textContent.includes(s) ||
    document.getElementById('toast')?.textContent.includes('node.contains'), end);
  await page.waitForTimeout(200);
  const toast = await page.locator('#toast').textContent();
  if (toast.includes('node.contains')) {
    await shot('failed');
    console.log(width, 'full body HTTP 200, expansion failed:', toast);
    process.exitCode = 1;
  } else {
    assert.ok((await article.textContent()).includes('附注：第二个文本块。'));
    assert.equal(await more.count(), 0);
    assert.equal(await article.locator('.msg-actions').count(), 1);
    assert.equal(await article.locator('tbody tr').count(), 75);
    await article.locator('.msg-actions').evaluate((e) => e.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(250);
    assert.ok(await article.getByText(end).isVisible());
    await shot('expanded');
    assert.deepEqual(await page.evaluate(() => [matchMedia('(pointer: coarse)').matches, matchMedia('(hover: hover)').matches,
      document.documentElement.scrollWidth <= innerWidth + 1, document.querySelector('.msg-actions').offsetHeight >= 24]), [touch, !touch, true, true]);
    assert.deepEqual(errors, []);
    console.log(width, 'expanded: 75 rows, two text blocks, one action bar, no overflow or errors');
  }
  await context.close();
}

try {
  for (const args of [[390, 844, true], [1440, 900, false], [360, 780, true]]) await run(...args);
} finally {
  await browser.close();
  await ctx.app.close();
  await dirs.cleanup();
}
