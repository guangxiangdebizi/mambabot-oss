#!/usr/bin/env node
// Sharing a project, from both sides, on a phone and on a desktop: the owner invites, a friend
// comes in with the link, claims a task, uploads, edits and hands in; the owner returns and
// accepts; a removed friend is out.
//   node scripts/e2e-team.mjs [screenshot dir]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { login, makeDirs, startApp } from '../test/helpers.js';
import { PNG } from '../test/zipfix.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const out = process.argv[2] || '';
if (out) await mkdir(out, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : ['--disable-gpu'] });
let failed = 0;

async function run(label, { width, height, touch }) {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  const [name, value] = (await login(ctx.port, ctx.password)).split('=');
  const api = (method, url, body) => fetch(ctx.origin + url, { method, headers: { 'Content-Type': 'application/json', Origin: ctx.origin, Cookie: `${name}=${value}` }, body: body && JSON.stringify(body) }).then((r) => r.json());
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${what}${ok || got === '' ? '' : ` (got ${JSON.stringify(got)})`}`); };
  const errors = [];
  const pages = [];
  const open = async (cookies) => {
    const context = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch, acceptDownloads: true });
    context.setDefaultTimeout(6000);
    if (cookies) await context.addCookies(cookies);
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    // A refused request is part of the story (an expired link, a removed member), a script error is not.
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
    pages.push(page);
    return page;
  };
  const press = (page, sel, text) => { const l = text ? page.locator(sel, { hasText: text }).first() : page.locator(sel).first(); return touch ? l.tap() : l.click(); };
  const shot = async (page, n) => {
    await page.waitForTimeout(300);
    if (out) await page.screenshot({ path: join(out, `${label}-${n}.png`), mask: [page.locator('.jt-link input, .jt-code')] });
    const bad = await page.evaluate(() => {
      const box = [...document.querySelectorAll('dialog[open]')].at(-1) || document.querySelector('#space:not([hidden])') || document.querySelector('#gate');
      if (!box) return [];
      const r0 = box.getBoundingClientRect();
      const out = [];
      if (document.documentElement.scrollWidth > innerWidth + 1) out.push('page scrolls sideways');
      if (r0.left < -1 || r0.right > innerWidth + 1 || r0.bottom > innerHeight + 1) out.push('box off screen');
      for (const n of box.querySelectorAll('button, input, select, textarea, h1, h2, h3, p, summary')) {
        const r = n.getBoundingClientRect();
        if (!n.offsetParent || !r.width) continue;
        const what = `${n.tagName}.${n.className} ${(n.textContent || n.value || '').slice(0, 20)}`;
        if (r.left < r0.left - 1 || r.right > r0.right + 1) out.push(`sticks out: ${what}`);
        if (n.tagName === 'BUTTON' && (r.height < 24 || (n.scrollWidth > n.clientWidth + 2 && getComputedStyle(n).overflow === 'visible'))) out.push(`squashed: ${what}`);
        if (n.tagName === 'BUTTON' && /btn-sm|btn-primary/.test(n.className) && r.height > 56) out.push(`wrapped: ${what}`);
      }
      return out;
    });
    check(`${n}: nothing cut off or squashed`, !bad.length, bad);
  };
  const has = (page, sel, text) => page.waitForFunction(([s, t]) => [...document.querySelectorAll(s)].some((n) => n.textContent.includes(t)), [sel, text]);

  try {
    const { project } = await api('POST', '/api/projects', { name: '视频共创' });
    await api('POST', '/api/projects', { name: '自己的事' });
    await mkdir(join(project.dir, '素材'));
    await mkdir(join(project.dir, '参考'));
    await writeFile(join(project.dir, 'CLAUDE.md'), '# 规则\n先看说明');
    await writeFile(join(project.dir, '文案.md'), '# 开头\n\n吃饭那套两块钱的塑封餐具，钱到底被谁赚了？\n\n![封面](素材/封面.png)');
    await writeFile(join(project.dir, '素材', '封面.png'), PNG);

    // The owner
    const boss = await open([{ name, value, url: ctx.origin }]);
    await boss.goto(ctx.origin);
    if (touch) { await press(boss, '#menu'); await boss.waitForTimeout(350); }
    await press(boss, `.proj-more[data-project="${project.id}"]`);
    await press(boss, '#menu-pop .menu-item', '共享项目');
    await boss.waitForSelector('#team-dialog[open] .jt-invite');
    await shot(boss, '01-owner-empty');
    await boss.fill('#jt-name', '张凯');
    await boss.selectOption('.jt-invite select[aria-label="权限"]', 'editor');
    await press(boss, '.jt-invite [type=submit]');
    await boss.waitForSelector('.jt-link input');
    const link = await boss.inputValue('.jt-link input');
    check('the link is for this site', link.startsWith(`${ctx.origin}/team#`));
    await shot(boss, '02-owner-invited');
    await press(boss, '.jt-about .link-btn');
    await boss.fill('dialog.jt-form textarea', '一起做第一条视频。素材放「素材」文件夹，文案改在 文案.md。\n做完在任务里交付，我来验收。');
    await press(boss, 'dialog.jt-form [type=submit]');
    await has(boss, '.jt-about', '一起做第一条视频');
    await press(boss, '.jt-tabs button', '任务');
    for (const [t, n] of [['给第一条视频配音效', '素材在「素材」文件夹。要求：开头 2 秒有一声响，整体不盖过人声。'], ['找三个同类爆款，写清它们的开头怎么抓人', '']]) {
      await press(boss, '.jt-add');
      await boss.fill('dialog.jt-form input', t);
      await boss.fill('dialog.jt-form textarea', n);
      await press(boss, 'dialog.jt-form [type=submit]');
      await has(boss, '.jt-task-title', t);
    }
    await shot(boss, '03-owner-tasks');

    // The friend
    const pal = await open();
    await pal.goto(`${ctx.origin}/team`);
    await has(pal, '#gate', '邀请链接');
    await pal.goto('about:blank');
    await pal.goto(link);
    await has(pal, '#gate h1', '张凯');
    check('the key leaves the address bar', !pal.url().includes('#'), pal.url());
    await shot(pal, '04-friend-invited');
    await press(pal, '#gate .btn-primary');
    await has(pal, '.jt-task-title', '给第一条视频配音效');
    check('sees this project and nothing else', !/自己的事/.test(await pal.textContent('body')));
    await shot(pal, '05-friend-tasks');
    await press(pal, '.jt-task:has-text("给第一条视频配音效") .btn', '认领');
    await has(pal, '.jt-doing .jt-task-sub', '我');
    await press(pal, '.jt-doing .jt-task-main');
    await shot(pal, '06-friend-task-open');

    await press(pal, '#tabs button', '文件');
    await has(pal, '.jt-file', '文案.md');
    check('hidden files are not listed', !/trash|\.claude/.test(await pal.textContent('#view')));
    const big = Buffer.alloc(700 * 1024, 7);
    await pal.setInputFiles('#pick', [{ name: '音效.wav', mimeType: 'audio/wav', buffer: big }, { name: '说明 第一版.txt', mimeType: 'text/plain', buffer: Buffer.from('开头那声是盘子响') }]);
    await has(pal, '.jt-file', '音效.wav');
    await has(pal, '.jt-file', '说明 第一版.txt');
    check('a big file arrives whole', big.equals(await readFile(join(project.dir, '音效.wav'))));
    await shot(pal, '07-friend-files');
    await press(pal, '.jt-file:has-text("文案.md") .jt-file-main');
    await pal.waitForSelector('.jt-reader .fp-md');
    await pal.waitForFunction(() => document.querySelector('.jt-reader img')?.naturalWidth > 0);
    await shot(pal, '08-friend-reader');
    await press(pal, '.jt-view-bar [aria-label="编辑"]');
    await pal.fill('.jt-editor', '# 开头\n\n改过的开头');
    await pal.waitForTimeout(200);
    await shot(pal, '09-friend-editor');
    await press(pal, '.jt-view-bar .btn-primary');
    await has(pal, '.jt-reader', '改过的开头');
    await press(pal, '.jt-view-bar [aria-label="返回"]');
    await press(pal, '.jt-file:has-text("CLAUDE.md") .jt-file-main');
    await has(pal, '#view', '只有项目主人能改');
    check('a file that steers the owner\'s AI has no edit button', !await pal.isVisible('.jt-view-bar [aria-label="编辑"]'));
    await press(pal, '.jt-view-bar [aria-label="返回"]');
    await has(pal, '.jt-file', '文案.md');
    await press(pal, '.jt-file:has-text("说明 第一版.txt") [aria-haspopup=menu]');
    await shot(pal, '10-friend-file-menu');
    await press(pal, '#menu-pop .menu-item', '重命名');
    await pal.fill('dialog.jt-form input', '说明.txt');
    await press(pal, 'dialog.jt-form [type=submit]');
    await has(pal, '.jt-file', '说明.txt');

    await press(pal, '#tabs button', '任务');
    await press(pal, '.jt-doing .btn', '交付');
    check('what was just uploaded is offered', /音效\.wav/.test(await pal.inputValue('dialog.jt-form textarea >> nth=1')));
    await press(pal, 'dialog.jt-form [type=submit]');
    await pal.waitForTimeout(300);
    if (await pal.isVisible('dialog.jt-form')) { await pal.fill('dialog.jt-form textarea >> nth=0', '配好了，开头是盘子响'); await press(pal, 'dialog.jt-form [type=submit]'); }
    await has(pal, '.jt-section h3', '待验收');

    // Back to the owner, whose sheet follows by itself
    await has(boss, '.jt-section h3', '待验收 1');
    if (!await boss.isVisible('.jt-review .jt-task-more')) await press(boss, '.jt-review .jt-task-main');
    await shot(boss, '11-owner-review');
    await press(boss, '.jt-review .link-btn', '退回修改');
    await boss.fill('dialog.jt-form textarea', '盘子声再轻一点');
    await press(boss, 'dialog.jt-form [type=submit]');
    await has(boss, '.jt-doing .jt-task-sub', '被退回');
    await pal.reload();
    await has(pal, '.jt-doing .jt-task-sub', '被退回');
    await press(pal, '.jt-doing .btn', '交付');
    await press(pal, 'dialog.jt-form [type=submit]');
    await has(boss, '.jt-section h3', '待验收 1');
    await press(boss, '.jt-review .btn', '通过');
    await has(boss, '.jt-fold', '已完成 1');

    await press(pal, '#more');
    await press(pal, '#menu-pop .menu-item', '接入我的 AI');
    await press(pal, 'dialog.jt-form [type=submit]');
    await pal.waitForSelector('dialog .jt-code');
    const command = await pal.inputValue('dialog .jt-code >> nth=0');
    check('the command names this site and a key', new RegExp(`${ctx.origin}/api/team/mcp.*Bearer [\\w-]{43}`).test(command));
    await shot(pal, '12-friend-connect');
    await press(pal, 'dialog.jt-form .btn-ghost');
    await press(pal, '#tabs button', '动态');
    await has(pal, '.jt-activity', '交付了');
    await shot(pal, '13-friend-activity');

    await press(boss, '.jt-tabs button', '成员');
    await has(boss, '.jt-people', '已接入自己的 AI');
    check('a used link is not offered any more', !await boss.isVisible('.jt-link'));
    await shot(boss, '14-owner-members');
    await press(boss, '.jt-people [aria-label="移除张凯"]');
    await press(boss, '#confirm-ok');
    await boss.waitForSelector('.jt-people li', { state: 'detached' });
    await pal.reload();
    await has(pal, '#gate', '邀请链接');
    await shot(pal, '15-friend-removed');
  } catch (err) {
    check('ran to its end', false, `${err.message.split('\n').slice(0, 4).join(' ')} at ${[...err.stack.matchAll(/e2e-team\.mjs:(\d+)/g)].map((m) => m[1])}`);
    for (const [i, p] of pages.entries()) { if (out) await p.screenshot({ path: join(out, `${label}-failed-${i}.png`), mask: [p.locator('.jt-link input, .jt-code')] }).catch(() => {}); }
  } finally {
    check('no page errors', errors.length === 0, errors);
    await ctx.app.close();
    await dirs.cleanup().catch(() => {});
  }
}

await Promise.all([
  run('phone', { width: 390, height: 844, touch: true }),
  run('desktop', { width: 1440, height: 900, touch: false }),
]);
await browser.close();
process.exit(failed ? 1 : 0);
