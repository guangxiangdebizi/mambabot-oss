#!/usr/bin/env node
// Editing a project's file in a real browser, on two phones and a desktop: what a save leaves on
// disk, a file that was moved or changed meanwhile, and an edit that outlives a reload.
//   node scripts/e2e-edit.mjs [folder for screenshots]     (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { encodeText } from '../src/text-format.js';
import { login, makeDirs, request, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const shots = process.argv[2] || '';
const phone = { isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const SIZES = { '360x780': { viewport: { width: 360, height: 780 }, ...phone }, '390x844': { viewport: { width: 390, height: 844 }, ...phone }, '1440x900': { viewport: { width: 1440, height: 900 } } };
const wait = (ms) => new Promise((ok) => { setTimeout(ok, ms); });
const DOC = '# 发布说明\n\n<div align="center">\n\n这一版改了三处：保存、搜索和返回。\n\n</div>\n';
let failed = 0;

async function shard(browser, size) {
  const touch = size !== '1440x900';
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  const cookie = await login(ctx.port, ctx.password);
  const [name, value] = cookie.split('=');
  const { project } = (await request(ctx.port, 'POST', '/api/projects', { cookie, body: { name: '文档' } })).json;
  const { conversation } = (await request(ctx.port, 'POST', '/api/conversations', { cookie, body: { projectId: project.id } })).json;
  const at = (n) => path.join(project.dir, n);
  const text = (n) => fs.readFile(at(n), 'utf8').catch(() => null);

  const context = await browser.newContext(SIZES[size]);
  context.setDefaultTimeout(6000);
  await context.addCookies([{ name, value, url: ctx.origin }]);
  const page = await context.newPage();
  const errors = [];
  let refused = 0; // saves a check wants refused: the browser reports each as an error
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !(refused && /status of 409/.test(m.text()) && refused--)) errors.push(m.text()); });
  const asked = []; // what the browser itself asked before leaving the page
  let stay = true;
  page.on('dialog', (d) => { asked.push(d.type()); return stay ? d.dismiss() : d.accept(); });
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${size} ${what}${ok || got === '' ? '' : ` (got ${JSON.stringify(got)})`}`); };
  const shot = (n) => shots && page.screenshot({ path: path.join(shots, `${n}-${size}.png`) });
  const press = (sel) => (touch ? page.tap(sel) : page.click(sel));
  const layout = async (what) => {
    const bad = await page.evaluate((coarse) => {
      const out = document.documentElement.scrollWidth > innerWidth ? [`page ${document.documentElement.scrollWidth} wide`] : [];
      const seen = [...document.querySelectorAll('#fp-editor .btn, #fp-editor .fe-about, #fp-editor .fe-note > span')].filter((n) => n.getClientRects().length).map((n) => [n.textContent, n, n.getBoundingClientRect()]);
      seen.forEach(([id, n, r], i) => {
        if (r.left < -0.5 || r.right > innerWidth + 0.5) out.push(`${id} off screen`);
        if (n.scrollWidth > n.clientWidth + 1) out.push(`${id} is cut`);
        if (coarse && n.matches('.btn') && r.height < 43.5) out.push(`${id} ${r.height} high`);
        for (const [other, , s] of seen.slice(i + 1)) if (r.left < s.right - 1 && s.left < r.right - 1 && r.top < s.bottom - 1 && s.top < r.bottom - 1) out.push(`${id} over ${other}`);
      });
      return out;
    }, touch);
    check(`${what}: layout`, !bad.length, bad);
  };
  const tree = async () => { if (!await page.isVisible('#fp-tree')) await press('#fp-up'); await page.waitForSelector('#fp-tree', { state: 'visible' }); };
  const edit = async (file, change) => {
    await tree();
    await press('#fp-refresh');
    await press(`.fp-item[data-path="${file}"]`);
    await page.waitForSelector('#fp-edit', { state: 'visible' });
    await press('#fp-edit');
    await page.fill('.fe-textarea', change(await page.inputValue('.fe-textarea')));
  };
  const save = () => press('.fe-acts .btn-primary');
  const closed = () => page.waitForSelector('#fp-editor', { state: 'hidden' });

  const format = async () => {
    const crlf = DOC.replaceAll('\n', '\r\n');
    for (const [file, encoding, label] of [['win.md', 'utf-8', 'UTF-8 · CRLF'], ['gbk.txt', 'gb18030', 'GBK · CRLF'], ['utf16.txt', 'utf-16le', 'UTF-16 · CRLF']]) {
      await fs.writeFile(at(file), encodeText(crlf, { encoding }));
      await edit(file, (t) => t.replace('center', 'left'));
      check(`${file}: says how it is written`, await page.textContent('.fe-format') === label);
      if (encoding === 'gb18030') { await layout('editor'); await shot('1-format'); }
      await save();
      await closed();
      check(`${file}: one word changed, nothing else`, (await fs.readFile(at(file))).equals(encodeText(crlf.replace('center', 'left'), { encoding })));
    }
    if (process.platform !== 'win32') {
      await fs.writeFile(at('run.sh'), 'echo hi\n', { mode: 0o755 });
      await edit('run.sh', (t) => t.replace('hi', 'hello'));
      await save();
      await closed();
      check('a script can still be run', ((await fs.stat(at('run.sh'))).mode & 0o777) === 0o755);
    }
  };

  const moved = async () => {
    await fs.writeFile(at('outline.md'), DOC);
    await edit('outline.md', (t) => t.replace('三处', '四处'));
    await fs.rename(at('outline.md'), at('renamed.md'));
    refused += 1;
    await save();
    await page.waitForSelector('.fe-note:not([hidden])');
    check('moved away: not brought back', await text('outline.md') === null && await text('renamed.md') === DOC);
    check('the edit is still there', (await page.inputValue('.fe-textarea')).includes('四处'));
    await layout('moved');
    await shot('2-moved');
    await press('.fe-note .btn');
    check('its old place is offered', await page.inputValue('#rename-input') === 'outline.md');
    await page.fill('#rename-input', 'renamed.md');
    refused += 1;
    await press('#rename-dialog .btn-primary');
    await wait(300);
    check('a place that is taken is left alone', await text('renamed.md') === DOC && await page.isVisible('.fe-textarea'));
    await press('.fe-note .btn');
    await page.fill('#rename-input', 'docs/mine.md');
    await press('#rename-dialog .btn-primary');
    await closed();
    check('a free one takes the whole text', await text('docs/mine.md') === DOC.replace('三处', '四处'));
    await page.waitForFunction(() => document.querySelector('#fp-path').textContent.includes('docs/mine.md'));
    await wait(200);
    await shot('3-copy');
  };

  const changed = async () => {
    await fs.writeFile(at('plan.md'), DOC);
    await edit('plan.md', (t) => `${t}我写的一段。\n`);
    await fs.writeFile(at('plan.md'), `${DOC}AI 写的另一段。\n`);
    refused += 1;
    await save();
    await page.waitForSelector('.fe-note:not([hidden])');
    await layout('changed');
    await shot('4-changed');
    await press('.fe-note .btn');
    check('a copy beside it is offered', await page.inputValue('#rename-input') === 'plan-副本.md');
    await press('#rename-dialog .btn-primary');
    await closed();
    check('both texts are on disk', (await text('plan.md')).includes('AI 写的') && (await text('plan-副本.md')).includes('我写的'));
  };

  const reload = async () => {
    await fs.writeFile(at('guide.md'), DOC);
    await edit('guide.md', (t) => t);
    await page.click('.fe-textarea');
    await page.keyboard.press('Control+End');
    await page.keyboard.type('还没保存的一段。');
    const typed = await page.inputValue('.fe-textarea');
    asked.length = 0;
    stay = true;
    await page.evaluate(() => { setTimeout(() => location.reload(), 0); });
    await wait(500);
    check('a reload is questioned once, and staying keeps the text', String(asked) === 'beforeunload' && await page.inputValue('.fe-textarea') === typed, asked);
    stay = false;
    await page.reload();
    await page.waitForSelector('.fe-textarea');
    check('after a reload the edit goes on where it was', await page.inputValue('.fe-textarea') === typed && await text('guide.md') === DOC);
    await layout('found again');
    await shot('5-found');
    await save();
    await closed();
    check('and is saved', await text('guide.md') === typed);
    asked.length = 0;
    await page.reload();
    await page.waitForSelector('#input');
    await wait(400);
    check('nothing left: no question, no editor', !asked.length && !await page.isVisible('.fe-textarea'), asked);
    await page.evaluate("import('/files.js').then((m) => m.openFiles())");
    // A start of its own (the phone ended the page): only offered.
    await edit('guide.md', (t) => `${t}\n第二段。`);
    await wait(600);
    const other = await context.newPage();
    await other.goto(`${ctx.origin}/#${conversation.id}`);
    await other.waitForSelector('#toast .toast-action');
    check('another start offers it', /guide\.md.*没保存/.test(await other.textContent('#toast')) && !await other.isVisible('.fe-textarea'));
    if (shots) await other.screenshot({ path: path.join(shots, `6-offered-${size}.png`) });
    await (touch ? other.tap('#toast .toast-action') : other.click('#toast .toast-action'));
    await other.waitForSelector('.fe-textarea');
    check('and goes on with it', (await other.inputValue('.fe-textarea')).endsWith('第二段。'));
    await (touch ? other.tap('.fe-note .btn') : other.click('.fe-note .btn'));
    check('given up: the file as it is', await other.inputValue('.fe-textarea') === typed);
    await other.close();
    asked.length = 0;
    await press('#fp-up');
    await press('#confirm-ok');
    await page.reload();
    await wait(300);
    check('given up in the page: a reload asks nothing more', !asked.length, asked);
  };

  try {
    await page.goto(`${ctx.origin}/#${conversation.id}`);
    await page.waitForFunction((t) => document.querySelector('#fp-root-name')?.textContent === t, project.name);
    await fs.writeFile(at('first.txt'), 'x');
    await page.evaluate("import('/files.js').then((m) => m.openFiles())");
    await page.waitForSelector('.fp-item');
    for (const [title, run] of [['format', format], ['moved', moved], ['changed', changed], ['reload', reload]]) {
      try { await run(); } catch (err) { check(`${title} ran to its end`, false, err.message.split('\n').slice(0, 3).join(' | ')); }
    }
    check('no console errors', !errors.length, errors);
  } finally {
    await context.close();
    await ctx.app.close?.();
    await dirs.cleanup().catch(() => {});
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });
try {
  if (shots) await fs.mkdir(shots, { recursive: true });
  await Promise.all(Object.keys(SIZES).map((size) => shard(browser, size)));
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
