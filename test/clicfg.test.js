import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliSettings, coerce, fieldsOf, nest, toolOf } from '../src/cli-settings.js';
import { CliInstaller } from '../src/cli-install.js';
import { loginStep } from '../src/login-step.js';
import { RemoteHosts } from '../src/remote-runtimes.js';
import { isSafeUiMcpTool } from '../src/ui-mcp.js';
import { finalStatus, login, makeDirs, readEvents, request, startApp, textOf } from './helpers.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const bundled = async (tool) => JSON.parse(await readFile(fileURLToPath(new URL(`../src/cli-schemas/${tool}.json`, import.meta.url)), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = { info() {}, warn() {}, error() {} };

test('vendor schemas become typed settings; values are checked and nested the way each CLI takes them', async () => {
  const fields = fieldsOf(await bundled('claude'), { envKeys: true });
  const f = (k) => fields.find((x) => x.key === k);
  assert.equal(f('autoCompactEnabled').type, 'boolean');
  assert.equal(f('effortLevel').type, 'enum');
  assert.ok(f('effortLevel').enum.includes('high'));
  assert.equal(f('env.CLAUDE_CODE_AUTO_COMPACT_WINDOW').type, 'string');
  const agy = fieldsOf(await bundled('agy'));
  assert.equal(agy.find((x) => x.key === 'useG1Credits').type, 'boolean');
  assert.deepEqual(agy.find((x) => x.key === 'verbosity').enum, ['high', 'medium', 'low']);

  assert.deepEqual(nest({ 'env.A': '1', b: true, 'env.C': '2' }), { env: { A: '1', C: '2' }, b: true });
  assert.equal(coerce({ type: 'boolean' }, '关'), false);
  assert.equal(coerce({ type: 'boolean' }, 'true'), true);
  assert.equal(coerce({ type: 'integer', min: 10, max: 100 }, '80%'), 80);
  assert.throws(() => coerce({ type: 'integer', min: 10, max: 100 }, '5'), /不能小于 10/);
  assert.throws(() => coerce({ type: 'integer' }, 'abc'), /整数/);
  assert.throws(() => coerce({ type: 'enum', enum: ['low', 'high'] }, 'max'), /可选值：low \/ high/);
  assert.deepEqual(coerce({ type: 'json' }, '{"a":1}'), { a: 1 });
  assert.equal(coerce({ type: 'string' }, ''), null);
  assert.equal(toolOf('codex@pc1'), 'codex');
  assert.equal(toolOf('gemini:acct'), 'agy');
  assert.equal(toolOf('claude:/x'), 'claude');
  assert.equal(toolOf('other'), null);
});

test('Claude Code and Antigravity settings: offered keys, checks, --settings and the private settings file', async () => {
  const dirs = await makeDirs();
  const gem = join(dirs.root, 'gem');
  await mkdir(join(gem, 'antigravity-cli'), { recursive: true });
  await writeFile(join(gem, 'antigravity-cli', 'settings.json'), JSON.stringify({ trustedWorkspaces: ['/w'] }));
  const cfg = {
    dataDir: dirs.dataDir, claudeBin: '/opt/claude', codexBin: '', geminiBin: process.execPath, geminiPrefixArgs: [fixture('fake-gemini.mjs')],
    geminiDir: gem, geminiAccounts: [], autoCheckServices: false,
  };
  const calls = [];
  // Stands in for `agy --settings <json> help`: Antigravity's own parse of the values.
  const run = async (cmd, args) => {
    const s = JSON.parse(args[args.indexOf('--settings') + 1]);
    calls.push(s);
    return 'verbosity' in s && s.verbosity === 'high' ? { code: 1, out: 'Error: --settings: invalid value for setting "verbosity": no' } : { code: 0, out: 'Usage of agy' };
  };
  try {
    const s = await new CliSettings({ cfg, log: quiet, run }).load();
    const v = await s.view('claude');
    assert.equal(v.source, 'bundled');
    assert.deepEqual(v.featured.map((x) => x.key), ['autoCompactEnabled', '@compactAt', 'effortLevel']);
    const keys = new Set(v.fields.map((x) => x.key));
    for (const hidden of ['permissions', 'hooks', 'apiKeyHelper', 'env.ANTHROPIC_API_KEY', 'cleanupPeriodDays', 'model', 'sandbox', 'env.CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'enableAllProjectMcpServers', 'autoUpdatesChannel']) {
      assert.ok(!keys.has(hidden), `${hidden} must not be offered`);
    }
    assert.ok(keys.has('env.BASH_DEFAULT_TIMEOUT_MS') && keys.has('alwaysThinkingEnabled'));

    assert.deepEqual(s.claudeArgs({ window: 1000000 }), []);
    assert.equal((await s.set('claude', '压缩时机', '80')).value, 80);
    assert.deepEqual(s.claudeArgs({ window: 1000000 }), ['--settings', '{"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"800000"}}']);
    // Unknown window: the percentage is left out rather than guessed.
    assert.deepEqual(s.claudeArgs({ window: 0 }), []);
    await s.set('claude', 'autoCompactEnabled', '关');
    await s.set('claude', 'env.BASH_DEFAULT_TIMEOUT_MS', '300000');
    assert.deepEqual(JSON.parse(s.claudeArgs({ window: 200000 })[1]), {
      autoCompactEnabled: false, env: { BASH_DEFAULT_TIMEOUT_MS: '300000', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '160000' },
    });
    await assert.rejects(s.set('claude', 'effortLevel', 'ultra'), /默认推理强度：可选值/);
    await assert.rejects(s.set('claude', 'permissions', '{}'), /没有叫「permissions」的设置/);
    await assert.rejects(s.set('claude', '@compactAt', 5), /不能小于 10/);
    await s.set('claude', '@compactAt', null);
    assert.equal((await s.view('claude')).featured.find((x) => x.key === '@compactAt').value, undefined);
    const again = await new CliSettings({ cfg, log: quiet, run }).load();
    assert.deepEqual(again.values.claude, { autoCompactEnabled: false, 'env.BASH_DEFAULT_TIMEOUT_MS': '300000' });

    // Antigravity: MambaBot's keys go into the CLI directory it runs Antigravity with; the CLI's own stay.
    assert.ok(s.available('agy'));
    assert.deepEqual((await s.view('agy')).featured.map((x) => x.key), ['@defaultEffort', 'useG1Credits']);
    await s.set('agy', 'defaultEffort', 'xhigh');
    assert.equal(s.agyDefaultEffort(), 'xhigh');
    const file = join(gem, 'antigravity-cli', 'settings.json');
    // Virtual MambaBot key `@defaultEffort` stays in cli-settings.json, never written into agy's settings.json.
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { trustedWorkspaces: ['/w'] });
    assert.equal(calls.length, 0);
    await s.set('agy', 'useG1Credits', 'true');
    await s.set('agy', 'verbosity', 'low');
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { trustedWorkspaces: ['/w'], useG1Credits: true, verbosity: 'low' });
    await assert.rejects(s.set('agy', 'verbosity', 'high'), /Antigravity 不接受这个设置：invalid value/);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).verbosity, 'low');
    await s.set('agy', 'useG1Credits', null);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { trustedWorkspaces: ['/w'], verbosity: 'low' });
    assert.deepEqual(calls.at(-1), { verbosity: 'low' });
    const reloaded = await new CliSettings({ cfg, log: quiet, run }).load();
    assert.equal(reloaded.agyDefaultEffort(), 'xhigh');
    await s.set('agy', '默认推理强度', null);
    assert.equal(s.agyDefaultEffort(), null);
    // Never the owner's own ~/.gemini: their terminal sessions would change too.
    const own = new CliSettings({ cfg: { ...cfg, geminiDir: join(homedir(), '.gemini') }, log: quiet, run });
    assert.equal(own.available('agy'), false);
    assert.deepEqual(await s.compactSummary(), {
      claude: { name: 'Claude Code', supported: true, value: null, canOff: true, off: true },
      agy: { name: 'Antigravity CLI', supported: false, value: null, canOff: false, off: false },
    });
  } finally {
    await dirs.cleanup();
  }
});

test('Codex settings come from its app-server and reach the thread; replies carry the settings; the AI sets them', async () => {
  const dirs = await makeDirs();
  const codexHome = join(dirs.root, 'codex-home');
  await mkdir(codexHome, { recursive: true });
  const ctx = await startApp(dirs, {
    codexBin: process.execPath, codexPrefixArgs: [fixture('fake-codex-config.mjs')], codexHome, claudePrefixArgs: [fixture('argv-claude.mjs')],
  });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    for (let i = 0; i < 50 && !(await api('GET', '/api/models')).json.runtimes.find((r) => r.id === 'codex')?.models.length; i += 1) await sleep(100);

    const view = (await api('GET', '/api/cli/settings/codex')).json;
    assert.equal(view.version, '0.177.3');
    assert.deepEqual(view.featured.map((f) => f.key), ['@compactAt', 'model_reasoning_effort', 'model_reasoning_summary']);
    // The picker's levels are the choice for Codex's reasoning effort.
    assert.deepEqual(view.featured[1].enum, ['low', 'high']);
    assert.deepEqual(view.featured[2].enum, ['auto', 'concise', 'detailed', 'none']);
    const keys = view.fields.map((f) => f.key);
    assert.ok(keys.includes('features.fast_mode') && keys.includes('background_terminal_max_timeout') && keys.includes('model_auto_compact_token_limit'));
    for (const hidden of ['sandbox_mode', 'mcp_servers', 'history.persistence', 'model_post_turn_compact_threshold_percent']) assert.ok(!keys.includes(hidden), hidden);
    assert.equal(view.fields.find((f) => f.key === 'background_terminal_max_timeout').type, 'integer');

    let put = await api('PUT', '/api/cli/settings/codex', { key: '@compactAt', value: 80 });
    assert.equal(put.status, 200, put.text);
    assert.equal(put.json.view.featured[0].value, 80);
    put = await api('PUT', '/api/cli/settings/codex', { key: 'model_reasoning_summary', value: 'bogus' });
    assert.equal(put.status, 400);
    assert.match(put.json.error, /推理摘要：可选值/);
    // Codex's own check (a scratch CODEX_HOME): a value of the wrong type is refused.
    put = await api('PUT', '/api/cli/settings/codex', { key: 'features.fast_mode', value: 'false' });
    assert.equal(put.status, 200, put.text);
    assert.equal((await api('PUT', '/api/cli/settings/agy', { key: 'x', value: 1 })).status, 409);
    assert.equal((await api('GET', '/api/cli/settings/nope')).status, 404);

    const reply = async (provider, text) => {
      assert.equal((await api('PUT', '/api/prefs', { provider })).status, 200);
      const conv = (await api('POST', '/api/conversations', {})).json.conversation.id;
      const sent = await api('POST', `/api/conversations/${conv}/messages`, { text });
      assert.equal(sent.status, 201, sent.text);
      const { events } = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie, () => {}, 15000);
      const msg = (await api('GET', `/api/conversations/${conv}`)).json.conversation.messages.at(-1);
      return { events, msg };
    };
    let r = await reply('codex', 'hello');
    assert.equal(textOf(r.events), 'CONFIG-OK');
    const threadParams = async () => (await readFile(join(codexHome, 'thread-params.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual((await threadParams()).at(-1), { method: 'thread/start', config: { 'features.fast_mode': false, model_post_turn_compact_threshold_percent: 80 } });

    // A value this Codex version does not take (e.g. after an update) never stops the reply.
    ctx.app.runs.cliSettings.values.codex.background_terminal_max_timeout = 'soon';
    r = await reply('codex', 'again');
    assert.equal(finalStatus(r.events), 'done');
    assert.ok(r.msg.parts.some((p) => p.type === 'notice' && /不接受 CLI 设置/.test(p.text)));
    assert.equal((await threadParams()).at(-1).config, null);
    delete ctx.app.runs.cliSettings.values.codex.background_terminal_max_timeout;

    // Claude Code replies get the settings with --settings.
    assert.equal((await api('PUT', '/api/cli/settings/claude', { key: 'autoCompactEnabled', value: false })).status, 200);
    r = await reply('claude', 'hello');
    assert.equal(finalStatus(r.events), 'done');
    const argv = (await readFile(join(dirs.root, 'claude-argv.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a.includes('--replay-user-messages')).at(-1);
    assert.deepEqual(JSON.parse(argv[argv.indexOf('--settings') + 1]), { autoCompactEnabled: false });

    // The context ring's 「自动压缩」 row.
    const compact = (await api('GET', '/api/cli/settings')).json.compact;
    assert.deepEqual(compact.codex, { name: 'Codex', supported: true, value: 80, canOff: false, off: false });
    assert.equal(compact.claude.off, true);

    // By talking: the assistant-tasks tools, auto-allowed.
    const mcp = ctx.app.taskMcp;
    assert.ok(isSafeUiMcpTool('mcp__assistant-tasks__set_cli_setting') && isSafeUiMcpTool('get_cli_settings'));
    const [, listed] = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.ok(listed.result.tools.some((t) => t.name === 'set_cli_setting'));
    const set = await mcp.call('set_cli_setting', { tool: 'all', key: 'compactAt', value: '75' });
    assert.deepEqual(set.updated.map((u) => [u.tool, u.key, u.value]), [['claude', 'compactAt', 75], ['codex', 'compactAt', 75]]);
    const got = await mcp.call('get_cli_settings', { tool: 'codex', search: 'timeout' });
    assert.ok(got.cliSettings.codex.matches.some((m) => m.key === 'background_terminal_max_timeout'));
    assert.equal(got.cliSettings.codex.featured[0].value, 75);
    await assert.rejects(mcp.call('set_cli_setting', { tool: 'codex', key: 'sandbox_mode', value: 'danger-full-access' }), /没有叫「sandbox_mode」/);
    await assert.rejects(mcp.call('set_cli_setting', { tool: 'all', key: 'effortLevel', value: 'high' }), /只能用于 compactAt/);
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('one-tap install: a missing CLI installs, its service appears without a restart, then the login step', async () => {
  const dirs = await makeDirs();
  await mkdir(join(dirs.root, 'codex-home'), { recursive: true });
  const ctx = await startApp(dirs, {
    codexHome: join(dirs.root, 'codex-home'),
    cliInstallImpl: async (tool) => {
      await sleep(150);
      if (tool === 'codex') return { bin: process.execPath, prefixArgs: [fixture('fake-codex.mjs')] };
      throw new Error('网络不通');
    },
  });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const items = async () => (await api('GET', '/api/cli/install')).json.items;
    assert.deepEqual((await items()).map((i) => [i.id, i.state]), [['codex', 'missing'], ['agy', 'missing']]);
    assert.ok(!(await api('GET', '/api/models')).json.runtimes.some((r) => r.id === 'codex'));
    assert.equal((await api('PUT', '/api/prefs', { provider: 'codex' })).status, 400);

    const started = await api('POST', '/api/cli/install', { id: 'codex' });
    assert.equal(started.json.item.state, 'installing');
    let item;
    for (let i = 0; i < 60; i += 1) {
      item = (await items()).find((x) => x.id === 'codex');
      if (item.state !== 'installing') break;
      await sleep(100);
    }
    assert.equal(item.state, 'installed', item.message);
    assert.match(item.login.command, /CODEX_HOME=.+ login --device-auth$/);
    assert.match(item.login.where, /终端|PowerShell/);
    const runtimes = (await api('GET', '/api/models')).json.runtimes;
    assert.ok(runtimes.some((r) => r.id === 'codex'), runtimes.map((r) => r.id).join());
    assert.equal((await api('PUT', '/api/prefs', { provider: 'codex' })).status, 200);
    assert.ok((await api('GET', '/api/providers')).json.providers.some((p) => p.id === 'codex'));

    await api('POST', '/api/cli/install', { id: 'agy' });
    for (let i = 0; i < 60; i += 1) {
      item = (await items()).find((x) => x.id === 'agy');
      if (item.state !== 'installing') break;
      await sleep(100);
    }
    assert.equal(item.state, 'error');
    assert.equal(item.message, '网络不通');
    assert.equal((await api('POST', '/api/cli/install', { id: 'gemini' })).status, 400);
    assert.equal((await api('POST', '/api/cli/install', { id: 'codex@nowhere' })).status, 404);
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('installing on a connected computer: npm there through the run host, then that computer\'s login step', async () => {
  const dirs = await makeDirs();
  const tools = new Set(['claude']);
  const host = {
    items: [{ host: 'pc1', name: '书房电脑', tools: ['claude'] }],
    status: new Map([['pc1', { online: true, tools: { claude: { version: '2.1' }, codex: null } }]]),
    get: (h) => host.items.find((x) => x.host === h) || null,
    installTool: async (h, tool, spec) => { host.spec = spec; tools.add(tool); return { ok: true, after: '0.177.3' }; },
    probe: async (h) => { host.items[0].tools = [...tools]; host.status.get(h).tools.codex = { version: '0.177.3' }; },
  };
  const refreshed = [];
  const rt = { remoteHosts: host, remoteSvcs: { nameOf: () => '书房电脑', refresh: async (k) => { refreshed.push(k); } } };
  try {
    const inst = new CliInstaller({ cfg: { claudeBin: process.execPath, claudePrefixArgs: ['x'], codexBin: 'c', geminiBin: 'g', npmMirrors: ['https://registry.npmmirror.com'] }, log: quiet, rt });
    assert.deepEqual((await inst.list()).map((i) => [i.id, i.name, i.hostName, i.how]), [
      ['codex@pc1', 'Codex', '书房电脑', 'npm'], ['gemini@pc1', 'Antigravity', '书房电脑', '官方安装脚本'],
    ]);
    inst.start('codex@pc1');
    for (let i = 0; i < 50 && inst.jobs.get('codex@pc1').state === 'installing'; i += 1) await sleep(20);
    const it = (await inst.list())[0];
    assert.equal(it.state, 'installed', it.message);
    assert.deepEqual(host.spec.pkg, '@openai/codex');
    assert.ok(host.spec.registries.includes('https://registry.npmmirror.com'));
    assert.deepEqual(refreshed, ['codex@pc1']);
    assert.equal(it.login.command, 'codex login --device-auth');
    assert.match(it.login.where, /书房电脑/);
    host.installTool = async (h, bin, { pkg, installer }) => {
      assert.equal(bin, 'agy');
      assert.equal(pkg, null);
      const { installerPlan } = await import('../src/run-host.cjs');
      const posix = installerPlan(installer, false, dirs.root);
      const win = installerPlan(installer, true, dirs.root);
      assert.equal(posix.url, 'https://antigravity.google/cli/install.sh');
      assert.deepEqual([posix.cmd, ...posix.args], ['bash', join(dirs.root, 'install.sh')]);
      assert.equal(win.url, 'https://antigravity.google/cli/install.ps1');
      assert.deepEqual([win.cmd, ...win.args], ['powershell', '-NoProfile', '-NonInteractive', '-File', join(dirs.root, 'install.ps1')]);
      tools.add('gemini');
      return { ok: true, after: '1.2.3' };
    };
    inst.start('gemini@pc1');
    for (let i = 0; i < 50 && inst.jobs.get('gemini@pc1').state === 'installing'; i += 1) await sleep(20);
    const agy = inst.item('gemini', 'pc1');
    assert.equal(agy.state, 'installed', agy.message);
    assert.equal(agy.version, '1.2.3');
    assert.match(agy.login.hint, /Google/);
    assert.equal(agy.login.command, 'agy acp --login');
    assert.equal(refreshed.at(-1), 'gemini@pc1');

    // The run host's install mode, end to end through ssh: a CLI already there is reported as such.
    const sshConfig = join(dirs.root, 'ssh_config');
    await writeFile(sshConfig, 'Host pc1\n  HostName 10.0.0.1\n');
    Object.assign(process.env, { FAKE_REMOTE_HOME: join(dirs.root, 'remote'), FAKE_REMOTE_CLAUDE: fixture('fake-claude.mjs'), FAKE_REMOTE_CODEX: fixture('fake-codex.mjs') });
    const hosts = new RemoteHosts({ dataDir: dirs.dataDir, remoteSshBin: process.execPath, remoteSshPrefixArgs: [fixture('fake-remote-ssh.mjs')], sshConfigPath: sshConfig }, quiet);
    await hosts.load();
    await hosts.add('pc1', 'pc');
    const res = await hosts.installTool('pc1', 'codex', { pkg: '@openai/codex' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.already, true);
  } finally {
    await dirs.cleanup();
  }
});

test('Antigravity defaultEffort setting updates /api/models, provider switching, ACP model selection, and MCP tools', async () => {
  const dirs = await makeDirs();
  const gemDir = join(dirs.root, 'mambabot-agy');
  await mkdir(join(gemDir, 'antigravity-cli'), { recursive: true });
  const ctx = await startApp(dirs, {
    geminiBin: process.execPath, geminiPrefixArgs: [fixture('fake-gemini.mjs')], geminiDir: gemDir, geminiEmail: 'agy@example.test',
  });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    for (let i = 0; i < 50 && !(await api('GET', '/api/models')).json.runtimes.find((r) => r.id === 'gemini')?.models.length; i += 1) await sleep(100);

    const before = (await api('GET', '/api/models')).json.runtimes.find((r) => r.id === 'gemini');
    assert.equal(before.models.find((m) => m.value === 'gemini-test').defaultEffort, 'high');

    const view = (await api('GET', '/api/cli/settings/agy')).json;
    assert.equal(view.featured[0].key, '@defaultEffort');
    assert.ok(view.featured[0].enum.includes('xhigh'));

    const put = await api('PUT', '/api/cli/settings/agy', { key: '@defaultEffort', value: 'xhigh' });
    assert.equal(put.status, 200, put.text);
    assert.equal(put.json.view.featured[0].value, 'xhigh');

    const after = (await api('GET', '/api/models')).json.runtimes.find((r) => r.id === 'gemini');
    assert.equal(after.models.find((m) => m.value === 'gemini-test').defaultEffort, 'xhigh');
    assert.equal(after.models.find((m) => m.value === 'claude-test').defaultEffort, 'high', 'falls back to nearest supported effort');
    assert.equal(after.models.find((m) => m.value === 'gemini-pro-orchestrator').defaultEffort, undefined);
    assert.equal(after.defaultModel.effort, 'xhigh');

    // Switching default provider to Antigravity picks xhigh automatically.
    const switched = await api('PUT', '/api/prefs', { provider: 'gemini' });
    assert.equal(switched.status, 200, switched.text);
    assert.equal(switched.json.prefs.model, 'gemini-test');
    assert.equal(switched.json.prefs.effort, 'xhigh');

    // A conversation with effort=null (「默认」) and prefs.effort=null still resolves to gemini-test-xhigh over ACP.
    assert.equal((await api('PUT', '/api/prefs', { runtime: 'gemini', model: 'gemini-test', effort: null })).status, 200);
    const convId = (await api('POST', '/api/conversations', {})).json.conversation.id;
    assert.equal((await api('PATCH', `/api/conversations/${convId}`, { settings: { runtime: 'gemini', model: 'gemini-test', effort: null } })).status, 200);
    const sent = await api('POST', `/api/conversations/${convId}/messages`, { text: 'which model' });
    assert.equal(sent.status, 201, sent.text);
    assert.equal(sent.json.assistantMessage.requested.effort, '');
    const { events } = await readEvents(ctx.port, `/api/conversations/${convId}/events?run=${sent.json.run.id}&after=0`, cookie, () => {}, 15000);
    assert.equal(finalStatus(events), 'done');
    assert.equal(textOf(events), 'MODEL:gemini-test-xhigh');

    // MCP tools expose defaultEffort for antigravity and allow changing/resetting it.
    const mcp = ctx.app.taskMcp;
    const mcpGet = await mcp.call('get_cli_settings', { tool: 'antigravity' });
    assert.equal(mcpGet.cliSettings.antigravity.featured[0].key, 'defaultEffort');
    assert.equal(mcpGet.cliSettings.antigravity.featured[0].value, 'xhigh');

    const mcpSet = await mcp.call('set_cli_setting', { tool: 'antigravity', key: 'defaultEffort', value: 'medium' });
    assert.equal(mcpSet.updated[0].key, 'defaultEffort');
    assert.equal(mcpSet.updated[0].value, 'medium');
    const afterMcp = (await api('GET', '/api/models')).json.runtimes.find((r) => r.id === 'gemini');
    assert.equal(afterMcp.models.find((m) => m.value === 'gemini-test').defaultEffort, 'medium');

    // Resetting defaultEffort restores ACP's natural default ('high').
    await mcp.call('set_cli_setting', { tool: 'antigravity', key: 'defaultEffort', value: '' });
    const afterReset = (await api('GET', '/api/models')).json.runtimes.find((r) => r.id === 'gemini');
    assert.equal(afterReset.models.find((m) => m.value === 'gemini-test').defaultEffort, 'high');
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('the sign-in command names the CLI here and the folder of the login, in the words of the shell there', () => {
  const linux = (tool, o) => loginStep(tool, { windows: false, ...o }).command;
  const windows = (tool, o) => loginStep(tool, { windows: true, ...o }).command;
  assert.equal(linux('claude', { bin: '/home/me/.local/bin/claude' }), '/home/me/.local/bin/claude auth login');
  assert.equal(linux('claude', { bin: '/opt/claude', dir: "/home/me/it's two" }), "CLAUDE_CONFIG_DIR='/home/me/it'\\''s two' /opt/claude auth login");
  assert.equal(linux('codex', { bin: '/opt/codex', dir: '/home/me/codex' }), 'CODEX_HOME=/home/me/codex /opt/codex login --device-auth');
  assert.equal(linux('agy', { bin: '/opt/agy', dir: '/home/me/agy' }), '/opt/agy acp --login --gemini-dir /home/me/agy');
  assert.equal(windows('claude', { bin: 'C:\\My Tools\\claude.exe' }), "& 'C:\\My Tools\\claude.exe' auth login");
  assert.equal(windows('claude', { bin: 'C:\\claude.exe', dir: 'C:\\two' }), "$env:CLAUDE_CONFIG_DIR='C:\\two'; & 'C:\\claude.exe' auth login");
  assert.equal(loginStep('claude', { machine: '书房电脑' }).command, 'claude auth login');
});
