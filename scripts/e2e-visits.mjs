#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { makeDirs, startApp } from '../test/helpers.js';
import { VisitStore } from '../src/visit-store.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const out = process.argv[2];
if (out) await mkdir(out, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: ['--disable-gpu'] });

async function run(width, height, touch) {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  const contexts = [];
  const errors = [];
  const open = async () => {
    const c = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch, permissions: ['clipboard-write'] });
    contexts.push(c);
    const page = await c.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', (e) => errors.push(e.name));
    page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push('console error'); });
    page.on('response', (r) => { if (r.status() >= 400 && ![401, 410].includes(r.status())) errors.push(r.status()); });
    return page;
  };
  const press = (button) => touch ? button.tap() : button.click();
  const shot = async (p, label) => {
    await p.waitForTimeout(180);
    if (out) await p.screenshot({ path: join(out, width + '-' + label + '.png'), maskColor: '#bac8c5', mask: [p.locator('.jt-link input:visible, .jt-entry input:visible')] });
    const bad = await p.evaluate(() => {
      const box = document.querySelector('dialog[open]') || document.body;
      const failures = [];
      if (document.documentElement.scrollWidth > innerWidth + 1 || box.scrollWidth > box.clientWidth + 1) failures.push('overflow');
      for (const n of box.querySelectorAll('.visit-grant button, .visit-view button, .visit-heading, .visit-search, .jt-head .btn, .visit-message p, .visit-title')) {
        if (!n.getClientRects().length) continue;
        const r = n.getBoundingClientRect();
        if (r.left < -1 || r.right > innerWidth + 1 || r.height < 1 || n.scrollWidth > n.clientWidth + 1 ||
           (n.matches('button') && r.height < (matchMedia('(pointer: coarse)').matches ? 44 : 24))) failures.push(n.className);
      }
      return failures;
    });
    assert.deepEqual(bad, [], label + ':' + bad.join(', '));
  };
  try {
    let leftOut = '';
    for (let i = 0; i < 33; i++) {
      const c = await ctx.app.store.create();
      c.title = { 12: '跨团队的每周计划与工作进度总结', 20: '登录问题：DemoPass2026 不对', 32: '不给别人看的对话' }[i] || '日常讨论 ' + (i + 1);
      if (i === 32) leftOut = c.id;
      c.leafId = randomUUID();
      c.archived = i === 12;
      c.messages.push({ id: c.leafId, parentId: null, role: 'user', parts: [{ type: 'text', text: i === 21 ? '密码用 `DemoPass2026`，大小写都有' : i === 20 ? '试了 DemoPass2026\n\n忘记密码怎么办？' : '本周的进度如何？' }] });
      c.messages.push({ id: randomUUID(), parentId: c.leafId, role: 'assistant', status: 'done', parts: [{ type: 'text', text: '进度已更新。\n\n下一步：核对最新的需求。' }] });
      c.leafId = c.messages[1].id;
      await ctx.app.store.saveNow(c);
    }
    const visits = new VisitStore(dirs);
    await visits.issue(randomUUID(), ['访客 1', '访客 2'], 86400000, { withFindings: true, exclude: [leftOut] });
    const owner = await open();
    await owner.goto(ctx.origin + '/?visits=1');
    await owner.fill('#password', ctx.password);
    await press(owner.locator('#login-submit'));
    await owner.locator('.visit-grant').nth(1).waitFor();
    assert.deepEqual(await owner.evaluate(() => [matchMedia('(pointer: coarse)').matches, matchMedia('(hover: hover)').matches]), [touch, !touch]);
    await shot(owner, 'owner');
    const links = owner.locator('.visit-grant .jt-link input');
    const url = await links.first().inputValue();
    await press(owner.getByRole('button', { name: '复制邀请码' }).nth(1));
    const code = await links.nth(1).inputValue();
    assert.ok(code.startsWith('MB1.') && url.includes('/team#visit.'));
    const A = await open();
    const B = await open();
    await A.goto(url);
    await A.getByText('进入只读参观').waitFor();
    assert.ok(!A.url().includes('#'));
    await shot(A, 'accept');
    await press(A.getByText('进入只读参观'));
    await A.locator('.visit-item').first().waitFor();
    assert.equal(await A.locator('.visit-item').count(), 32);
    await shot(A, 'list');
    await B.goto(ctx.origin);
    await press(B.locator('.jt-visit'));
    await B.fill('.jt-entry input', code);
    await press(B.getByText('查看邀请'));
    await press(B.getByText('进入只读参观'));
    await B.locator('.visit-item').first().waitFor();
    for (const page of [A, B]) {
      await page.locator('.visit-search').fill('每周');
      await press(page.locator('.visit-item'));
      await page.getByText('本周的进度如何？').waitFor();
      assert.equal(await page.locator('.visit-message').count(), 2);
      assert.equal(await page.locator('textarea').count(), 0);
    }
    await shot(A, 'read');
    // B: a password from one conversation is hidden in the title and the text of another; one was left out.
    await press(B.getByText('返回', { exact: true }));
    await B.locator('.visit-search').fill('不给别人看');
    assert.equal(await B.locator('.visit-item').count(), 0);
    await B.locator('.visit-search').fill('DemoPass');
    assert.equal(await B.locator('.visit-item').count(), 0);
    await B.locator('.visit-search').fill('登录问题');
    await shot(B, 'hidden-title');
    await press(B.locator('.visit-item'));
    await B.getByText('忘记密码怎么办？').waitFor();
    await B.locator('.visit-message').filter({ hasText: '试了 [已隐藏]' }).waitFor(); // the title is there before the text
    assert.ok(!(await B.content()).includes('DemoPass2026'));
    await shot(B, 'hidden-value');
    await A.goto(url);
    await A.locator('.visit-item').first().waitFor();
    await A.locator('.visit-search').fill('每周');
    await press(A.locator('.visit-item'));
    await A.getByText('本周的进度如何？').waitFor();
    await press(B.getByText('返回', { exact: true }));
    await B.locator('.visit-item').waitFor();
    assert.equal(new URL(owner.url()).searchParams.get('visits'), '1');
    await owner.reload();
    await owner.locator('.visit-invites').waitFor();
    await owner.getByText('已领取', { exact: false }).first().waitFor();
    await press(owner.getByRole('button', { name: '撤销' }).first());
    await press(owner.locator('#confirm-ok'));
    await A.getByText('只读参观已结束').waitFor();
    await shot(A, 'revoked');
    assert.equal(await A.locator('.visit-message').count(), 0);
    await B.reload();
    await B.locator('.visit-item').first().waitFor();
    assert.equal(await B.locator('.visit-item').count(), 32);
    assert.deepEqual(errors, []);
    console.log(width, 'PASS: owner pickup, separate link/code, 32 conversations, search, hidden values, one left out, back, revoke, reload, geometry');
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
    await ctx.app.close();
    await dirs.cleanup();
  }
}
try {
  for (const args of [[390, 844, true], [360, 780, true], [1440, 900, false]]) await run(...args);
} finally { await browser.close(); }
