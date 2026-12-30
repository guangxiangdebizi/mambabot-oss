// Exercise the real settings, picker, quota pane and reauthorization with an isolated CLI fixture.
import assert from 'node:assert/strict';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeCredentials } from '../test/fixtures/agy-credentials.mjs';
import { makeDirs, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const browser = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' });
const out = process.env.E2E_OUT || join(tmpdir(), 'mambabot-gemini-accounts');
const fixture = fileURLToPath(new URL('../test/fixtures/fake-gemini.mjs', import.meta.url));
process.env.FAKE_AGY_LOGIN_EMAIL = 'second@example.test';
await mkdir(out, { recursive: true });

async function exercise(name, viewport) {
  const mobile = name !== 'desktop';
  const dirs = await makeDirs();
  const a = join(dirs.root, 'main');
  const b = join(dirs.root, 'second');
  const c = join(dirs.root, 'mixed');
  writeCredentials(a, 'main@example.test', 'unified');
  writeCredentials(b, 'second@example.test');
  // Two files that name different accounts: said on the page, with no way to renew it by mistake.
  writeCredentials(c, 'third@example.test');
  writeCredentials(c, 'fourth@example.test', 'unified');
  const marker = join(b, 'fake-no-quota');
  await writeFile(marker, '1');
  const ctx = await startApp(dirs, { geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: a,
    geminiAccounts: [{ dir: b, id: 'secondary', name: '备用' }, { dir: c, id: 'mixed', name: '两份凭据' }], durableRuns: false });
  const page = await browser.newPage({ viewport, hasTouch: mobile, isMobile: mobile });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', (r) => { if (r.status() >= 400 && !r.url().endsWith('/api/me')) errors.push(r.status() + ' ' + new URL(r.url()).pathname); });
  page.setDefaultTimeout(8000);
  const click = (loc) => mobile ? loc.tap() : loc.click();
  const hit = (selector, hasText) => click(page.locator(selector, { hasText }).first());
  const open = async (section) => {
    if (mobile && !await page.locator('body.drawer-open').count()) await hit('#menu');
    await hit('#account-btn');
    await hit(mobile ? '#settings-body .set-dir-row' : '#settings-nav .set-nav-item', section);
  };
  const shot = async (view) => {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(out, `${name}-${view}.png`), animations: 'disabled' });
    const bad = await page.evaluate(() => {
      const root = [...document.querySelectorAll('dialog[open]')].at(-1) || document.querySelector('#model-pop');
      const elements = [document.documentElement, root, ...root.querySelectorAll('.sheet-body,.set-radio-item,.set-radio-acts,.set-radio-meta,.sheet-error,.perm-text,.glogin-body,.glogin-error,.model-opt,.us-identity,.us-panel')];
      return elements.filter((x) => x.clientWidth && (x.scrollWidth > x.clientWidth + 2 || x.getBoundingClientRect().right > innerWidth + 2 || x.getBoundingClientRect().left < -2)).map((x) => x.id || x.className);
    });
    assert.deepEqual(bad, [], view + ': ' + bad);
  };
  try {
    await page.goto(ctx.origin);
    await page.fill('#password', ctx.password);
    await hit('#login-submit');
    await page.waitForSelector('#app-view:not([hidden])');
    assert.equal(await page.evaluate(() => matchMedia('(pointer:coarse) and (hover:none)').matches), mobile);
    await open('AI 服务与记忆');
    const item = page.locator('.set-radio-item').filter({ has: page.locator('input[value="secondary"]') });
    await click(item.locator('label'));
    await page.locator('.set-provider', { hasText: 'second@example.test' }).waitFor();
    await page.locator('#toast').waitFor({ state: 'hidden' });
    await click(item.getByRole('button', { name: '检查 备用 连接' }));
    await item.getByText(/授权失效/).waitFor();
    await item.evaluate((node) => node.scrollIntoView({ block: 'center' }));
    await shot('accounts');
    const mixed = page.locator('.set-radio-item').filter({ has: page.locator('input[value="mixed"]') });
    await mixed.getByText(/两份登录凭据.*third@example\.test.*fourth@example\.test/).waitFor();
    assert.equal(await mixed.getByText('重新登录', { exact: true }).count(), 0);
    await mixed.evaluate((node) => node.scrollIntoView({ block: 'center' }));
    await shot('conflict');
    await hit('#settings-dialog [data-close]');
    await hit('#model-btn');
    const runtime = page.locator('#runtime-list [data-runtime="gemini:secondary"]');
    await runtime.evaluate((node) => node.scrollIntoView()); // the list may be drawn again meanwhile
    assert.match(await runtime.innerText(), /授权失效/);
    await shot('picker');
    await page.keyboard.press('Escape');
    await open('额度与用量');
    await hit('.usage-pill', '备用');
    await page.locator('.us-panel .sheet-error', { hasText: '额度没有读到' }).waitFor();
    await shot('quota');
    await hit('#settings-dialog [data-close]');
    await open('AI 服务与记忆');
    // A form nobody knows yet: said as such, not as a wrong code. Then the new unified one.
    // The CLI starts, and reads its environment, with the tap.
    process.env.FAKE_AGY_LOGIN_FORM = 'strange';
    await click(item.getByText('重新登录', { exact: true }));
    await page.waitForSelector('.glogin-code');
    await shot('renew');
    await page.fill('.glogin-code', 'good-code');
    await hit('.glogin-form button');
    await page.locator('.glogin-error', { hasText: '认不出 CLI 存下的凭据' }).waitFor();
    await shot('renew-unrecognised');
    process.env.FAKE_AGY_LOGIN_FORM = 'unified';
    await hit('.glogin-body button', '重新开始');
    await page.waitForSelector('.glogin-code');
    await unlink(marker);
    await page.fill('.glogin-code', 'good-code');
    await hit('.glogin-form button');
    await page.getByText(/原账号已重新授权/).waitFor();
    await hit('.glogin-body button', '好的');
    await item.getByText(/服务器连接检查通过/).waitFor();
    await item.evaluate((node) => node.scrollIntoView({ block: 'center' }));
    await shot('recovered');
    await hit('#settings-dialog [data-close]');
    await open('额度与用量');
    await hit('.usage-pill', '备用');
    await page.locator('.us-card').first().waitFor();
    assert.equal(await page.locator('.us-panel .sheet-error').count(), 0);
    await shot('fresh');
    assert.deepEqual(errors, []);
    console.log(name, 'pass', out);
  } finally {
    await page.close();
    await ctx.app.close();
    await dirs.cleanup();
  }
}
try {
  await exercise('desktop', { width: 1440, height: 900 });
  await exercise('touch-390', { width: 390, height: 844 });
  await exercise('touch-360', { width: 360, height: 780 });
} finally { await browser.close(); }
