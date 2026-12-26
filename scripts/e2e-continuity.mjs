// Isolated server and simulated CLI processes. No external accounts or data.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { makeDirs, startApp, client, until } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true });
const out = process.env.E2E_OUT || join(tmpdir(), 'mambabot-continuity');

async function verify(touch) {
  const dirs = await makeDirs();
  const credit = { id: 'simulation', status: 'available', title: 'Full reset (Weekly + 5 hr)', resetType: 'codexRateLimits', expiresAt: 2200000000 };
  await writeFile(join(dirs.root, 'fake-reset.json'), JSON.stringify({ rateLimitResetCredits: { availableCount: 1, credits: [credit] } }));
  const ctx = await startApp(dirs, { durableRuns: false, codexBin: process.execPath, codexHome: dirs.root,
    codexPrefixArgs: [fileURLToPath(new URL('../test/fixtures/fake-codex.mjs', import.meta.url))] });
  const viewport = touch ? { width: 390, height: 844 } : { width: 1440, height: 900 };
  const page = await browser.newPage({ viewport, isMobile: touch, hasTouch: touch });
  const errors = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', (r) => { if (r.status() >= 400) errors.push(`${r.status()} ${r.url()}`); });
  const shot = (name) => page.screenshot({ path: join(out, `${viewport.width}-${name}.png`) });
  const click = (el) => touch ? el.tap() : el.click();
  const open = async (title) => {
    if (touch && !(await page.locator('body.drawer-open').count())) await click(page.locator('#menu'));
    await click(page.locator('.conv-item', { hasText: title }).first());
    await page.waitForSelector('#input:enabled');
    await page.waitForFunction(() => !document.body.classList.contains('drawer-open'));
  };
  const send = async (text) => {
    await page.fill('#input', text);
    await click(page.locator('#send'));
  };
  const inspect = async (name) => {
    const result = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - innerWidth,
      touch: matchMedia('(pointer: coarse) and (hover: none)').matches,
      flash: window.errorFrames,
      geometries: ['#input', '[data-widget-id=notify]'].map((sel) => {
        const box = document.querySelector(sel).getBoundingClientRect();
        return box.width > 0 && box.height > 0 && box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
      }),
    }));
    assert.equal(result.touch, touch);
    assert.deepEqual(result.geometries, [true, true]);
    assert.ok(result.overflow <= 1);
    assert.equal(result.flash, 0);
    await shot(name);
  };
  try {
    const c = await client(ctx);
    const { app } = ctx;
    const [name, value] = c.cookie.split('=');
    await page.context().addCookies([{ name, value, url: ctx.origin }]);
    await until(async () => (await c.api('GET', '/api/models')).runtimes.find((r) => r.id === 'codex')?.models.length, 'models');
    await c.api('PUT', '/api/failover', { enabled: true, chain: [{ runtime: 'codex' }, { runtime: 'claude' }] });
    const seed = async (provider, title) => {
      const conv = await app.store.create({ provider });
      conv.title = title;
      await app.store.saveNow(conv);
      return conv;
    };
    const before = await seed('codex', '发送前服务离线');
    const during = await seed('claude', '进行中额度用完');
    const first = await c.start('后台回复甲');
    await c.follow(first.id, first.run.id);
    const second = await c.start('后台回复乙');
    await c.follow(second.id, second.run.id);
    await page.addInitScript(() => {
      window.errorFrames = 0;
      const sample = () => {
        if (document.body?.innerText.includes('回复出错') || document.querySelector('.msg .status.error')) window.errorFrames++;
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await page.goto(ctx.origin);
    await page.waitForSelector('#app-view:not([hidden])');
    const dot = page.locator('[data-widget-id="notify"] .ws-dot');
    await dot.waitFor({ state: 'visible' });
    await open('后台回复甲');
    await until(() => app.notifications.unreadCount() === 1, 'two to one');
    await dot.waitFor({ state: 'visible' });
    await inspect('one');
    await open('后台回复乙');
    await until(() => app.notifications.unreadCount() === 0, 'one to zero');
    await dot.waitFor({ state: 'hidden' });
    await inspect('read');
    await page.reload();
    await page.waitForSelector('#app-view:not([hidden])');
    await dot.waitFor({ state: 'hidden' });
    await open(before.title);
    const service = app.failover.rt.serviceOf('codex');
    service.availability = { state: 'offline', checkedAt: new Date().toISOString() };
    await send('继续上次的任务');
    await page.locator('#messages').getByText(/电脑连不上.*改由/).first().waitFor();
    await until(() => before.messages.at(-1)?.status === 'done', 'preflight switch');
    assert.equal(before.settings.provider, 'claude');
    await inspect('before');
    service.availability = { state: 'ready' };
    await open(during.title);
    await send('claude-limit after-work');
    await page.locator('#messages').getByText(/额度已用完.*改由/).first().waitFor();
    await page.locator('#messages').getByText(/不要重复/).first().waitFor();
    assert.equal(during.settings.provider, 'codex');
    await inspect('during');
    if (touch) await click(page.locator('#menu'));
    await click(page.locator('#account-btn'));
    await page.waitForSelector('#settings-dialog[open]');
    await click(page.locator('#settings-dialog [data-tab="usage"]:visible').first());
    const pills = page.locator('.usage-switch button');
    const codex = pills.filter({ hasText: 'Codex' }).first();
    await click(codex);
    const use = page.getByRole('button', { name: '使用重置卡' });
    await use.waitFor();
    await use.scrollIntoViewIfNeeded();
    await shot('credit');
    let submissions = 0;
    page.on('request', (r) => { if (r.url().endsWith('/api/account/reset-credit')) submissions++; });
    await click(use);
    assert.match(await page.locator('#confirm-text').textContent(), /codex@example.test.*Full reset.*消耗 1 次/);
    await shot('confirm');
    await click(page.locator('#confirm-dialog [value="cancel"]'));
    assert.equal(submissions, 0);
    await click(pills.filter({ hasText: 'Claude' }).first());
    await use.waitFor({ state: 'hidden' });
    await click(codex);
    await click(use);
    await click(page.locator('#confirm-ok'));
    await page.locator('.us-extra-count', { hasText: '剩 0 次' }).waitFor();
    await use.waitFor({ state: 'hidden' });
    await page.locator('.us-extra-count').scrollIntoViewIfNeeded();
    assert.equal(submissions, 1);
    await shot('reset');
    assert.ok(await page.locator('.us-extra-box').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    const refresh = page.locator('.us-identity button');
    const paused = { ...credit, paused: true };
    const expired = { ...credit, expiresAt: 1234567890 };
    await writeFile(join(dirs.root, 'fake-reset.json'), JSON.stringify({
      rateLimits: { primary: { usedPercent: 30 } },
      rateLimitResetCredits: { availableCount: 0, credits: [paused, expired] },
    }));
    await page.waitForTimeout(3100); // pressed sooner, it is the same question
    await click(refresh);
    await page.locator('.us-reset-line', { hasText: '已过期' }).waitFor();
    await page.locator('.us-reset-line', { hasText: '已暂停' }).waitFor();
    assert.equal(await use.count(), 0);
    await shot('unavailable');
    await page.route('**/api/account?runtime=codex&refresh=1', (route) => route.fulfill({ json: {
      provider: 'codex', runtime: 'codex', account: { email: 'codex@example.test' }, usage: { available: false, resets: { state: 'failed' } },
    } }));
    await click(refresh);
    await page.locator('.us-extra-box', { hasText: '重置卡信息这次没有读到' }).waitFor();
    assert.equal(await use.count(), 0);
    await shot('offline');
    assert.deepEqual(errors, []);
    console.log(`${viewport.width}: receipts, failover and simulated account resets passed`);
  } catch (e) {
    await shot('failed');
    console.log(errors);
    throw e;
  } finally {
    await page.close();
    await ctx.app.close();
    await dirs.cleanup();
  }
}

try {
  await verify(true);
  await verify(false);
} finally {
  await browser.close();
}
