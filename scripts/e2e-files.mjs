#!/usr/bin/env node
// The file panel in a real browser, on two phones and a desktop at once: typing goes on while a
// file is being saved, and a search belongs to the project shown and leads to the line it found.
//   node scripts/e2e-files.mjs [folder for screenshots]     (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { login, makeDirs, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const shots = process.argv[2] || '';
const phone = { isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const SIZES = { '360x780': { viewport: { width: 360, height: 780 }, ...phone }, '390x844': { viewport: { width: 390, height: 844 }, ...phone }, '1440x900': { viewport: { width: 1440, height: 900 } } };
const wait = (ms) => new Promise((ok) => { setTimeout(ok, ms); });
let failed = 0;

async function shard(browser, size) {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  const [name, value] = (await login(ctx.port, ctx.password)).split('=');
  const post = (url, body) => fetch(ctx.origin + url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ctx.origin, Cookie: `${name}=${value}` }, body: JSON.stringify(body) }).then((r) => r.json());
  const projects = [];
  for (const title of ['甲', '乙']) {
    const { project } = await post('/api/projects', { name: title });
    const { conversation } = await post('/api/conversations', { projectId: project.id });
    projects.push({ ...project, conv: conversation.id });
    const rows = Array.from({ length: 900 }, (_, i) => (i === 699 ? `## needle ${title} 第 700 行` : `第 ${i + 1} 行，普通内容。`));
    await fs.writeFile(path.join(project.dir, `long-${title}.md`), rows.join('\n'));
    await fs.writeFile(path.join(project.dir, `code-${title}.js`), rows.map((r) => `// ${r}`).join('\n'));
    for (let i = 0; i < 40; i += 1) await fs.writeFile(path.join(project.dir, `n${String(i).padStart(2, '0')}-${title}.txt`), `a\nneedle ${i}\n`);
  }
  const [a, b] = projects;
  const noteFile = path.join(a.dir, 'n00-甲.txt');

  const context = await browser.newContext(SIZES[size]);
  context.setDefaultTimeout(6000);
  await context.addCookies([{ name, value, url: ctx.origin }]);
  const page = await context.newPage();
  const errors = [];
  let expected = 0; // failed requests a check asked for
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !(expected && /status of 409/.test(m.text()) && expected--)) errors.push(m.text()); });
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${size} ${what}${ok || got === '' ? '' : ` (got ${JSON.stringify(got)})`}`); };
  const shot = (n) => shots && page.screenshot({ path: path.join(shots, `${n}-${size}.png`) });
  /** Nothing wider than the screen, and no visible controls of `box` on top of each other or too small to tap. */
  const layout = async (what, box) => {
    const bad = await page.evaluate(([sel, coarse]) => {
      const out = [];
      if (document.documentElement.scrollWidth > innerWidth) out.push(`page ${document.documentElement.scrollWidth}`);
      const seen = [...document.querySelectorAll(sel)].filter((n) => n.getClientRects().length).map((n) => [n.id || n.className, n.getBoundingClientRect()]);
      seen.forEach(([id, r], i) => {
        if (r.left < -0.5 || r.right > innerWidth + 0.5) out.push(`${id} off screen`);
        if (coarse && r.height < 39.5) out.push(`${id} ${r.height} high`);
        for (const [other, s] of seen.slice(i + 1)) if (r.left < s.right - 1 && s.left < r.right - 1 && r.top < s.bottom - 1 && s.top < r.bottom - 1) out.push(`${id} over ${other}`);
      });
      return out;
    }, [box, size !== '1440x900']);
    check(`${what}: layout`, !bad.length, bad);
  };
  const openChat = async (p) => {
    await page.evaluate((id) => { location.hash = id; }, p.conv);
    await page.waitForFunction((t) => document.querySelector('#fp-root-name').textContent === t, p.name);
  };
  const search = (text) => page.fill('#fp-search', text);
  const hits = () => page.$$eval('.fp-search-hit .fp-hit-path', (ns) => ns.map((n) => n.textContent));

  const save = async () => {
    const editor = '.fe-textarea';
    await page.click('.fp-item[data-path="n00-甲.txt"]');
    await page.click('#fp-edit');
    let release;
    let puts = 0;
    await page.route(/\/fs\/file$/, async (r) => { puts += 1; await new Promise((ok) => { release = ok; }); await r.continue(); });
    await page.fill(editor, '第一版');
    await page.click('.fe-acts .btn-primary');
    await page.focus(editor);
    await page.keyboard.press('Control+End');
    await page.keyboard.type('，接着写');
    await page.keyboard.press('Control+s');
    await wait(100);
    check('one request while saving', puts === 1, puts);
    release();
    await wait(400);
    check('typed during the save: still in the editor', await page.isVisible(editor) && await page.inputValue(editor) === '第一版，接着写');
    check('the first version is on disk', await fs.readFile(noteFile, 'utf8') === '第一版');
    if (!await page.isVisible(editor)) return;
    check('and says so', /还没保存/.test(await page.textContent('.fe-status')));
    await layout('editor', '.fe-acts .btn');
    await shot('1-saved-while-typing');
    await page.click('#fp-edit');
    check('编辑 again keeps the text', await page.inputValue(editor) === '第一版，接着写');
    await fs.writeFile(noteFile, 'AI 改的内容');
    expected = 1;
    await page.click('.fe-acts .btn-primary');
    await wait(50);
    release();
    await wait(400);
    check('changed elsewhere: both texts are kept', await page.inputValue(editor) === '第一版，接着写' && await fs.readFile(noteFile, 'utf8') === 'AI 改的内容');
    await page.unroute(/\/fs\/file$/);
    await page.click('#fp-up');
    await page.click('#confirm-ok');
    await page.waitForSelector('#fp-tree', { state: 'visible' });
  };

  const find = async () => {
    await search('甲');
    await page.waitForSelector('.fp-search-hit');
    await page.click('#fp-search-mode');
    await search('needle');
    await page.waitForFunction(() => document.querySelectorAll('.fp-hit-line').length > 30);
    await layout('results', '#fp-search, #fp-search-mode, #fp-tools-row .icon-btn');
    await page.evaluate(() => { document.querySelector('#fp-search-results').scrollTop = 300; });
    await wait(100);
    const top = await page.evaluate(() => document.querySelector('#fp-search-results').scrollTop);
    await shot('2-results');
    const order = await hits();
    for (const file of ['long-甲.md', 'code-甲.js']) {
      await page.locator('.fp-search-hit', { hasText: `${file}:700` }).evaluate((n) => n.click());
      await page.waitForSelector('.fp-body > *');
      await wait(200);
      const at = await page.evaluate(() => {
        const mark = document.querySelector('.fp-line-mark')?.getBoundingClientRect();
        const body = document.querySelector('#fp-body').getBoundingClientRect();
        const range = document.createRange();
        const walk = document.createTreeWalker(document.querySelector('.fp-code .fp-src') || document.body, NodeFilter.SHOW_TEXT);
        let text = null;
        while (walk.nextNode()) { const i = walk.currentNode.data.indexOf('needle'); if (i >= 0) { range.setStart(walk.currentNode, i); range.setEnd(walk.currentNode, i + 6); text = range.getBoundingClientRect(); break; } }
        return mark && text && { inView: mark.top >= body.top && mark.bottom <= body.bottom, onText: Math.abs((mark.top + mark.bottom) / 2 - (text.top + text.bottom) / 2) };
      });
      check(`${file} opens at its line`, Boolean(at?.inView && at.onText < 2), at);
      if (file.endsWith('.md')) await shot('2-line');
      await page.click('#fp-up');
      await wait(100);
      const back = await page.evaluate(() => document.querySelector('#fp-search-results').scrollTop);
      check('back: same results, same place', Math.abs(back - top) < 1 && String(await hits()) === String(order), [back, top]);
    }
    // Another project while a search of this one is under way.
    let release;
    await page.route((u) => u.pathname.includes(`/projects/${a.id}/search`), async (r) => { await new Promise((ok) => { release = ok; }); await r.continue().catch(() => {}); });
    await search('第 700 行');
    await wait(300);
    await page.route((u) => u.pathname.includes(`/projects/${b.id}/search`), async (r) => { await wait(500); await r.continue(); });
    await openChat(b);
    check('another project: old results are gone at once', !(await hits()).some((h) => h.includes('甲')), await hits());
    await page.waitForFunction(() => [...document.querySelectorAll('.fp-hit-path')].some((n) => n.textContent.includes('乙')), null, { timeout: 3000 }).catch(() => {});
    release?.();
    await wait(300);
    const now = await hits();
    check('and its own are found', now.length === 2 && now.every((h) => h.includes('乙')), now);
    await search('needle');
    await wait(20);
    await search('');
    await wait(900);
    check('cleared: the tree is back and stays', await page.isVisible('#fp-tree') && !await page.isVisible('#fp-search-results'));
  };

  try {
    await page.goto(`${ctx.origin}/#${a.conv}`);
    await page.waitForFunction((t) => document.querySelector('#fp-root-name')?.textContent === t, a.name);
    await page.evaluate("import('/files.js').then((m) => m.openFiles())");
    await page.waitForSelector('.fp-item');
    for (const [title, run] of [['save', save], ['search', find]]) {
      try { await run(); } catch (err) { check(`${title} ran to its end`, false, err.message.split('\n')[0]); }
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
