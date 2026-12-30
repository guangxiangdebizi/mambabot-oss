#!/usr/bin/env node
// Work that is handed on, and work that is not finished yet, in a real browser on three screens:
// - a button that sends (a todo, a shortcut) takes nothing from the draft and nothing unseen from an editor
// - a schedule runs as often as it says, and one request makes one task, whatever happens to its answer
// - a rewrite of an old message, and a second form, outlive what happens around them
// - a notice stops asking once its matter is over; the strip above a chat can be closed
// - the settings dialog keeps its size and place from category to category
// Usage: node scripts/e2e-handoffs.mjs [folder for pictures]   (ONLY=phone-390|phone-360|desktop)
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { client, makeDirs, startApp, until } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const out = process.argv[2] || '';
if (out) await mkdir(out, { recursive: true });
const SIZES = { 'phone-390': [390, 844], 'phone-360': [360, 780], desktop: [1440, 900] };
const sizes = Object.entries(SIZES).filter(([name]) => !process.env.ONLY || process.env.ONLY === name);

let bad = 0;
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined });

async function run(size, [width, height]) {
  const touch = width < 600;
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, { monitorEnabled: false });
  const c = await client(ctx);
  const [cookie, value] = c.cookie.split('=');
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, serviceWorkers: 'block', locale: 'zh-CN' });
  await context.addCookies([{ name: cookie, value, url: ctx.origin }]);
  const p = await context.newPage();
  p.setDefaultTimeout(12000);
  const check = (ok, what) => { console.log(`${ok ? 'ok' : 'not ok'} - ${size}: ${what}`); if (!ok) bad += 1; };
  p.on('pageerror', (e) => check(false, `page error: ${e.message}`));
  let sent = [];
  p.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/api/conversations')) sent.push(r.postDataJSON()); });

  const wait = (ms) => p.waitForTimeout(ms);
  const tap = (s) => { const l = typeof s === 'string' ? p.locator(s).first() : s; return touch ? l.tap() : l.click(); };
  const text = (t) => p.getByText(t, { exact: true }).filter({ visible: true }).first();
  const shot = async (name) => { if (out) { await wait(250); await p.screenshot({ path: join(out, `${size}-${name}.png`) }); } };
  const home = async () => { await p.goto(ctx.origin); await p.waitForSelector('#input'); await wait(250); };
  const center = async (t) => {
    if (touch) await tap('#menu');
    await tap('#open-center');
    await tap(p.locator(touch ? '#uc-dir .dd-row-title' : '#uc-nav .uc-nav-label').filter({ hasText: t }).first());
  };
  const newChat = async () => { if (touch) await tap('#menu'); await tap('#new-chat'); await wait(200); };
  const tasks = async () => (await c.api('GET', '/api/tasks')).tasks;
  const flat = async () => await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  const submit = '.task-form [type=submit]';
  const newTask = async (name, prompt) => { await tap('.tasks-bar button'); await p.fill('#task-name', name); await p.fill('#task-prompt', prompt); };

  try {
    /* A button's text and the draft of a new chat */
    await home();
    const DRAFT = '草稿：周五会议准备';
    await p.fill('#input', DRAFT);
    await p.setInputFiles('#file-input', { name: '会议材料.txt', mimeType: 'text/plain', buffer: Buffer.from('meeting') });
    await p.waitForFunction(() => JSON.parse(localStorage.getItem('aw.drafts/new:'))?.attachments?.length === 1);
    await center('待办清单');
    await p.fill('.td-add input', '核对库存');
    await tap('.td-add button');
    await tap('.td-row-btn');
    await tap(text('交给 AI 执行'));
    await p.waitForSelector('#messages .msg');
    await until(async () => (await c.api('GET', '/api/conversations')).conversations?.length === 1, 'the chat of the todo');
    check(sent.length === 1 && /核对库存/.test(sent[0].message.text) && !sent[0].message.attachments.length, 'a todo is sent alone, without the files of the draft');
    check(await p.inputValue('#input') === '' && !await p.locator('#attach-list .att-name').count(), 'its chat opens with an empty composer');
    await shot('todo-sent');
    await newChat();
    const kept = async () => await p.inputValue('#input') === DRAFT && (await p.locator('#attach-list .att-name').allTextContents()).join() === '会议材料.txt';
    check(await kept(), 'the draft waits in the new chat, with its file');
    await p.reload();
    await p.waitForSelector('#input');
    await until(kept, 'the draft after a reload').catch(() => {});
    check(await kept(), 'and after a reload too');
    sent = [];
    await p.route('**/api/conversations', (r) => (r.request().method() === 'POST' ? r.fulfill({ status: 400, json: { error: '临时不可用' } }) : r.continue()), { times: 1 });
    await center('待办清单');
    await tap('.td-row-btn');
    await tap(text('交给 AI 执行'));
    await p.locator('#composer-error', { hasText: '临时不可用' }).waitFor();
    check(await kept(), 'a refused send puts the draft back on the screen');
    await shot('todo-refused');

    /* What is on the screen is what is handed on */
    await center('待办清单');
    await tap('.td-row-btn');
    await p.fill('.td-detail-form input[type=text]', '核对东仓库存');
    await p.fill('.td-detail-note', '只核对东仓，暂不修改库存。');
    sent = [];
    await tap(text('交给 AI 执行'));
    await wait(500);
    check(!sent.length && await p.isVisible('.td-detail-note') && /先保存/.test(await p.innerText('#uc-flash')), 'an unsaved todo is not run, and the page says why');
    await shot('todo-unsaved');
    await tap('.td-detail-form [type=submit]');
    await tap('.td-row-btn');
    await tap(text('转为定时任务'));
    await p.waitForSelector('#task-name');
    check(await p.inputValue('#task-name') === '核对东仓库存' && /只核对东仓/.test(await p.inputValue('#task-prompt')), 'saved, it becomes a task with its new words');

    /* As often as it says */
    await tap('[data-mode=interval]');
    await p.selectOption('.sched-detail select', 'h');
    await p.fill('.sched-detail input', '24');
    await tap(submit);
    await wait(400);
    check(!(await tasks()).length && /1–23/.test(await p.innerText('.sched-preview')), 'every 24 hours is no interval of the clock: nothing is created');
    await shot('interval-24');
    await p.fill('.sched-detail input', '12');
    await tap(submit);
    await p.waitForSelector('.tasks-bar');
    check((await tasks())[0]?.cron === '0 */12 * * *', 'a corrected one is');
    await newTask('每周复盘', '汇总进度');
    await tap('[data-mode=weekly]');
    await tap('.day[aria-pressed=true]');
    await tap(submit);
    await wait(400);
    check((await tasks()).length === 1 && /星期几/.test(await p.innerText('.sched-preview')), 'weekly without a day creates nothing');
    await tap('.task-form .dialog-actions .btn-ghost');
    await p.waitForSelector('.tasks-bar');
    const nightly = (await c.api('POST', '/api/tasks', { name: '每晚检查', prompt: '清点', cron: '0 */24 * * *' })).task;
    await tap(p.locator('.dd-row-main').filter({ hasText: '每晚检查' }));
    await tap(text('编辑'));
    await p.fill('#task-name', '每晚检查库存');
    await tap(submit);
    await p.waitForSelector('.dd-detail-title');
    const renamed = (await tasks()).find((t) => t.id === nightly.id);
    check(renamed.name === '每晚检查库存' && renamed.cron === '0 */24 * * *' && renamed.nextRunAt === nightly.nextRunAt, 'a new name leaves the schedule alone');
    await tap('#tasks-back');

    /* One request, one task */
    let tries = 0;
    const lost = async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch();
      tries += 1;
      return tries === 1 ? route.abort('connectionreset') : route.fulfill({ response });
    };
    await p.route('**/api/tasks', lost);
    await newTask('每日检查库存', '检查东仓');
    await tap(submit);
    await p.waitForSelector('.task-form .sheet-error:visible');
    await tap(submit);
    await p.waitForSelector('.tasks-bar');
    check(tries === 2 && (await tasks()).filter((t) => t.name === '每日检查库存').length === 1, 'asked again after a lost answer, there is still one task');
    await p.unroute('**/api/tasks', lost);

    /* A late answer and the form after it */
    let release;
    let reached;
    const gate = new Promise((ok) => { release = ok; });
    const arrived = new Promise((ok) => { reached = ok; });
    const slow = async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch();
      reached();
      await gate;
      return route.fulfill({ response });
    };
    await p.route('**/api/tasks', slow);
    await newTask('晨报', '生成汇总');
    await tap(submit);
    await arrived;
    await tap('#tasks-back');
    await newTask('晚报', '保留人工复核步骤');
    release();
    await wait(600);
    check(await p.isVisible('#task-name') && await p.inputValue('#task-name') === '晚报' && await p.inputValue('#task-prompt') === '保留人工复核步骤', 'the answer to the first form leaves the second one alone');
    await shot('late-answer');
    await p.unroute('**/api/tasks', slow);
    await tap(submit);
    await p.waitForSelector('.tasks-bar');
    check((await tasks()).map((t) => t.name).filter((n) => ['晨报', '晚报'].includes(n)).length === 2, 'both are there once');

    /* A project just made, and one that is archived */
    await home();
    if (touch) await tap('#menu');
    await shot('sidebar');
    await tap(p.locator('[data-action=new-project]:visible').first());
    await p.fill('#project-name', '东仓库存');
    await tap('#project-form [type=submit]');
    await p.waitForSelector('#project-dialog', { state: 'hidden' });
    await p.waitForSelector('.empty-proj-chip');
    check(await p.locator('.empty-proj-chip').count() === 1 && !await p.locator('.starter-pill').count(), 'a new project shows its folder at once');
    await shot('new-project');
    const project = (await c.api('GET', '/api/projects')).projects.find((x) => x.name === '东仓库存');
    await c.api('POST', '/api/todos', { text: '盘点东仓', projectId: project.id, note: '只读' });
    await c.api('PATCH', `/api/projects/${project.id}`, { archived: true });
    await home();
    await center('待办清单');
    await tap(p.locator('.td-row-btn').filter({ hasText: '盘点东仓' }).first());
    sent = [];
    await tap(text('交给 AI 执行'));
    await wait(500);
    check(!sent.length && await p.isVisible('.td-detail-note') && /已归档/.test(await p.innerText('#uc-flash')), 'a todo of an archived project does not start elsewhere');
    const refused = await fetch(`${ctx.origin}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ctx.origin, Cookie: c.cookie }, body: JSON.stringify({ projectId: project.id, message: { text: 'echo 1' } }) });
    check(refused.status === 409, 'nor does a page that has not heard of it get a chat there');

    /* A rewrite of an old message */
    const { conversation: a } = await c.api('POST', '/api/conversations', { message: { text: 'echo 请整理这周的会议记录' } });
    const { conversation: b } = await c.api('POST', '/api/conversations', { message: { text: 'echo 查资料' } });
    const done = async (id) => !(await c.api('GET', `/api/conversations/${id}?view=window`)).conversation.running;
    await until(async () => await done(a.id) && await done(b.id), 'both replies');
    const box = '.edit-box textarea';
    const show = async (id) => { await p.evaluate((hash) => { location.hash = hash; }, id); await wait(700); };
    const edit = async () => { await tap('[data-action=edit]'); await p.waitForSelector(box); };
    const REWRITE = '请按项目整理这周的会议记录，标出负责人和交付日期。';
    await p.goto(`${ctx.origin}/#${a.id}`);
    await p.reload(); // a hash alone does not close the dialog
    await p.waitForSelector('[data-action=edit]');
    await edit();
    await p.fill(box, REWRITE);
    await show(b.id);
    await show(a.id);
    await edit();
    check(await p.inputValue(box) === REWRITE, 'a rewrite outlives a look at another chat');
    await p.reload();
    await p.waitForSelector('[data-action=edit]');
    await edit();
    check(await p.inputValue(box) === REWRITE, 'and a reload');
    const messages = `**/api/conversations/${a.id}/messages`;
    let let2;
    const held = new Promise((ok) => { let2 = ok; });
    await p.route(messages, async (r) => { await held; await r.continue(); });
    await tap('.edit-box .btn-primary');
    await wait(300);
    check(!await p.isEditable(box) && await p.isDisabled('.edit-box .btn-ghost') && await p.innerText('.edit-box .btn-primary') === '发送中…', 'it is locked while it is being sent');
    await shot('rewrite-sending');
    let2();
    await p.waitForSelector(box, { state: 'hidden' });
    check(await p.evaluate(() => !Object.keys(sessionStorage).some((k) => k.startsWith('aw.branchDraft.'))), 'and forgotten once it is sent');
    await p.unroute(messages);

    /* Notices */
    await until(async () => await done(a.id), 'the rewritten reply');
    await c.api('POST', '/api/notifications/read', { id: 'all' }).catch(() => {});
    await home();
    await newChat();
    await p.evaluate(() => localStorage.removeItem('aw.drafts/new:'));
    const long = '供应商发来的报价单里有三处和合同不一致，需要你确认按哪一份付款。'.repeat(5);
    ctx.app.notifications.dispatch({ kind: 'approval_required', severity: 'urgent', subject: 'approval:run:1', title: '需要你处理：月底对账', body: long });
    await p.waitForSelector('#banner:visible');
    await shot('banner');
    const fits = await p.evaluate(() => {
      const [strip, x] = ['#banner', '.banner-close'].map((s) => document.querySelector(s).getBoundingClientRect());
      return x.right <= strip.right + 0.5 && x.top >= strip.top - 0.5 && x.width >= 40 && x.height >= 40;
    });
    check(fits && await flat(), 'a long notice wraps and keeps its × in reach');
    await tap('.banner-close');
    check(await p.isHidden('#banner'), 'the × closes it');
    const unread = async () => (await c.api('GET', '/api/notifications')).unread;
    const before = await unread();
    check(before >= 1, 'the notification centre still has it, unread');
    ctx.app.notifications.dispatch({ kind: 'info', severity: 'high', title: '另一条', body: '新的提醒' });
    await p.waitForSelector('#banner:visible');
    check(true, 'the next notice shows again');
    await tap('.banner-close');
    const badge = () => p.evaluate(() => document.title && Number(/(\d+) 条未读/.exec(document.querySelector('[data-widget-id="notify"]')?.getAttribute('aria-label') || document.querySelector('[data-widget-id="notify"]')?.dataset.tip || '')?.[1] || 0));
    await ctx.app.notifications.resolve('approval:run:1');
    await ctx.app.notifications.dispatch({ kind: 'quota_warning', severity: 'high', title: '额度已用 96%', body: '', until: new Date(Date.now() + 1200).toISOString() });
    await wait(1700);
    const list = await c.api('GET', '/api/notifications');
    check(list.items.filter((i) => i.resolved).length === 2 && list.unread === before, 'answered or past its end, a notice no longer counts');
    console.log(`# ${size}: badge says ${await badge()}`);
    const bell = p.locator('[data-widget-id="notify"]:visible').first();
    if (await bell.count()) await tap(bell);
    else { await tap('#workspace-btn'); await wait(300); await tap(p.locator('.menu-item:visible', { hasText: '通知' }).first()); }
    await p.waitForSelector('#notify-pop .ni-head');
    await wait(300);
    check(await p.locator('#notify-pop .ni-item', { hasText: '已结束' }).count() === 2, 'it stays in the list, marked as over');
    await shot('inbox');
    await tap(p.locator('#notify-pop .ni-acts button', { hasText: '清除已读' }));
    await until(async () => (await c.api('GET', '/api/notifications')).items.length === list.unread, 'the read ones to go');
    check(await unread() === list.unread, 'clearing takes the read ones only');
    await p.keyboard.press('Escape');

    /* One settings dialog */
    if (!touch) {
      await home();
      await tap('#account-btn, #open-settings, [data-action=settings]').catch(() => {});
      if (!await p.isVisible('.set-sheet')) await p.evaluate(() => document.querySelector('[data-widget-id="settings"]')?.click());
      await p.waitForSelector('.set-sheet .set-nav-item');
      const places = [];
      for (const item of await p.locator('.set-sheet .set-nav-item').all()) {
        await item.click();
        await wait(250);
        places.push(await p.evaluate(() => {
          const r = document.querySelector('.set-sheet').getBoundingClientRect();
          return [r.x, r.y, r.width, r.height].map(Math.round).join();
        }));
      }
      check(places.length > 3 && new Set(places).size === 1, `settings keep one size over ${places.length} categories (${[...new Set(places)].join(' / ')})`);
      await shot('settings');
    }
    check(await flat(), 'nothing is wider than the screen');
  } catch (err) {
    check(false, err.message.split('\n').slice(0, 6).join(' | '));
    await shot('failed');
  } finally {
    await context.close();
    await ctx.app.close();
    await dirs.cleanup().catch(() => {});
  }
}

try { await Promise.all(sizes.map(([name, wh]) => run(name, wh))); } finally { await browser.close(); }
console.log(bad ? `${bad} failed` : 'all passed');
process.exit(bad ? 1 : 0);
