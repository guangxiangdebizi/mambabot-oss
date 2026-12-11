import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { finalStatus, login, makeDirs, readEvents, request, startApp } from './helpers.js';

// Replies that outlive a restart of the server or a lost connection to the owner's computer.

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, what, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(30)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error(`timed out: ${what}`);
}

/** The text of a 'slow' reply counts up: every line once, in order, whatever happened meanwhile. */
function assertCounting(text, atLeast = 1) {
  const lines = text.trim().split('\n');
  assert.ok(lines.length >= atLeast, `${lines.length} lines, expected at least ${atLeast}`);
  assert.deepEqual(lines, lines.map((_, i) => `第${i + 1}行`));
  return lines.length;
}

async function client(ctx, cookie = null) {
  const jar = cookie || await login(ctx.port, ctx.password);
  const api = async (method, path, body) => {
    const res = await request(ctx.port, method, path, { body, cookie: jar });
    if (res.status >= 300) throw new Error(`${method} ${path}: ${res.status} ${res.text}`);
    return res.json;
  };
  const conv = async (id) => (await api('GET', `/api/conversations/${id}`)).conversation;
  return {
    cookie: jar, api, conv,
    start: async (text, body = {}) => {
      const { conversation } = await api('POST', '/api/conversations', body);
      return { id: conversation.id, ...(await api('POST', `/api/conversations/${conversation.id}/messages`, { text })) };
    },
    reply: async (id) => (await conv(id)).messages.filter((m) => m.role === 'assistant').at(-1),
    text: async (id) => (await conv(id)).messages.filter((m) => m.role === 'assistant').at(-1).parts.filter((p) => p.type === 'text').map((p) => p.text).join(''),
    follow: (id, run, after = 0, on = () => {}) => readEvents(ctx.port, `/api/conversations/${id}/events?run=${run}&after=${after}`, jar, on, 20000),
  };
}

test('a reply keeps running through a restart and continues where it was', async () => {
  const dirs = await makeDirs();
  let ctx = await startApp(dirs);
  try {
    let c = await client(ctx);
    const { id, run } = await c.start('slow');
    await until(async () => (await c.text(id)).includes('第5行'), 'the first lines');
    const started = Date.now();
    await ctx.app.close();
    assert.ok(Date.now() - started < 3000, 'a running reply does not hold up the restart');
    const saved = JSON.parse(await readFile(join(dirs.dataDir, 'conversations', `${id}.json`), 'utf8'));
    assert.equal(saved.messages.at(-1).status, 'running');
    const before = assertCounting(saved.messages.at(-1).parts[0].text, 5);
    await sleep(300);

    ctx = await startApp(dirs);
    c = await client(ctx, c.cookie);
    assert.equal((await c.reply(id)).status, 'running');
    await until(async () => assertCounting(await c.text(id)) > before + 10, 'more lines');

    // A page that was following is told to load the reply again, then follows from there.
    assert.equal((await c.follow(id, run.id, 3)).gone, true);
    const now = (await c.conv(id)).run;
    assert.equal(now.id, run.id);
    const seen = await c.follow(id, now.id, now.seq, (_ev, all) => (all.length >= 5 ? 'close' : undefined));
    assert.ok(seen.events.every((ev) => ev.seq > now.seq));

    // Its tools still work, and stopping it ends the process.
    const mcp = JSON.parse(await readFile(join(dirs.dataDir, 'run-mcp', `mcp-${run.id}.json`), 'utf8'));
    const tool = await request(ctx.port, 'POST', '/internal/mcp/tasks', {
      body: { jsonrpc: '2.0', id: 1, method: 'ping' }, headers: mcp.mcpServers['assistant-tasks'].headers,
    });
    assert.equal(tool.status, 200, tool.text);
    await c.api('POST', `/api/conversations/${id}/stop`, {});
    const done = await until(async () => { const m = await c.reply(id); return m.status === 'stopped' && m; }, 'the stop');
    assertCounting(done.parts[0].text, before);
    assert.equal(done.link, undefined);
    assert.equal(JSON.parse(await readFile(join(dirs.dataDir, 'conversations', `${id}.json`), 'utf8')).live, undefined);
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('a crash loses nothing: the reply is read again from the last saved point', async () => {
  const dirs = await makeDirs();
  let ctx = await startApp(dirs);
  try {
    let c = await client(ctx);
    const { id } = await c.start('slow');
    const file = join(dirs.dataDir, 'conversations', `${id}.json`);
    await until(async () => (await readFile(file, 'utf8')).includes('第10行'), 'a save');
    await sleep(500);
    // As after a SIGKILL: the file is whatever was saved last, the process is still there.
    const disk = readFileSync(file, 'utf8');
    for (const run of ctx.app.runs.active.values()) { run.detached = true; run.child.detach(); }
    ctx.app.runs.active.clear();
    await ctx.app.close();
    writeFileSync(file, disk);

    ctx = await startApp(dirs);
    c = await client(ctx, c.cookie);
    await until(async () => assertCounting(await c.text(id)) > 40, 'the lines after the crash');
    await c.api('POST', `/api/conversations/${id}/stop`, {});
    await until(async () => (await c.reply(id)).status === 'stopped', 'the stop');
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('an approval asked before a restart can be answered after it', async () => {
  const dirs = await makeDirs();
  let ctx = await startApp(dirs);
  try {
    let c = await client(ctx);
    const { id } = await c.start('tool');
    const pending = async () => (await c.reply(id)).parts.find((p) => p.type === 'approval' && p.state === 'pending');
    await until(pending, 'the approval');
    await ctx.app.close();
    ctx = await startApp(dirs);
    c = await client(ctx, c.cookie);
    const ask = await until(pending, 'the approval after the restart');
    await c.api('POST', `/api/conversations/${id}/approvals/${ask.id}`, { decision: 'allow_run' });
    const done = await until(async () => { const m = await c.reply(id); return m.status === 'done' && m; }, 'the end');
    assert.equal(done.parts.find((p) => p.type === 'approval').state, 'allowed_run');
    assert.equal(await c.text(id), 'allowed+session:Bash');
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('a reply whose process is gone after a restart says so', async () => {
  const dirs = await makeDirs();
  let ctx = await startApp(dirs);
  try {
    const c0 = await client(ctx);
    const { id } = await c0.start('slow');
    await until(async () => (await c0.text(id)).includes('第3行'), 'the first lines');
    await ctx.app.close();
    // What a reboot of the machine leaves behind: the files, but no process.
    const file = join(dirs.dataDir, 'conversations', `${id}.json`);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    saved.live.runId = '00000000-0000-4000-8000-000000000000';
    await writeFile(file, JSON.stringify(saved));
    ctx = await startApp(dirs);
    const c = await client(ctx, c0.cookie);
    const msg = await until(async () => { const m = await c.reply(id); return m.status !== 'running' && m; }, 'the verdict');
    assert.equal(msg.status, 'interrupted');
    assert.match(msg.error, /服务在回复过程中重启/);
    assertCounting(msg.parts[0].text, 3);
    // The chat goes on.
    const next = await c.api('POST', `/api/conversations/${id}/messages`, { text: 'echo', parentId: msg.id });
    assert.equal(finalStatus((await c.follow(id, next.run.id)).events), 'done');
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('a reply on another computer survives a lost connection and a restart', async () => {
  const dirs = await makeDirs();
  const sshConfig = join(dirs.root, 'ssh_config');
  await writeFile(sshConfig, 'Host pc1\n  HostName 10.0.0.1\n');
  const cut = join(dirs.root, 'cut');
  const saved = { ...process.env };
  Object.assign(process.env, {
    FAKE_REMOTE_HOME: join(dirs.root, 'remote'), FAKE_REMOTE_CLAUDE: fixture('fake-claude.mjs'), FAKE_REMOTE_CODEX: fixture('fake-codex.mjs'),
    FAKE_REMOTE_OFFLINE: '', FAKE_REMOTE_CUT: cut,
  });
  const cfg = {
    remoteSshBin: process.execPath, remoteSshPrefixArgs: [fixture('fake-remote-ssh.mjs')], sshConfigPath: sshConfig,
    monitorEnabled: false, runLinkTiming: { retryMs: 100, retryMaxMs: 300 },
  };
  let ctx = await startApp(dirs, cfg);
  const cutOff = async () => { await writeFile(cut, ''); await sleep(250); await rm(cut, { force: true }); };
  try {
    let c = await client(ctx);
    await c.api('POST', '/api/remote-hosts', { host: 'pc1', name: '测试电脑' });
    const { id } = await c.start('slow', { runtime: 'claude@pc1' });
    await until(async () => (await c.text(id)).includes('第5行'), 'the first lines');

    // The connection drops while the computer cannot be reached: the reply says so and waits.
    process.env.FAKE_REMOTE_OFFLINE = 'pc1';
    await cutOff();
    const down = await until(async () => { const m = await c.reply(id); return m.link && m; }, 'the lost connection');
    assert.equal(down.status, 'running');
    const before = assertCounting(await c.text(id));
    await sleep(500);
    assert.equal(assertCounting(await c.text(id)), before);
    // It is back: what was said meanwhile arrives, each line once.
    process.env.FAKE_REMOTE_OFFLINE = '';
    await until(async () => !(await c.reply(id)).link, 'the connection');
    await until(async () => assertCounting(await c.text(id)) > before + 12, 'the missed lines');

    // The server restarts: the reply over there is found again too.
    await ctx.app.close();
    ctx = await startApp(dirs, cfg);
    c = await client(ctx, c.cookie);
    const mid = assertCounting(await c.text(id));
    await until(async () => assertCounting(await c.text(id)) > mid + 10, 'lines after the restart');

    // Stopped while out of reach: that takes effect here at once, and there on the next contact.
    process.env.FAKE_REMOTE_OFFLINE = 'pc1';
    await cutOff();
    await until(async () => (await c.reply(id)).link, 'the second drop');
    await c.api('POST', `/api/conversations/${id}/stop`, {});
    const stopped = await until(async () => { const m = await c.reply(id); return m.status === 'stopped' && m; }, 'the stop', 4000);
    assertCounting(stopped.parts[0].text, mid);
    assert.equal(stopped.link, undefined);
    process.env.FAKE_REMOTE_OFFLINE = '';

    // Stopped while connected, and on to the next message. (The drops above may have hit a check of
    // that computer; the owner's 重新检查 clears it.)
    await c.api('POST', '/api/remote-hosts/pc1/check');
    const again = await c.start('slow', { runtime: 'claude@pc1' });
    await until(async () => (await c.text(again.id)).includes('第5行'), 'the first lines');
    await c.api('POST', `/api/conversations/${again.id}/stop`, {});
    const ended = await until(async () => { const m = await c.reply(again.id); return m.status === 'stopped' && m; }, 'the stop', 4000);
    const next = await c.api('POST', `/api/conversations/${again.id}/messages`, { text: 'echo', parentId: ended.id });
    assert.equal(finalStatus((await c.follow(again.id, next.run.id)).events), 'done');

    // The computer is off from the start: a plain reason, not a hang.
    process.env.FAKE_REMOTE_OFFLINE = 'pc1';
    const off = await c.start('hello', { runtime: 'claude@pc1' });
    const failed = await until(async () => { const m = await c.reply(off.id); return m.status === 'error' && m; }, 'the failure');
    assert.match(failed.error, /连不上「测试电脑」/);
  } finally {
    await ctx.app.close();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await dirs.cleanup();
  }
});
