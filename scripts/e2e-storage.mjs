#!/usr/bin/env node
// 对话文件快照 and 上传的文件, the way the owner uses them: on two phones and a desktop, each with its
// own server. The fake CLI really changes files; undoing, reading and cleaning up go through the page.
//   node scripts/e2e-storage.mjs [folder for screenshots] [turns|files]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { crc32, deflateSync } from 'node:zlib';
import { client, makeDirs, startApp, until } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const SHOTS = process.argv[2] || '';
const ONLY = process.argv[3] || '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const SCREENS = {
  'phone-360': { viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  'phone-390': { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
};

let failed = 0;
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });

/** One screen with a server of its own: { page, c, ctx, work, check, tap, shot, layout, wait, … }. */
async function onScreen(name, screen, fn) {
  const dirs = await makeDirs();
  const work = path.join(dirs.root, 'work');
  mkdirSync(work);
  const ctx = await startApp({ ...dirs, claudeCwd: work }, { snapshotDays: 7 });
  const c = await client(ctx);
  const context = await browser.newContext(screen);
  context.setDefaultTimeout(8000);
  const [cookie, value] = c.cookie.split('=');
  await context.addCookies([{ name: cookie, value, url: ctx.origin }]);
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok && got === '' ? '' : ` (${JSON.stringify(got)})`}`); };
  const phone = Boolean(screen.hasTouch);
  const open = async (hash = '') => {
    const page = await context.newPage();
    page.on('pageerror', (e) => check('no page error', false, e.message));
    page.on('console', (m) => { if (m.type() === 'error') check('no console error', false, m.text()); });
    await page.goto(`${ctx.origin}/${hash}`);
    await page.waitForSelector('#app-view:not([hidden])');
    return page;
  };
  const tap = async (page, selector, hasText) => { const el = page.locator(selector, hasText ? { hasText } : {}).first(); await (phone ? el.tap() : el.click()); };
  const shot = async (page, what) => { await page.waitForTimeout(350); if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}-${what}.png`) }); };
  const wait = (page, what, f, arg) => page.waitForFunction(f, arg).then(() => check(what, true), () => check(what, false));
  const text = (page, selector) => page.locator(selector).first().innerText();
  /** Nothing sideways or cut off, nothing over another, and what is touched is large enough. */
  const layout = async (page, what, scope, { controls = true } = {}) => {
    const bad = await page.evaluate(([touch, within]) => {
      const out = [];
      if (document.documentElement.scrollWidth > innerWidth) out.push('page overflow');
      const root = document.querySelector(within);
      for (const node of root.querySelectorAll('*')) {
        const r = node.getBoundingClientRect();
        if (!r.width || !r.height || getComputedStyle(node).visibility === 'hidden') continue;
        if (r.right > innerWidth + 1 || r.left < -1) out.push(`off screen: ${node.className || node.tagName}`);
        const s = getComputedStyle(node);
        if (!node.closest('.git-diff-pre') && node.scrollWidth > node.clientWidth + 1 && s.overflowX === 'visible' && node.children.length === 0 && node.clientWidth) out.push(`text spills: ${node.className || node.tagName} ${node.textContent.slice(0, 20)}`);
      }
      for (const b of root.querySelectorAll('button')) {
        const r = b.getBoundingClientRect();
        if (r.width && touch && (r.height < 43.5 || r.width < 43.5) && !b.closest('.sheet-head, .seg')) out.push(`small button ${b.textContent.slice(0, 12)} ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
      return [...new Set(out)];
    }, [phone && controls, scope]);
    check(`layout, ${what}`, !bad.length, bad.length ? bad.slice(0, 6) : '');
  };
  try {
    await fn({ name, phone, dirs, work, ctx, c, context, check, open, tap, shot, wait, text, layout });
  } catch (err) {
    check('ran to its end', false, err.message.split('\n').slice(0, 3).join(' '));
    await context.pages()[0]?.screenshot({ path: path.join(SHOTS || '/tmp', `${name}-failed.png`) }).catch(() => {});
  }
  await context.close();
  await ctx.app.close();
  await dirs.cleanup().catch(() => {});
}

/* ---------- 对话文件快照 ---------- */

const LIST = '# 搬家清单\n\n- 大件：床、书桌、冰箱\n- 小件：衣服 6 箱、书 4 箱\n- 易碎：碗碟、台灯\n\n搬家公司周六上午九点到，记得提前一天把冰箱断电。\n';
const STEPS = {
  '把搬家清单整理成分类表格，顺便算一下预算': [
    { edit: '清单.md', from: '- 大件：床、书桌、冰箱\n- 小件：衣服 6 箱、书 4 箱\n- 易碎：碗碟、台灯\n', to: '| 类别 | 东西 | 箱数 |\n| --- | --- | --- |\n| 大件 | 床、书桌、冰箱 | — |\n| 小件 | 衣服、书 | 10 |\n| 易碎 | 碗碟、台灯 | 1 |\n' },
    { write: '预算/2026年12月搬家预算（含押金与保险，第二版）.csv', text: '项目,金额\n搬家公司,1200\n纸箱,85\n保险,60\n' },
    { run: 'rm 草稿.txt', does: [{ remove: '草稿.txt' }] },
  ],
  '把手机里的照片按月份分好文件夹': [
    { run: './sort-photos.sh', does: [...['05', '06', '07'].flatMap((m) => [1, 2, 3, 4].map((n) => ({ write: `照片/2026-${m}/IMG_${m}${n}.jpg`, text: `${m}${n}` }))), { edit: '照片索引.json', from: '[]', to: '["2026-05","2026-06","2026-07"]' }] },
    { edit: '.env', from: 'TOKEN=old', to: 'TOKEN=new' },
  ],
  '清单里再加一行押金': [{ edit: '清单.md', from: '| 易碎 | 碗碟、台灯 | 1 |\n', to: '| 易碎 | 碗碟、台灯 | 1 |\n| 押金 | 旧房东退 3000 | — |\n' }],
  '把封面图压缩一下': [{ write: '封面.png', text: '\0\x01\x02smaller' }],
};

async function turns({ name, dirs, work, ctx, c, check, open, tap, shot, wait, text, layout }) {
  const at = (f) => path.join(work, f);
  for (const [f, content] of Object.entries({ '清单.md': LIST, '草稿.txt': '还没想好\n', '照片索引.json': '[]\n', '.env': 'TOKEN=old\n', '封面.png': '\0\x01\x02a larger picture' })) writeFileSync(at(f), content);
  const book = path.join(dirs.root, 'steps.json');
  writeFileSync(book, JSON.stringify(STEPS));
  process.env.FAKE_FILE_STEPS = book;
  await new Promise((r) => { setTimeout(r, 30); });
  const { conversation: { id } } = await c.api('POST', '/api/conversations', {});
  const ask = async (prompt) => {
    await c.api('POST', `/api/conversations/${id}/messages`, { text: prompt, parentId: (await c.conv(id)).leafId || null });
    await until(async () => { const m = await c.reply(id); return m?.status === 'done' && !ctx.app.runs.isRunning(id); }, prompt);
    await c.api('GET', `/api/conversations/${id}/checkpoints`);
  };
  const prompts = Object.keys(STEPS);
  for (const p of prompts.slice(0, 3)) await ask(p);

  const page = await open(`#${id}`);
  await page.waitForFunction(() => document.querySelectorAll('#messages .msg').length === 6);
  await tap(page, '#conv-menu-btn');
  await tap(page, '#menu-pop button', '文件快照');
  await page.waitForSelector('#git-body .cp-info');
  const rows = await page.locator('#git-body .cp-info').allInnerTexts();
  check('a row per turn, newest first, by what was asked', rows.length === 3 && rows[0].includes('押金') && rows[2].includes('搬家清单'), rows);
  check('what each did', rows[2].includes('新建 1 · 修改 1 · 删除 1') && rows[1].includes('14 个改动无法撤销'), [rows[2], rows[1]]);
  await layout(page, 'list', '#git-dialog');
  await shot(page, 'turns-1-list');

  // While the owner looks on, another turn ends.
  await ask(prompts[3]);
  await wait(page, 'a turn that ends shows up by itself', () => document.querySelectorAll('#git-body .cp-info').length === 4);

  await tap(page, '#git-body .cp-info button', '搬家清单');
  await page.waitForSelector('#git-body .cp-path');
  const files = await page.locator('#git-body .cp-path').allInnerTexts();
  check('its files, each with what happened to it', files.length === 3 && files.some((f) => /清单\.md[\s\S]*之后又改过[\s\S]*修改/.test(f)) && files.some((f) => /搬家预算[\s\S]*新建/.test(f)) && files.some((f) => /草稿\.txt[\s\S]*删除/.test(f)), files);
  await layout(page, 'a turn', '#git-dialog');
  await shot(page, 'turns-2-turn');

  await tap(page, '#git-body .cp-path button', '清单.md');
  await page.waitForSelector('.cp-diff .diff-add');
  const diff = await text(page, '.cp-diff .diff-box');
  check('the difference can be read', diff.includes('第 1 行起') && diff.includes('-- 大件：床、书桌、冰箱') && diff.includes('+| 大件 | 床、书桌、冰箱 | — |') && !diff.includes('押金'), diff.slice(0, 200));
  await layout(page, 'a difference', '#git-dialog');
  await shot(page, 'turns-3-diff');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot(page, 'turns-3-diff-dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await tap(page, '#git-back');

  await tap(page, '#git-body .btn-danger', '撤销这一轮的改动');
  await page.waitForSelector('#confirm-dialog[open]');
  const asked = await text(page, '#confirm-text');
  check('it says what will happen, and which files changed since', asked.includes('2 个文件回到这一轮之前') && asked.includes('1 个新建的文件移到回收站') && asked.includes('清单.md 之后又改过'), asked);
  await layout(page, 'the question', '#confirm-text');
  await shot(page, 'turns-4-confirm');
  await tap(page, '#confirm-dialog .btn-danger');
  await wait(page, 'and that it is done', () => document.querySelector('#git-body')?.textContent.includes('现在就是这一轮之前的样子'));
  check('undone on the disk', readFileSync(at('清单.md'), 'utf8') === LIST && existsSync(at('草稿.txt')) && !existsSync(at('预算')));
  check('nothing is left to undo', await page.locator('#git-body .btn-danger').count() === 0);
  await shot(page, 'turns-5-undone');
  await tap(page, '#git-back');
  await page.waitForFunction(() => document.querySelector('#git-body .cp-info')?.textContent.includes('撤销了：'));
  await tap(page, '#git-body .cp-info button', '撤销了');
  await page.waitForSelector('#git-body .cp-path');
  await shot(page, 'turns-6-undo-entry');
  await tap(page, '#git-body button', '重做这些改动');
  await tap(page, '#confirm-dialog button', '重做');
  await until(() => !existsSync(at('草稿.txt')), 'the changes again');
  check('and done again', readFileSync(at('清单.md'), 'utf8').includes('押金') && existsSync(at('预算')));
  await tap(page, '#git-back');
  await page.waitForFunction(() => document.querySelector('#git-body .cp-info')?.textContent.includes('重做了：'));

  await tap(page, '#git-body .cp-info button', '照片');
  await page.waitForSelector('#git-body .cp-path');
  const left = await text(page, '#git-body');
  check('what cannot be undone is named, with the reason', left.includes('由命令改动，无法撤销') && left.includes('新文件夹，里面 12 个文件') && left.includes('照片索引.json') && left.includes('没有副本，无法撤销') && left.includes('可能含有登录信息'), left);
  check('and there is no button that promises it', await page.locator('#git-body .dd-detail-acts button').count() === 0);
  await layout(page, 'what cannot be undone', '#git-dialog');
  await shot(page, 'turns-7-left');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot(page, 'turns-7-left-dark');
  await tap(page, '#git-back');

  await tap(page, '#git-body .cp-info button', '封面图');
  await tap(page, '#git-body .cp-path button', '封面.png');
  await wait(page, 'a picture has no lines to compare', () => document.querySelector('.cp-diff')?.textContent.includes('不是文本文件'));
  await shot(page, 'turns-8-binary');
  // Meanwhile that turn is undone in another tab, and done again while its page is on show.
  const { checkpoints } = await c.api('GET', `/api/conversations/${id}/checkpoints`);
  const { undoId } = await c.api('POST', `/api/conversations/${id}/checkpoints/${checkpoints.find((x) => x.label.includes('封面图')).msgId}/revert`, {});
  await tap(page, '#git-back');
  await wait(page, 'what another tab has undone shows as undone', () => document.querySelector('#git-body')?.textContent.includes('现在就是这一轮之前的样子'));
  await page.locator('#git-body .cp-path button').focus();
  await c.api('POST', `/api/conversations/${id}/checkpoints/${undoId}/revert`, {});
  await wait(page, 'and by itself when it is done again', () => document.querySelector('#git-body .btn-danger')?.textContent === '撤销这一轮的改动');
  check('the focus stays where it was', await page.evaluate(() => document.activeElement?.textContent.includes('封面.png')));
  await tap(page, '#git-back');

  await tap(page, '#git-body button', '立即拍快照');
  await wait(page, 'a snapshot by hand is listed as well', () => document.querySelector('#git-body .cp-info')?.textContent.includes('手动快照'));
  writeFileSync(at('草稿二.txt'), 'x');
  writeFileSync(at('清单.md'), '全没了');
  await tap(page, '#git-body .cp-info button', '手动快照');
  await tap(page, '#git-body button', '查看此后改动');
  await page.waitForSelector('.cp-since');
  check('what changed since then', /清单\.md[\s\S]*修改/.test(await text(page, '.cp-since')), await text(page, '.cp-since'));
  await layout(page, 'a snapshot', '#git-dialog');
  await shot(page, 'turns-9-manual-dark');
  await tap(page, '#git-body button', '一键回滚');
  await tap(page, '#confirm-dialog .btn-danger');
  await until(() => readFileSync(at('清单.md'), 'utf8').includes('押金'), 'the snapshot restored');
  await tap(page, '#git-back');
  if (name !== 'desktop') {
    await page.goBack();
    await wait(page, 'Back closes the panel', () => !document.querySelector('#git-dialog').open);
  }
  await page.close();

  // A project under Git keeps its snapshot of the whole folder, taken when the turn starts.
  const { project } = await c.api('POST', '/api/projects', { name: '旅行手册' });
  const route = path.join(project.dir, '清单.md');
  writeFileSync(route, LIST);
  const git = (...args) => execFileSync('git', ['-C', project.dir, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'core.autocrlf=false', ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  const { conversation: { id: other } } = await c.api('POST', '/api/conversations', { projectId: project.id });
  await c.api('POST', `/api/conversations/${other}/messages`, { text: '看看还缺什么' });
  await until(async () => (await c.reply(other))?.status !== 'running', 'the turn in the Git project');
  await until(async () => (await c.api('GET', `/api/conversations/${other}/checkpoints`)).checkpoints.length, 'its snapshot');
  writeFileSync(route, `${LIST}\n押金别忘了要回来\n`);
  const second = await open(`#${other}`);
  await tap(second, '#conv-menu-btn');
  await tap(second, '#menu-pop button', '文件快照');
  await second.waitForSelector('#git-body .cp-info');
  check('Git: one row, the whole folder', (await text(second, '#git-body .cp-info')).includes('整个文件夹'), await text(second, '#git-body .cp-info'));
  await tap(second, '#git-body .cp-info button');
  await tap(second, '#git-body button', '查看此后改动');
  await second.waitForSelector('.git-diff-pre .diff-add');
  await layout(second, 'Git snapshot', '#git-dialog');
  await shot(second, 'turns-10-git');
  await tap(second, '#git-body button', '一键回滚');
  await tap(second, '#confirm-dialog .btn-danger');
  await until(() => readFileSync(route, 'utf8') === LIST, 'the folder as it was');
  await tap(second, '#git-back');
  await tap(second, '.git-top .seg button', 'Git 变更');
  await second.waitForSelector('#git-body .git-branch-bar');
  await shot(second, 'turns-11-git-tab');
  await second.close();
}

/* ---------- 上传的文件 ---------- */

/** A picture of one colour with a darker band, so that a missing one is seen at once. */
function png(w, h, [r, g, b]) {
  const row = (y) => Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3).map((_, i) => [r, g, b][i % 3] * (y > h * 0.62 ? 0.72 : 1))]);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), 8 + data.length);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: h }, (_, y) => row(y))))), chunk('IEND', Buffer.alloc(0))]);
}

/** Seven snapshots are kept, today's among them. */
function lastDay() {
  const d = new Date();
  d.setDate(d.getDate() + 6);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

async function seedFiles(app, work) {
  const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
  const { uploads, store } = app;
  const add = async (name, days, data, from = null) => {
    const id = crypto.randomUUID();
    const file = path.join(uploads.root, id, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, data);
    const type = name.endsWith('.png') ? 'image/png' : name.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream';
    uploads.items.set(id, { id, name, type, size: data.length, path: file, createdAt: daysAgo(days), ...(from ? { source: 'claude', from } : {}) });
    return uploads.publicView(uploads.items.get(id));
  };
  const chat = async (title, days, build) => {
    const conv = await store.create({ provider: 'claude' });
    const [q, a] = [crypto.randomUUID(), crypto.randomUUID()];
    const at = daysAgo(days);
    const { ask, answer, attachments = [], parts = [], media = null } = await build();
    conv.messages.push(
      { id: q, parentId: null, role: 'user', status: 'done', createdAt: at, parts: [{ type: 'text', text: ask }], attachments },
      { id: a, parentId: q, role: 'assistant', status: 'done', provider: 'claude', createdAt: at, finishedAt: at, parts: [{ type: 'text', text: answer }, ...parts], ...(media ? { media } : {}) },
    );
    Object.assign(conv, { title, leafId: a, updatedAt: at, lastReplyAt: at, lastReadAt: at, cwd: work });
    await store.saveNow(conv);
    return conv.id;
  };
  const MB = 1024 * 1024;
  const trip = await chat('西安三日游怎么排', 130, async () => {
    const [map, plan, night] = [await add('古城墙路线图.png', 130, png(640, 400, [196, 148, 92])), await add('西安三日行程与预算（含门票预约时间表）.pdf', 130, Buffer.alloc(3.4 * MB, 1), { path: path.join(work, '西安三日行程与预算（含门票预约时间表）.pdf') }), await add('大唐不夜城.png', 130, png(640, 360, [88, 72, 140]), { path: '/home/me/trip/大唐不夜城.png' })];
    return {
      ask: '这是我画的路线，帮我排成三天的行程', attachments: [map],
      answer: '排好了，三天都不赶：\n\n1. 第一天走城墙和碑林\n2. 第二天去兵马俑\n3. 第三天逛大唐不夜城\n\n夜景大概是这样：\n\n![大唐不夜城](/home/me/trip/大唐不夜城.png)\n\n完整的时间表在这个文件里：',
      media: { '/home/me/trip/大唐不夜城.png': night }, parts: [{ type: 'file', id: 'f1', attachment: plan, caption: '三天的时间表和预算' }, { type: 'followup', id: 'u1', text: '再加上这家酒店', createdAt: daysAgo(130), attachments: [await add('酒店确认单.pdf', 130, Buffer.alloc(0.3 * MB, 1))] }],
    };
  });
  const names = ['比较两款显示器', '给妈妈挑生日礼物', '把周报改得短一点', '学吉他的计划', '合同里的违约条款', '菜谱：番茄牛腩', '简历第二版', '修一下打印机', '读书笔记：置身事内', '整理搬家清单'];
  for (const [i, title] of names.entries()) {
    await chat(title, 12 + i * 21, async () => ({ ask: `${title}，资料在附件里`, answer: '看完了。', attachments: [await add(`资料 ${i + 1}.pdf`, 12 + i * 21, Buffer.alloc((0.4 + i * 0.35) * MB, 1))] }));
  }
  for (let i = 0; i < 4; i += 1) await add(`没人要的 ${i + 1}.zip`, 30 + i * 40, Buffer.alloc(0.8 * MB, 1));
  await add('正在写的.pdf', 1, Buffer.alloc(0.1 * MB, 1));
  await uploads.persist();
  return trip;
}

async function files({ name, phone, dirs, work, ctx, c, check, open, tap, shot, wait, text, layout }) {
  const trip = await seedFiles(ctx.app, work);
  const { share } = await c.api('POST', `/api/conversations/${trip}/share`, {});
  const chat = await open(`#${trip}`); // stays open while files are cleaned elsewhere
  await chat.waitForSelector('#messages .file-chip');
  await chat.locator('#messages .shown-file').scrollIntoViewIfNeeded(); // pictures are fetched when they come near
  await chat.locator('#messages .user-attach img').first().scrollIntoViewIfNeeded();
  await wait(chat, 'pictures load before', () => [...document.querySelectorAll('#messages img')].length === 2 && [...document.querySelectorAll('#messages img')].every((i) => i.complete && i.naturalWidth));
  await shot(chat, 'files-0-chat-before');

  const page = await open();
  if (phone) await tap(page, '#menu');
  await tap(page, '#account-btn');
  if (phone) await tap(page, '#settings-body .set-dir-row[data-tab="usage"]');
  const entry = page.locator('#settings-body .dd-row-main', { hasText: '上传的文件' });
  await wait(page, 'the usage page says how much there is', () => /上传的文件[\s\S]*\d MB/.test([...document.querySelectorAll('#settings-body .dd-row')].map((r) => r.innerText).join('\n')));
  await entry.scrollIntoViewIfNeeded();
  await shot(page, 'files-1-entry');
  await tap(page, '#settings-body .dd-row-main', '上传的文件');
  await page.waitForSelector('.st-page .st-month');
  await page.waitForFunction(() => document.querySelector('.st-page')?.textContent.includes('没有对话在用的文件'));
  const first = await text(page, '.st-page');
  check('how much, by month and by chat', /\d+\.\d MB/.test(first) && first.includes('按月份') && first.includes('占得最多的对话') && first.includes('西安三日游怎么排'), first.slice(0, 160));
  check('what nothing needs, and what may be waiting to be sent', first.includes('4 个：所在的对话已删除') && first.includes('另有 1 个上传不到 7 天'), first);
  check('how long it can be taken back, and when space becomes free', first.includes(`到 ${lastDay()}都能在这里找回`) && first.includes('每日快照保留 7 天'));
  await layout(page, 'overview', '#settings-body');
  await shot(page, 'files-2-overview');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot(page, 'files-2-overview-dark');
  await page.emulateMedia({ colorScheme: 'light' });

  await tap(page, '.st-page .dd-row-main', '没有对话在用的文件');
  await page.waitForSelector('#settings-body .btn-danger');
  const what = await text(page, '#settings-body');
  check('a look first: how many, how much, which', what.includes('4 个文件，共 3.2 MB') && what.includes('没人要的 1.zip'), what);
  await layout(page, 'preview of unused files', '#settings-body');
  await shot(page, 'files-3-preview-unused');
  const root = ctx.app.uploads.root;
  const there = () => readdirSync(root).length;
  const before = there();
  await tap(page, '#settings-body .btn-danger');
  await wait(page, 'cleaned: back on the overview, which offers them back', () => document.querySelector('.st-page')?.textContent.includes('清理过、还能找回的'));
  check('four files are gone from the disk', there() === before - 4, [before, there()]);
  await shot(page, 'files-4-cleaned');
  await tap(page, '.st-page .btn', '找回');
  await wait(page, 'and brought back', () => !document.querySelector('.st-page')?.textContent.includes('清理过、还能找回的') && document.querySelector('.st-page')?.textContent.includes('4 个：'));
  check('they are on the disk again', there() === before);

  await tap(page, '.st-page .dd-row-main', '早先的文件');
  await page.waitForSelector('.st-pick .st-check');
  check('nothing is chosen beforehand', await page.locator('.st-check:checked').count() === 0 && await page.locator('.st-bar-foot .btn').isDisabled());
  await layout(page, 'choosing', '#settings-body');
  const row = page.locator('.st-pick .dd-row-main', { hasText: '西安三日游怎么排' });
  await (phone ? row.tap() : row.click());
  check('a tap on the row chooses the chat', await page.locator('.st-check:checked').count() === 1 && (await text(page, '.st-bar-foot')).includes('已选 1 个对话'), await text(page, '.st-bar-foot'));
  const box = page.locator('.st-check').nth(1);
  await (phone ? box.tap() : box.click());
  await page.waitForTimeout(100);
  check('and so does its box', await page.locator('.st-check:checked').count() === 2);
  await (phone ? box.tap() : box.click());
  await page.waitForTimeout(100);
  await shot(page, 'files-5-choose');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot(page, 'files-5-choose-dark');
  await page.emulateMedia({ colorScheme: 'light' });
  const seen = await page.evaluate(() => { const b = document.querySelector('.st-bar-foot').getBoundingClientRect(); return b.bottom <= innerHeight + 1 && b.top > 0; });
  check('what to do with it stays in view', seen);
  await tap(page, '.st-bar-foot .btn');
  await page.waitForSelector('#settings-body .btn-danger');
  check('from which chats', (await text(page, '#settings-body')).includes('西安三日游怎么排') && (await text(page, '#settings-body')).includes('4 个文件'), await text(page, '#settings-body'));
  await layout(page, 'preview of old files', '#settings-body');
  await shot(page, 'files-6-preview-old');
  await tap(page, '#settings-body .btn-danger');
  await page.waitForFunction(() => document.querySelector('.st-page')?.textContent.includes('清理过、还能找回的'));

  await wait(chat, 'the open chat says so by itself', () => document.querySelectorAll('#messages .file-gone').length === 4 && !document.querySelector('#messages .msg-body img, #messages .user-attach img'));
  const gone = await chat.locator('#messages .file-gone').allInnerTexts();
  check('name, date and where the original lay', gone.every((t) => t.includes('文件已清理') && t.includes('存入')) && gone.some((t) => t.includes('/home/me/trip/大唐不夜城.png')), gone);
  await layout(chat, 'a chat without its files', '#messages', { controls: false });
  await chat.evaluate(() => { document.querySelector('#messages .file-gone').scrollIntoView({ block: 'start' }); });
  await shot(chat, 'files-7-chat');
  await chat.emulateMedia({ colorScheme: 'dark' });
  await chat.locator('#messages .file-gone').last().scrollIntoViewIfNeeded();
  await shot(chat, 'files-7-chat-dark');
  await chat.reload();
  await wait(chat, 'and after a reload', () => document.querySelectorAll('#messages .file-gone').length === 4);

  const link = await chat.context().newPage();
  link.on('console', (m) => { if (m.type() === 'error') check('no console error on the shared page', false, m.text()); });
  await link.goto(`${ctx.origin}/s/${share.token}`);
  await wait(link, 'the shared link says so too, without paths', () => document.querySelectorAll('.file-gone').length >= 2 && !document.body.textContent.includes('/home/me'));
  await layout(link, 'shared link', 'body', { controls: false });
  await shot(link, 'files-8-share');
  await link.close();
}

const PARTS = { turns, files };
try {
  for (const [part, fn] of Object.entries(PARTS)) {
    if (ONLY && ONLY !== part) continue;
    for (const [name, screen] of Object.entries(SCREENS)) await onScreen(name, screen, fn);
  }
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
