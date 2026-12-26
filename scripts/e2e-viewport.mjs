// 验收 #43：node scripts/e2e-viewport.mjs [public 目录]
// 需要 playwright；可用 CHROME=/path/to/chrome 指定浏览器，ENGINE=webkit 换成 Safari 的内核。
// 1–8 只加载真实的 index.html、style.css、viewport.js（不启动 app.js，所以不需要后端）；9 是整个应用。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { client, makeDirs, startApp, until } from '../test/helpers.js';

const dir = path.resolve(process.argv[2] || 'public');
const ENGINE = process.env.ENGINE || 'chromium';
const playwright = await import(process.env.PLAYWRIGHT || 'playwright');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const shell = read('index.html').replace(/<script type="module"[^>]*><\/script>/, '')
  .replace(/<link rel="(modulepreload|manifest|icon|apple-touch-icon)"[^>]*>\s*/g, '');
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/') {
    let html = shell;
    if (url.searchParams.has('guard')) html = html.replace('</head>', '<script type="module" src="/viewport.js"></script></head>');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end(html);
  }
  const file = path.join(dir, path.basename(url.pathname));
  if (!fs.existsSync(file)) { res.statusCode = 404; return res.end(); }
  res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : 'text/javascript');
  res.end(fs.readFileSync(file));
}).listen(0);
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await (playwright[ENGINE] || playwright.default[ENGINE]).launch({ executablePath: (ENGINE === 'chromium' && process.env.CHROME) || undefined });
let failed = 0;
const check = (name, ok, info = '') => { if (!ok) failed += 1; console.log(`${ok ? '通过' : '失败'}  ${name}${info ? `  ${info}` : ''}`); };

async function open(query = '') {
  const ctx = await browser.newContext({ viewport: { width: 430, height: 774 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await page.goto(base + query);
  await page.evaluate(() => {
    document.getElementById('boot').hidden = true;
    document.getElementById('app-view').hidden = false;
    const box = document.getElementById('messages');
    for (let i = 0; i < 8; i += 1) { // 与 app.js fillMessage() 同样的结构
      const node = document.createElement('article');
      node.className = 'msg msg-assistant';
      node.innerHTML = `<h2 class="sr-only">助理回复</h2><div class="msg-body">${'<p>内容</p>'.repeat(8)}</div>`;
      box.append(node);
    }
    const s = document.getElementById('scroller');
    s.scrollTop = s.scrollHeight;
    // 人为撑高文档，用来制造偏移（CSS 修好后，页面自己已经造不出来了）。
    window.makeRoom = () => { const d = document.createElement('div'); d.style.cssText = 'position:absolute;top:0;width:1px;height:3000px'; document.body.append(d); };
    // 模拟“键盘遮挡”：只改 visualViewport.height 的读数并派发 resize，布局视口不变，与 iOS 27.2 及更早一致。
    const real = Object.getOwnPropertyDescriptor(VisualViewport.prototype, 'height');
    let covered = 0;
    Object.defineProperty(visualViewport, 'height', { get: () => real.get.call(visualViewport) - covered });
    window.keyboard = (px) => { covered = px; visualViewport.dispatchEvent(new Event('resize')); };
    window.metrics = () => ({
      pan: visualViewport.pageTop, docExtra: document.documentElement.scrollHeight - document.documentElement.clientHeight,
      top: document.getElementById('app-view').getBoundingClientRect().top,
      gap: innerHeight - document.getElementById('app-view').getBoundingClientRect().bottom,
      stuck: s.scrollHeight - s.scrollTop - s.clientHeight,
    });
  });
  return { page, ctx, m: () => page.evaluate(() => window.metrics()), wait: (ms) => page.waitForTimeout(ms) };
}

{ // 1 根因：长对话不能撑高文档
  const t = await open();
  const { docExtra } = await t.m();
  check('1 文档没有可滚动的余量', docExtra === 0, `余量 ${docExtra}px`);
  await t.page.evaluate(() => scrollTo(0, 487));
  check('1 根节点推不动', (await t.m()).top === 0, `top ${(await t.m()).top}px`);
  await t.ctx.close();
}
{ // 2 对照组：没有守护模块，偏移会一直留着（证明模拟有效）
  const t = await open();
  await t.page.evaluate(() => { makeRoom(); scrollTo(0, 487); });
  await t.wait(1500);
  const m = await t.m();
  check('2 对照：不加载 viewport.js 时停在故障状态', m.top === -487 && m.gap === 487, `top ${m.top} 底部留白 ${m.gap}`);
  await t.ctx.close();
}
{ // 3 恢复，且内层贴底不变
  const t = await open('?guard');
  await t.page.evaluate(() => { makeRoom(); scrollTo(0, 487); });
  await t.wait(1000);
  const m = await t.m();
  check('3 无键盘无焦点：自动归位', m.top === 0 && m.gap === 0, `top ${m.top} 底部留白 ${m.gap}`);
  check('3 消息区仍贴底', m.stuck < 1, `距底 ${m.stuck}px`);
  await t.ctx.close();
}
{ // 4 完整过程：聚焦、弹键盘、平移、收键盘
  const t = await open('?guard');
  await t.page.evaluate(() => { makeRoom(); document.getElementById('input').focus({ preventScroll: true }); keyboard(349); scrollTo(0, 487); });
  await t.wait(2000);
  check('4 键盘打开时不干预', (await t.m()).pan === 487);
  await t.page.evaluate(() => { document.getElementById('input').blur(); keyboard(0); });
  await t.wait(1000);
  check('4 键盘收起后归位', (await t.m()).pan === 0);
  await t.ctx.close();
}
{ // 5 点「补充 / 提问」：失焦后马上重新聚焦
  const t = await open('?guard');
  await t.page.evaluate(async () => {
    const i = document.getElementById('input');
    makeRoom(); i.focus({ preventScroll: true }); keyboard(349); scrollTo(0, 349);
    await new Promise((r) => { setTimeout(r, 500); });
    i.blur(); await new Promise((r) => { setTimeout(r, 60); }); i.focus({ preventScroll: true });
  });
  await t.wait(1500);
  check('5 失焦又聚焦不打断键盘', (await t.m()).pan === 349);
  await t.ctx.close();
}
if (ENGINE === 'chromium') { // 6 双指缩放后的平移（手势只能经 Chromium 的调试接口模拟）
  const t = await open('?guard');
  const cdp = await t.ctx.newCDPSession(t.page);
  await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
  // 从顶栏起手，避免手势被消息区的内层滚动吃掉
  await cdp.send('Input.synthesizeScrollGesture', { x: 200, y: 20, yDistance: -150, xDistance: -80 });
  const before = await t.page.evaluate(() => [visualViewport.scale, visualViewport.pageLeft, visualViewport.pageTop]);
  await t.wait(1500);
  const after = await t.page.evaluate(() => [visualViewport.scale, visualViewport.pageLeft, visualViewport.pageTop]);
  check('6 缩放后的平移保留', before[0] === 2 && before[1] + before[2] > 0 && String(before) === String(after), `${before} → ${after}`);
  await t.ctx.close();
}
{ // 7 全屏 sheet 里的输入框
  const t = await open('?guard');
  await t.page.evaluate(() => {
    makeRoom();
    document.getElementById('settings-body').innerHTML = '<input id="probe">';
    document.getElementById('settings-dialog').showModal();
    document.getElementById('probe').focus({ preventScroll: true }); keyboard(349); scrollTo(0, 300);
  });
  await t.wait(1500);
  const during = (await t.m()).pan;
  await t.page.evaluate(() => { document.getElementById('probe').blur(); keyboard(0); });
  await t.wait(1000);
  const open2 = await t.page.evaluate(() => document.getElementById('settings-dialog').open);
  check('7 sheet：键盘期间不动，收起后归位', during === 300 && (await t.m()).pan === 0 && open2);
  await t.ctx.close();
}
{ // 8 分享页本来就要滚动
  const t = await open('?guard');
  await t.page.evaluate(() => { document.body.classList.add('share-page'); makeRoom(); scrollTo(0, 900); });
  await t.wait(1500);
  check('8 分享页滚动位置不变', (await t.m()).pan === 900);
  await t.ctx.close();
}
{ // 9 整个应用，按反馈里的场景：AI 正在回复，点输入框写补充，弹出再收起键盘
  const dirs = await makeDirs();
  const app = await startApp(dirs);
  const c = await client(app);
  const { id } = await c.start(`echo ${'很长的一段内容。'.repeat(400)}`);
  await until(async () => (await c.reply(id))?.status === 'done', 'the reply');
  await c.api('POST', `/api/conversations/${id}/messages`, { text: 'slow' });
  const ctx = await browser.newContext({ viewport: { width: 430, height: 832 }, isMobile: true, hasTouch: true });
  const [name, value] = c.cookie.split('=');
  await ctx.addCookies([{ name, value, url: app.origin }]);
  const page = await ctx.newPage();
  await page.goto(`${app.origin}/#${id}`);
  await page.waitForSelector('#ask-mode:not([hidden])');
  const state = () => page.evaluate(() => {
    const e = document.documentElement;
    const box = document.getElementById('composer').getBoundingClientRect();
    scrollTo(0, 400); // 推得动，就会停在半空
    const pan = scrollY;
    scrollTo(0, 0);
    return { extra: e.scrollHeight - e.clientHeight, pan, below: Math.round(innerHeight - box.bottom) };
  });
  const still = (s) => s.extra === 0 && s.pan === 0 && s.below < 60;
  const seen = [['回复中', await state()]];
  await page.tap('#input');
  seen.push(['点了输入框', await state()]);
  await page.setViewportSize({ width: 430, height: 482 });
  await page.fill('#input', '补充一句\n第二行\n第三行');
  seen.push(['键盘弹出', await state()]);
  await page.setViewportSize({ width: 430, height: 832 });
  await page.evaluate(() => document.activeElement.blur());
  await page.waitForTimeout(400);
  seen.push(['键盘收起', await state()]);
  await page.tap('#send');
  await page.waitForFunction(() => !document.getElementById('input').value);
  seen.push(['补充已发出', await state()]);
  check('9 整个应用：回复中弹出又收起键盘，输入框始终贴着底部', seen.every(([, s]) => still(s)), seen.map(([w, s]) => `${w} ${JSON.stringify(s)}`).join('；'));
  await ctx.close();
  await app.app.close();
  await dirs.cleanup().catch(() => {});
}
await browser.close();
server.close();
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exitCode = failed ? 1 : 0;
