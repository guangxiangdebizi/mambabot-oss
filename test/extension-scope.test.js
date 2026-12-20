import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { makeDirs } from './helpers.js';
import { textSkill, mapServer } from '../src/extension-catalog.js';
import { extensionAction } from '../src/routes-extensions.js';
import { ExtensionRegistry } from '../src/extensions.js';
import { CodexClient, codexProcessConfig } from '../src/codex.js';
import { extensionEvents } from '../public/extension-source.js';
import { TaskMcp } from '../src/schedule.js';

const runtime = { id: 'codex', provider: 'codex' };
const source = { id: 'claude', provider: 'claude' };
const skill = { name: 'work', version: '1.0.0', purpose: 'Demo', body: 'Sort lines', example: 'b a', expected: 'a b' };

async function fixture(t) {
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  const cfg = { ...dirs, codexHome: join(dirs.root, 'codex'), extensionHome: dirs.root };
  const config = join(cfg.codexHome, 'config.toml');
  const folder = join(cfg.codexHome, 'skills', 'sample');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'SKILL.md'), '---\nname: sample\ndescription: sample\n---\n# Demo');
  await writeFile(config, '[mcp_servers.sample]\ncommand="echo"\n[mcp_servers.sample.env]\nTEST="private"\n');
  const project = { id: 'p1', dir: join(dirs.root, 'project') };
  await mkdir(project.dir);
  const reg = new ExtensionRegistry(cfg);
  await reg.load();
  return { cfg, config, project, target: { runtime, project, source }, reg };
}

test('same name, legacy keys, write failure, restart, verification and reset are scoped', async t => {
  const { config, cfg, reg, target, project } = await fixture(t);
  const original = await readFile(config, 'utf8');
  await mkdir(cfg.dataDir);
  await writeFile(reg.statePath, JSON.stringify({ disabled: ['codex:sample'] }));
  await reg.load();
  const before = await reg.discover(target);
  assert.equal(before.legacyCount, 1);
  assert.equal(before.skills.length, 1);
  const { id, desired } = before.mcpServers.find(s => s.name === 'sample');
  assert.equal(desired, true);
  assert.notEqual(id, before.skills[0].id);
  await assert.rejects(reg.setEnabled('codex:sample', false, target), { status: 409 });
  await assert.rejects(reg.setEnabled(id, false, { runtime }), { status: 409 });
  await reg.setEnabled(id, false, target);
  const next = new ExtensionRegistry(cfg);
  await next.load();
  const plan = await next.codexPlan(project, 'r1');
  const args = codexProcessConfig(cfg, [], 'manual', plan).args;
  assert.match(args.join(' '), /"sample" = \{ "enabled" = false/);
  assert.deepEqual((await next.codexPlan(null, 'r2')).disabled, []);
  assert.deepEqual((await next.discover(target)).skills, before.skills);
  const request = async () => ({ config: { mcp_servers: { sample: { enabled: false } } } });
  await assert.rejects(next.verify({ request: async () => ({}) }, project.dir, plan));
  await next.verify({ request }, project.dir, plan);
  assert.equal((await next.discover(target)).mcpServers.find(s => s.id === id).observed.enabled, false);
  await next.setEnabled(id, true, target);
  assert.deepEqual((await next.codexPlan(project, 'r1')).disabled, []);
  assert.equal(await readFile(config, 'utf8'), original);
  next.statePath = config + '/unwritable';
  await assert.rejects(next.setEnabled(id, false, target), { status: 500 });
  assert.deepEqual((await next.codexPlan(project, 'r1')).disabled, []);
});

test('no fallback to local data for remote/unknown targets and no cross-account leakage', async t => {
  const { cfg, reg, target } = await fixture(t);
  cfg.claudeAccounts = ['A', 'B'].map(id => ({ id, dir: join(cfg.root, id) }));
  for (const { id, dir } of cfg.claudeAccounts) {
    await mkdir(dir);
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ mcpServers: { sample: { url: 'https://private.invalid/' + id } } }));
  }
  const [a,b] = await Promise.all(cfg.claudeAccounts.map(({ id }) => reg.discover({ ...target, runtime: { provider: 'claude', account: id, id: 'claude:' + id } })));
  assert.notEqual(a.mcpServers.at(-1).id, b.mcpServers.at(-1).id);
  assert.doesNotMatch(JSON.stringify(a), /private\.invalid|settings\.json[\\/]/);
  const remote = await reg.discover({ runtime: { ...runtime, id: 'codex@laptop', machine: 'laptop', available: false } });
  assert.equal(remote.offline, true);
  assert.deepEqual(remote.mcpServers, []);
  reg.recordCall({ name: 'demo', runtime: 'codex@laptop', result: 'done', projectId: null });
  const history = await reg.discover({ runtime: { ...runtime, id: 'codex@laptop', machine: 'laptop', available: true } });
  assert.equal(history.mcpServers[0].lastCall.result, 'done');
  assert.ok(!(await reg.discover()).mcpServers.some(row => row.name === 'demo'));
  await assert.rejects(extensionAction({ extensions: reg, runtimeList: () => [runtime] }, '/api/extensions/inspect', 'POST', { runtime: 'other' }), { status: 404 });
});

test('project skill: preview, tamper rejection, idempotence, upgrade, rollback, revocation', async t => {
  const { reg, target, project } = await fixture(t);
  const bundle = textSkill(skill);
  const candidate = { bundle };
  for (const bad of ['../outside', 'Authorization: example', 'C:\\Users\\private', 'secret: sample']) {
    assert.throws(() => textSkill({ ...skill, body: bad }));
  }
  await assert.rejects(reg.preview(target, { bundle: { ...bundle, extra: 'data' } }));
  await assert.rejects(reg.preview(target, { bundle: { ...bundle, sha256: 'bad' } }));
  const first = await reg.preview(target, candidate);
  await assert.rejects(readFile(reg.statePath), { code: 'ENOENT' });
  await assert.rejects(reg.apply(target, candidate), { status: 409 });
  const save = async input => reg.apply(target, { ...input, confirm: true, revision: (await reg.preview(target, input)).revision });
  const { id } = await save(candidate);
  assert.equal((await save(candidate)).action, 'same');
  assert.equal((await save({ bundle: textSkill({ ...skill, version: '2.0.0' }) })).action, 'update');
  await assert.rejects(reg.apply(target, { ...candidate, confirm: true, revision: first.revision }), { status: 409 });
  await reg.codexPlan(project, 'r');
  await reg.codexPlan(null, 'r2');
  assert.equal(reg.skillTools('r').length, 1);
  assert.deepEqual(reg.skillTools('r2'), []);
  const mcp = new TaskMcp({ scheduler: {} });
  mcp.extensions = reg;
  const rpc = async (run, method, params) => (await mcp.handle({ id: 1, method, params }, run))[1].result;
  assert.ok((await rpc('r', 'tools/list')).tools.some(tool => tool.name === 'read_project_skill'));
  const params = { name: 'read_project_skill', arguments: { name: skill.name } };
  assert.equal(JSON.parse((await rpc('r', 'tools/call', params)).content[0].text).expected, skill.expected);
  assert.equal((await rpc('r2', 'tools/call', params)).isError, true);
  assert.equal(reg.readSkill('r', skill.name).version, '2.0.0');
  const revision = async () => (await reg.discover(target)).skills.find(row => row.id === id).revision;
  await reg.uninstall(target, { id, version: '2.0.0', revision: await revision(), rollback: true, confirm: true });
  assert.deepEqual(reg.readSkill('r', skill.name), skill);
  await reg.uninstall(target, { id, version: skill.version, revision: await revision(), confirm: true });
  assert.throws(() => reg.readSkill('r', skill.name), { status: 404 });
});

test('project MCP: map supported fields only, detect conflicts and changed sources, never leak into other projects', async t => {
  const { cfg, reg, target, project } = await fixture(t);
  assert.ok(mapServer({ command: 'echo', env: { TEST: 'private' } }).problem);
  assert.ok(mapServer({ type: 'http', url: 'https://private.invalid/mcp?key=sensitive' }).problem);
  assert.ok(mapServer({ type: 'http', url: 'https://example.org/mcp' }).spec);
  assert.ok(mapServer({ command: 'run', unknown: true }).problem);
  const write = command => writeFile(join(cfg.root, '.claude.json'), JSON.stringify({
    mcpServers: { sample: { command }, safe: { command } },
  }));
  await write('echo');
  const candidate = { name: 'safe', source: '.claude.json' };
  assert.ok((await reg.preview(target, { ...candidate, name: 'sample' })).problem);
  const preview = await reg.preview(target, candidate);
  await reg.apply(target, { ...candidate, revision: preview.revision, confirm: true });
  assert.equal((await reg.codexPlan(project, 'r')).additions.safe.command, 'echo');
  assert.deepEqual((await reg.codexPlan(null, 'other')).additions, {});
  await write('changed');
  await assert.rejects(reg.codexPlan(project, 'r'));
});

test('MCP attribution separates devices, refusals and failures, omits input', () => {
  const event = (runtime, result) => ({ extension: { runtime, name: 'sample', result }, detail: 'private' });
  const list = extensionEvents([event('codex', 'done'), event('codex', 'error'), event('codex@pc', 'declined'), { name: 'Read' }]);
  assert.deepEqual(list.map(row => row.counts), [{ done: 1, error: 1 }, { declined: 1 }]);
  assert.doesNotMatch(JSON.stringify(list), /private/);
});

test('isolated real Codex reads back the launch override without changing global config', { skip: !process.env.AW_TEST_CODEX_BIN }, async t => {
  const { cfg, reg, target, project, config } = await fixture(t);
  const demo = fileURLToPath(new URL('./fixtures/extension-mcp.mjs', import.meta.url));
  const original = '[mcp_servers.sample]\ncommand=' + JSON.stringify(process.execPath) + '\nargs=' + JSON.stringify([demo]) + '\n';
  await writeFile(config, original);
  const item = (await reg.discover(target)).mcpServers.find(row => row.name === 'sample');
  for (const enabled of [false, true]) {
    await reg.setEnabled(item.id, enabled, target);
    const plan = await reg.codexPlan(project, 'run');
    const client = new CodexClient({ ...cfg, codexBin: process.env.AW_TEST_CODEX_BIN }, { cwd: project.dir, extensionPlan: plan });
    try {
      await client.open();
      await reg.verify(client, project.dir, plan);
      const row = (await reg.discover(target)).mcpServers.find(entry => entry.id === item.id);
      assert.equal(row.observed.enabled, enabled);
      const { data } = await client.request('mcpServerStatus/list');
      const server = data.find(entry => entry.name === 'sample');
      assert.equal(Boolean(server?.tools?.sample_status), enabled);
      assert.equal(await readFile(config, 'utf8'), original);
    } finally { client.close(); }
  }
});

test('Codex workspaces keep separate MCP overrides on the same project', async t => {
  const { cfg, reg, project, target } = await fixture(t);
  const dir = join(cfg.claudeCwd, 'other-codex');
  await mkdir(dir);
  await writeFile(join(dir, 'config.toml'), '[mcp_servers.sample]\ncommand="echo"\n');
  cfg.codexAccounts = [{ id: dir, dir }];
  const second = { ...target, runtime: { id: 'codex:' + dir, provider: 'codex', account: dir } };
  const item = (await reg.discover(second)).mcpServers.find(s => s.name === 'sample');
  await reg.setEnabled(item.id, false, second);
  assert.deepEqual((await reg.codexPlan(project, 'second', dir)).disabled, ['sample']);
  assert.deepEqual((await reg.codexPlan(project, 'first')).disabled, []);
});
