import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile } from 'node:fs/promises';
import runHost from '../src/run-host.cjs';
import { CliUpdater } from '../src/cli-updater.js';
import { codexMcpConfig } from '../src/codex.js';
import { LAUNCHER, launcherInput } from '../src/remote-launcher.js';
import { remoteFilePath } from '../src/remote-show-file.js';
import { DurableChild, FILE, LocalRunHost, TUNNEL, throughTunnel } from '../src/run-link.js';
import { REMOTE_BIN, idOfRuntime, parseRuntime, remoteNote, runtimeId } from '../src/runtimes.js';
import { assertCounting, client, login, makeDirs, readEvents, request, startApp, until } from './helpers.js';

// v0.23: Antigravity (`agy`) on the owner's other computers, and MambaBot's own MCP servers
// (tasks, memory, show_file) for every remote reply, through a tunnel kept by the run host.

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const textOf = (msg) => msg.parts.filter((p) => p.type === 'text').map((p) => p.text).join('');

test('remote Antigravity ids, the tunnel and file placeholders, remote paths', () => {
  assert.deepEqual(parseRuntime('gemini@studio-pc'), { provider: 'gemini', account: null, machine: 'studio-pc' });
  assert.deepEqual(parseRuntime('agy@studio-pc'), { provider: 'gemini', account: null, machine: 'studio-pc' });
  assert.equal(idOfRuntime(parseRuntime('agy@studio-pc')), 'gemini@studio-pc');
  assert.equal(runtimeId('gemini', null, 'pc'), 'gemini@pc');
  assert.equal(REMOTE_BIN.gemini, 'agy');

  // What the run host makes of a spec: the tunnel's address in args and env, a private file for FILE.
  const files = [];
  const spec = runHost.prepare({ args: ['--mcp-config', `${FILE}{"url":"http://${TUNNEL}/x"}`, `--u=${TUNNEL}`], setEnv: { A: `http://${TUNNEL}` } }, 4321, (text) => { files.push(text); return '/f/0.json'; });
  assert.deepEqual(spec.args, ['--mcp-config', '/f/0.json', '--u=127.0.0.1:4321']);
  assert.deepEqual(files, ['{"url":"http://127.0.0.1:4321/x"}']);
  assert.equal(spec.setEnv.A, 'http://127.0.0.1:4321');

  // ACP servers of a remote run: through its tunnel, or none without one.
  const servers = [{ name: 'assistant-tasks', type: 'http', url: `http://${TUNNEL}/internal/mcp/tasks`, headers: [] }];
  assert.equal(throughTunnel(servers, { tunnelPort: 5555 })[0].url, 'http://127.0.0.1:5555/internal/mcp/tasks');
  assert.deepEqual(throughTunnel(servers, {}), []);

  // Codex on another computer: MambaBot's servers are added to its own, token in the environment.
  const cx = codexMcpConfig([{ name: 'assistant-tasks', url: 'http://h/x', headers: [{ name: 'Authorization', value: 'Bearer t' }] }], 'manual', { merge: true });
  assert.deepEqual(cx.env, { AW_CODEX_MCP_0_0: 'Bearer t' });
  assert.equal(cx.args[0], '-c');
  assert.match(cx.args[1], /^mcp_servers\.assistant-tasks=\{ "url" = "http:\/\/h\/x", .*"required" = false/);

  assert.equal(remoteFilePath('out\\report.pdf', 'C:\\Users\\me'), '/C:/Users/me/out/report.pdf');
  assert.equal(remoteFilePath('D:\\a.png', 'C:\\Users\\me'), '/D:/a.png');
  assert.equal(remoteFilePath('/home/u/a.png', '/x'), '/home/u/a.png');
  assert.equal(remoteFilePath('a.png', '/home/u'), '/home/u/a.png');
  assert.throws(() => remoteFilePath('', '/x'), /缺少 path/);

  const remote = { name: 'PC', os: 'windows', cwd: 'C:\\Users\\me' };
  assert.match(remoteNote({ ...remote, mcp: true }).join('\n'), /assistant-tasks.*show_file/);
  assert.match(remoteNote(remote).join('\n'), /在这里不可用/);
});

test('a run\'s tunnel leads back to this computer, keeps its port through a lost connection, and its private file goes with the CLI', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-tunnel-'));
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(req.url); res.end(`ok:${req.url.split('?')[1]}`); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  // A CLI that tells its tunnel address and file, then fetches through the tunnel on each line.
  const cli = join(dir, 'cli.cjs');
  await writeFile(cli, `
const http = require('http'); const fs = require('fs');
const [addr, file] = process.argv.slice(2);
process.stdout.write(JSON.stringify({ addr, file, text: fs.readFileSync(file, 'utf8') }) + '\\n');
let buf = '';
process.stdin.on('data', (c) => {
  buf += c;
  for (let i; (i = buf.indexOf('\\n')) >= 0;) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (line === 'exit') process.exit(0);
    http.get('http://' + addr + '/echo?' + line, { agent: false }, (res) => {
      let t = ''; res.on('data', (d) => { t += d; });
      res.on('end', () => process.stdout.write(JSON.stringify({ line, status: res.statusCode, body: t }) + '\\n'));
    }).on('error', (e) => process.stdout.write(JSON.stringify({ line, error: e.message }) + '\\n'));
  }
});`);
  const host = new LocalRunHost(join(dir, 'host'));
  const child = new DurableChild({
    id: randomUUID(), link: host.link(), timing: { retryMs: 50, retryMaxMs: 200 }, tunnel: () => server.address().port,
    spec: { bin: process.execPath, args: [cli, TUNNEL, `${FILE}{"secret":"t0k"}`], cwd: dir, direct: true, tunnel: true },
  });
  const lines = [];
  let buf = '';
  child.stdout.on('data', (c) => {
    buf += c;
    for (let i; (i = buf.indexOf('\n')) >= 0;) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
  });
  const closed = new Promise((r) => child.once('close', r));
  try {
    const first = await until(() => lines[0], 'the CLI started');
    assert.match(first.addr, /^127\.0\.0\.1:\d+$/);
    assert.equal(first.text, '{"secret":"t0k"}');
    assert.ok(existsSync(first.file));
    assert.equal(child.tunnelPort, Number(first.addr.split(':')[1]));
    child.stdin.write('a\n');
    assert.deepEqual(await until(() => lines.find((l) => l.line === 'a'), 'a reply through the tunnel'), { line: 'a', status: 200, body: 'ok:a' });

    // The connection to the host drops: after it is back, the same address leads here again.
    const back = new Promise((r) => child.on('link', (e) => { if (e.state === 'up' && e.again) r(); }));
    child.conn.destroy();
    await back;
    child.stdin.write('b\n');
    assert.deepEqual(await until(() => lines.find((l) => l.line === 'b'), 'b after the reconnect'), { line: 'b', status: 200, body: 'ok:b' });
    assert.deepEqual(seen, ['/echo?a', '/echo?b']);

    child.stdin.write('exit\n');
    await closed;
    await until(() => !existsSync(first.file), 'the private file removed');
  } finally {
    child.kill('SIGKILL');
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/** An app with one computer `pc1` whose `claude`, `codex` and `agy` are the fake CLIs. */
async function remoteRig(extra = {}) {
  const dirs = await makeDirs();
  const sshConfig = join(dirs.root, 'ssh_config');
  await writeFile(sshConfig, 'Host pc1\n');
  const remoteHome = join(dirs.root, 'remote');
  const saved = { ...process.env };
  Object.assign(process.env, {
    FAKE_REMOTE_HOME: remoteHome, FAKE_REMOTE_CLAUDE: fixture('fake-claude.mjs'), FAKE_REMOTE_CODEX: fixture('fake-codex.mjs'),
    FAKE_REMOTE_AGY: fixture('fake-gemini.mjs'), FAKE_REMOTE_OFFLINE: '', FAKE_SFTP_ROOT: '/', CODEX_HOME: dirs.root, ...extra.env,
  });
  const cfg = {
    remoteSshBin: process.execPath, remoteSshPrefixArgs: [fixture('fake-remote-ssh.mjs')], sshConfigPath: sshConfig,
    sftpBin: process.execPath, sftpPrefixArgs: [fixture('fake-sftp.mjs')], monitorEnabled: false,
    runLinkTiming: { retryMs: 100, retryMaxMs: 300 }, ...extra.cfg,
  };
  const rig = { dirs, cfg, home: join(remoteHome, 'pc1'), ctx: await startApp(dirs, cfg) };
  rig.restart = async () => { await rig.ctx.app.close(); rig.ctx = await startApp(dirs, cfg); };
  rig.end = async () => {
    await rig.ctx.app.close();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await dirs.cleanup();
  };
  return rig;
}

test('Antigravity on another computer: picker, account, replies there, and MambaBot\'s tools from every remote CLI', async () => {
  const rig = await remoteRig();
  const { ctx } = rig;
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const reply = async (conv, text, extra = {}) => {
      const sent = await api('POST', `/api/conversations/${conv}/messages`, { text, ...extra });
      assert.equal(sent.status, 201, sent.text);
      await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie, () => {}, 20000);
      const msg = (await api('GET', `/api/conversations/${conv}`)).json.conversation.messages.find((x) => x.id === sent.json.assistantMessage.id);
      return { msg, text: textOf(msg) };
    };

    // 接入 AI finds `agy` there; it becomes a runtime of its own, checked without a model call.
    const added = await api('POST', '/api/remote-hosts', { host: 'pc1', name: '测试电脑' });
    assert.equal(added.status, 201, added.text);
    const pc1 = added.json.hosts.find((h) => h.host === 'pc1');
    assert.deepEqual(pc1.tools.gemini, { name: 'Antigravity', version: '1.5.26-fake', ok: true });
    const rt = (await api('GET', '/api/models')).json.runtimes.find((r) => r.id === 'gemini@pc1');
    assert.ok(rt, 'gemini@pc1 is offered');
    assert.equal(rt.available, true, rt.message);
    assert.equal(rt.name, 'Antigravity · 测试电脑');
    assert.equal(rt.features.btw, false);
    assert.match(rt.detail, /在这台电脑上运行 · v1\.5\.26/);
    assert.ok(rt.models.some((m) => m.value.startsWith('gemini-test')), JSON.stringify(rt.models.map((m) => m.value)));
    // Not signed in for remote use there: said so, with what to do; signing in makes it usable.
    process.env.FAKE_AGY_LOGGED_OUT = '1';
    await api('POST', '/api/remote-hosts/pc1/check');
    const out = (await api('GET', '/api/models')).json.runtimes.find((r) => r.id === 'gemini@pc1');
    assert.equal(out.available, false);
    assert.match(out.message, /^「测试电脑」上的 Antigravity 还没有登录：.*agy login --no-browser/);
    delete process.env.FAKE_AGY_LOGGED_OUT;
    await api('POST', '/api/remote-hosts/pc1/check');
    assert.equal((await api('GET', '/api/models')).json.runtimes.find((r) => r.id === 'gemini@pc1').available, true);
    const acct = (await api('GET', '/api/account?runtime=agy%40pc1')).json;
    assert.equal(acct.runtime, 'gemini@pc1');
    assert.match(acct.version, /^Antigravity CLI 1\.5\.26-fake/);
    assert.equal(acct.usage.available, true);

    // A chat there: the session runs in that computer's home and is resumed there.
    const chat = (await api('POST', '/api/conversations', { runtime: 'gemini@pc1' })).json.conversation;
    assert.equal(chat.settings.machine, 'pc1');
    const r1 = await reply(chat.id, 'cwd?');
    assert.equal(r1.msg.status, 'done', r1.msg.error);
    assert.equal(r1.text, `CWD:${rig.home} SESSION_CWD:${rig.home}`);
    assert.equal(r1.msg.machine, 'pc1');
    assert.equal(r1.msg.provider, 'gemini');
    const r2 = await reply(chat.id, 'session info', { parentId: r1.msg.id });
    assert.match(r2.text, new RegExp(`^SID:${r1.msg.geminiSessionId} PRIOR:1 `));

    // Tasks and memory from Antigravity, Claude and Codex there, each with its own token, which
    // stops working when the reply ends.
    const r3 = await reply(chat.id, 'mcp:add_todo:来自远程 Antigravity', { parentId: r2.msg.id });
    assert.match(r3.text, /^MCP:200:/, r3.text);
    const claude = (await api('POST', '/api/conversations', { runtime: 'claude@pc1' })).json.conversation;
    const c1 = await reply(claude.id, 'mcp:add_todo:来自远程 Claude');
    assert.match(c1.text, /^MCP:200:/, c1.text);
    // Claude's config was a private file over there (no token on its command line), gone with it.
    const file = c1.text.match(/FILE:(\S+)/)[1];
    assert.ok(file.startsWith(join(rig.home, '.mambabot', 'run-host')), file);
    await until(() => !existsSync(file), 'the config file removed');
    const codex = (await api('POST', '/api/conversations', { runtime: 'codex@pc1' })).json.conversation;
    const x1 = await reply(codex.id, 'mcp:memory_search:远程');
    assert.match(x1.text, /^MCP:200:/, x1.text);
    const todos = (await api('GET', '/api/todos')).json.todos.map((t) => t.text);
    assert.ok(todos.includes('来自远程 Antigravity') && todos.includes('来自远程 Claude'), todos.join());
    for (const r of [r3, c1, x1]) {
      const [, auth, url] = r.text.match(/AUTH:(Bearer \S+) URL:(\S+)/);
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/internal\/mcp\/tasks$/);
      assert.notEqual(Number(new URL(url).port), ctx.port, 'the port over there is the tunnel\'s');
      const late = await request(ctx.port, 'POST', '/internal/mcp/tasks', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, headers: { Authorization: auth, Origin: null } });
      assert.equal(late.status, 401, 'the token ended with its reply');
    }

    // show_file of a file over there: copied here, shown in the reply; credentials are refused.
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cf00000301010018dd8db00000000049454e44ae426082', 'hex');
    await writeFile(join(rig.home, 'chart.png'), png);
    const r4 = await reply(chat.id, 'mcp:show_file:chart.png', { parentId: r3.msg.id });
    assert.match(r4.text, /^MCP:200:已展示给所有者：chart\.png/, r4.text);
    const part = r4.msg.parts.find((p) => p.type === 'file');
    assert.equal(part?.attachment?.name, 'chart.png');
    const got = await request(ctx.port, 'GET', `/api/uploads/${part.attachment.id}`, { cookie });
    assert.equal(got.status, 200);
    const r5 = await reply(chat.id, `mcp:show_file:${join(rig.home, '.ssh', 'id_rsa')}`, { parentId: r4.msg.id });
    assert.match(r5.text, /^MCP:200:ERR:这个位置的文件含有凭据/, r5.text);
    const r6 = await reply(chat.id, 'mcp:show_file:missing.png', { parentId: r5.msg.id });
    assert.match(r6.text, /^MCP:200:ERR:文件不存在/, r6.text);
  } finally {
    await rig.end();
  }
});

test('an Antigravity reply on another computer survives a lost connection and a restart, and its tools work after both', async () => {
  const cut = join(tmpdir(), `aw-cut-${randomUUID()}`);
  const rig = await remoteRig({ env: { FAKE_REMOTE_CUT: cut } });
  try {
    let c = await client(rig.ctx);
    await c.api('POST', '/api/remote-hosts', { host: 'pc1', name: '测试电脑' });
    await until(async () => (await c.api('GET', '/api/models')).runtimes.find((r) => r.id === 'gemini@pc1')?.available, 'agy there');
    const { id } = await c.start('count', { runtime: 'gemini@pc1' });
    await until(async () => (await c.text(id)).includes('第5行'), 'the first lines');
    await c.api('POST', `/api/conversations/${id}/followups`, { text: 'mcp:add_todo:断线和重启之后' });
    process.env.FAKE_REMOTE_OFFLINE = 'pc1';
    await writeFile(cut, '');
    await until(async () => (await c.reply(id)).link, 'the lost connection');
    await rm(cut, { force: true });
    process.env.FAKE_REMOTE_OFFLINE = '';
    await until(async () => !(await c.reply(id)).link, 'the connection');
    await rig.restart();
    c = await client(rig.ctx, c.cookie);
    const msg = await until(async () => { const m = await c.reply(id); return m.status !== 'running' && m; }, 'the end', 25000);
    assert.equal(msg.status, 'done', msg.error);
    const at = msg.parts.findIndex((p) => p.type === 'followup');
    assert.ok(at > 0, 'the queued message was taken');
    assert.equal(assertCounting(textOf({ parts: msg.parts.slice(0, at) })), 60);
    assert.match(textOf({ parts: msg.parts.slice(at) }), /^MCP:200:/);
    assert.ok((await c.api('GET', '/api/todos')).todos.some((t) => t.text === '断线和重启之后'));
  } finally {
    await rm(cut, { force: true });
    await rig.end();
  }
});

test('a scheduled run on another computer says how it ended, with every service there and through a restart', async () => {
  const rig = await remoteRig();
  try {
    let c = await client(rig.ctx);
    await c.api('POST', '/api/remote-hosts', { host: 'pc1', name: '测试电脑' });
    const services = ['claude@pc1', 'codex@pc1', 'gemini@pc1'];
    await until(async () => {
      const { runtimes } = await c.api('GET', '/api/models');
      return services.every((id) => runtimes.find((r) => r.id === id)?.available);
    }, 'the services there');
    const run = async (prompt, runtime) => {
      const { task } = await c.api('POST', '/api/tasks', { name: `巡检 ${runtime}`, prompt, cron: '0 9 1 1 *', runtime });
      return (await c.api('POST', `/api/tasks/${task.id}/run`, {})).task;
    };
    const ended = async (task) => {
      const rec = await until(() => rig.ctx.app.scheduler.runsFor(task.id).find((r) => r.status !== 'running'), 'the end', 25000);
      await rig.ctx.app.scheduler.save(); // the notice goes out once the end is on disk
      const told = rig.ctx.app.notifications.list().items.filter((n) => n.taskId === task.id);
      return [rec.status, rec.outcome, told.map((n) => `${n.kind} ${n.body}`)];
    };
    for (const runtime of services) {
      assert.deepEqual(await ended(await run('mcp:report_task_outcome:needs_owner 请重新登录', runtime)),
        ['done', 'needs_owner', ['task_needs_owner 请重新登录']], runtime);
    }
    const task = await run('count', 'gemini@pc1');
    await until(async () => (await c.text(task.lastConversationId)).includes('第5行'), 'the first lines');
    await c.api('POST', `/api/conversations/${task.lastConversationId}/followups`, { text: 'mcp:report_task_outcome:needs_owner 重启之后' });
    await rig.restart();
    c = await client(rig.ctx, c.cookie);
    assert.deepEqual(await ended(task), ['done', 'needs_owner', ['task_needs_owner 重启之后']]);
  } finally {
    await rig.end();
  }
});

test('scheduled runs stopped by a limit on another computer go on there after the reset', async () => {
  const usage = join(tmpdir(), `aw-usage-${randomUUID()}.json`);
  const used = (percent) => writeFile(usage, JSON.stringify([{ kind: 'session', group: 'session', percent, resets_at: new Date(Date.now() + 30 * 60_000).toISOString() }]));
  await used(100);
  const rig = await remoteRig({ env: { FAKE_CLAUDE_USAGE: usage }, cfg: { limitLookAgainMs: 1 } });
  try {
    const c = await client(rig.ctx);
    const { scheduler, notifications } = rig.ctx.app;
    await c.api('POST', '/api/remote-hosts', { host: 'pc1', name: '测试电脑' });
    await until(async () => (await c.api('GET', '/api/models')).runtimes.find((r) => r.id === 'claude@pc1')?.available, 'claude there');
    const create = async (prompt) => (await c.api('POST', '/api/tasks', { name: '日报', prompt, cron: '0 9 1 1 *', runtime: 'claude@pc1' })).task.id;
    const planned = (id) => until(() => scheduler.runsFor(id).find((r) => r.note), 'planned');

    const cut = await create('claude-limit after-work echo 日报');
    await c.api('POST', `/api/tasks/${cut}/run`, {});
    const first = await planned(cut);
    // Its service over there is now marked: another task on it does not even start.
    const refused = await create('echo 周报');
    scheduler.get(refused).nextRunAt = new Date(Date.now() - 1000).toISOString();
    await scheduler.tick();
    assert.match((await planned(refused)).error, /暂不可用：You've hit your limit/);

    await used(3);
    scheduler.now = () => new Date(Date.now() + 33 * 60_000);
    await scheduler.tick();
    for (const id of [cut, refused]) {
      const second = await until(() => scheduler.runsFor(id).find((r) => r.trigger === 'rerun' && r.status !== 'running'), 'the second run', 25000);
      assert.equal(second.status, 'done', second.error);
      assert.deepEqual(notifications.list().items.filter((n) => n.taskId === id).map((n) => n.kind), ['task_rerun']);
    }
    const reply = await c.reply(first.conversationId);
    assert.equal(reply.machine, 'pc1');
    assert.match(textOf(reply), /运行 npm test：成功[\s\S]*不要重复/);
  } finally {
    await rig.end();
    await rm(usage, { force: true });
  }
});

test('Antigravity on another computer updates with its own updater, now and then, never while it replies there', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-agy-upd-'));
  let ver = '1.5.22';
  const calls = [];
  const hosts = {
    items: [{ host: 'pc', name: 'PC', tools: ['claude', 'gemini'] }],
    get(h) { return this.items.find((x) => x.host === h) || null; },
    view: () => ({ tools: { claude: { version: '2.1.346' }, gemini: { name: 'Antigravity', version: ver } } }),
    probe: async () => ({ tools: { claude: { version: '2.1.346 (Claude Code)' }, gemini: { version: ver } } }),
    updateTool: async (host, tool, opts) => {
      calls.push({ host, tool, ...opts });
      const before = ver;
      if (tool === 'agy') ver = '1.5.29';
      return { ok: true, method: 'self', before, after: ver };
    },
    save: async () => {},
  };
  let busy = false;
  const up = new CliUpdater({
    cfg: { configDir: dir, cliRoot: join(dir, 'root'), claudeBin: '', codexBin: '', geminiBin: '', cliSeeds: {} },
    log: { info() {}, warn() {} }, fetchImpl: async () => new Response(JSON.stringify({ version: '2.1.346' })),
  });
  up.attach({ rt: { remoteHosts: hosts, remoteSvcs: { refresh: async (key) => calls.push({ refresh: key }) }, runtimeList: () => [] }, catalog: {}, isBusy: () => busy });
  try {
    assert.deepEqual(up.targets().map((t) => `${t.id}:${t.tool}`), ['claude@pc:claude', 'gemini@pc:agy']);
    await up.checkAll();
    assert.deepEqual(calls, [
      { host: 'pc', tool: 'agy', pkg: null, version: null, self: ['update'], busyOk: false, registries: calls[0].registries },
      { refresh: 'gemini@pc' },
    ]);
    const item = up.view().items.find((i) => i.id === 'gemini@pc');
    assert.equal(item.name, 'Antigravity CLI');
    assert.equal(item.version, '1.5.29');
    assert.equal(up.forProvider('gemini@pc').version, '1.5.29');
    // Asked again only after a while, or when the owner checks; never while a reply runs there.
    await up.checkAll();
    assert.equal(calls.length, 2);
    busy = true;
    await up.checkAll({ manual: true });
    assert.equal(calls.length, 2);
    busy = false;
    await up.checkAll({ manual: true });
    assert.equal(calls.filter((c) => c.tool === 'agy').length, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('over there, an updater not made to run beside its CLI waits while that CLI runs', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-agy-bin-'));
  const bin = join(dir, 'bin');
  await mkdir(bin);
  // A stand-in `agy`: --version, update (to 1.5.29), and otherwise a running CLI.
  await writeFile(join(bin, 'ver'), '1.5.22\n');
  await writeFile(join(bin, 'agy'), '#!/bin/sh\nD=$(dirname "$0")\ncase "$1" in --version) cat "$D/ver";; update) echo 1.5.29 > "$D/ver"; echo updated;; *) while :; do sleep 1; done;; esac\n');
  await chmod(join(bin, 'agy'), 0o755);
  const update = (spec) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', LAUNCHER], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', () => resolve(JSON.parse(out.split('\n').find((l) => l.startsWith('{"mambabot"')))));
    child.stdin.end(launcherInput({ mode: 'update', tool: 'agy', pkg: null, self: ['update'], version: null, registries: [], ...spec }));
  });
  const running = spawn(join(bin, 'agy'), [], { stdio: 'ignore' });
  try {
    await until(async () => (await new Promise((r) => spawn('pgrep', ['-x', 'agy']).on('close', r))) === 0, 'agy running');
    assert.deepEqual(await update({ busyOk: false }), { mambabot: 1, tool: 'agy', ok: false, error: 'busy' });
    assert.equal((await readFile(join(bin, 'ver'), 'utf8')).trim(), '1.5.22');
    const done = await update({ busyOk: true });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.method, 'self');
    assert.deepEqual([done.before, done.after], ['1.5.22', '1.5.29']);
  } finally {
    running.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});
