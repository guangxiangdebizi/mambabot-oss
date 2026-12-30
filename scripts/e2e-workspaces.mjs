#!/usr/bin/env node
// Two independent instances, incl. TLS on the browser and the server-to-server connection.
// Needs OpenSSL and Playwright. No live account, data directory or system trust change.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { X509Certificate, createHash } from 'node:crypto';
import { client, makeDirs, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const out = process.argv[2];
if (out) await mkdir(out, { recursive: true });
const base = await makeDirs();
const key = join(base.root, 'key.pem');
const cert = join(base.root, 'test.pem');
const ssl = process.env.OPENSSL_BIN || (process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/openssl.exe' : 'openssl');
execFileSync(ssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=a.test',
  '-addext', 'subjectAltName=DNS:a.test,DNS:b.test', '-keyout', key, '-out', cert], { stdio: 'ignore' });
const creds = { key: await readFile(key), cert: await readFile(cert) };
const testPin = createHash('sha256').update(new X509Certificate(creds.cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || undefined,
  args: ['--disable-gpu', '--no-proxy-server', '--ignore-certificate-errors-spki-list=' + testPin, '--host-resolver-rules=MAP a.test 127.0.0.1, MAP b.test 127.0.0.1'],
});
async function instance(host, origin) {
  const dirs = await makeDirs();
  const workspaceTransport = {
    resolve: async () => [{ address: '1.1.1.1', family: 4 }],
    post: (url, opts, cb) => {
      assert.equal(url.origin, origin);
      return https.request(url, { ...opts, ca: creds.cert, lookup: (_, options, done) => done(null, '127.0.0.1', 4) }, cb);
    },
  };
  const ctx = await startApp(dirs, { allowedHosts: [host, '127.0.0.1'], cookieSecure: true, workspaceTransport });
  const server = https.createServer(creds, (req, res) => ctx.app.server.emit('request', req, res));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { ...ctx, url: 'https://' + host + ':' + server.address().port, async close() {
    server.close();
    server.closeAllConnections();
    await ctx.app.close();
    await dirs.cleanup();
  } };
}

async function run(width, height, touch) {
  const a = await instance('a.test');
  const b = await instance('b.test', a.url);
  const contexts = [];
  const errors = [];
  const shot = async (page, label, scope = page) => {
    await page.waitForTimeout(250);
    const check = await scope.locator('body').evaluate((body) => {
      const doc = body.ownerDocument;
      const win = doc.defaultView;
      const box = [...doc.querySelectorAll('dialog[open]')].at(-1) || body;
      const bad = [];
      if (doc.documentElement.scrollWidth > win.innerWidth + 1) bad.push('page scroll');
      for (const e of box.querySelectorAll('.jt-workspace-actions, .jt-mount, .jt-host, .jt-talk-actions, .jt-tabs, .jt-deadline, .jt-admin-form, .jt-entry, .jt-about-head, .jt-who-acts, .jt-invite-row, .jt-option, .jt-prefs, .jt-chat-row, .jt-search, .jt-msg-head, .jt-live-reader .jt-text, .jt-can')) {
        if (!e.getClientRects().length) continue;
        const bounds = e.getBoundingClientRect();
        if (bounds.left < -1 || bounds.right > win.innerWidth + 1 || e.scrollWidth > e.clientWidth + 2) bad.push(e.className);
        const boxes = [];
        for (const c of e.children) {
          const r = c.getBoundingClientRect();
          if (!r.width) continue;
          if (r.width < 1 || r.height < 1 || c.matches('button,select,input') && (r.height < 24 || c.scrollWidth > c.clientWidth + 2)) bad.push(c.className || c.tagName);
          if (boxes.some((p) => r.left < p.right - 1 && r.right > p.left + 1 && r.top < p.bottom - 1 && r.bottom > p.top + 1)) bad.push('overlap ' + c.className);
          boxes.push(r);
        }
      }
      return bad;
    });
    if (out) await page.screenshot({ path: join(out, width + '-' + label + '.png'), maskColor: '#b9c8c5', mask: [page.locator('.jt-link input:visible, .jt-join textarea:visible')] });
    assert.deepEqual(check, [], label + ': ' + check.join(', '));
    console.log(width, label);
  };
  const tab = async (site, owner = true) => {
    const context = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch, permissions: ['clipboard-read', 'clipboard-write'] });
    contexts.push(context);
    const p = await context.newPage();
    p.setDefaultTimeout(30000);
    p.on('pageerror', (err) => errors.push(err.message));
    p.on('console', (msg) => { if (msg.type() === 'error' && !/Failed to load resource/.test(msg.text())) errors.push(msg.text().slice(0, 100)); });
    p.on('response', (r) => {
      const path = new URL(r.url()).pathname;
      if (r.status() >= 400 && !(r.status() === 401 && path === '/api/team/me') && !(r.status() === 410 && path.startsWith('/api/mounts/'))) errors.push([path, r.status()]);
    });
    await p.goto(site.url);
    if (owner) {
      await p.fill('#password', site.password);
      await press(p.locator('#login-submit'));
      await p.waitForSelector('#app-view:not([hidden])');
    }
    return p;
  };
  const press = (l) => touch ? l.tap() : l.click();
  const click = (page, q) => press(page.locator(q).first());
  const byText = (p, label) => press(p.getByRole(['文件', '对话', '讨论', '管理', '任务', '成员', '设置'].includes(label) ? 'radio' : 'button', { name: label, exact: true }).first());
  const drawer = async (p) => {
    if (touch) { await click(p, '#menu'); await p.waitForTimeout(300); }
  };
  try {
    const A = await client(a);
    const B = await client(b);
    const name = '游戏开发 · 关卡与场景协作';
    const { project } = await A.api('POST', '/api/projects', { name });
    const seedChat = async (title) => {
      const conv = await a.app.store.create();
      conv.title = title;
      conv.projectId = project.id;
      conv.messages = [{ id: 'one', role: 'user', parentId: null, parts: [{ type: 'text', text: '第一关的入口放在哪里？' }] }];
      conv.leafId = 'one';
      await a.app.store.saveNow(conv);
      return conv;
    };
    const CHATS = '这个空间里的对话对成员可见';
    const chat = await seedChat('第一关的场景设计');
    await seedChat('内部成本记录');
    await writeFile(join(project.dir, '方案.md'), 'Shared source');
    await A.api('POST', '/api/projects', { name: '私人事项' });
    await B.api('POST', '/api/projects', { name: '个人项目' });
    const owner = await tab(a);
    const partner = await tab(b);
    const modes = await owner.evaluate(() => ['(pointer: coarse)', '(hover: none)', '(pointer: fine)', '(hover: hover)'].map((q) => matchMedia(q).matches));
    console.log(width, 'coarse/none/fine/hover', modes);
    assert.deepEqual(modes, [touch, touch, !touch, !touch]);
    await drawer(owner);
    await click(owner, '[aria-label="邀请访客与管理访问"]');
    await shot(owner, 'invite-list');
    await byText(owner.locator('dialog.jt-form'), name);
    await owner.waitForSelector('#jt-name');
    await shot(owner, 'new-guest');
    assert.equal(await owner.inputValue('.jt-invite [aria-label="权限"]'), 'viewer');
    await owner.fill('#jt-name', '外部协作者');
    await click(owner, '.jt-invite [type=submit]');
    await owner.waitForSelector('.jt-link input');
    await shot(owner, 'issued');
    const copy = async () => {
      await byText(owner, '复制邀请码');
      const code = await owner.inputValue('.jt-link input');
      assert.ok(code.startsWith('MB1.'));
      return code;
    };
    const code = await copy();
    await drawer(partner);
    await byText(partner, '添加工作空间');
    await partner.fill('dialog.jt-form textarea', code);
    await byText(partner, '查看邀请');
    await partner.waitForSelector('.jt-summary:visible');
    await shot(partner, 'preview');
    await byText(partner, '确认加入');
    const frame = partner.frameLocator('.jt-mounted iframe');
    const wait = (p, q, text) => p.locator(q).filter({ hasText: text }).first().waitFor({ state: 'visible' });
    await wait(frame, '#role', '只读');
    assert.equal(new URL(partner.url()).origin, b.url);
    assert.equal(await frame.locator('.jt-add').count(), 0);
    await byText(frame, '文件');
    await wait(frame, '.jt-list', '方案.md');
    await shot(partner, 'read-only', frame);
    await byText(frame, '对话');
    await wait(frame, '.jt-can', '主人还没有对你开放');
    assert.equal(await frame.locator('.jt-live-link').count(), 0);
    await shot(partner, 'chats-closed', frame);
    await click(partner, '[aria-label="关闭工作空间"]');
    await partner.reload();
    await partner.waitForSelector('#app-view:not([hidden])');
    await drawer(partner);
    await partner.waitForSelector('.jt-mount');
    await shot(partner, 'sidebar');
    await click(partner, '.jt-mount');
    await wait(frame, '#role', '只读');
    const role = owner.locator('[aria-label="外部协作者 的权限"]');
    await role.selectOption('editor');
    await wait(frame, '#role', '读写');
    await byText(frame, '新建任务');
    await frame.locator('dialog.jt-form input').fill('验收关卡');
    await click(frame, 'dialog.jt-form [type=submit]');
    await wait(frame, '.jt-task-title', '验收关卡');
    await byText(owner, '任务');
    await wait(owner, '.jt-task-title', '验收关卡');
    await byText(frame, '讨论');
    await byText(frame, '发消息');
    await frame.locator('dialog.jt-form textarea').fill('关卡设计已提交，等你验收。');
    await click(frame, 'dialog.jt-form [type=submit]');
    await byText(owner, '讨论');
    await wait(owner, '.jt-post', '关卡设计');
    await shot(partner, 'discussion', frame);
    await byText(owner, '成员');
    await role.selectOption('manager');
    await click(owner, '#confirm-ok');
    await wait(frame, '#role', '空间管理员');
    await byText(frame, '管理');
    await shot(partner, 'manager', frame);
    await owner.fill('#jt-name', '临时参观');
    await click(owner, '.jt-invite [type=submit]');
    await wait(owner, '.jt-link', '临时参观');
    const visiting = await copy();
    const visitor = await tab(a, false);
    await click(visitor, '.jt-visit');
    await visitor.fill('.jt-entry input', visiting);
    await byText(visitor, '查看邀请');
    await byText(visitor, '进入项目');
    await wait(visitor, '#role', '只读');
    await shot(visitor, 'direct');
    await byText(owner, '设置');
    const panel = owner.locator('#team-body');
    await panel.getByLabel(CHATS, { exact: true }).selectOption('all');
    await panel.getByLabel('成员自己的 AI 默认能做什么').selectOption('read');
    await click(panel, '.jt-extra summary');
    await panel.getByLabel('内部成本记录').selectOption('exclude');
    await shot(owner, 'controls');
    await byText(panel, '保存协作设置');
    await click(owner, '#confirm-ok');
    await byText(frame, '对话');
    await byText(visitor, '对话');
    await wait(frame, '.jt-live-link', chat.title);
    await wait(visitor, '.jt-live-link', chat.title);
    assert.equal(await frame.locator('.jt-live-link').count(), 1);
    await frame.getByLabel('搜索标题和正文').fill('第一关的入口');
    await byText(frame, '搜索');
    await wait(frame, '.jt-excerpt', '第一关的入口');
    await shot(partner, 'chats', frame);
    await click(frame, '.jt-live-link');
    await wait(frame, '.jt-live-reader', '第一关的入口');
    chat.messages.push({ id: 'two', parentId: 'one', role: 'assistant', status: 'done', parts: [{ type: 'text', text: '入口放在灯塔旁，沿石阶向上。' }] });
    chat.leafId = 'two';
    await A.api('PATCH', '/api/conversations/' + chat.id, { title: chat.title + ' · 已更新' });
    await wait(frame, '.jt-live-reader', '灯塔旁');
    await shot(partner, 'live', frame);
    await A.api('POST', '/api/conversations/' + chat.id + '/messages', { parentId: chat.leafId, text: '接着说明第二关的入口' });
    await a.app.runs.active.get(chat.id)?.donePromise;
    assert.equal((await A.reply(chat.id)).status, 'done');
    await wait(frame, '.jt-live-reader', '你好，世界');
    await click(frame, '.jt-live-reader .jt-guide');
    await frame.locator('dialog.jt-form input').fill('核验第二关入口');
    await click(frame, 'dialog.jt-form [type=submit]');
    await wait(frame, '.jt-live-reader', '你好，世界');
    await byText(frame, '任务');
    await press(frame.locator('.jt-task-main').filter({ hasText: '核验第二关入口' }));
    await frame.getByLabel('指派 Issue').selectOption('owner');
    await wait(frame, '.jt-task-sub', '主人');
    await byText(frame, '评论');
    await frame.locator('dialog.jt-form textarea').fill('请看关联的原消息。');
    await click(frame, 'dialog.jt-form [type=submit]');
    await wait(frame, '.jt-task-more', '请看关联');
    await shot(partner, 'issue', frame);
    await byText(frame, '查看原消息');
    await wait(frame, '.jt-live-reader', '你好，世界');
    await byText(owner, '成员');
    await click(owner, '.jt-people li .jt-who button:nth-of-type(2)');
    await owner.locator('dialog.jt-form [aria-label="能看哪些对话内容"]').selectOption('none');
    await owner.locator('dialog.jt-form [aria-label="成员自己的 AI"]').selectOption('off');
    await shot(owner, 'override');
    await byText(owner, '保存权限');
    await frame.locator('.jt-live-reader').waitFor({ state: 'detached' });
    await wait(visitor, '.jt-live-link', '已更新');
    await click(frame, '#more');
    await press(frame.getByText('我的空间设置', { exact: true }));
    await frame.getByLabel('默认打开').selectOption('discussion');
    await shot(partner, 'preferences', frame);
    await byText(frame, '保存偏好');
    await click(partner, '[aria-label="关闭工作空间"]');
    await drawer(partner);
    await click(partner, '.jt-mount');
    await wait(frame, '.jt-post', '关卡设计');
    assert.equal(await frame.locator('.jt-live-link').count(), 0);
    await byText(owner, '设置');
    assert.equal(await panel.getByLabel(CHATS, { exact: true }).inputValue(), 'all');
    await panel.getByLabel(CHATS, { exact: true }).selectOption('manual');
    await byText(panel, '保存协作设置');
    await visitor.locator('.jt-live-link').waitFor({ state: 'detached' });
    await byText(owner, '成员');
    await click(owner, '[aria-label="移除外部协作者"]');
    await click(owner, '#confirm-ok');
    await wait(frame, '#gate', '撤销');
    await shot(partner, 'revoked', frame);
    await click(partner, '.jt-mounted .jt-host .btn');
    await click(partner, '#confirm-ok');
    await partner.locator('.jt-mount').waitFor({ state: 'detached' });
    await owner.locator('.jt-until').first().click();
    const expiry = owner.locator('dialog.jt-form .jt-deadline');
    await expiry.locator('select').selectOption('custom');
    const local = new Date(Date.now() + 4000);
    await expiry.locator('input').fill(new Date(+local - local.getTimezoneOffset() * 60000).toISOString().slice(0, 19));
    await byText(owner, '保存期限');
    await wait(visitor, '#gate', '期限已到');
    await shot(visitor, 'expired');
    await click(owner, '#team-dialog [data-close]');
    await drawer(owner);
    await click(owner, `.proj-more[data-project="${project.id}"]`);
    await press(owner.locator('#menu-pop .menu-item').filter({ hasText: '项目设置与指令' }));
    await byText(owner, '协作设置 · 对话共享与成员 AI');
    await wait(panel, '.jt-prefs', '成员自己的 AI 默认能做什么');
    assert.equal(await panel.getByLabel(CHATS, { exact: true }).inputValue(), 'manual');
    await shot(owner, 'project-settings');
    await click(owner, '#team-dialog [data-close]');
    await click(owner, '#project-config-dialog [data-close]');
    if (touch && !(await owner.locator('body.drawer-open').count())) await drawer(owner);
    await click(owner, '[aria-label="邀请访客与管理访问"]');
    await click(owner, '.jt-admins summary');
    await byText(owner, '邀请实例管理员');
    await shot(owner, 'admin-confirm');
    await owner.fill('.jt-admin-form input[type=text]', '管理员测试');
    await owner.fill('.jt-admin-form input[type=password]', a.password);
    await click(owner, '.jt-admin-form input[type=checkbox]');
    await click(owner, '.jt-admin-form [type=submit]');
    const adminLink = await owner.inputValue('.jt-admins .jt-link input');
    const admin = await tab(a, false);
    await admin.goto(adminLink);
    await byText(admin, '以实例管理员身份登录');
    await admin.waitForSelector('#app-view:not([hidden])');
    await drawer(admin);
    await wait(admin, '.jt-workspace-actions', '实例管理员');
    await byText(owner, '撤销');
    const [ended] = await Promise.all([
      owner.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().includes('/api/administrators/')),
      click(owner, '#confirm-ok'),
    ]);
    assert.equal(ended.status(), 200);
    await admin.reload();
    await admin.waitForSelector('#login-view:not([hidden])');
    assert.deepEqual(errors, []);
    console.log(width, 'workspace E2E passed');
  } catch (err) {
    console.error('workspace step failed:', err.name, err.message.split('\n')[0].split('{')[0]);
    for (const [i, context] of contexts.entries()) {
      const page = context.pages()[0];
      if (out && page) await page.screenshot({ path: join(out, width + '-error-' + i + '.png'), mask: [page.locator('.jt-link input, input[type=password], .jt-form textarea, .jt-entry input')] }).catch(() => {});
    }
    console.error('page errors', errors);
    throw err;
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
    await Promise.all([a.close(), b.close()]);
  }
}
try {
  await run(1440, 900, false);
  await run(390, 844, true);
  await run(360, 780, true);
} finally {
  await browser.close();
  await base.cleanup();
}
