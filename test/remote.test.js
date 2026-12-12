import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRuntime, runtimeId } from '../src/runtimes.js';
import { LAUNCHER, launcherCommand } from '../src/remote-launcher.js';
import { explainRemote, shortVersion } from '../src/remote-runtimes.js';
import { finalStatus, login, makeDirs, readEvents, request, startApp } from './helpers.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const FAKE_SSH = fixture('fake-remote-ssh.mjs');
const FAKE_MON_SSH = fixture('fake-ssh.mjs');

test('remote runtime ids, the launcher and failure messages', () => {
  assert.deepEqual(parseRuntime('claude@studio-pc'), { provider: 'claude', account: null, machine: 'studio-pc' });
  assert.deepEqual(parseRuntime('codex@dev-laptop'), { provider: 'codex', account: null, machine: 'dev-laptop' });
  assert.deepEqual(parseRuntime('gemini@pc'), { provider: 'gemini', account: null, machine: 'pc' });
  assert.equal(parseRuntime('claude@bad/host'), null);
  assert.deepEqual(parseRuntime('claude:/home/u/.claude-two'), { provider: 'claude', account: '/home/u/.claude-two' });
  assert.equal(runtimeId('codex', null, 'pc'), 'codex@pc');
  assert.equal(runtimeId('claude', '/a', 'pc'), 'claude@pc');
  // The launcher travels inside single quotes (PowerShell and POSIX) and as a native argument.
  assert.doesNotMatch(LAUNCHER, /['"]/);
  const script = Buffer.from(launcherCommand('windows').split(' ').pop(), 'base64').toString('utf16le');
  assert.match(script, /^\$ProgressPreference = 'SilentlyContinue'\n\$js = '/);
  assert.match(launcherCommand('linux'), /^node -e '/);
  assert.equal(shortVersion('2.1.337 (Claude Code)'), '2.1.337');
  assert.equal(shortVersion('codex-cli 0.169.0'), '0.169.0');
  assert.equal(explainRemote('PC', 'ssh: connect to host x port 22: Connection refused\n', 255), '连不上「PC」（离线、休眠或网络断开）。');
  assert.match(explainRemote('PC', 'MAMBABOT_NO_BIN codex\n', 127), /「PC」上没有找到 codex/);
  assert.match(explainRemote('PC', 'MAMBABOT_NO_CWD D:\\x\n', 126), /没有这个目录：D:\\x/);
  assert.equal(explainRemote('PC', 'something else', 1), null);
});

test('replies run on a connected computer; its sessions and threads stay there', async () => {
  const dirs = await makeDirs();
  const sshConfig = join(dirs.root, 'ssh_config');
  await writeFile(sshConfig, 'Host pc1\n  HostName 10.0.0.1\nHost gone\n  HostName 10.0.0.2\nHost rented-gpu\n  HostName 10.0.0.3\n');
  const remoteHome = join(dirs.root, 'remote');
  const saved = { ...process.env };
  Object.assign(process.env, {
    FAKE_REMOTE_HOME: remoteHome, FAKE_REMOTE_CLAUDE: fixture('fake-claude.mjs'), FAKE_REMOTE_CODEX: fixture('fake-codex.mjs'),
    FAKE_REMOTE_OFFLINE: 'gone', FAKE_SSH_LOG: join(dirs.root, 'ssh.log'), FAKE_SSH_MAP: '',
  });
  const ctx = await startApp(dirs, {
    remoteSshBin: process.execPath, remoteSshPrefixArgs: [FAKE_SSH], sshConfigPath: sshConfig,
    monitorSshBin: process.execPath, monitorSshPrefixArgs: [FAKE_MON_SSH], monitorExclude: [],
    codexBin: process.execPath, codexPrefixArgs: [fixture('fake-codex.mjs')], codexHome: dirs.root, codexEmail: '',
  });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const reply = async (conv, text, extra = {}) => {
      const sent = await api('POST', `/api/conversations/${conv}/messages`, { text, ...extra });
      assert.equal(sent.status, 201, sent.text);
      const { events } = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie, () => {}, 20000);
      const msg = (await api('GET', `/api/conversations/${conv}`)).json.conversation.messages.find((x) => x.id === sent.json.assistantMessage.id);
      return { events, msg, text: msg.parts.filter((p) => p.type === 'text').map((p) => p.text).join('') };
    };

    // Only aliases of ~/.ssh/config can be connected.
    assert.equal((await api('POST', '/api/remote-hosts', { host: 'nope' })).status, 400);
    const added = await api('POST', '/api/remote-hosts', { host: 'pc1', name: '测试电脑' });
    assert.equal(added.status, 201, added.text);
    const pc1 = added.json.hosts.find((h) => h.host === 'pc1');
    assert.equal(pc1.online, true);
    assert.equal(pc1.os, 'linux');
    assert.ok(pc1.tools.claude && pc1.tools.codex);
    const offline = (await api('POST', '/api/remote-hosts', { host: 'gone', name: '关机的电脑' })).json.hosts.find((h) => h.host === 'gone');
    assert.equal(offline.online, false);
    assert.match(offline.error, /Connection refused/);

    const models = (await api('GET', '/api/models')).json;
    const ids = models.runtimes.map((r) => r.id);
    assert.ok(ids.includes('claude@pc1') && ids.includes('codex@pc1'), ids.join());
    assert.ok(!ids.some((id) => id.endsWith('@gone')));
    const rc = models.runtimes.find((r) => r.id === 'claude@pc1');
    assert.equal(rc.available, true, rc.message);
    assert.equal(rc.name, 'Claude · 测试电脑');
    assert.equal(rc.features.btw, false);
    assert.ok(rc.models.some((m) => m.value === 'haiku'));
    // Checked in that computer's home, never in one of this server's directories.
    const rx = models.runtimes.find((r) => r.id === 'codex@pc1');
    assert.equal(rx.available, true, rx.message);
    assert.equal(rx.detail, '在这台电脑上运行 · codex@example.test');

    // A Claude chat on pc1: runs in pc1's home, with the remote system prompt; the next reply resumes there.
    const chat = (await api('POST', '/api/conversations', { runtime: 'claude@pc1' })).json.conversation;
    assert.equal(chat.settings.machine, 'pc1');
    const r1 = await reply(chat.id, 'cwd?');
    assert.equal(finalStatus(r1.events), 'done');
    assert.equal(r1.text, `cwd=${join(remoteHome, 'pc1')}`);
    assert.equal(r1.msg.machine, 'pc1');
    assert.equal(r1.msg.provider, 'claude');
    const r2 = await reply(chat.id, 'args', { parentId: r1.msg.id });
    assert.match(r2.text, new RegExp(`^resume=${r1.msg.sessionId} `));
    const r3 = await reply(chat.id, 'handoff?', { parentId: r2.msg.id });
    assert.match(r3.text, /你运行在所有者自己的电脑「测试电脑」上（Linux）/);
    // MambaBot's own tools reach it through the run's tunnel; the server's browser does not.
    assert.match(r3.text, /assistant-tasks/);
    assert.doesNotMatch(r3.text, /browseros-neo/);
    assert.equal((await api('GET', `/api/conversations/${chat.id}/status`)).json.machine, 'pc1');

    // A reply that fails for an account reason there (no balance) makes that runtime unavailable,
    // so the next message is refused with the reason at once; the owner's re-check clears it.
    const broke = await reply(chat.id, 'nobalance', { parentId: r3.msg.id });
    assert.equal(broke.msg.status, 'error');
    const held = (await api('GET', '/api/models')).json.runtimes.find((r) => r.id === 'claude@pc1');
    assert.equal(held.available, false);
    assert.match(held.message, /「测试电脑」上的 Claude 暂不可用：.*Insufficient account balance/);
    const refused = await api('POST', `/api/conversations/${chat.id}/messages`, { text: 'echo', parentId: r3.msg.id });
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, /Insufficient account balance/);
    assert.equal((await api('POST', '/api/remote-hosts/pc1/check')).status, 200);
    assert.equal((await api('GET', '/api/models')).json.runtimes.find((r) => r.id === 'claude@pc1').available, true);

    // Its account and limits come from pc1's CLI.
    const acct = (await api('GET', '/api/account?runtime=claude%40pc1')).json;
    assert.equal(acct.machineName, '测试电脑');
    assert.equal(acct.account.email, 'owner@example.test');

    // Moving the chat back to this server starts a new session there with the history as text.
    assert.equal((await api('PATCH', `/api/conversations/${chat.id}`, { settings: { runtime: 'claude', model: 'haiku' } })).status, 200);
    const back = await reply(chat.id, 'args', { parentId: r3.msg.id });
    assert.match(back.text, /^resume= /);
    assert.equal(back.msg.machine, undefined);

    // Codex on pc1 keeps its thread there.
    const cx = (await api('POST', '/api/conversations', { runtime: 'codex@pc1' })).json.conversation;
    const x1 = await reply(cx.id, 'hello');
    assert.equal(x1.text, 'CODEX:hello');
    assert.equal(x1.msg.machine, 'pc1');
    const x2 = await reply(cx.id, 'history', { parentId: x1.msg.id });
    assert.equal(x2.text, `THREAD:${x1.msg.codexThreadId} TURNS:1 FIRST:history`);
    assert.equal((await api('GET', '/api/account?runtime=codex%40pc1')).json.account.email, 'codex@example.test');

    // Tasks and the default for new chats can name a computer too.
    const task = await api('POST', '/api/tasks', { name: 'pc task', prompt: 'hello', cron: '0 9 * * *', runtime: 'codex@pc1' });
    assert.equal(task.status, 201, task.text);
    assert.equal(task.json.task.machine, 'pc1');
    assert.equal((await api('PUT', '/api/prefs', { runtime: 'claude@pc1', model: 'haiku', effort: '' })).status, 200);
    const m2 = (await api('GET', '/api/models')).json;
    assert.equal(m2.defaultRuntime, 'claude@pc1');
    assert.equal(m2.prefs.model, 'haiku');
    assert.equal((await api('POST', '/api/conversations', {})).json.conversation.settings.machine, 'pc1');
    // Settings' "new chats start on" list shows the computer as the default, not this server's service.
    const provs = (await api('GET', '/api/providers')).json;
    assert.equal(provs.active, 'claude@pc1');
    assert.deepEqual(provs.providers.filter((p) => p.active).map((p) => p.id), ['claude@pc1']);
    assert.equal(provs.providers.find((p) => p.id === 'codex@pc1').remote.available, true);
    assert.equal((await api('GET', '/api/account')).json.runtime, 'claude@pc1');
    // Picking this server's Claude there moves the default back.
    assert.equal((await api('PUT', '/api/prefs', { provider: 'claude' })).status, 200);
    assert.equal((await api('GET', '/api/models')).json.defaultRuntime, 'claude');
    assert.equal((await api('GET', '/api/providers')).json.active, 'claude');
    assert.equal((await api('PUT', '/api/prefs', { runtime: 'codex@pc1' })).status, 200);
    assert.equal((await api('PUT', '/api/prefs', { runtime: 'claude' })).status, 200);
    assert.equal((await api('GET', '/api/models')).json.defaultRuntime, 'claude');

    // The computer goes off: the reply fails with a plain reason, not a hang.
    process.env.FAKE_REMOTE_OFFLINE = 'gone,pc1';
    const off = await api('POST', `/api/conversations/${cx.id}/messages`, { text: 'hello', parentId: x2.msg.id });
    assert.equal(off.status, 201, off.text);
    await readEvents(ctx.port, `/api/conversations/${cx.id}/events?run=${off.json.run.id}&after=0`, cookie, () => {}, 20000);
    const failed = (await api('GET', `/api/conversations/${cx.id}`)).json.conversation.messages.find((x) => x.id === off.json.assistantMessage.id);
    assert.equal(failed.status, 'error');
    assert.match(failed.error, /连不上「测试电脑」/);
    process.env.FAKE_REMOTE_OFFLINE = 'gone';

    // Disconnecting removes its runtimes.
    const left = await api('DELETE', '/api/remote-hosts/pc1');
    assert.equal(left.status, 200);
    assert.ok(!left.json.runtimes.some((r) => r.id.endsWith('@pc1')));

    // 设备监控: a hidden computer is listed apart, not scanned, and can be shown again.
    await api('GET', '/api/monitor');
    const hid = await api('POST', '/api/monitor/hidden', { id: 'rented-gpu', hidden: true });
    assert.equal(hid.status, 200, hid.text);
    assert.deepEqual(hid.json.hidden.map((h) => h.id), ['rented-gpu']);
    assert.ok(!hid.json.machines.some((m) => m.id === 'rented-gpu'));
    assert.deepEqual(JSON.parse(await readFile(join(dirs.dataDir, 'monitor.json'), 'utf8')).hidden, ['rented-gpu']);
    assert.equal((await api('POST', '/api/monitor/hidden', { id: 'not-there', hidden: true })).status, 404);
    const shown = await api('POST', '/api/monitor/hidden', { id: 'rented-gpu', hidden: false });
    assert.deepEqual(shown.json.hidden, []);
    assert.ok(shown.json.machines.some((m) => m.id === 'rented-gpu'));
  } finally {
    await ctx.app.close();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await dirs.cleanup();
  }
});
