import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { makeDirs, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const dir = process.env.E2E_OUT || join(tmpdir(), 'memory-ai-e2e');
await mkdir(dir, { recursive: true });
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || undefined });
try {
  for (const mobile of [false, true]) {
    const dirs = await makeDirs();
    const ctx = await startApp(dirs, { nativeMemoryDir: '', memoryAI: {
      bases: 'https://example.invalid/v1', key: '', fetcher: async () => Response.json({
        choices: [{ message: { content: JSON.stringify({ body: '整理票据后，按月份导出报销清单。' }) } }],
      }),
    } });
    ctx.app.scheduler.stop();
    const { hub } = ctx.app.memory;
    await hub.upsert({ id: 'monthly', title: '月度报销', body: '整理票据。' });
    await hub.upsert({ id: 'extra', title: '新增偏好', status: 'candidate', body: '按月份导出。', links: ['monthly'] });
    const viewport = mobile ? { width: 375, height: 812 } : { width: 1366, height: 840 };
    const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('response', r => { if (r.status() >= 400 && !r.url().endsWith('/api/me')) errors.push(r.status() + ' ' + new URL(r.url()).pathname); });
    page.setDefaultTimeout(6500);
    const click = locator => mobile ? locator.tap() : locator.click();
    const label = text => page.getByText(text, { exact: true }).first();
    const box = page.locator('.mem-automation');
    const shot = async tag => {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(dir, (mobile ? 'phone-' : 'desktop-') + tag + '.png'), animations: 'disabled' });
      const bad = await page.evaluate(() => {
        const nodes = document.querySelectorAll('#memory-dialog, #memory-body, .mem-tabs, .mem-automation, .mem-automation *');
        return [...nodes].filter(e => e.clientWidth && (e.scrollWidth > e.clientWidth + 2 || e.getBoundingClientRect().right > innerWidth + 1 ||
          e.getBoundingClientRect().left < -1)).map(e => e.tagName + '.' + e.className);
      });
      assert.deepEqual(bad, []);
    };
    try {
      await page.goto(ctx.origin);
      await page.fill('#password', ctx.password);
      await click(page.locator('#login-submit'));
      await page.locator('#app-view:not([hidden])').waitFor();
      assert.equal(await page.evaluate(() => matchMedia('(pointer:coarse) and (hover:none)').matches), mobile);
      assert.equal(await page.evaluate(() => matchMedia('(pointer:fine) and (hover:hover)').matches), !mobile);
      if (mobile) await click(page.locator('#menu'));
      await click(page.locator('#open-center'));
      await click(page.locator('#center-dialog').getByText('共享记忆', { exact: true }).first());
      await click(label('蒸馏与编译'));
      await box.locator('select[name=base]').selectOption('https://example.invalid/v1');
      await click(box.locator('[name=semanticSearch]'));
      await box.locator('[name=embeddingModel]').fill('embedding-test');
      await click(box.locator('[name=compiler]'));
      await box.locator('[name=compilerModel]').fill('compiler-test');
      await box.locator('[name=days]').selectOption('3');
      await shot('settings');
      await click(label('保存配置'));
      await box.locator('button:enabled', { hasText: '立即巡检' }).waitFor();
      await click(label('立即巡检'));
      await click(box.locator('summary'));
      await label('批准').scrollIntoViewIfNeeded();
      await shot('review');
      await click(label('批准'));
      await click(box.locator('summary', { hasText: '已批准' }));
      assert.equal(hub.get('extra').status, 'archived');
      await label('回滚此次变更').scrollIntoViewIfNeeded();
      await shot('approved');
      await click(label('回滚此次变更'));
      await label('待审批 · 0').waitFor();
      await box.locator('summary').waitFor({ state: 'detached' });
      assert.equal(hub.get('extra').status, 'candidate');
      assert.equal(hub.get('monthly').body, '整理票据。');
      assert.deepEqual(errors, []);
      console.log(mobile ? 'touch passed' : 'desktop passed');
    } catch (err) {
      await page.screenshot({ path: join(dir, 'failure.png') });
      console.log(errors);
      throw err;
    } finally {
      await page.close();
      await ctx.app.close();
      await dirs.cleanup();
    }
  }
} finally { await browser.close(); }
