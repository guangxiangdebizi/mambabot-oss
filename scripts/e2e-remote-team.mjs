#!/usr/bin/env node
// A project on one of the owner's computers, shared: a member finds, edits and files an Issue on the
// original file, makes a new one, and is told when the computer is off.
//   node scripts/e2e-remote-team.mjs [screenshot dir]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { remoteFixture } from '../test/fixtures/remote-work.mjs';

const out = process.argv[2];
if (out) await mkdir(out, { recursive: true });
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, args: ['--disable-gpu'] });
async function run(width, height, touch) {
  const ctx = await remoteFixture();
  const errors = [];
  const open = async () => {
    const p = await browser.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    p.on('pageerror', e => errors.push(e.message));
    p.on('response', r => { if (r.status() >= 400 && ![401, 424].includes(r.status())) errors.push([r.status(), new URL(r.url()).pathname]); });
    return p;
  };
  const owner = await open();
  const guest = await open();
  const shot = async (p, title) => {
    const faults = await p.evaluate(() => {
      const bad = [];
      if (document.documentElement.scrollWidth > innerWidth) bad.push('page');
      for (const e of document.querySelectorAll('#confirm-text,.jt-search,.jt-view-bar,.jt-talk-actions,.jt-tabs,.jt-task-more,.jt-task-row,.jt-prefs,.jt-link-issue')) {
        if (e.clientWidth && (e.scrollWidth > e.clientWidth + 2 || e.getBoundingClientRect().right > innerWidth + 1)) bad.push(e.className);
      }
      return bad;
    });
    assert.deepEqual(faults, []);
    if (out) await p.screenshot({ path: join(out, width + '-' + title + '.png'), mask: [p.locator('.jt-link input,input[type=password]')] });
    console.log(width, title);
  };
  const press = l => touch ? l.first().tap() : l.first().click();
  const click = (p, text) => press(p.getByText(text, { exact: true }));
  try {
    const file = join(ctx.cwd, 'story.txt');
    await writeFile(file, '第一版');
    await owner.goto(ctx.origin);
    await owner.waitForSelector('#password:visible', { timeout: 60000 });
    await owner.fill('#password', ctx.password);
    await press(owner.locator('#login-submit'));
    await owner.waitForSelector('#app-view:not([hidden])');
    if (touch) await press(owner.locator('#menu'));
    await press(owner.locator('[aria-label="邀请访客与管理访问"]'));
    await click(owner, '视频项目 · 远程');
    await owner.fill('#jt-name', '剪辑伙伴');
    await owner.selectOption('.jt-invite select[aria-label="权限"]', 'editor');
    await press(owner.locator('.jt-invite [type=submit]'));
    await owner.waitForSelector('#confirm-ok');
    await shot(owner, 'remote-confirm');
    await press(owner.locator('#confirm-ok'));
    const link = await owner.inputValue('.jt-link input');
    await guest.goto(link);
    await click(guest, '进入项目');
    await click(guest, '文件');
    await guest.waitForSelector('.jt-file-main');
    await guest.getByLabel('按文件名查找').fill('story');
    await click(guest, '查找');
    await press(guest.locator('.jt-chat-pick').filter({ hasText: 'story.txt' }));
    await guest.waitForSelector('.jt-view-bar [aria-label="编辑"]');
    await shot(guest, 'original');
    await click(guest, '提 Issue');
    await guest.fill('dialog.jt-form input', '补充说明');
    await press(guest.locator('dialog.jt-form [type=submit]'));
    await guest.locator('dialog.jt-form').waitFor({ state: 'detached' });
    await press(guest.locator('.jt-view-bar [aria-label="编辑"]'));
    await guest.fill('.jt-editor', '第二版');
    await guest.getByLabel('关联 Issue').selectOption({ label: '补充说明' });
    await click(guest, '任务');
    await click(guest, '文件');
    assert.equal(await guest.inputValue('.jt-editor'), '第二版');
    assert.ok(await guest.getByLabel('关联 Issue').inputValue());
    await shot(guest, 'edit');
    await click(guest, '保存');
    await guest.locator('.jt-reader').filter({ hasText: '第二版' }).waitFor();
    assert.equal(await readFile(file, 'utf8'), '第二版');
    await click(guest, '任务');
    await press(guest.locator('.jt-task-main'));
    await guest.locator('.jt-task-more').filter({ hasText: 'story.txt' }).waitFor();
    await guest.locator('.jt-task-more').filter({ hasText: '保存了文件改动' }).waitFor();
    await shot(guest, 'file-issue');
    await click(guest, '关闭 Issue');
    await guest.locator('.jt-fold').filter({ hasText: '1' }).waitFor();
    await press(owner.locator('#team-body [data-id=tab-tasks]'));
    await owner.locator('.jt-fold').filter({ hasText: '1' }).waitFor();
    await click(guest, '文件');
    await press(guest.locator('#jt-new'));
    await press(guest.locator('#menu-pop .menu-item').filter({ hasText: '新建文本文件' }));
    await guest.fill('dialog.jt-form input', '说明.md');
    await press(guest.locator('dialog.jt-form [type=submit]'));
    await guest.waitForSelector('.jt-editor');
    assert.equal(await readFile(join(ctx.cwd, '说明.md'), 'utf8'), '');
    await press(guest.locator('.jt-view-bar [aria-label="返回"]'));
    // The computer goes away in the middle of it.
    ctx.hosts.spawnImpl = () => spawn(process.execPath, ['-e', 'process.exit(255)'], { stdio: ['pipe', 'pipe', 'pipe'] });
    for (const relay of ctx.relays) relay.kill();
    await press(guest.locator('.jt-view-bar [aria-label="返回"]'));
    await guest.getByText('项目所在的电脑现在连不上').waitFor();
    await shot(guest, 'offline');
    assert.deepEqual(errors, []);
    console.log(width, 'remote team E2E passed');
  } catch (err) {
    await shot(guest, 'remote-failure').catch(() => {});
    console.error('remote team errors', errors);
    throw err;
  } finally {
    await guest.close();
    await owner.close();
    await ctx.close();
  }
}
try {
  await run(1440, 900, false);
  await run(360, 780, true);
} finally { await browser.close(); }
