// PLAYWRIGHT_PATH, CHROME_BIN and E2E_OUT are optional. Only the fixture CLI sees the test accounts.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { client, makeDirs, startApp, until } from '../helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const out = process.env.E2E_OUT || await mkdtemp(join(tmpdir(), 'task-pool-'));
await mkdir(out, { recursive: true });
console.log(out);

async function profiles(root) {
  const accounts = [];
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  for (const i of [1, 2, 3, 4, 5, 6]) {
    const id = 'ws' + i;
    const dir = join(root, id);
    await mkdir(dir);
    const claims = { email: 'team@example.test', 'https://api.openai.com/auth': { chatgpt_account_id: id, chatgpt_plan_type: 'team' } };
    const marker = [encode({ alg: 'none' }), encode(claims), 'fixture'].join('.');
    const name = i === 6 ? 'Team-' + 'longname'.repeat(6) : 'Team-' + i;
    await writeFile(join(dir, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt', workspace_name: name,
      tokens: { id_token: marker, access_token: marker, refresh_token: 'fixture', account_id: id },
    }));
    const now = Math.floor(Date.now() / 1000);
    await writeFile(join(dir, 'fake-reset.json'), JSON.stringify({
      accountId: id, rateLimits: {
        primary: { usedPercent: i === 2 ? 99 : 10, windowDurationMins: 300, resetsAt: now + 3600 },
        secondary: { usedPercent: i === 2 ? 100 : 20, windowDurationMins: 10080, resetsAt: now + 36000 },
      },
    }));
    accounts.push({ id, dir, name });
  }
  return {
    durableRuns: false, codexBin: process.execPath, codexHome: accounts[0].dir, codexEmail: '',
    codexAccounts: accounts.slice(1),
    codexPrefixArgs: [fileURLToPath(new URL('../fixtures/fake-codex.mjs', import.meta.url))],
  };
}

async function exercise(browser, mobile) {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, await profiles(dirs.root));
  ctx.app.scheduler.stop();
  const viewport = mobile ? { width: 360, height: 780 } : { width: 1440, height: 900 };
  const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile, colorScheme: mobile ? 'light' : 'dark' });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 120)); });
  page.on('response', r => { if (r.status() >= 400) errors.push(r.status() + ' ' + new URL(r.url()).pathname); });
  const click = loc => mobile ? loc.tap() : loc.click();
  const hit = (selector, hasText) => click(page.locator(selector, { hasText }).first());
  const taskName = '每日研究简报';
  const open = async () => {
    await page.goto(ctx.origin);
    await page.waitForSelector('#input');
    if (mobile && !await page.locator('body.drawer-open').count()) await hit('#menu');
    if (!mobile) await page.locator('.proj-item').first().hover();
    await hit('.proj-more');
    await click(page.getByText('工作空间定时任务', { exact: true }));
    await hit('#tasks-dialog .dd-row-main', taskName);
    await page.waitForSelector('#tasks-body .kv');
  };
  const shot = async (what, selector) => {
    await page.locator(selector).first().evaluate(x => x.scrollIntoView({ block: 'center' }));
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(out, `${viewport.width}-${what}.png`), animations: 'disabled' });
    const layout = await page.evaluate(() => {
      const bad = [];
      const dlg = document.querySelector('#tasks-dialog');
      for (const el of [document.documentElement, dlg, ...dlg.querySelectorAll('.task-form,.task-pool,.task-pool *, .sheet-body, .field, .kv, .kv dd, .task-said')]) {
        if (!el.getClientRects().length) continue;
        const b = el.getBoundingClientRect();
        if (!b.height || b.left < -1 || b.right > innerWidth + 1 || el.clientWidth && el.scrollWidth > el.clientWidth + 2) bad.push(el.id || el.className || el.tagName);
      }
      const touch = matchMedia('(pointer:coarse) and (hover:none)').matches;
      let end = 0;
      for (const row of dlg.querySelectorAll('.task-pool .radio')) {
        const b = row.getBoundingClientRect();
        if (!b.width) continue;
        if (b.top < end || b.height < (touch ? 40 : 24)) bad.push('target size/overlap');
        if (row.querySelector('input').getBoundingClientRect().right > row.querySelector('span').getBoundingClientRect().left) bad.push('caption overlap');
        end = b.bottom;
      }
      return [touch, matchMedia('(pointer:fine) and (hover:hover)').matches, bad];
    });
    assert.deepEqual(layout, [mobile, !mobile, []]);
  };
  const toggle = () => hit('.task-pool > label');
  const account = i => hit('.task-pool fieldset label', 'Team-' + i);
  const edit = () => hit('#tasks-dialog button', '编辑');
  const save = () => hit('#tasks-body [type=submit]');
  try {
    const c = await client(ctx);
    const [name, value] = c.cookie.split('=');
    await page.context().addCookies([{ name, value, url: ctx.origin }]);
    await until(async () => (await c.api('GET', '/api/models')).runtimes.filter(r => r.poolEligible && r.models.length).length === 6, 'eligible accounts');
    const { project } = await c.api('POST', '/api/projects', { name: '内容创作' });
    const { task } = await c.api('POST', '/api/tasks', {
      name: taskName, prompt: 'echo 今日研究简报', cron: '0 9 * * *', projectId: project.id,
      runtime: 'codex', model: 'codex-test', effort: 'high', fallback: { runtime: 'codex:ws5' },
    });
    const current = async () => (await c.api('GET', '/api/tasks')).tasks.find(t => t.id === task.id);
    await open();
    await edit();
    assert.equal(await page.isChecked('#task-pool'), false);
    assert.equal(await page.inputValue('#task-fallback'), 'codex:ws5');
    await shot('fixed', '#task-pool');
    await toggle();
    assert.match(await page.locator('.task-pool').innerText(), /保存后将移除指定后备.*Team-5/);
    assert.match(await page.locator('label[for=task-runtime]').innerText(), /关闭自动选择/);
    assert.equal(await page.isVisible('#task-fallback'), false);
    await save();
    assert.match(await page.locator('.task-pool .sheet-error').innerText(), /至少/);
    assert.equal((await current()).fallback.runtime, 'codex:ws5');
    assert.equal(await page.locator('.task-pool fieldset input').count(), 6);
    await account(2);
    await account(4);
    await toggle();
    assert.equal(await page.inputValue('#task-fallback'), 'codex:ws5');
    await toggle();
    await page.selectOption('#task-model', '');
    await save();
    assert.match(await page.locator('.task-pool .sheet-error').innerText(), /模型/);
    await page.selectOption('#task-model', 'codex-test');
    await page.selectOption('#task-effort', '');
    await save();
    assert.match(await page.locator('.task-pool .sheet-error').innerText(), /推理强度/);
    await page.selectOption('#task-effort', 'high');
    await shot('pool', '.task-pool');
    await save();
    await page.locator('#tasks-body dt', { hasText: '按额度调度' }).waitFor();
    const pooled = await current();
    assert.deepEqual(pooled.accountPool, ['codex:ws2', 'codex:ws4']);
    assert.ok(!pooled.fallback && !pooled.poolIdentities);
    assert.equal(pooled.effort, 'high');
    await open();
    const cfg = await page.locator('#tasks-body .kv').innerText();
    assert.match(cfg, /Team-2.*Team-4/);
    assert.doesNotMatch(cfg, /Team-1|Team-5/);
    await shot('detail', '#tasks-body .kv');
    await hit('#tasks-body button', '立即运行');
    const completed = await until(async () => {
      const t = await current();
      return t.lastStatus === 'done' && t;
    }, 'pooled run');
    const reply = await c.reply(completed.lastConversationId);
    assert.equal(reply.account, 'ws4');
    assert.equal(reply.requested.model, 'codex-test');
    assert.equal(reply.requested.effort, 'high');
    const { runs } = await c.api('GET', `/api/tasks/${task.id}/runs`);
    assert.equal(runs.length, 1);
    assert.match(runs[0].poolDecision, /Team-4.*90%.*80%/);
    await page.locator('.task-said', { hasText: runs[0].poolDecision }).first().waitFor();
    await page.locator('#toast').waitFor({ state: 'hidden' });
    await shot('run', '.task-said');
    await edit();
    assert.equal(await page.locator('.task-pool fieldset :checked').count(), 2);
    await account(2);
    await save();
    await page.locator('#tasks-body dt', { hasText: '按额度调度' }).waitFor();
    assert.deepEqual((await current()).accountPool, ['codex:ws4']);
    await edit();
    await page.fill('#task-prompt', 'echo 今日研究简报，附来源。');
    await save();
    await page.locator('#tasks-body dt', { hasText: '按额度调度' }).waitFor();
    assert.deepEqual((await current()).accountPool, ['codex:ws4']);
    await edit();
    await toggle();
    await page.selectOption('#task-fallback', 'codex:ws5');
    await save();
    await page.locator('#tasks-body dt', { hasText: '额度用完时改用' }).waitFor();
    const reverted = await current();
    assert.ok(!reverted.accountPool);
    assert.equal(reverted.fallback.runtime, 'codex:ws5');
    assert.deepEqual(errors, []);
    console.log(viewport.width, 'fixed, pool, explicit settings, reload, weekly guard, run, history, membership, revert and geometry OK');
  } catch (err) {
    console.error(errors);
    await page.screenshot({ path: join(out, `${viewport.width}-error.png`) });
    throw err;
  } finally {
    await page.close();
    await ctx.app.close();
    await dirs.cleanup();
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: ['--disable-gpu'] });
try {
  await exercise(browser, true);
  await exercise(browser, false);
} finally {
  await browser.close();
}
