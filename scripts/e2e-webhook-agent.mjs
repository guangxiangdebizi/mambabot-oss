#!/usr/bin/env node
// Agents on other platforms (外部智能体) in a real browser, on two phones (one dark) and a desktop, against
// a server that answers as the help page of 飞书 aily says (test/fixtures/fake-feishu.mjs). One is added in
// Settings and tried; a chat asks before the first message leaves and then says what became of each; a
// task keeps its own; one that is removed is said to be gone, and nothing goes elsewhere.
//   node scripts/e2e-webhook-agent.mjs [folder for screenshots]     (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { client, makeDirs, startApp } from '../test/helpers.js';
import { ANSWERS, TASK_ID, fakeFeishu } from '../test/fixtures/fake-feishu.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const shots = process.argv[2] || '';
const phone = { isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const SIZES = {
  '360x780': { viewport: { width: 360, height: 780 }, ...phone },
  '390x844': { viewport: { width: 390, height: 844 }, ...phone, colorScheme: 'dark' },
  '1440x900': { viewport: { width: 1440, height: 900 } },
};
let failed = 0;

async function shard(browser, size) {
  const touch = size !== '1440x900';
  const feishu = await fakeFeishu();
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, { agentTransport: feishu.transport, maxRuns: 6 });
  const c = await client(ctx);
  const at = feishu.trigger('echo');
  const [name, value] = c.cookie.split('=');
  const context = await browser.newContext(SIZES[size]);
  context.setDefaultTimeout(6000);
  await context.addCookies([{ name, value, url: ctx.origin }]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // A form that is refused (400) and the question before a message leaves (409) are reported by the browser itself.
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 4(00|09)/.test(m.text())) errors.push(m.text()); });
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${size} ${what}${ok || got === '' ? '' : ` (got ${JSON.stringify(got)})`}`); };
  const press = (target) => { const n = typeof target === 'string' ? page.locator(target).first() : target; return touch ? n.tap() : n.click(); };
  const text = (sel) => page.locator(sel).last().innerText();
  /** What leaves the screen and, of these pages' own controls on a touch screen, what is too low to be hit. */
  const misfits = (scope) => page.evaluate(({ scope: s, touch: t }) => {
    const out = document.documentElement.scrollWidth > innerWidth ? [`page ${document.documentElement.scrollWidth} wide`] : [];
    for (const n of document.querySelectorAll(`${s}, ${s} *`)) {
      if (!n.getClientRects().length) continue;
      const r = n.getBoundingClientRect();
      const what = `${n.tagName} ${n.className} ${n.textContent.trim().slice(0, 14)}`;
      if (r.right > innerWidth + 1 || r.left < -1) out.push(`${what}: ${Math.round(r.left)}-${Math.round(r.right)}`);
      if (t && n.matches('button, a, input:not([type="checkbox"]), textarea, summary, label:has(input)') && r.height < 43.5) out.push(`${what}: ${Math.round(r.height)} high`);
    }
    return [...new Set(out)];
  }, { scope, touch: touch && scope.startsWith('.agent') });
  const shot = async (n, scope) => {
    if (shots) await page.screenshot({ path: path.join(shots, `${n}-${size}.png`), animations: 'disabled' });
    if (!scope) return;
    const bad = await misfits(scope);
    check(`${n} fits`, !bad.length, bad);
  };
  const form = page.locator('.agent-form');
  const say = async (words) => { await page.fill('#input', words); await press('#send'); };
  const lastReply = () => page.locator('article.msg:not(.msg-user)').last();
  const pick = async (id) => { await press('#model-btn'); await press(`#runtime-list [data-runtime="${id}"]`); if (await page.isVisible('#model-pop')) await page.keyboard.press('Escape'); };
  const newChat = async () => { await page.evaluate(() => { location.hash = ''; }); await page.waitForFunction(() => !document.querySelector('article.msg')); };

  try {
    await page.goto(`${ctx.origin}/`);
    await page.waitForFunction(() => document.querySelector('#model-btn-name').textContent.trim());

    // Added in Settings, with the steps for its kind above the fields.
    if (touch) await press('#menu');
    await press('#account-btn');
    await press(page.locator(touch ? '#settings-body .set-dir-row' : '#settings-nav .set-nav-item', { hasText: 'AI 服务与记忆' }));
    await page.locator('#settings-dialog .dd-row-main', { hasText: '外部智能体' }).scrollIntoViewIfNeeded();
    await shot('00-settings');
    await press(page.locator('#settings-dialog .dd-row-main', { hasText: '外部智能体' }));
    await press(page.locator('#settings-dialog .dd-row-main', { hasText: '飞书 aily 智能体' }));
    await page.waitForSelector('.agent-form');
    await shot('01-form', '.agent-form');
    await form.getByLabel('组织（选填）').fill('公司');
    await form.getByLabel('名称').fill('日报助手');
    await form.getByLabel('Webhook 地址').fill(at.url);
    await press(page.getByRole('button', { name: '添加', exact: true }));
    await page.waitForSelector('.agent-form .form-error:not([hidden])');
    check('says which field is missing', /令牌/.test(await text('.agent-form .form-error')), await text('.agent-form .form-error'));
    await shot('02-form-error', '.agent-form');
    await form.getByLabel('Bearer Token').fill(at.token);
    await press(page.getByRole('button', { name: '添加', exact: true }));
    await page.waitForSelector('.agent-page');
    await page.locator('.agent-page').evaluate((n) => { n.closest('.sheet-body, .settings-body, .dd-stage')?.scrollTo(0, 0); });
    await shot('03-saved', '.agent-page');
    const { agents: [agent] } = await c.api('GET', '/api/webhook-agents');
    check('it is kept', agent?.label === '飞书 · 公司 · 日报助手' && agent.hasToken, agent);
    check('neither address nor token come back to the page', !(await page.content()).includes(at.token) && !(await page.content()).includes(at.url.split('/').at(-1)));
    await press(page.getByRole('button', { name: '发送一条测试' }));
    await page.waitForSelector('.agent-test .agent-card');
    await page.locator('.agent-test').scrollIntoViewIfNeeded();
    await shot('04-test', '.agent-test');
    check('a test is really sent, and its answer shown', /收到：MambaBot 发的测试/.test(await text('.agent-test-text')) && feishu.requests.length === 1);
    await press('#settings-dialog [data-close]');

    // Picked like any other service; no model, no effort, no quota.
    await press('#model-btn');
    await page.waitForSelector(`#runtime-list [data-runtime="${agent.runtime}"]`);
    await page.locator(`#runtime-list [data-runtime="${agent.runtime}"]`).scrollIntoViewIfNeeded();
    check('no quota is claimed', /额度：未知/.test(await text(`#runtime-list [data-runtime="${agent.runtime}"]`)));
    await shot('05-menu');
    await press(`#runtime-list [data-runtime="${agent.runtime}"]`);
    if (!await page.isVisible('#model-pop')) await press('#model-btn');
    check('neither model nor effort to choose', !await page.isVisible('#model-list') && !await page.isVisible('#effort-seg'));
    await shot('06-picked');
    await page.keyboard.press('Escape');
    check('the header names it', (await text('#model-btn')).includes('日报助手'), await text('#model-btn'));

    // Asked before the first message leaves; not sent when the owner thinks better of it.
    await say('写一份今天的日报');
    await page.waitForSelector('.agent-ask[open]');
    const asked = await text('.agent-ask');
    check('the question shows target and content', ['飞书 · 公司 · 日报助手', 'tenant.feishu.cn', '写一份今天的日报'].every((s) => asked.includes(s)), asked);
    await shot('07-ask', '.agent-ask');
    await press(page.locator('.agent-ask').getByRole('button', { name: '取消' }));
    await page.waitForFunction(() => document.querySelector('#input').value === '写一份今天的日报');
    check('nothing left', feishu.requests.length === 1);
    check('no error is made of it', !await page.isVisible('#composer-error'), await page.locator('#composer-error').innerText().catch(() => ''));
    await press('#send');
    await press('.agent-ask-quiet');
    await press(page.locator('.agent-ask').getByRole('button', { name: '发送' }));
    await lastReply().getByText('收到：写一份今天的日报').waitFor();
    await shot('08-answer', '.agent-card');
    check('exactly the text went out', feishu.requests.at(-1).text === '{"input":"写一份今天的日报"}', feishu.requests.at(-1).text);
    await say('再短一点');
    await lastReply().getByText('收到：再短一点').waitFor();
    check('not asked again in this chat', !await page.locator('.agent-ask').count() && feishu.requests.length === 3);

    // What became of a message, in no more than what is known.
    at.entry.answer = ANSWERS.async;
    await c.api('PATCH', `/api/webhook-agents/${agent.id}`, { link: 'https://example.feishu.cn/messenger' });
    await say('整理本周的会议纪要');
    await page.locator('.agent-card.is-submitted').waitFor();
    const taken = await text('.agent-card');
    check('taken is 已提交, never 已完成', /已提交给「飞书 · 公司 · 日报助手」/.test(taken) && taken.includes(TASK_ID) && !/已完成/.test(taken), taken);
    check('with the way to the result', await page.locator('.agent-card a').getAttribute('href') === 'https://example.feishu.cn/messenger');
    await shot('09-submitted', '.agent-card');
    at.entry.answer = ANSWERS.failure;
    await say('缺一个参数');
    await page.locator('.agent-card.is-error').waitFor();
    check('a refusal with status 200 is one', /参数 input 不能为空/.test(await text('.agent-card')), await text('.agent-card'));
    await shot('10-error', '.agent-card');
    at.entry.answer = ANSWERS.drop;
    await say('发一封通知');
    await page.locator('.agent-card.is-unknown').waitFor();
    check('no answer is not a failure', /不确定/.test(await text('.agent-card')), await text('.agent-card'));
    await shot('11-unknown', '.agent-card');
    const before = feishu.requests.length;
    at.entry.answer = ANSWERS.slow;
    await press(page.locator('.agent-card').last().getByRole('button', { name: '再发一次' }));
    await page.waitForSelector('.agent-ask[open]');
    check('once more is asked about, whatever was ticked', /之前发过/.test(await text('.agent-ask')) && feishu.requests.length === before);
    await shot('12-again', '.agent-ask');
    await press(page.locator('.agent-ask').getByRole('button', { name: '再发一次' }));
    await page.getByText('等它回应').first().waitFor();
    await page.waitForFunction(() => document.querySelector('#stop').getClientRects().length);
    check('the composer says to wait', /等它回应/.test(await page.getAttribute('#input', 'placeholder')), await page.getAttribute('#input', 'placeholder'));
    await page.fill('#input', '还有一句');
    check('one at a time', await page.isDisabled('#send') || !await page.isVisible('#send'));
    await shot('13-waiting');
    await page.fill('#input', '');
    await press('#stop');
    await page.locator('.agent-card.is-stopped').waitFor();
    check('stopping says what it does not stop', /可能已经收到/.test(await text('.agent-card')), await text('.agent-card'));
    await shot('14-stopped', '.agent-card');
    const { runtimes: [claude] } = await c.api('GET', '/api/models');
    await pick(claude.id);
    await page.waitForFunction(() => !document.querySelector('#model-btn').innerText.includes('日报助手'));
    await press(page.locator('.agent-card').last().getByRole('button', { name: '再发一次' }));
    await page.waitForSelector('.agent-ask[open]');
    check('the card means the agent it names, whatever the chat is on', /日报助手/.test(await text('.agent-ask')), await text('.agent-ask'));
    await press(page.locator('.agent-ask').getByRole('button', { name: '取消' }));
    await pick(agent.runtime);

    // A task keeps its own, and says where its text goes.
    await page.evaluate(async () => { (await import('/tasks.js')).openTasks(); });
    await press('.tasks-bar button');
    await page.waitForSelector('#task-runtime');
    check('a new task does not go there by itself', !(await page.inputValue('#task-runtime')).startsWith('webhook:'), await page.inputValue('#task-runtime'));
    await page.fill('#task-name', '早报');
    await page.fill('#task-prompt', '写一份早报');
    await page.selectOption('#task-runtime', agent.runtime);
    check('nothing to choose that it has not', !await page.isVisible('#task-model') && !await page.isVisible('#task-perm') && !await page.isVisible('#task-fallback'));
    await page.locator('#task-runtime').evaluate((n) => n.scrollIntoView({ block: 'center' }));
    await shot('15-task', '.task-form');
    await press('#tasks-body [type=submit]');
    await press(page.locator('#tasks-dialog .dd-row-main', { hasText: '早报' }));
    await page.locator('#tasks-dialog .kv').first().waitFor();
    check('its page names the target', /飞书 · 公司 · 日报助手/.test(await text('#tasks-dialog .kv')), await text('#tasks-dialog .kv'));
    const { tasks } = await c.api('GET', '/api/tasks');
    at.entry.answer = ANSWERS.async;
    await c.api('POST', `/api/tasks/${tasks[0].id}/run`);
    for (let i = 0; i < 40 && (await c.api('GET', '/api/tasks')).tasks[0].lastStatus !== 'submitted'; i += 1) await new Promise((r) => { setTimeout(r, 100); });
    await page.evaluate(async (taskId) => { (await import('/tasks.js')).openTasks({ taskId }); }, tasks[0].id);
    await page.locator('#tasks-dialog .dd-row', { hasText: '已提交' }).first().waitFor();
    await shot('16-task-run', '#tasks-dialog .kv');
    await press('#tasks-dialog [data-close]');

    // Usage says what it does not know.
    await page.evaluate(async (id) => { (await import('/usage.js')).openUsage(id); }, agent.runtime);
    await page.locator('.us-identity', { hasText: '额度：未知' }).waitFor();
    await shot('17-usage', '.us-identity');
    await press('#settings-dialog [data-close]');

    // Removing one that is in use says so; the chat keeps its target and says it is gone.
    await page.evaluate(async (id) => { (await import('/agents-settings.js')).openAgents(id); }, agent.id);
    await page.waitForSelector('.agent-page');
    await press(page.getByRole('button', { name: '移除这个智能体' }));
    await page.waitForSelector('#confirm-dialog[open]');
    const warned = await text('#confirm-dialog');
    check('what still uses it is named', /2 个对话/.test(warned) && /「早报」/.test(warned), warned);
    await shot('18-remove', '#confirm-dialog');
    await press('#confirm-ok');
    await page.waitForSelector('.agent-list .dd-row');
    await shot('19-list', '.agent-list');
    await press('#settings-dialog [data-close]');
    await page.waitForFunction(() => /已移除/.test(document.querySelector('#model-btn').innerText));
    const count = feishu.requests.length;
    await page.fill('#input', '还在吗');
    check('the composer says so', /已移除/.test(await text('#composer-error')), await text('#composer-error'));
    await shot('20-gone');
    check('nothing can be sent elsewhere by mistake', await page.isDisabled('#send') && feishu.requests.length === count);

    // One that waits for a sample: the place of the message is picked by a tap.
    await press('#model-btn');
    await press(page.locator('#runtime-list button', { hasText: '添加外部智能体' }));
    await press(page.locator('#settings-dialog .dd-row-main', { hasText: '豆包工作 AI 同事' }));
    await form.getByLabel('发送内容').fill('{\n  "msg_type": "text",\n  "content": { "title": "日报", "text": "请填写内容" },\n  "id": 1803656458590212345\n}');
    await press(page.locator('.agent-slot', { hasText: 'content.text' }));
    const body = await form.getByLabel('发送内容').inputValue();
    check('the tapped value gives way, the rest stays', body === '{\n  "msg_type": "text",\n  "content": { "title": "日报", "text": "{{text}}" },\n  "id": 1803656458590212345\n}', body);
    await page.locator('.agent-slots').evaluate((n) => n.scrollIntoView({ block: 'center' }));
    await shot('21-slots', '.agent-form');
    await press('#settings-dialog [data-close]');
    await newChat();
    check('a new chat starts with an AI service', !(await text('#model-btn')).includes('移除'), await text('#model-btn'));
    check('no console errors', !errors.length, errors);
  } catch (err) {
    check('ran to its end', false, err.message.split('\n').slice(0, 4).join(' | '));
    await shot('failed');
    if (errors.length) console.log(`     ${size} console: ${JSON.stringify(errors)}`);
  } finally {
    await context.close();
    await ctx.app.close?.();
    await feishu.close();
    await dirs.cleanup().catch(() => {});
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });
try {
  if (shots) await fs.mkdir(shots, { recursive: true });
  const only = process.env.E2E_SIZE; // one of the sizes, while a flow is being worked on
  await Promise.all(Object.keys(SIZES).filter((s) => !only || s === only).map((size) => shard(browser, size)));
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
