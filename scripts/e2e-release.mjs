// Isolated release walkthrough. Set E2E_OUT to a review directory, not to the published gallery.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { makeDirs, startApp, client, until } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const out = process.env.E2E_OUT || join(tmpdir(), 'mb-release');
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', args: ['--disable-gpu'] });
const fixture = fileURLToPath(new URL('../test/fixtures/fake-codex.mjs', import.meta.url));
const title = '海岸徒步路线';
const original = '# 海岸徒步\n\n起点：灯塔\n\n终点：渔港\n';
const revised = original + '\n备选路线：沿海步道\n';

async function run(mobile) {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, { durableRuns: false, localPlanner: true, monitorEnabled: false,
    extensionHome: dirs.root, codexHome: dirs.configDir, codexBin: process.execPath, codexPrefixArgs: [fixture, '--demo-invoices'] });
  const { app } = ctx;
  app.scheduler.stop();
  if (process.platform === 'win32') {
    app.pty.spawnImpl = (_, args, opts) => spawn('wsl.exe',
      ['-d', 'Ubuntu', '--exec', 'python3', ...args.slice(0, 3), '/bin/bash', '--noprofile', '--norc', '-i'],
      { ...opts, windowsHide: true, detached: false });
  }
  const page = await browser.newPage({ isMobile: mobile, hasTouch: mobile, colorScheme: 'light',
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('response', r => { if (r.status() >= 400 && !r.url().endsWith('/api/me')) console.log('HTTP', r.status(), new URL(r.url()).pathname); });
  page.setDefaultTimeout(4800);
  const prefix = mobile ? 'mobile-' : 'desktop-';
  const hit = async (selector, hasText) => {
    const element = page.locator(selector, { hasText }).first();
    await (mobile ? element.tap() : element.click());
  };
  const shot = async name => {
    await page.waitForTimeout(300);
    const bad = await page.evaluate(async () => {
      await document.fonts.ready;
      const nodes = document.querySelectorAll('html, dialog[open], dialog[open] .sheet-body, .composer, .tool-li, .set-dir-row, .ua-tabs button, .set-nav-item');
      return [...nodes].filter(el => {
        const r = el.getBoundingClientRect();
        return el.clientWidth && r.right > 0 && r.left < innerWidth &&
          (el.scrollWidth > el.clientWidth + 3 || r.width < 18 || r.height < 14 || r.right > innerWidth + 3);
      }).map(el => el.className || el.tagName);
    });
    await page.screenshot({ path: join(out, prefix + name + '.png'), animations: 'disabled' });
    assert.deepEqual(bad, [], prefix + name + ' overflow: ' + bad);
    assert.deepEqual(errors, []);
    console.log(prefix + name);
  };
  const sidebar = async () => {
    if (mobile && !await page.locator('body.drawer-open').count()) await hit('#menu');
  };
  const settings = async tab => {
    await sidebar();
    await hit('#account-btn');
    await hit((mobile ? '#settings-body .set-dir-row' : '#settings-nav .set-nav-item') + '[data-tab="' + tab + '"]');
  };
  const closeSettings = () => hit('#settings-dialog [data-close]');
  const command = async text => {
    await page.keyboard.press('Control+k');
    await page.fill('#pal-input', text);
    await hit('#pal-list button', text);
  };
  try {
    const c = await client(ctx);
    const { project } = await c.api('POST', '/api/projects', { name: '旅行手册' });
    const file = join(project.dir, 'route.md');
    await writeFile(file, original);
    await writeFile(join(project.dir, 'guide.html'), '<h1>沿海步道</h1><script>document.body.textContent="unsafe"</script>');
    await writeFile(join(project.dir, 'map.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><circle cx="60" cy="40" r="35" fill="#189286"/></svg>');
    const git = (...args) => execFileSync('git', args, { cwd: project.dir, stdio: 'pipe' });
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=Demo', '-c', 'user.email=demo@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Guide');
    await writeFile(join(dirs.root, '.claude.json'), JSON.stringify({ mcpServers: { invoices: { command: 'demo-invoices' } } }));
    const conv = await app.store.create({ provider: 'claude' });
    Object.assign(conv, { title, projectId: project.id, cwd: project.dir });
    const createdAt = new Date().toISOString();
    conv.messages.push({ id: 'q', parentId: null, role: 'user', createdAt,
      parts: [{ type: 'text', text: '帮我设计一条从灯塔到渔港的半日徒步路线，顺便整理成清单。' }] },
    { id: 'a', parentId: 'q', role: 'assistant', status: 'done', provider: 'claude', createdAt, parts: [
      { type: 'tool', name: 'Edit', id: 'edit', state: 'done', summary: 'route.md',
        diff: { filePath: 'route.md', oldText: original, newText: revised } },
      { type: 'text', text: '## 灯塔到渔港 · 半日徒步\n\n建议从灯塔出发，沿海步道向南，到渔港吃午饭。\n\n| 路段 | 看点 |\n| --- | --- |\n| 灯塔 → 观景台 | 海岸全景 |\n| 观景台 → 松林 | 林间小径 |\n| 松林 → 渔港 | 码头与市集 |\n\n**行前清单**\n\n- 下载离线地图，确认步道开放\n- 带水、防晒帽和轻便雨衣\n- 预留返程时间' },
    ] });
    conv.leafId = 'a';
    await app.store.saveNow(conv);
    await c.api('POST', '/api/todos', { text: '确认沿海步道的开放时间', projectId: project.id });
    await c.api('POST', '/api/tasks', { name: '周末行程提醒', prompt: '整理出行清单', cron: '0 18 * * 5', projectId: project.id });
    await page.goto(ctx.origin);
    await page.waitForSelector('#password');
    await shot('login');
    await page.fill('#password', ctx.password);
    await hit('#login-submit');
    await page.waitForSelector('#app-view:not([hidden])');
    assert.ok(await page.evaluate(m => matchMedia(m ? '(pointer:coarse) and (hover:none)' : '(pointer:fine) and (hover:hover)').matches, mobile));
    await sidebar();
    await hit('.proj-item', '旅行手册');
    await hit('.conv-item', title);
    await page.getByText('行前清单', { exact: true }).waitFor();
    await shot('hero');
    await page.emulateMedia({ colorScheme: 'dark' });
    await shot('dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await hit('#model-btn');
    await shot('model');
    await page.keyboard.press('Escape');
    await page.fill('#input', '/');
    await shot('slash');
    await page.fill('#input', '');
    await page.keyboard.press('Control+k');
    await page.waitForSelector('#pal-input');
    await shot('palette');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+f');
    await page.fill('#chat-find-input', '灯塔');
    await page.waitForFunction(() => /[1-9]/.test(document.querySelector('#chat-find-count').textContent));
    await shot('search');
    await hit('#chat-find-close');
    await hit('.activity > summary');
    await hit('.tool-li details summary', '详情');
    await page.waitForSelector('.diff-box');
    await shot('diff');
    await hit('.activity > summary');
    await sidebar();
    if (mobile) await shot('sidebar');
    await hit('#open-center');
    await shot('center');
    const centerTab = t => hit(mobile ? '#uc-dir .dd-row-main' : '#uc-nav .uc-nav-item', t);
    await centerTab('定时任务');
    await page.getByText('周末行程提醒', { exact: true }).first().waitFor();
    await shot('tasks');
    await hit('#tasks-dialog [data-close]');
    await settings('appearance');
    await shot('appearance');
    await hit('#settings-body .dd-row-main', '引导退隐与显示细节');
    for (const [title, mode] of [['始终极简静默', 'quiet'], ['随使用自动退隐', 'auto']]) {
      await hit('#settings-body button', title);
      await page.waitForFunction(m => document.documentElement.dataset.guidanceMode === m, mode);
    }
    await closeSettings();
    await settings('usage');
    await hit('.ua-tabs button', '归因账本');
    await shot('ledger');
    await closeSettings();
    await settings('ai');
    await hit('#settings-body .dd-row-main', '扩展、MCP 与技能');
    await page.waitForSelector('.eco-list .eco-name');
    await shot('extensions');
    await closeSettings();
    await settings('about');
    await hit('#settings-body .dd-row-main', '环境健康体检');
    await shot('doctor');
    await closeSettings();
    await page.route('**/api/monitor', route => route.fulfill({ json: {
      enabled: true, machines: [{ id: 'demo', label: '工作站', aliases: ['demo'], online: true, tools: [], sessions: [], apps: [] }],
      remoteHosts: [{ host: 'demo', name: '工作站', online: true, tools: {}, sftpRates: { get: 81920, put: 10240 } }],
      hidden: [], excluded: [],
    } }));
    await sidebar();
    await hit('#open-center');
    await centerTab('设备监控');
    await hit('#monitor-dialog .dd-row-main', '工作站');
    await page.getByText(/发到电脑 10.0 KiB.*接收 80.0 KiB/).waitFor();
    await shot('transfer');
    await hit('#monitor-dialog [data-close]');
    await command('查看对话文件快照');
    await hit('#git-body button', '立即拍快照');
    await page.waitForSelector('.cp-info');
    await hit('#git-dialog [data-close]');
    await command('打开文件与阅读器');
    const openFile = name => hit('#fp-tree [role=treeitem]', name);
    await openFile('route.md');
    await hit('#fp-edit');
    await page.fill('#fp-editor textarea', revised);
    await hit('#fp-editor button', '保存');
    await until(async () => (await readFile(file, 'utf8')) === revised, 'saved file', 4000);
    await hit('#fp-up');
    await openFile('guide.html');
    const frame = page.locator('#fp-body iframe');
    await frame.waitFor();
    assert.ok(!(await frame.getAttribute('sandbox')).includes('allow-scripts'));
    await hit('#fp-up');
    await openFile('map.svg');
    await hit('#fp-body img');
    await hit('#viewer-zoom-in');
    assert.equal(await page.innerText('#viewer-zoom-pct'), '125%');
    await page.keyboard.press('Escape');
    await hit('#files-panel [data-panel=terminal]');
    await hit('[data-tmode=pty]');
    await page.waitForSelector('.pty-tab-btn');
    await hit('.pty-tab-add');
    await page.waitForSelector('.pty-tab:nth-child(2)');
    await hit('.pty-tab-btn');
    await page.waitForFunction(() => document.querySelector('#pty-screen').textContent.trim().length > 1);
    if (mobile) await hit('#pty-vkbd button', 'Tab');
    await hit(mobile ? '#tm-back' : '#tm-close');
    await command('查看对话文件快照');
    await hit('#git-body .cp-info button', '手动快照');
    await hit('#git-body button', '查看此后改动');
    await page.waitForSelector('.git-diff-pre .diff-add');
    await hit('#git-body button', '一键回滚');
    await hit('dialog[open] .btn-danger', '回滚');
    await until(async () => (await readFile(file, 'utf8')).replaceAll('\r','') === original, 'checkpoint restored', 5000);
    await hit('#git-dialog [data-close]');
    const task = await c.start('把本周发票整理成表格', { runtime: 'codex', projectId: project.id });
    await c.follow(task.id, task.run.id);
    const gap = await c.conv(task.id);
    assert.equal(gap.messages.at(-1).parts.find(p => p.extension)?.extension?.missing, 'tabulate');
    await page.reload();
    await page.waitForSelector('#app-view:not([hidden])');
    await sidebar();
    if (await page.locator('.proj-item').first().getAttribute('aria-expanded') === 'false') await hit('.proj-item', '旅行手册');
    await hit('.conv-item', gap.title);
    await hit('.activity > summary');
    await hit('.tool-li button', '检查可用来源');
    await page.getByText(/仅添加到工作空间「旅行手册」/).waitFor();
    await shot('gap');
    await hit('.tool-li button', '确认添加并核验');
    await hit('.tool-li button', '回到原任务');
    assert.match(await page.inputValue('#input'), /核对已有产物/);
    await shot('resume');
    assert.deepEqual(errors, []);
  } catch (err) {
    await page.screenshot({ path: join(out, prefix + 'failure.png') }).catch(() => {});
    console.error((await page.locator('body').innerText()).slice(-520));
    throw err;
  } finally { await page.close(); await app.close(); await dirs.cleanup(); }
}
try { for (const mobile of [false, true]) await run(mobile); } finally { await browser.close(); }
