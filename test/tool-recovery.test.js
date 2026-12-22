import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { missingTool } from '../src/extension-catalog.js';
import { ExtensionRegistry } from '../src/extensions.js';
import { recoveryOptions } from '../src/tool-recovery.js';
import { MissingTools } from '../src/missing-tool.js';
import { makeDirs } from './helpers.js';

test('only an explicit structured missing tool event can offer a review', () => {
  const call = { type: 'mcpToolCall', server: 'invoices', tool: 'tabulate', status: 'failed' };
  for (const code of ['EIO', 'EACCES', 'EPERM', 'INVALID_DATA', 'ETIMEDOUT', 'OFFLINE', null]) {
    assert.equal(missingTool({ ...call, error: { code, message: 'MCP_TOOL_NOT_FOUND' } }), null);
  }
  const failure = { ...call, error: { code: 'MCP_TOOL_NOT_FOUND' } };
  for (const status of ['completed', 'declined', 'running']) assert.equal(missingTool({ ...failure, status }), null);
  assert.equal(missingTool(failure), 'tabulate');
});

test('review performs no installation; stale source and changed project invalidate approval', async t => {
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  const reg = new ExtensionRegistry({ ...dirs, codexHome: join(dirs.root, 'codex'), extensionHome: dirs.root });
  const runtime = { id: 'codex', provider: 'codex', available: true };
  const source = { id: 'claude', provider: 'claude', name: 'Claude' };
  const target = { runtime, project: { id: 'guide', dir: dirs.root }, source };
  const check = () => recoveryOptions(reg, [source, runtime], target, 'invoices');
  assert.equal((await check()).state, 'none');
  const config = join(dirs.root, '.claude.json');
  const set = command => writeFile(config, JSON.stringify({ mcpServers: { invoices: { command } } }));
  await set('demo');
  runtime.available = false;
  assert.equal((await check()).state, 'unsupported');
  runtime.available = true;
  const { options } = await check();
  assert.equal(options.length, 1);
  assert.equal(reg.state.imports.length, 0);
  await assert.rejects(reg.apply(target, options[0]), { status: 409 });
  const yes = { ...options[0], confirm: true };
  await assert.rejects(reg.apply({ ...target, project: { ...target.project, id: 'other' } }, yes), { status: 409 });
  await set('changed');
  await assert.rejects(reg.apply(target, yes), { status: 409 });
  assert.equal(reg.state.imports.length, 0);
  await set('demo');
  await reg.apply(target, yes);
  assert.equal((await check()).state, 'configured');
});

test('a Codex reply can name the service it lacks; the entry appears only for one that is really missing and really there', async (t) => {
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  const registry = new ExtensionRegistry({ ...dirs, codexHome: join(dirs.root, 'codex'), codexAccounts: [{ id: '/team', dir: join(dirs.root, 'team') }], extensionHome: dirs.root });
  const config = join(dirs.root, '.claude.json');
  const project = { id: 'guide', name: '发票', dir: dirs.root };
  const routes = [{ id: 'claude', provider: 'claude', name: 'Claude', account: null }, { id: 'codex:/team', provider: 'codex', account: '/team', available: true }];
  const parts = [];
  const run = { id: 'r1', account: '/team', backend: { key: 'codex' }, conv: { projectId: 'guide' }, msg: { parts }, translator: { pushPart: (p) => parts.push(p) } };
  const missing = new MissingTools({ registry, runtimeList: () => routes, projects: { get: () => project }, runs: { active: new Map([['c', run]]) } });
  const again = () => { missing.forget('r1'); return missing.toolsFor('r1'); };

  assert.deepEqual(await again(), [], 'no source: nothing is offered');
  await writeFile(config, JSON.stringify({ mcpServers: { invoices: { command: 'demo' }, secret: { command: 'x', env: { TOKEN: '1' } } } }));
  const [tool] = await again();
  assert.deepEqual(tool.inputSchema.properties.service.enum, ['invoices'], 'only what can be taken over as it is');
  for (const change of [{ remote: { host: 'pc' } }, { backend: { key: 'gemini' } }, { conv: {} }]) {
    const was = { ...run };
    Object.assign(run, change);
    assert.deepEqual(await again(), []);
    Object.assign(run, { remote: undefined }, was);
  }
  await again();
  await assert.rejects(missing.call('r1', { service: 'secret' }), /没有这个服务/);
  assert.equal(parts.length, 0);
  assert.equal((await missing.call('r1', { service: 'invoices' })).shown, true);
  await missing.call('r1', { service: 'invoices' });
  assert.equal(parts.length, 1, 'asked once per reply');
  assert.deepEqual(parts[0].extension, { name: 'invoices', projectId: 'guide', runtime: 'codex:/team', result: 'error', missing: true });
  assert.equal(registry.state.imports.length, 0, 'nothing is installed by asking');

  const target = { runtime: routes[1], project, source: routes[0] };
  const { options } = await recoveryOptions(registry, routes, target, 'invoices');
  await registry.apply(target, { ...options[0], confirm: true });
  await assert.rejects(missing.call('r1', { service: 'invoices' }), /已经配置/);
  assert.deepEqual(await again(), []);
});
