#!/usr/bin/env node
// Archiving a project, as the owner does it on a phone and on a desktop: it leaves the sidebar with
// its pinned chats and every list a project is chosen from, and comes back whole.
//   node scripts/e2e-project-archive.mjs [screenshot dir]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { login, makeDirs, startApp } from '../test/helpers.js';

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
  let page;
  try {
    const ids = {};
    for (const n of ['播客 · 自主创作', '桌游工作室', '小工具', '调研 · 数据交付']) ids[n] = (await api('POST', '/api/projects', { name: n })).project.id;
    const chat = async (title, projectId) => {
      const { conversation } = await api('POST', '/api/conversations', { projectId });
      const c = ctx.app.store.get(conversation.id);
      const createdAt = new Date().toISOString();
      c.title = title;
      c.messages.push({ id: 'u', parentId: null, role: 'user', createdAt, parts: [{ type: 'text', text: title }] }, { id: 'a', parentId: 'u', role: 'assistant', status: 'done', provider: 'claude', createdAt, finishedAt: createdAt, parts: [{ type: 'text', text: '好的' }] });
      c.leafId = 'a';
      await ctx.app.store.saveNow(c);
      return c.id;
    };
    const game = ids['桌游工作室'];
    await chat('棋盘存档排查', game);
    await api('PATCH', `/api/conversations/${await chat('桌游上架清单', game)}`, { pinned: true });
    await api('PATCH', `/api/conversations/${await chat('节目选题', ids['播客 · 自主创作'])}`, { pinned: true });
    const loose = await chat('周末安排', null);
    await api('POST', '/api/tasks', { name: '每周快照', prompt: 'p', cron: '0 9 * * *', projectId: ids['小工具'] });

    const context = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
    context.setDefaultTimeout(6000);
    await context.addCookies([{ name, value, url: ctx.origin }]);
    page = await context.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await page.goto(`${ctx.origin}/#${loose}`);
    await page.waitForSelector('#messages .msg');
    const press = (sel) => (touch ? page.tap(sel) : page.click(sel));
    const pressText = (sel, text) => { const l = page.locator(sel, { hasText: text }).first(); return touch ? l.tap() : l.click(); };
    const shot = async (n) => {
      await page.waitForTimeout(350);
      if (out) await page.screenshot({ path: join(out, `${label}-${n}.png`) });
      const bad = await page.evaluate(() => {
        const side = document.querySelector('.conv-nav');
        const wide = side.scrollWidth > side.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth + 1;
        const off = [...document.querySelectorAll('#menu-pop:not([hidden]), #toast:not([hidden]), #confirm-dialog[open]')].filter((n) => { const r = n.getBoundingClientRect(); return r.left < -1 || r.right > innerWidth + 1 || r.top < -1 || r.bottom > innerHeight + 1; }).map((n) => n.id);
        const flat = [...document.querySelectorAll('.conv-nav button')].filter((n) => n.offsetParent && n.getBoundingClientRect().height < 24).map((n) => n.textContent);
        return { wide, off, flat };
      });
      check(`${n}: nothing cut off or squashed`, !bad.wide && !bad.off.length && !bad.flat.length, bad);
    };
    const sidebar = () => page.textContent('#conv-groups');
    const drawer = async () => { if (touch && !await page.evaluate(() => { const r = document.getElementById('sidebar').getBoundingClientRect(); return r.right > 50; })) { await press('#menu'); await page.waitForTimeout(350); } };
    const archive = async (id) => { await press(`.proj-more[data-project="${id}"]`); await page.waitForTimeout(150); };

    await drawer();
    await shot('1-before');
    check('starts with the project and its pinned chat', /桌游工作室/.test(await sidebar()) && /桌游上架清单/.test(await sidebar()));

    await archive(game);
    await shot('2-menu');
    await pressText('#menu-pop .menu-item', '归档项目');
    await page.waitForFunction(() => !document.querySelector('#conv-groups').textContent.includes('桌游'));
    await shot('3-archived');
    check('the project and its pinned chat are gone, the others stay', /播客/.test(await sidebar()) && /节目选题/.test(await sidebar()) && /周末安排/.test(await sidebar()));

    await press('#toast .toast-action');
    await page.waitForFunction(() => document.querySelector('#conv-groups').textContent.includes('桌游上架清单'));
    check('撤销 brings both back', /桌游工作室/.test(await sidebar()));

    await archive(game);
    await pressText('#menu-pop .menu-item', '归档项目');
    await page.waitForFunction(() => !document.querySelector('#conv-groups').textContent.includes('桌游'));

    const fx = ids['小工具'];
    await archive(fx);
    await pressText('#menu-pop .menu-item', '归档项目');
    await page.waitForSelector('#confirm-dialog[open]');
    check('a project with running tasks says so first', /1 个定时任务/.test(await page.textContent('#confirm-dialog')));
    await shot('4-tasks-question');
    await press('#confirm-dialog [value=cancel]');
    await page.waitForTimeout(250);
    check('取消 leaves it alone', /小工具/.test(await sidebar()));

    await page.reload();
    await page.waitForSelector('#conv-groups .proj-item', { state: 'attached' });
    await drawer();
    check('still away after a reload', !/桌游/.test(await sidebar()));
    const picks = await page.evaluate(async (id) => {
      const { scopeSelect } = await import('/task-scope.js');
      const { projects } = await fetch('/api/tasks').then((r) => r.json());
      return [scopeSelect(projects, '').textContent, scopeSelect(projects, id).textContent];
    }, game);
    check('not offered for a new task, still named where it is set', !/桌游/.test(picks[0]) && /桌游工作室（已归档）/.test(picks[1]), picks);

    await page.fill('#search', '棋盘');
    await page.waitForFunction(() => document.querySelector('#conv-groups').textContent.includes('棋盘存档'));
    check('search still finds its chats', true);
    await page.fill('#search', '');
    await page.waitForFunction(() => document.querySelector('#conv-groups').textContent.includes('播客'));

    await press('.sb-pill-more');
    await pressText('#menu-pop .menu-item', '已归档');
    await page.waitForFunction(() => document.querySelector('#conv-groups').textContent.includes('已归档的项目'));
    await press(`.proj-item[data-project="${game}"]`);
    await page.waitForFunction(() => document.querySelector('#conv-groups').textContent.includes('棋盘存档'));
    await shot('5-archive-view');
    check('the archive lists it with all its chats, the pinned one too, and no new chat', /桌游上架清单/.test(await sidebar()) && !/新对话|播客|没有已归档/.test(await sidebar()), await sidebar());

    await pressText('.proj-chats .conv-item', '棋盘存档');
    await page.waitForFunction(() => document.querySelector('#messages').textContent.includes('棋盘存档'));
    await press('#top-new').catch(() => {});
    await page.waitForTimeout(300);
    check('a new chat from there does not start in the archive', await page.evaluate(() => fetch('/api/projects').then(() => !document.querySelector('.top-title, #conv-title')?.textContent.includes('桌游'))));

    await drawer();
    await press(`.proj-more[data-project="${game}"]`);
    await shot('6-archive-menu');
    await pressText('#menu-pop .menu-item', '取消归档');
    await page.waitForFunction(() => !document.querySelector('#conv-groups').textContent.includes('桌游'));
    await pressText('.sb-pill', '全部');
    await page.waitForFunction(() => document.querySelector('#conv-groups').textContent.includes('桌游上架清单'));
    await shot('7-restored');
    check('back in its place', (await page.locator('.proj-item .conv-title').allTextContents())[1] === '桌游工作室', await page.locator('.proj-item .conv-title').allTextContents());
  } catch (err) {
    check('ran to its end', false, `${err.message.split('\n')[0]} at ${err.stack.match(/e2e-project-archive\.mjs:(\d+)/)?.[1]}`);
    if (out && page) { await page.screenshot({ path: join(out, `${label}-failed.png`) }); console.log((await page.textContent('#conv-groups')).slice(0, 400), '| toast:', await page.textContent('#toast')); }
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
