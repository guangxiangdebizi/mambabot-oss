// Project dispatch, capacity and compaction hints, using isolated workspaces and the test CLI.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { client, makeDirs, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const shots = process.argv[2];
if (shots) await mkdir(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined });

async function scenario(width, height, mobile) {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, { maxRuns: 1, durableRuns: false });
  const c = await client(ctx);
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: mobile, isMobile: mobile });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.stack));
  page.on('response', (r) => { if (r.status() >= 400) errors.push(r.status() + ' ' + r.url()); });
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  const hit = async (css, hasText) => {
    const loc = page.locator(css, { hasText }).first();
    await (mobile ? loc.tap() : loc.click());
  };
  const check = async (stage, selector) => {
    await page.locator(selector).first().waitFor();
    await page.waitForTimeout(300);
    const bad = await page.evaluate((sel) => {
      const faults = [];
      if (document.documentElement.scrollWidth > innerWidth) faults.push('document');
      for (const n of document.querySelectorAll(sel)) {
        const r = n.getBoundingClientRect();
        if (!r.width || r.height < 10 || r.x < -1 || r.right > innerWidth + 1 || n.scrollWidth > n.clientWidth + 2) faults.push(n.outerHTML.slice(0, 140));
      }
      return faults;
    }, selector);
    if (shots) await page.screenshot({ path: join(shots, width + '-' + stage + '.png'), animations: 'disabled' });
    assert.deepEqual(bad, []);
    assert.deepEqual(errors, []);
    console.log(width, stage);
  };
  const drawer = async () => {
    if (mobile && !(await page.locator('body.drawer-open').count())) await hit('#menu');
  };
  const settings = async (tab) => {
    await drawer();
    await hit('#account-btn');
    await hit((mobile ? '#settings-body .set-dir-row' : '#settings-nav .set-nav-item') + '[data-tab="' + tab + '"]');
  };
  try {
    const [name, value] = c.cookie.split('=');
    await page.context().addCookies([{ name, value, url: ctx.origin }]);
    const { project } = await c.api('POST', '/api/projects', { name: 'Research' });
    const parent = await c.start('slow', { projectId: project.id });
    await page.goto(ctx.origin + '/#' + parent.id);
    await page.waitForSelector('#stop:visible');
    assert.ok(await page.evaluate((touch) => matchMedia(touch ? '(pointer:coarse) and (hover:none)' : '(pointer:fine) and (hover:hover)').matches, mobile));
    await drawer();
    await hit('.proj-more');
    await hit('button', '项目设置与指令');
    const grant = page.getByLabel('允许 AI 在本项目新建对话并派活');
    assert.equal(await grant.isChecked(), false);
    await grant.check();
    await grant.evaluate((n) => n.scrollIntoView({ block: 'center' }));
    await check('dispatch', '.pc-form label');
    await hit('#project-config-body button', '保存配置');
    await page.waitForSelector('#project-config-dialog', { state: 'hidden' });
    const jobs = [];
    for (const title of ['Methods', 'Controls', 'Results']) {
      jobs.push(await ctx.app.taskMcp.call('dispatch_project_chat', { requestId: title, title, message: 'echo ' + title }, parent.run.id));
    }
    await drawer();
    if (await page.locator('.proj-item').getAttribute('aria-expanded') !== 'true') await hit('.proj-item');
    for (const j of jobs) await page.locator('.conv-item[data-id="' + j.id + '"]').waitFor();
    await check('sidebar', '.proj-chats .conv-item');
    await hit('.conv-item[data-id="' + jobs[0].id + '"]');
    await check('waiting', '#pending-send, #pending-send button');
    await hit('#pending-send button');
    await page.waitForFunction(() => document.getElementById('input').value === 'echo Methods');
    await hit('#send');
    await page.waitForSelector('#pending-send:visible');
    await settings('ai');
    const limit = page.locator('#max-runs');
    const raised = Math.max(12, (await c.api('GET', '/api/system')).cpuCount + 2);
    await limit.fill(String(raised));
    await limit.evaluate((n) => n.scrollIntoView({ block: 'center' }));
    await check('capacity', '#max-runs');
    await hit('#settings-body .inline-row button', '应用');
    await hit('#confirm-ok');
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('最多同时'));
    await hit('#settings-dialog [data-close]');
    assert.equal((await c.api('GET', '/api/system')).maxRuns, raised);
    await page.waitForSelector('#pending-send', { state: 'hidden' });
    await page.waitForSelector('#messages .msg');
    await page.fill('#input', 'compact-twice slow');
    await hit('#send');
    await page.waitForSelector('#stop:visible');
    await page.locator('#compact-advice button', { hasText: '推迟自动压缩' }).waitFor();
    await check('advice', '#compact-advice, #compact-advice button');
    await hit('#compact-advice button', '推迟自动压缩');
    await check('threshold', '#ctx-pop, .compact-stops button');
    assert.match(await page.locator('#ctx-pop').innerText(), /367,?100/);
    await hit('.compact-stops [data-val="70"]');
    await page.locator('#ctx-pop .ctx-pop-meta', { hasText: /667,?000/ }).waitFor();
    await hit('.compact-stops [data-val="100"]');
    await page.locator('#ctx-pop .ctx-pop-meta', { hasText: /967,?000/ }).waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#compact-advice button', { hasText: '交接' }).waitFor();
    await hit('#compact-advice .icon-btn');
    await page.waitForSelector('#compact-advice .icon-btn', { state: 'hidden' });
    await hit('#stop');
    await page.waitForSelector('#stop', { state: 'hidden' });
    await page.reload();
    await page.locator('#compact-advice', { hasText: '自动压缩 2 次' }).waitFor();
    assert.equal(await page.locator('#compact-advice .icon-btn').count(), 0);
    await settings('usage');
    await hit('.ua-tabs button', '归因账本');
    await hit('.ua-card summary', '按对话');
    await hit('.ua-card summary', '按模型');
    await page.locator('.ua-card summary').last().scrollIntoViewIfNeeded();
    await check('analytics', '.ua-card details .ua-rank-top');
  } catch (err) {
    console.error(errors, (await page.locator('body').innerText()).slice(-650));
    if (shots) await page.screenshot({ path: join(shots, width + '-failure.png') });
    throw err;
  } finally {
    await page.close();
    await ctx.app.close();
    await dirs.cleanup();
  }
}

try {
  await scenario(360, 780, true);
  await scenario(1440, 900, false);
} finally { await browser.close(); }
