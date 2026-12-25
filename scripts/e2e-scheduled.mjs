#!/usr/bin/env node
// 定时任务 in the sidebar, the way the owner uses it: on two phones and a desktop, each with its own
// server and the same chats. What a task ran is one row; opening, reading, renaming, deleting and
// the live updates between two tabs go through the page.
//   node scripts/e2e-scheduled.mjs [folder for screenshots]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import path from 'node:path';
import { createRequire } from 'node:module';
import { client, makeDirs, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const SHOTS = process.argv[2] || '';
const SCREENS = {
  'phone-360': { viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  'phone-390': { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
};
const MINE = ['给妈妈挑生日礼物', '整理搬家清单', '把周报改得短一点', 'compass 的上线说明', '西安三日游怎么排', '读书笔记：置身事内', '修一下打印机', '简历第二版', '比较两款显示器', '菜谱：番茄牛腩', '学吉他的计划', '合同里的违约条款'];
const minutesAgo = (n) => new Date(Date.now() - n * 60000).toISOString();

/** Five projects, and the owner's chats with four runs of scheduled tasks to every three of them. */
async function seed(app, c) {
  const { project } = await c.api('POST', '/api/projects', { name: '家里的服务器' });
  for (const name of ['博客', '装修', '读书会', '旅行']) await c.api('POST', '/api/projects', { name });
  const task = async (name, extra = {}) => (await c.api('POST', '/api/tasks', { name, prompt: 'echo 你好', cron: '0 9 1 1 *', ...extra })).tasks.find((t) => t.name === name);
  const tasks = [await task('早报'), await task('磁盘巡检', { projectId: project.id }), await task('汇率提醒'), await task('备份照片')];
  let age = 1;
  const add = async (title, scheduled, { status = 'done', unread = false, text = '好了。' } = {}) => {
    const conv = await app.store.create({ provider: 'claude' });
    const at = minutesAgo(age);
    age += 2; // close together: one day on the first screen
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    conv.messages.push(
      { id: ids[0], parentId: null, role: 'user', status: 'done', createdAt: at, attachments: [], parts: [{ type: 'text', text: scheduled ? 'echo 你好' : title }], ...(scheduled ? { scheduledTask: { id: scheduled.id, name: scheduled.name } } : {}) },
      { id: ids[1], parentId: ids[0], role: 'assistant', status, provider: 'claude', createdAt: at, finishedAt: at, parts: [{ type: 'text', text }], ...(status === 'error' ? { error: '磁盘满了' } : {}) },
    );
    Object.assign(conv, { title, leafId: ids[1], updatedAt: at, lastReplyAt: at, ...(unread ? {} : { lastReadAt: at }), ...(scheduled?.projectId ? { projectId: scheduled.projectId, cwd: project.dir } : {}) });
    await app.store.saveNow(conv);
    return conv;
  };
  const mine = [...MINE];
  // `早报` ran 24 times: more than one page of its history.
  for (let i = 0; mine.length || i < 24; i += 1) {
    await add(`定时：${tasks[0].name}`, tasks[0], { unread: i === 2 });
    if (i < 6) await add(`定时：${tasks[1].name}`, tasks[1], i === 0 ? { status: 'error', unread: true } : {});
    if (mine.length) await add(mine.shift());
    await add(`定时：${tasks[2].name}`, tasks[2]);
    if (i < 3) await add(`定时：${tasks[3].name}`, tasks[3]);
    if (mine.length) await add(mine.shift());
    if (i < 8) await add(`定时：${tasks[3].name}`, tasks[3]);
    if (mine.length) await add(mine.shift());
  }
  return tasks;
}

let failed = 0;
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });

async function onScreen(name, screen) {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  const c = await client(ctx);
  const tasks = await seed(ctx.app, c);
  const context = await browser.newContext(screen);
  context.setDefaultTimeout(6000);
  const [cookie, value] = c.cookie.split('=');
  await context.addCookies([{ name: cookie, value, url: ctx.origin }]);
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok && got === '' ? '' : ` (${JSON.stringify(got)})`}`); };
  const phone = Boolean(screen.hasTouch);
  const open = async () => {
    const page = await context.newPage();
    page.on('pageerror', (e) => check('no page error', false, e.message));
    page.on('console', (m) => { if (m.type() === 'error') check('no console error', false, m.text()); });
    await page.goto(ctx.origin);
    await page.waitForSelector('#conv-groups .conv-item[data-id]', { state: 'attached' });
    await drawer(page);
    return page;
  };
  async function drawer(page) {
    if (phone && !await page.evaluate(() => document.body.classList.contains('drawer-open'))) await page.tap('#menu');
    await page.waitForTimeout(350);
  }
  const tap = (page, selector) => (phone ? page.tap(selector) : page.click(selector));
  const shot = (page, what) => SHOTS && page.screenshot({ path: path.join(SHOTS, `${name}-${what}.png`) });
  /** Rows wholly on screen: { mine, runs }. */
  const firstScreen = (page) => page.evaluate(() => {
    const nav = document.querySelector('.conv-nav').getBoundingClientRect();
    const rows = [...document.querySelectorAll('#conv-groups .conv-item[data-id]')].filter((r) => { const b = r.getBoundingClientRect(); return b.top >= nav.top && b.bottom <= nav.bottom; });
    const runs = rows.filter((r) => r.textContent.includes('定时：') || r.closest('.sched-section')).length;
    return { mine: rows.length - runs, runs };
  });
  /** Nothing sideways, no control over another, and what is touched is large enough. */
  const layout = async (page, what) => {
    const bad = await page.evaluate((touch) => {
      const out = [];
      const nav = document.querySelector('.conv-nav');
      if (nav.scrollWidth > nav.clientWidth || document.documentElement.scrollWidth > innerWidth) out.push('overflow');
      for (const row of document.querySelectorAll('.sched-section .conv-li')) {
        const kids = [...row.querySelectorAll('button')].map((b) => ({ b, r: b.getBoundingClientRect() }));
        for (const { b, r } of kids) if (touch && (r.height < 40 || r.width < 40)) out.push(`small ${b.className} ${r.width}x${r.height}`);
        const more = row.querySelector('.conv-more')?.getBoundingClientRect();
        for (const part of row.querySelectorAll('.conv-title, .sched-time, [class^=conv-dot], .conv-running')) {
          const p = part.getBoundingClientRect();
          if (more && p.right > more.left + 0.5) out.push(`${part.className} under the menu button`);
          if (!p.width) out.push(`${part.className} squeezed away`);
        }
      }
      return [...new Set(out)];
    }, phone);
    check(`layout, ${what}`, !bad.length, bad.length ? bad : '');
  };
  const row = (i) => `.sched-li:has(.sched-open[data-task="${tasks[i].id}"])`;
  const has = (page, selector) => page.locator(selector).count().then(Boolean);
  const wait = (page, what, fn, arg) => page.waitForFunction(fn, arg).then(() => check(what, true), () => check(what, false));

  try {
    const page = await open();
    const folded = await firstScreen(page);
    // A 360×780 screen is one row and a half shorter than the 390×844 one the target of six is set for.
    check('the first screen is the owner\'s chats', folded.mine >= (name === 'phone-360' ? 5 : 6) && !folded.runs, folded);
    check('one group, folded', await has(page, '.sched-head[aria-expanded="false"]') && !await has(page, '.sched-list'));
    check('the group shows unread and failed', await has(page, '.sched-head .conv-dot-unread') && await has(page, '.sched-head .conv-dot-error'));
    await layout(page, 'folded');
    await shot(page, 'folded');

    await tap(page, '.sched-head');
    check('one row per task', await page.locator('.sched-li').count() === 4, await page.locator('.sched-li').count());
    check('unread run: its row is marked', await has(page, `${row(0)} .conv-dot-unread`) && !await has(page, `${row(2)} .conv-dot-unread`));
    check('failed run: its row is marked', await has(page, `${row(1)} .conv-dot-error`) && !await has(page, `${row(0)} .conv-dot-error`));
    await layout(page, 'unfolded');
    await shot(page, 'unfolded');

    await tap(page, `${row(0)} .sched-toggle`);
    await page.waitForSelector(`${row(0)} .sched-older`);
    await tap(page, `${row(0)} .sched-older`);
    await wait(page, 'the whole history, page by page', (s) => document.querySelectorAll(`${s} .sched-runs .conv-item[data-id]`).length === 24, row(0));
    const ids = await page.$$eval(`${row(0)} .sched-runs .conv-item[data-id]`, (els) => els.map((e) => e.dataset.id));
    check('without repeats', new Set(ids).size === 24);
    await page.evaluate(() => document.querySelector('.sched-head').scrollIntoView());
    await layout(page, 'a history');
    await shot(page, 'history');

    // A second tab reads the unread run; the first one hears of it.
    const other = await open();
    await tap(other, '.sched-head').catch(() => {});
    if (!await has(other, '.sched-list')) await tap(other, '.sched-head');
    await tap(other, `${row(0)} .sched-toggle`);
    await tap(other, `${row(0)} .sched-runs li:has(.conv-dot-unread) .conv-item`);
    await wait(page, 'read in one tab, read in the other', (s) => !document.querySelector(`${s} > .sched-row .conv-dot-unread`) && !document.querySelector(`${s} .sched-runs .conv-dot-unread`), row(0));
    await other.close();
    await tap(page, `${row(0)} .sched-toggle`);

    await tap(page, `${row(1)} .sched-open`);
    await page.waitForFunction(() => document.querySelector('#messages')?.textContent.includes('磁盘满了'));
    check('a row opens the latest run', true);
    await drawer(page);
    await wait(page, 'opened: read, and the group no longer marks the failure', () => !document.querySelector('.sched-head .conv-dot-error, .sched-head .conv-dot-unread'));
    check('the task itself still says it failed', await has(page, `${row(1)} .conv-dot-error`));
    check('its project does not unfold for it', !await has(page, '.proj-chats'));

    // A run starts and ends while the owner looks on.
    const before = await page.getAttribute(`${row(2)} .sched-open`, 'data-id');
    await c.api('POST', `/api/tasks/${tasks[2].id}/run`);
    await wait(page, 'a new run becomes the latest', ([s, old]) => { const r = document.querySelector(`${s} .sched-open`); return r && r.dataset.id !== old && document.querySelector(`${s} .conv-dot-unread`); }, [row(2), before]);
    check('and its task moves to the top', await page.locator('.sched-open').first().getAttribute('data-task') === tasks[2].id);

    await c.api('PATCH', `/api/tasks/${tasks[3].id}`, { name: '备份照片和视频' });
    await wait(page, 'renamed', (s) => document.querySelector(`${s} .conv-title`)?.textContent === '备份照片和视频', row(3));
    await c.api('DELETE', `/api/tasks/${tasks[3].id}`);
    await page.waitForTimeout(700);
    await tap(page, `${row(3)} .sched-more`);
    const items = await page.locator('#menu-pop button').allTextContents();
    check('deleted: its runs stay, without settings', items.length === 1 && items[0].includes('归档'), items);
    await tap(page, '#menu-pop button');
    await wait(page, 'and can be put away', (s) => !document.querySelector(s), row(3));

    // Followed up on: a chat of the owner's again.
    await tap(page, `${row(2)} .sched-open`);
    await page.waitForFunction(() => document.querySelectorAll('#messages .msg').length === 2);
    await page.fill('#input', 'echo 再详细些');
    await tap(page, '#send');
    await page.waitForFunction(() => document.querySelector('#messages').textContent.includes('echo:echo 再详细些'));
    await drawer(page);
    await wait(page, 'followed up on: back in the list', () => [...document.querySelectorAll('.conv-li.current .conv-item[data-id]')].some((r) => !r.closest('.sched-section') && r.textContent.includes('汇率提醒')));

    await tap(page, '.sb-filters .sb-pill:nth-child(4)');
    await page.waitForTimeout(400);
    check('filters list chats, not tasks', !await has(page, '.sched-section'));
    await tap(page, '.sb-filters .sb-pill:nth-child(1)');
    await page.fill('#search', '早报');
    await wait(page, 'search finds every run', () => document.querySelectorAll('#conv-groups .conv-item[data-id]').length === 24);
    await page.fill('#search', '');
    await page.waitForSelector('.sched-section');

    await c.api('PUT', '/api/ui-config', { sidebar: { groupScheduled: false } });
    await wait(page, 'switched off: every run is in the list again', () => !document.querySelector('.sched-section') && [...document.querySelectorAll('#conv-groups .conv-item[data-id]')].filter((r) => r.textContent.includes('定时：')).length > 5);
    const flat = await firstScreen(page);
    check('which is what it was before', flat.mine < folded.mine, flat);
    await shot(page, 'flat');
    await c.api('PUT', '/api/ui-config', { sidebar: { groupScheduled: true } });
    await page.waitForSelector('.sched-section');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForTimeout(3000); // the toast about the setting
    await shot(page, 'dark');
  } catch (err) { check('ran to its end', false, err.message.split('\n').slice(0, 3).join(' ')); await context.pages()[0]?.screenshot({ path: path.join(SHOTS || '/tmp', `${name}-failed.png`) }).catch(() => {}); }
  await context.close();
  await ctx.app.close();
  await dirs.cleanup().catch(() => {});
}

try {
  await Promise.all(Object.entries(SCREENS).map(([name, screen]) => onScreen(name, screen)));
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
