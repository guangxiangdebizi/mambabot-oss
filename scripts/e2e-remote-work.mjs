import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { remoteFixture } from '../test/fixtures/remote-work.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const browser = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' });
const out = process.env.E2E_OUT || join(tmpdir(), 'mambabot-remote-work');
await mkdir(out, { recursive: true });
async function exercise(mobile) {
  const ctx = await remoteFixture();
  const page = await browser.newPage({ hasTouch: mobile, isMobile: mobile,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
  page.setDefaultTimeout(9000);
  const errors = [];
  const mode = mobile ? 'mobile' : 'desktop';
  page.on('pageerror', (ex) => errors.push(ex.message));
  page.on('response', (r) => { if (r.status() >= 400 && r.url().endsWith('/remote-work')) errors.push(r.status()); });
  const click = (el) => mobile ? el.tap() : el.click();
  const press = (s) => click(page.locator('.pc-remote button').filter({ hasText: s }).first());
  const shot = async (tag) => {
    await page.screenshot({ path: join(out, mode + '-' + tag + '.png'), animations: 'disabled' });
    const failed = await page.evaluate(() => {
      const els = [document.documentElement, ...document.querySelectorAll('dialog[open], .pc-remote, .pc-remote *')];
      return els.filter((el) => el.clientWidth && (el.scrollWidth > el.clientWidth + 2 ||
        el.getBoundingClientRect().left < -2 || el.getBoundingClientRect().right > innerWidth + 2)).map((el) => el.tagName + '.' + el.className);
    });
    assert.deepEqual(failed, []);
  };
  try {
    await page.goto(ctx.origin);
    await page.fill('#password', ctx.password);
    await click(page.locator('#login-submit'));
    await page.waitForSelector('#app-view:not([hidden])');
    assert.equal(await page.evaluate(() => matchMedia('(pointer:coarse) and (hover:none)').matches), mobile);
    if (mobile) await click(page.locator('#menu'));
    else await page.locator('.proj-item').first().hover();
    await click(page.locator('.proj-more').first());
    await click(page.getByText('项目设置与指令', { exact: true }));
    await press('远程作业');
    await press('申请 · render');
    await page.getByText('批准并启动', { exact: true }).waitFor();
    await shot('pending');
    await press('批准并启动');
    await page.locator('.pc-remote p', { hasText: '运行中' }).waitFor();
    await page.waitForTimeout(2300);
    await press('刷新状态');
    await page.getByText('产物路径：result.txt').waitFor();
    await shot('done');
    await press('导入 Codex 会话');
    await press('剪辑方案');
    await page.locator('.pc-remote pre', { hasText: '整理镜头' }).waitFor();
    await shot('preview');
    await press('导入独立副本');
    await press('打开副本');
    await page.locator('#chat-title', { hasText: '独立副本 · 剪辑方案' }).waitFor();
    await page.getByText('Codex 独立副本 · 新消息不会同步到桌面原会话').waitFor();
    assert.equal(await page.locator('body.drawer-open').count(), 0);
    await page.getByText('镜头已经按时间顺序排列。', { exact: true }).first().waitFor();
    await shot('copy');
    assert.deepEqual(errors, []);
    console.log(mode, 'passed', out);
  } catch (e) {
    await page.screenshot({ path: join(out, mode + '-failed.png') });
    console.error(errors);
    throw e;
  } finally {
    await page.close();
    await ctx.close();
  }
}
try { await exercise(false); await exercise(true); }
finally { await browser.close(); }
