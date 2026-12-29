import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Failover, cleanFailover, failoverCause, failoverSettings, unavailableCause } from '../src/failover.js';
import { FAILOVER_TOOLS } from '../src/failover-tools.js';
import { parseRuntime } from '../src/runtimes.js';
import { QUOTA_THRESHOLDS, QuotaWatch, sameWindow } from '../src/quota-watch.js';
import { isSafeUiMcpTool } from '../src/ui-mcp.js';
import { client, makeDirs, startApp, until } from './helpers.js';

const CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));

test('Codex chat quota handoff stays inside the selected local pool', () => {
  const chain = ['codex', 'claude', 'codex@pc', 'codex:team'].map(runtime => ({ runtime }));
  const f = new Failover({ rt: { resolveRuntime: parseRuntime },
    getPrefs: () => ({ failover: { enabled: true, scope: 'codexChat', chain } }) });
  const allowed = (id, scheduled = false, kind = 'limit') => f.applies(scheduled, parseRuntime(id), { kind });
  assert.ok(allowed('codex'));
  assert.ok(allowed('codex:team'));
  assert.ok(!allowed('codex:other'));
  assert.ok(!allowed('codex@pc'));
  assert.ok(!allowed('claude'));
  assert.ok(!allowed('codex', true));
  assert.ok(!allowed('codex', false, 'login'));
  assert.deepEqual(f.candidates(['codex']).map(x => x.id), ['codex:team']);
  assert.deepEqual(f.candidates(['codex', 'codex:team']), []);
});

test('only deterministic account and connection failures move a reply', () => {
  const cause = (error, extra = {}) => failoverCause({ status: 'error', error, ...extra })?.kind || null;
  assert.equal(cause("You've hit your limit · resets 3pm (Asia/Shanghai)"), 'limit');
  assert.equal(cause('Claude AI usage limit reached|1767225600'), 'limit');
  assert.equal(cause('5-hour limit reached ∙ resets 5pm'), 'limit');
  assert.equal(cause("You've hit your usage limit. Upgrade to Pro or try again in 3 days.", { provider: 'codex' }), 'limit');
  assert.equal(cause('Resource has been exhausted (e.g. check quota).', { provider: 'gemini' }), 'limit');
  assert.equal(cause('Failed to authenticate. API Error: 403 Insufficient account balance'), 'balance');
  assert.equal(cause('Credit balance is too low'), 'balance');
  assert.equal(cause('Invalid API key · Please run /login'), 'login');
  assert.equal(cause('401 token expired', { provider: 'codex' }), 'login');
  assert.equal(cause('401 token expired', { provider: 'claude' }), null, "Codex's own words only for Codex");
  assert.equal(cause('Google 账号验证未放行（VALIDATION_REQUIRED）', { provider: 'gemini' }), 'verify');
  assert.equal(cause('连不上数据库', { remote: true }), null);
  assert.equal(cause('断开太久', { remote: true }), null);
  assert.equal(cause('连不上「书房电脑」（离线、休眠或网络断开）。'), null, 'not a remote reply');
  assert.equal(cause('transport', { remote: true, connectionStage: 'handshakeTimeout' }), 'offline');
  assert.equal(cause('transport', { connectionStage: 'handshakeTimeout' }), null);
  // Ordinary errors, throttling, timeouts, stops: never.
  assert.equal(cause('Claude 进程意外退出（代码 3）。'), null);
  assert.equal(cause('API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}'), null);
  assert.equal(cause('API Error: 500 Internal server error'), null);
  assert.equal(cause('任务运行超时已自动终止。'), null);
  assert.equal(failoverCause({ status: 'stopped', error: "You've hit your limit" }), null);
  assert.equal(failoverCause({ status: 'done', error: null }), null);

  assert.equal(unavailableCause({ state: 'offline', message: '「书房电脑」现在连不上' }).kind, 'offline');
  assert.equal(unavailableCause({ state: 'authentication_required', message: 'Codex 登录已失效' }).kind, 'login');
  assert.equal(unavailableCause({ state: 'error', message: '「书房电脑」上的 Codex 暂不可用：usage limit reached' }).kind, 'limit');
  assert.equal(unavailableCause({ state: 'error', message: 'Codex 连接未通过检查' }), null);
  assert.equal(unavailableCause({ state: 'ready' }), null);
});

test('the chain setting: off by default, checked when saved', () => {
  assert.deepEqual(failoverSettings({}), { enabled: false, scope: 'all', chain: [] });
  const known = new Set(['codex', 'claude', 'claude@pc']);
  const catalog = {
    modelsFor: (key) => (key === 'codex' ? [{ value: 'codex-test' }] : []),
    validate: (model, effort) => {
      if (model !== 'codex-test') throw new Error('所选模型当前不可用，请重新选择');
      if (effort && effort !== 'high') throw new Error('Codex Test 不支持这个推理强度');
      return { value: model };
    },
  };
  const opts = { resolveRuntime: (id) => (known.has(id) ? { provider: id.split('@')[0], account: null, ...(id.includes('@') ? { machine: 'pc' } : {}) } : null), catalog };
  const cur = failoverSettings({});
  const next = cleanFailover({ enabled: true, chain: [{ runtime: 'codex', model: 'codex-test', effort: 'high' }, { runtime: 'codex' }, { runtime: 'claude@pc', model: 'opus' }] }, cur, opts);
  assert.deepEqual(next, { enabled: true, scope: 'all', chain: [{ runtime: 'codex', model: 'codex-test', effort: 'high' }, { runtime: 'claude@pc', model: 'opus', effort: null }] });
  assert.throws(() => cleanFailover({ chain: [{ runtime: 'nope' }] }, cur, opts), (err) => err.status === 400);
  assert.throws(() => cleanFailover({ chain: [{ runtime: 'codex', model: 'gone' }] }, cur, opts), /不可用/);
  assert.throws(() => cleanFailover({ chain: [{ runtime: 'codex', model: 'codex-test', effort: 'max' }] }, cur, opts), /推理强度/);
  assert.throws(() => cleanFailover({ scope: 'sometimes' }, cur, opts), /适用范围/);
  assert.deepEqual(cleanFailover({ scope: 'scheduledOnly' }, next, opts).chain, next.chain, 'a partial change keeps the rest');
});

test('the whole configured pool survives save and reload, with one attempt per runtime', async () => {
  const ids = Array.from({ length: 23 }, (_, i) => `codex:team-${i + 1}`);
  const chain = ids.map((runtime) => ({ runtime }));
  let prefs = {};
  const f = new Failover({ rt: { resolveRuntime: parseRuntime }, log: { info() {} },
    getPrefs: () => prefs, setPrefs: (next) => { prefs = structuredClone(next); } });
  await f.toolCall('set_failover_chain', { enabled: true, scope: 'codexChat', chain: [...chain, chain[0]] });
  assert.deepEqual(f.settings().chain.map((e) => e.runtime), ids);
  assert.deepEqual(f.candidates(ids.slice(0, -1)).map((c) => c.id), [ids.at(-1)]);
  assert.deepEqual(f.candidates(ids), []);
  await assert.rejects(f.update({ chain: [...chain, { runtime: 'webhook:agent' }] }), { status: 400 });
  assert.deepEqual(f.settings().chain.map((e) => e.runtime), ids);
  const tool = FAILOVER_TOOLS.find((t) => t.name === 'set_failover_chain');
  assert.equal(tool.inputSchema.properties.chain.maxItems, undefined);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The chat once `count` replies have settled, and a moment later nothing else has started. */
async function settled(c, convId, count) {
  await until(async () => {
    const conv = await c.conv(convId);
    const replies = conv.messages.filter((m) => m.role === 'assistant');
    return !conv.run && replies.length >= count && replies.every((m) => !['running', 'stopping'].includes(m.status));
  }, `${count} settled replies`);
  await sleep(400);
  const conv = await c.conv(convId);
  assert.equal(conv.messages.filter((m) => m.role === 'assistant').length, count, 'no further reply started');
  return conv;
}

test('a reply that hits its limit moves on through the chain, once per runtime', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, { codexBin: process.execPath, codexPrefixArgs: [CODEX], codexHome: dirs.root });
  try {
    const c = await client(ctx);
    const { app } = ctx;
    await until(async () => (await c.api('GET', '/api/models')).runtimes.find((r) => r.id === 'codex')?.models.length, 'codex models');

    // Off (the default): the limit error stays as it was.
    assert.deepEqual((await c.api('GET', '/api/failover')).failover, { enabled: false, scope: 'all', chain: [] });
    const off = await c.start('claude-limit 第一次');
    let conv = await settled(c, off.id, 1);
    assert.equal(conv.messages.filter((m) => m.role === 'assistant').length, 1);
    assert.equal(conv.messages.at(-1).status, 'error');
    assert.match(conv.messages.at(-1).error, /hit your limit/);
    await until(() => app.notifications.list().items.some((n) => n.kind === 'run_error' && n.convId === off.id), 'error notice');

    // On for every reply, chain = Codex.
    const saved = await c.api('PUT', '/api/failover', { enabled: true, chain: [{ runtime: 'codex', model: 'codex-test', effort: 'high' }] });
    assert.deepEqual(saved.failover, { enabled: true, scope: 'all', chain: [{ runtime: 'codex', model: 'codex-test', effort: 'high' }] });
    const bad = await c.api('PUT', '/api/failover', { chain: [{ runtime: 'nowhere' }] }).catch((err) => err.message);
    assert.match(bad, /400/);

    // A chat with history: the Codex reply gets the branch so far, as a switch of service does.
    const { id, assistantMessage: first } = await c.start('你好');
    await settled(c, id, 1);
    const sent = await c.api('POST', `/api/conversations/${id}/messages`, { text: 'claude-limit show-history', parentId: first.id });
    conv = await settled(c, id, 3);
    const replies = conv.messages.filter((m) => m.role === 'assistant');
    const [failed, moved] = replies.slice(-2);
    assert.equal(failed.id, sent.assistantMessage.id);
    assert.equal(failed.status, 'transferred');
    assert.equal(moved.parentId, failed.parentId, 'the new reply answers the same message');
    assert.equal(conv.leafId, moved.id);
    assert.equal(moved.provider, 'codex');
    assert.equal(moved.requested.model, 'codex-test');
    assert.equal(moved.requested.effort, 'high');
    assert.equal(moved.status, 'done');
    const card = moved.parts[0];
    assert.equal(card.type, 'notice');
    assert.equal(card.failover.reason, 'limit');
    assert.equal(card.failover.from, 'claude');
    assert.equal(card.failover.to, 'codex');
    assert.deepEqual(card.failover.tried, ['claude', 'codex']);
    assert.match(card.text, /Claude 额度已用完，这条回复改由 Codex · ChatGPT（Codex Test）继续/);
    assert.match(card.failover.detail, /hit your limit/);
    const answer = moved.parts.filter((p) => p.type === 'text').map((p) => p.text).join('');
    assert.match(answer, /^FIRST:以下是当前分支的可见文字历史/);
    assert.match(answer, /user: 你好/);
    assert.equal(conv.settings.provider, 'codex', 'the chat goes on where it works');
    const audit = app.audit.list().find((a) => a.action === 'failover' && a.convId === id);
    assert.equal(audit.decision, 'limit');
    assert.match(audit.summary, /Claude → Codex/);
    const notes = app.notifications.list().items.filter((n) => n.convId === id);
    assert.ok(notes.some((n) => n.kind === 'failover' && n.severity === 'high'));
    assert.ok(!notes.some((n) => n.kind === 'run_error'), 'the moved reply is not reported as failed');

    // Ordinary errors and stops never move.
    const crash = await c.start('crash');
    conv = await settled(c, crash.id, 1);
    assert.equal(conv.messages.filter((m) => m.role === 'assistant').length, 1);
    assert.equal(conv.messages.at(-1).status, 'error');

    // Never a loop: Codex hits its limit too, and Claude was already used for this reply.
    await c.api('PUT', '/api/failover', { chain: [{ runtime: 'codex' }, { runtime: 'claude' }] });
    const both = await c.start('claude-limit codex-limit');
    conv = await settled(c, both.id, 2);
    const tries = conv.messages.filter((m) => m.role === 'assistant');
    assert.deepEqual(tries.map((m) => [m.provider, m.status]), [['claude', 'transferred'], ['codex', 'error']]);
    assert.match(tries[1].error, /usage limit/);
    assert.deepEqual(tries[1].parts[0].failover.tried, ['claude', 'codex']);
    await until(() => app.notifications.list().items.some((n) => n.kind === 'run_error' && n.convId === both.id), 'final failure reported');
    assert.equal(app.notifications.list().items.filter((n) => n.kind === 'run_error' && n.convId === both.id).length, 1);
    assert.ok(app.audit.list().some((a) => a.action === 'failover' && a.decision === 'exhausted' && a.convId === both.id));

    // Starting on Codex, the chain's Claude takes over.
    const fromCodex = await c.start('codex-limit 换回来', { runtime: 'codex' });
    conv = await settled(c, fromCodex.id, 2);
    const last = conv.messages.filter((m) => m.role === 'assistant').at(-1);
    assert.equal(last.provider, 'claude');
    assert.equal(last.status, 'done');
    assert.match(last.parts[0].text, /^Codex · ChatGPT 额度已用完/);

    // Only scheduled tasks: chats keep their error.
    await c.api('PUT', '/api/failover', { scope: 'scheduledOnly', chain: [{ runtime: 'codex' }] });
    const chat = await c.start('claude-limit 聊天');
    await settled(c, chat.id, 1);

    // ...but a scheduled task moves, and its run record ends with the moved reply.
    const { task } = await c.api('POST', '/api/tasks', { name: '夜间整理', prompt: 'claude-limit 夜间', cron: '0 3 * * *', runtime: 'claude' });
    const ran = await c.api('POST', `/api/tasks/${task.id}/run`, {});
    const taskConv = await settled(c, ran.task.lastConversationId, 2);
    const taskReply = taskConv.messages.filter((m) => m.role === 'assistant').at(-1);
    assert.equal(taskReply.provider, 'codex');
    assert.equal(taskReply.status, 'done');
    assert.equal(taskReply.scheduledTaskId, task.id);
    const view = await until(async () => {
      const t = (await c.api('GET', '/api/tasks')).tasks.find((x) => x.id === task.id);
      return t.lastStatus === 'done' && t;
    }, 'task done');
    assert.equal(view.lastError, null);
    const runs = app.scheduler.runsFor(task.id, 5);
    assert.equal(runs.length, 1, 'one run, not one per attempt');
    assert.equal(runs[0].status, 'done');
    assert.ok(!app.notifications.list().items.some((n) => n.kind === 'task_failed' && n.taskId === task.id));
    const log = await readFile(join(dirs.dataDir, 'task-runs.jsonl'), 'utf8');
    assert.match(log, /"aliases":\["/, 'the move survives a restart');
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('a scheduled task whose service cannot take replies starts on the chain, leaving no empty chat', async () => {
  const dirs = await makeDirs();
  await mkdir(dirs.configDir, { recursive: true });
  // Codex logged out, as its last check found.
  await writeFile(join(dirs.configDir, 'codex-state.json'), JSON.stringify({ state: 'authentication_required', message: 'Codex 登录已失效，请通过官方 ChatGPT 登录重新授权', checkedAt: new Date().toISOString() }));
  const ctx = await startApp(dirs, { codexBin: process.execPath, codexPrefixArgs: [CODEX], codexHome: dirs.root });
  try {
    const c = await client(ctx);
    await until(async () => (await c.api('GET', '/api/models')).runtimes.find((r) => r.id === 'codex')?.models.length, 'codex models');
    const { task } = await c.api('POST', '/api/tasks', { name: '晨报', prompt: '早上好', cron: '0 8 * * *', runtime: 'codex' });
    const before = (await c.api('GET', '/api/conversations')).conversations.length;

    // Off: the task fails to start, as before, and leaves no chat behind.
    const failed = await ctx.app.scheduler.runNow(task.id).catch((err) => err.message);
    assert.match(failed, /登录已失效/);
    assert.equal((await c.api('GET', '/api/conversations')).conversations.length, before);

    // Through the assistant-tasks tool, as when the owner says 「额度用完就换 Claude」.
    assert.ok(isSafeUiMcpTool('mcp__assistant-tasks__set_failover_chain'), 'runs without an approval card');
    const [, set] = await ctx.app.taskMcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_failover_chain', arguments: { enabled: true, scope: 'scheduledOnly', chain: [{ runtime: 'claude' }] } } });
    assert.ok(!set.result.isError, set.result.content[0].text);
    const [, got] = await ctx.app.taskMcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_failover_chain', arguments: {} } });
    const view = JSON.parse(got.result.content[0].text);
    assert.equal(view.enabled, true);
    assert.deepEqual(view.chain, [{ runtime: 'claude', model: null, effort: null }]);
    assert.ok(view.runtimes.some((r) => r.runtime === 'codex' && r.models.length));
    assert.deepEqual((await c.api('GET', '/api/failover')).failover.chain, [{ runtime: 'claude', model: null, effort: null }]);

    const ran = await c.api('POST', `/api/tasks/${task.id}/run`, {});
    const conv = await settled(c, ran.task.lastConversationId, 1);
    assert.equal((await c.api('GET', '/api/conversations')).conversations.length, before + 1);
    const reply = conv.messages.find((m) => m.role === 'assistant');
    assert.equal(reply.provider, 'claude');
    assert.equal(reply.status, 'done');
    assert.equal(reply.parts[0].failover.reason, 'login');
    assert.equal(reply.parts[0].failover.from, 'codex');
    assert.match(reply.parts[0].text, /Codex · ChatGPT 登录已失效，这条回复改由 Claude 继续/);
    assert.ok(ctx.app.notifications.list().items.some((n) => n.kind === 'failover' && n.taskId === task.id));
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('quota warnings: once per threshold per reset window, kept across restarts', async () => {
  const dirs = await makeDirs();
  await mkdir(dirs.dataDir, { recursive: true });
  let now = Date.parse('2026-12-12T08:00:00Z');
  const sent = [];
  const notifications = { dispatch: async (n) => { sent.push(n); return n; } };
  let limits = [];
  const make = () => new QuotaWatch({ dataDir: dirs.dataDir, notifications, now: () => now, log: { info() {}, warn() {} } }).load();
  try {
    assert.deepEqual(QUOTA_THRESHOLDS, [85, 95]);
    let watch = await make();
    const read = async () => { watch.seen({ id: 'claude', name: 'Claude', limits }); await watch.saving; };
    const session = (percent, resetsAt = '2026-12-12T10:00:00Z') => ({ kind: 'session', group: 'session', percent, resetsAt });
    limits = [session(40), { name: 'Codex 主额度', percent: null, resetsAt: null }];
    await read();
    assert.equal(sent.length, 0);

    limits = [session(86)];
    await read();
    await read();
    assert.equal(sent.length, 1, 'once per threshold');
    assert.equal(sent[0].kind, 'quota_warning');
    assert.equal(sent[0].severity, 'normal');
    assert.equal(sent[0].open, '~usage/claude');
    assert.match(sent[0].title, /^Claude 5 小时额度已用 86%$/);
    assert.match(sent[0].body, /重置/);

    // A restart in between: still known.
    watch = await make();
    limits = [session(90, '2026-12-12T10:03:00Z')];
    await read();
    assert.equal(sent.length, 1, 'the same window, its reset time reported a little differently');
    limits = [session(97)];
    await read();
    assert.equal(sent.length, 2);
    assert.equal(sent[1].severity, 'high');
    await read();
    assert.equal(sent.length, 2);

    // The window resets: a new one warns again, straight at its highest crossed threshold only.
    now = Date.parse('2026-12-12T10:30:00Z');
    limits = [session(96, '2026-12-12T15:00:00Z')];
    await read();
    assert.equal(sent.length, 3);
    assert.match(sent[2].title, /96%/);
    await read();
    assert.equal(sent.length, 3);
    const saved = JSON.parse(await readFile(join(dirs.dataDir, 'quota-alerts.json'), 'utf8'));
    assert.deepEqual(Object.keys(saved.alerts), ['claude|session']);
    assert.equal(saved.alerts['claude|session'].level, 95);

    // An unknown reset time counts as one window for a day.
    assert.equal(sameWindow({ resetsAt: null, at: '2026-12-12T08:00:00Z' }, null, Date.parse('2026-12-12T20:00:00Z')), true);
    assert.equal(sameWindow({ resetsAt: null, at: '2026-12-12T08:00:00Z' }, null, Date.parse('2026-12-13T09:00:00Z')), false);
    assert.equal(sameWindow({ resetsAt: '2026-12-12T10:00:00Z', at: '2026-12-12T08:00:00Z' }, '2026-12-12T10:00:00Z', Date.parse('2026-12-12T10:00:01Z')), false);
  } finally {
    await dirs.cleanup();
  }
});

test('a warning follows from any reading of the usage, once per window', async () => {
  const dirs = await makeDirs();
  const usageFile = join(dirs.root, 'claude-usage.json');
  const resetsAt = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
  await writeFile(usageFile, JSON.stringify([{ kind: 'weekly_all', group: 'weekly', percent: 88, severity: 'warning', resets_at: resetsAt }]));
  await writeFile(join(dirs.root, 'fake-codex-usage.json'), JSON.stringify({ usedPercent: 96, resetsAt: Math.floor(Date.now() / 1000) + 7200 }));
  process.env.FAKE_CLAUDE_USAGE = usageFile;
  const ctx = await startApp(dirs, { codexBin: process.execPath, codexPrefixArgs: [CODEX], codexHome: dirs.root });
  try {
    const { app } = ctx;
    await app.planUsage.look();
    const items = () => app.notifications.list().items.filter((n) => n.kind === 'quota_warning');
    assert.deepEqual(items().map((n) => n.title).sort(), ['Claude 每周额度已用 88%', 'Codex · ChatGPT 主额度已用 96%']);
    app.planUsage.expire('claude');
    await app.planUsage.look();
    assert.equal(items().length, 2, 'no repeats within the window');
  } finally {
    delete process.env.FAKE_CLAUDE_USAGE;
    await ctx.app.close();
    await dirs.cleanup();
  }
});
