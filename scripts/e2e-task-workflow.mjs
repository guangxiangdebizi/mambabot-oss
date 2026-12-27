// Run with PLAYWRIGHT_PATH set to playwright or playwright-core. Only a temporary app is used.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { login, makeDirs, request, startApp, until } from '../test/helpers.js';

process.env.TZ = 'Asia/Shanghai';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const out = process.env.E2E_OUT || join(tmpdir(), 'mambabot-workflow-e2e');
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined });

async function exercise(mobile, timezoneId) {
  const dirs = await makeDirs();
  const codex = fileURLToPath(new URL('../test/fixtures/fake-codex.mjs', import.meta.url));
  await mkdir(join(dirs.root, 'codex-home'), { recursive: true });
  const ctx = await startApp(dirs, { localPlanner: true, durableRuns: false, codexBin: process.execPath, codexPrefixArgs: [codex], codexHome: join(dirs.root, 'codex-home') });
  ctx.app.scheduler.stop();
  const cookie = await login(ctx.port, ctx.password);
  const api = async (path, body) => {
    const r = await request(ctx.port, body ? 'POST' : 'GET', '/api/' + path, { cookie, body });
    assert.ok(r.status < 300, path + ': ' + r.status + ' ' + r.text);
    return r.json;
  };
  const name = (mobile ? 'touch' : 'desktop') + (timezoneId === process.env.TZ ? '-local' : '-away');
  const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
  const page = await browser.newPage({ viewport, timezoneId, hasTouch: mobile, isMobile: mobile });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', (r) => { if (r.status() >= 400 && !r.url().endsWith('/api/me')) errors.push(r.status() + ' ' + new URL(r.url()).pathname); });
  const click = (loc) => mobile ? loc.tap() : loc.click();
  const hit = (selector, hasText) => click(page.locator(selector, { hasText }).first());
  const openSidebar = async () => { if (mobile && !await page.locator('body.drawer-open').count()) await hit('#menu'); };
  const shot = async (tag) => {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(out, name + '-' + tag + '.png'), animations: 'disabled' });
    const bad = await page.evaluate(() => {
      const dlg = [...document.querySelectorAll('dialog[open]')].at(-1);
      const elements = [document.documentElement, dlg, ...dlg.querySelectorAll('.sheet-body,.dd-detail,.task-form,.dl-sched-sec,.sched-preview,.field,select,.dd-detail-meta,.tasks-bar')];
      return elements.filter((x) => x.clientWidth && (x.scrollWidth > x.clientWidth + 2 || x.getBoundingClientRect().right > innerWidth + 2 || x.getBoundingClientRect().left < -2)).map((x) => x.id || x.className || x.tagName);
    });
    assert.deepEqual(bad, [], name + '-' + tag + ': ' + bad);
  };
  try {
    await until(async () => (await api('models')).runtimes.find((r) => r.id === 'codex')?.models.length, 'codex models');
    await ctx.app.catalog.probing;
    const { project } = await api('projects', { name: '内容创作' });
    const { task } = await api('tasks', { name: '采集行业动态', prompt: 'echo {{input.topic}}', dynamicPrompt: true, scheduleKind: 'webhook', projectId: project.id });
    await api('snippets', { name: '研究摘要', text: '概括{{input.主题}}，列出{{input.主题}}的来源' });
    await page.goto(ctx.origin);
    await page.fill('#password', ctx.password);
    await hit('#login-submit');
    await page.waitForSelector('#app-view:not([hidden])');
    assert.equal(await page.evaluate(() => matchMedia('(pointer:coarse) and (hover:none)').matches), mobile);
    await page.fill('#input', '/p 研究摘要');
    await hit('.slash-opt', '研究摘要');
    await page.fill('.snippet-inputs input', '航天');
    assert.equal(await page.locator('.snippet-inputs input').count(), 1);
    await shot('snippet');
    await hit('.snippet-inputs button', '插入指令');
    await page.waitForFunction(() => document.querySelector('#input').value === '概括航天，列出航天的来源');
    await openSidebar();
    if (!mobile) await page.locator('.proj-item').first().hover();
    await hit('.proj-more');
    await click(page.getByText('工作空间定时任务', { exact: true }));
    await page.waitForSelector('#task-scope');
    assert.equal(await page.inputValue('#task-scope'), project.id);
    assert.equal(await page.evaluate(() => matchMedia('(pointer:fine) and (hover:hover)').matches), !mobile);
    await hit('.tasks-bar button');
    await page.fill('#task-name', '整理成简报');
    await page.fill('#task-prompt', '根据以下材料写简报，保留来源。\n');
    assert.equal(await page.isChecked('#task-require-ok'), false);
    await hit('#task-require-ok');
    await hit('#task-dynamic');
    await hit('.flow-fields button', '上游结果');
    await hit('.sched [data-mode=after]');
    await page.selectOption('#task-parent', task.id);
    await page.locator('#task-variables').evaluate(x => x.scrollIntoView({block:'center'}));
    await shot('after');
    // The backup: hidden fields until one is chosen, never the task's own service.
    assert.equal(await page.locator('#task-fallback-model').isVisible(), false);
    assert.equal(await page.locator('#task-fallback option[value=claude]').count(), 0);
    await page.selectOption('#task-fallback', 'codex');
    await page.selectOption('#task-fallback-model', 'codex-test');
    await page.selectOption('#task-fallback-effort', 'high');
    await page.locator('#task-fallback-effort').evaluate(x => x.scrollIntoView({block:'center'}));
    await shot('fallback');
    await hit('#tasks-body [type=submit]');
    await hit('#tasks-dialog .dd-row-main', '整理成简报');
    await page.locator('.dd-detail-meta', {hasText:'采集行业动态'}).waitFor();
    await page.locator('.kv dt', {hasText:'额度用完时改用'}).evaluate(x => x.scrollIntoView({block:'center'}));
    assert.match(await page.locator('.kv dt:has-text("额度用完时改用") + dd').innerText(), /Codex Test · 高/);
    assert.match(await page.locator('.kv').innerText(), /仅在 AI 明确报告完成后执行/);
    await shot('detail');
    await hit('#tasks-dialog button', '编辑');
    assert.equal(await page.inputValue('#task-parent'), task.id);
    assert.equal(await page.isChecked('#task-require-ok'), true);
    assert.deepEqual([await page.inputValue('#task-fallback'), await page.inputValue('#task-fallback-model'), await page.inputValue('#task-fallback-effort')], ['codex', 'codex-test', 'high']);
    assert.ok((await page.inputValue('#task-prompt')).includes('{{upstream.output}}'));
    await hit('#tasks-back');
    await hit('#tasks-back');
    await hit('#tasks-dialog .dd-row-main', '采集行业动态');
    await hit('#tasks-body button', 'n8n / Webhook');
    await shot('hook');
    await hit('#tasks-back');
    await hit('#tasks-body button', '立即运行');
    await page.fill('#task-input', '{"topic":"新能源"}');
    await shot('run');
    await hit('#tasks-body button', '立即运行');
    const child = await until(async () => (await api('tasks')).tasks.find(t => t.afterTaskId === task.id && t.lastStatus === 'done'), 'task chain');
    const conv = ctx.app.store.get(child.lastConversationId);
    assert.match(conv.messages[0].parts[0].text, /echo:echo 新能源/);
    await hit('#tasks-back');
    await hit('#tasks-dialog .dd-row-main', '整理成简报');
    await page.locator('#tasks-body .dd-row-sub', {hasText:'接力'}).waitFor();
    await shot('done');

    // The same upstream task can finish without reporting ok. Once opted in, stop there.
    await hit('#tasks-back');
    await hit('#tasks-dialog .dd-row-main', '采集行业动态');
    await hit('#tasks-dialog button', '编辑');
    await hit('#task-require-ok');
    await shot('require-ok');
    await hit('#tasks-body [type=submit]');
    await hit('#tasks-body button', '立即运行');
    await page.fill('#task-input', '{"topic":"第二次"}');
    await hit('#tasks-body button', '立即运行');
    await until(async () => (await api('tasks')).tasks.find(t => t.id === task.id)?.lastHandoffSkipped, 'guarded handoff');
    await page.locator('#tasks-body .dd-badge', { hasText: '未接力' }).first().waitFor();
    assert.equal(ctx.app.scheduler.runsFor(child.id).length, 1);
    await shot('skipped');
    assert.deepEqual(errors, []);
    console.log(name, 'passed');
  } catch (err) {
    await page.screenshot({ path: join(out, name + '-error.png') });
    console.error(name, errors);
    throw err;
  } finally {
    await page.close();
    await ctx.app.close();
    await dirs.cleanup();
  }
}

try {
  for (const mobile of [true, false]) {
    await exercise(mobile, 'Asia/Shanghai');
  }
} finally {
  await browser.close();
}
