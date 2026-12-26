#!/usr/bin/env node
// 定时任务 the way its owner uses it: finding one among many, typing while the list refreshes, and
// what a run leaves to know (「需要你处理」, a second run after the limit has reset). On two phones
// and a desktop, each with its own server.
//   node scripts/e2e-tasks.mjs [folder for screenshots] [screens]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { client, makeDirs, startApp, until } from '../test/helpers.js';

process.env.TZ = 'Asia/Shanghai';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const SHOTS = process.argv[2] || '';
const SCREENS = {
  'phone-360': { viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  'phone-390': { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, colorScheme: 'dark' },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
};
const only = (process.argv[3] || '').split(',').filter(Boolean);

// 44 tasks, 13 on and 31 off, as the person who asked for the search has them.
const JOBS = ['竞品上新监测', '社群问题汇总', '短视频选题池', '评论区舆情', '周末排班提醒', '素材库去重', '投放日报核对', '直播数据回传', '客服话术更新', '供应商对账'];
const LONG = '打开内容后台，先看昨天发布的每一篇有没有违规提示，再核对标题、封面和正文里的链接是不是都能打开，发现打不开的记下来。最后把结果整理成日报发到群里，只写有变化的部分。';

/** The tasks of the reporter: some have the word only in their instruction. */
async function seed(c) {
  const project = async (name) => (await c.api('POST', '/api/projects', { name })).project.id;
  const ids = [await project('内容运营'), await project('家里的服务器'), null];
  let on = 13;
  let n = 0;
  const add = (name, prompt, enabled, projectId) => c.api('POST', '/api/tasks', { name, prompt, enabled, projectId, cron: `${n % 60} ${6 + (n % 14)} * * *` }).then(() => { n += 1; });
  await add('平台巡检', LONG, true, ids[0]);
  await add('每日内容日报', '汇总昨天的发布情况', true, ids[0]);
  await add('旧版日报（停用）', '以前的写法，先留着', false, ids[0]);
  await add('磁盘巡检', '看一下各个盘还剩多少空间，写进日报的附录', true, ids[1]);
  on -= 3;
  for (let i = 0; n < 44; i += 1) {
    await add(`${JOBS[i % JOBS.length]} ${Math.floor(i / JOBS.length) + 1}`, `每天到点做一遍：${JOBS[i % JOBS.length]}。`, on > 0, ids[i % 3]);
    on -= 1;
  }
  return ids;
}

let failed = 0;
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });

async function onScreen(name, screen) {
  const dirs = await makeDirs();
  const usage = path.join(dirs.root, 'claude-usage.json');
  const inHalfAnHour = new Date(Date.now() + 30 * 60000).toISOString();
  await writeFile(usage, JSON.stringify([{ kind: 'session', group: 'session', percent: 100, resets_at: inHalfAnHour }]));
  process.env.FAKE_CLAUDE_USAGE = usage;
  const ctx = await startApp(dirs, { durableRuns: false, limitLookAgainMs: 1 });
  const { scheduler } = ctx.app;
  scheduler.cfg.port = ctx.port; // what the CLI is given as the address of the tools
  const c = await client(ctx);
  const context = await browser.newContext({ ...screen, timezoneId: process.env.TZ });
  context.setDefaultTimeout(6000);
  const [cookie, value] = c.cookie.split('=');
  await context.addCookies([{ name: cookie, value, url: ctx.origin }]);
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok && got === '' ? '' : ` (${JSON.stringify(got)})`}`); };
  const same = (what, got, want) => check(what, JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got) === JSON.stringify(want) ? '' : { got, want });
  const phone = Boolean(screen.hasTouch);
  const page = await context.newPage();
  page.on('pageerror', (e) => check('no page error', false, e.message));
  page.on('console', (m) => { if (m.type() === 'error') check('no console error', false, m.text()); });
  const tap = (selector) => (phone ? page.tap(selector) : page.click(selector));
  const shot = async (what) => { if (SHOTS) { await page.waitForTimeout(250); await page.screenshot({ path: path.join(SHOTS, `${name}-${what}.png`) }); } };
  const openTasks = async (options = {}) => {
    await page.evaluate((o) => import('/tasks.js').then((m) => m.openTasks(o)), { projectId: null, ...options });
    await page.waitForSelector('#task-scope');
    if (options.projectId === undefined) await page.selectOption('#task-scope', '*');
  };
  const names = () => page.$$eval('#tasks-body .dd-row-title', (els) => els.map((e) => e.textContent));
  const title = () => page.textContent('#tasks-body .dd-group-title');
  const wait = (what, fn, arg) => page.waitForFunction(fn, arg).then(() => check(what, true), () => check(what, false));

  /** Nothing sideways, nothing cut off, and what is touched is large enough. */
  const layout = async (what) => {
    const bad = await page.evaluate((touch) => {
      const out = [];
      const body = document.querySelector('#tasks-body');
      const edge = body.getBoundingClientRect();
      if (body.scrollWidth > body.clientWidth || document.documentElement.scrollWidth > innerWidth) out.push('overflow');
      for (const e of body.querySelectorAll('button, input, select, .dd-row-title, .dd-row-sub, .dd-badge, .task-said, .task-excerpt, .task-wait')) {
        const r = e.getBoundingClientRect();
        if (!r.width) continue;
        const id = `${e.className || e.id || e.tagName} 「${(e.textContent || '').slice(0, 12)}」`;
        if (r.left < edge.left - 0.5 || r.right > edge.right + 0.5) out.push(`${id} sticks out`);
        if (e.matches('button, .dd-badge') && e.scrollWidth > e.clientWidth + 1 && !e.matches('.switch')) out.push(`${id} cut off`);
        if (!touch || !e.matches('button, input:not([type=radio]):not([type=checkbox]), select')) continue;
        // The finger's 44 px: what answers 21 px above and below the middle.
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        if (y - 22 < edge.top || y + 22 > edge.bottom) continue;
        for (const dy of [-21, 21]) if (!e.contains(document.elementFromPoint(x, y + dy))) out.push(`${id} is ${Math.round(r.height)} px high`);
      }
      return [...new Set(out)];
    }, phone);
    check(`layout, ${what}`, !bad.length, bad.length ? bad : '');
  };

  try {
    await page.goto(ctx.origin);
    await page.waitForSelector('#app-view:not([hidden])');

    // A handful: as before, no search and no state filter.
    for (const n of ['早报', '备份照片', '汇率提醒']) await c.api('POST', '/api/tasks', { name: n, prompt: '你好', cron: '0 9 * * *' });
    await openTasks();
    same('with three tasks there is only the workspace filter', await page.$$eval('#tasks-body input, #tasks-body select, #tasks-body .seg', (els) => els.map((e) => e.id || e.className)), ['task-scope']);
    await layout('few');
    await shot('few');
    for (const t of scheduler.list()) await scheduler.remove(t.id);
    await wait('none at all says so', () => document.querySelector('.tasks-empty')?.textContent.includes('还没有定时任务'));
    await page.evaluate(() => document.querySelector('#tasks-dialog').close());

    // Many: everything in one place, with counts.
    const [content] = await seed(c);
    await openTasks();
    const counts = () => page.$$eval('.task-filters .seg button', (els) => els.map((e) => e.textContent));
    same('counts by state', await counts(), ['全部44', '已启用13', '已停用31']);
    same('the whole list', [(await names()).length, await title()], [44, '共 44 个任务']);
    await layout('all');
    await shot('all');

    const searchAt = () => page.evaluate(() => Math.round(document.querySelector('.task-search').getBoundingClientRect().top));
    const at = await searchAt();
    // 只记得指令里写过「日报」：选项目，选已启用，搜日报。
    await page.selectOption('#task-scope', content);
    await tap('.task-filters .seg button:nth-child(2)');
    await page.fill('.task-search input', '日报');
    same('found by a word only the instruction has', (await names()).slice(0, 2), ['平台巡检', '每日内容日报']);
    check('the row says why', /…?.*日报.*发到群里/.test(await page.textContent('.task-excerpt')), await page.textContent('.task-excerpt'));
    same('the word is marked where it is', await page.$$eval('.dd-row:has([data-part=open]) mark', (els) => els.slice(0, 2).map((e) => [e.textContent, Boolean(e.closest('.task-excerpt'))])), [['日报', true], ['日报', false]]);
    same('counts follow the search and the workspace', (await counts()).slice(1), ['已启用' + (await names()).length, '已停用' + (await page.$$eval('.task-filters .seg button', (els) => els[2].textContent.replace(/\D/g, '')))]);
    await layout('found');
    await shot('found');
    await page.fill('.task-search input', '日报 群里');
    same('all words have to be there', await names(), ['平台巡检']);
    same('the search stays where it is typed in', await searchAt(), at);

    // Nothing: said, with the way back.
    await page.fill('.task-search input', '季度预算');
    check('nothing matches: said', (await page.textContent('.tasks-empty')).includes('没有符合条件的任务'));
    await layout('nothing');
    await shot('nothing');
    await tap('.tasks-empty .btn');
    same('one button clears all of it', [(await names()).length, await page.inputValue('#task-scope'), await page.inputValue('.task-search input'), await page.getAttribute('.task-filters .seg button', 'aria-checked')], [44, '*', '', 'true']);

    // The list refreshes while the owner types: caret in the middle, then a word still being composed.
    const other = (await c.api('GET', '/api/tasks')).tasks.at(-1);
    let on = other.enabled;
    /** Another window switches a task; the list hears of it like of any run. */
    const elsewhere = async (id = other.id) => {
      on = !on;
      await c.api('PATCH', `/api/tasks/${id}`, { enabled: on });
      await page.waitForFunction(([task, state]) => document.querySelector(`[data-task="${task}"][data-part=switch]`)?.getAttribute('aria-checked') === state, [id, String(on)]);
    };
    await page.focus('.task-search input');
    await page.keyboard.type('对账供应');
    await page.evaluate(() => document.querySelector('.task-search input').setSelectionRange(2, 2));
    await page.keyboard.type(' ');
    await page.waitForTimeout(100);
    const typing = () => page.evaluate(() => { const i = document.querySelector('.task-search input'); return [document.activeElement === i, i.value, i.selectionStart]; });
    const before = await typing();
    await elsewhere((await c.api('GET', '/api/tasks')).tasks.findLast((t) => t.name.startsWith('供应商对账')).id);
    same('a refresh leaves the caret where it was', await typing(), before);
    same('and typing goes on there', before, [true, '对账 供应', 3]);
    on = other.enabled;
    await page.fill('.task-search input', '');
    await page.focus('.task-search input');
    const cdp = await context.newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'ri bao', selectionStart: 6, selectionEnd: 6 });
    same('a word being composed does not filter yet', (await names()).length, 44);
    await elsewhere();
    same('nor is it lost to a refresh', await typing(), [true, 'ri bao', 6]);
    await cdp.send('Input.insertText', { text: '日报' });
    await wait('composed, it filters', () => document.querySelector('.task-search input').value === '日报' && document.querySelectorAll('#tasks-body .dd-row').length < 12);
    const found = await names();

    // Into a task and back: the same search, the same place.
    await page.fill('.task-search input', '');
    await tap('.task-filters .seg button:nth-child(3)');
    await page.evaluate(() => { document.querySelector('#tasks-body').scrollTop = 900; });
    const place = () => page.evaluate(() => { const b = document.querySelector('#tasks-body'); const top = b.getBoundingClientRect().top; return [...b.querySelectorAll('.dd-row')].map((r) => [r.querySelector('.dd-row-title').textContent, Math.round(r.getBoundingClientRect().top - top)]).find(([, y]) => y >= 0); });
    const was = await place();
    const row = page.locator('#tasks-body .dd-row-main', { hasText: was[0] }).first();
    await (phone ? row.tap() : row.click());
    await page.waitForSelector('.dd-detail-title');
    await layout('detail');
    await tap('#tasks-back');
    await page.waitForSelector('.task-search input');
    await page.waitForTimeout(100);
    same('back from a task: same filter, same place', [await page.getAttribute('.task-filters .seg button:nth-child(3)', 'aria-checked'), await place()], ['true', was]);
    // Focus and place outlive a refresh as well.
    const focus = await page.evaluate(([name]) => { const r = [...document.querySelectorAll('#tasks-body .dd-row')].find((x) => x.textContent.includes(name)); r.querySelector('.switch').focus({ preventScroll: true }); return document.activeElement.dataset.task; }, was);
    on = false;
    await c.api('PATCH', `/api/tasks/${focus}`, { name: `${was[0]}·改` });
    await wait('the row says its new name', (id) => document.querySelector(`[data-task="${id}"][data-part=open]`)?.textContent.includes('·改'), focus);
    same('focus and place outlive a refresh', [await page.evaluate(() => [document.activeElement.dataset.task, document.activeElement.dataset.part]), await place()], [[focus, 'switch'], [`${was[0]}·改`, was[1]]]);
    await tap('.task-clear');
    same('found by the composed word', found.includes('平台巡检') && found.includes('磁盘巡检'), true);

    // What runs leave: one that needs the owner, one that waits for the limit to reset.
    const make = async (n, prompt) => (await c.api('POST', '/api/tasks', { name: n, prompt, cron: '0 9 1 1 *', notifyMode: 'always', projectId: content })).task.id;
    const login = await make('账号值守', 'mcp:report_task_outcome:needs_owner 视频号的登录过期了，请在手机上重新扫码');
    const report = await make('晚间日报', 'claude-limit after-work 晚间日报');
    for (const id of [login, report]) await c.api('POST', `/api/tasks/${id}/run`, {});
    await until(() => scheduler.list().find((t) => t.id === report).rerun && scheduler.list().find((t) => t.id === login).lastOutcome, 'both runs have ended');
    await page.fill('.task-search input', '账号值守');
    await wait('the row says that the owner is needed, and for what', () => /需要你处理/.test(document.querySelector('#tasks-body .dd-row')?.textContent) && /重新扫码/.test(document.querySelector('.task-said')?.textContent));
    await page.fill('.task-search input', '');
    await page.selectOption('#task-scope', content);
    await page.evaluate(() => { document.querySelector('#tasks-body').scrollTop = 1e6; });
    await layout('what runs left');
    await shot('left');
    const openRow = async (n) => { const r = page.locator('#tasks-body .dd-row-main', { hasText: n }).first(); await (phone ? r.tap() : r.click()); await page.waitForSelector('.dd-detail-title'); await page.waitForSelector('.dd-detail .dd-row'); };
    await openRow('账号值守');
    check('the detail says it and leads to the chat', (await page.textContent('.task-note')).includes('请在手机上重新扫码'));
    same('the history shows it', await page.$$eval('.dd-detail .dd-row', (els) => els.map((e) => [e.querySelector('.dd-badge').textContent, e.querySelector('.task-said')?.textContent])), [['需要你处理', '视频号的登录过期了，请在手机上重新扫码']]);
    await layout('detail, needs the owner');
    await shot('needs-owner');
    await tap('#tasks-back');
    await openRow('晚间日报');
    check('the detail says when it runs again', /额度 .*重置，\d\d:\d\d 会再跑一次/.test(await page.textContent('.task-wait')), await page.textContent('.task-wait'));
    await layout('detail, waits for the limit');
    await shot('rerun');
    await page.evaluate(() => { document.querySelector('#tasks-body').scrollTop = 1e6; });
    await shot('rerun-history');
    // The second run, seen from the open detail: the history grows in place.
    scheduler.now = () => new Date(Date.now() + 33 * 60000);
    await writeFile(usage, JSON.stringify([{ kind: 'session', group: 'session', percent: 3, resets_at: inHalfAnHour }]));
    await scheduler.tick();
    await wait('the second run shows up by itself', () => document.querySelectorAll('.dd-detail .dd-row').length === 2 && /补跑/.test(document.querySelector('.dd-detail .dd-row').textContent));
    await until(() => scheduler.runsFor(report)[0].status === 'done', 'the second run ended');
    await wait('and the task has ended well', () => document.querySelector('.dd-detail .dd-row .dd-badge').textContent === '成功' && !document.querySelector('.task-wait'));
    await shot('rerun-done');
    same('the first run says what came of it', (await page.$$eval('.dd-detail .task-said', (els) => els.map((e) => e.textContent.replace(/(\d+月\d+日 )?\d\d:\d\d/g, '*')))), ['额度 * 重置，* 已再跑一次']);
    await tap('#tasks-back');

    if (!phone) {
      // Escape empties a search first and closes the dialog second.
      await page.fill('.task-search input', '日报');
      await page.focus('.task-search input');
      await page.keyboard.press('Escape');
      same('Escape empties the search', [await page.inputValue('.task-search input'), await page.evaluate(() => document.querySelector('#tasks-dialog').open)], ['', true]);
      await page.keyboard.press('Escape');
      await wait('and then closes', () => !document.querySelector('#tasks-dialog').open);
      await page.evaluate(() => import('/notify-ui.js').then((m) => m.openNotifyInbox(document.querySelector('[data-widget-id=notify]'))));
      await wait('both are in the notifications', () => ['需要你处理：账号值守', '定时任务等额度重置：晚间日报'].every((s) => document.body.innerText.includes(s)));
      await shot('notices');
    }
  } catch (err) {
    check('the script ran to its end', false, err.message.split('\n')[0]);
    await shot('error');
  } finally {
    await context.close();
    await ctx.app.close();
    await dirs.cleanup();
  }
}

try {
  for (const [name, screen] of Object.entries(SCREENS)) if (!only.length || only.includes(name)) await onScreen(name, screen);
} finally {
  await browser.close();
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
