import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  compareVersions, findManagedBin, installManaged, installMethod, parseVersion, platformPackage, pruneManaged, versionDir,
} from '../src/cli-tools.js';
import { CliUpdater, prepareClis } from '../src/cli-updater.js';
import { codexModels } from '../src/codex.js';
import { normalizeModels } from '../src/models.js';
import { client, makeDirs, startApp } from './helpers.js';

const quiet = { info() {}, warn() {}, error() {} };

test('versions are read from what each CLI prints and compared numerically', () => {
  assert.equal(parseVersion('codex-cli 0.177.3'), '0.177.3');
  assert.equal(parseVersion('2.1.311 (Claude Code)'), '2.1.311');
  assert.equal(parseVersion('1.5.29'), '1.5.29');
  assert.equal(parseVersion('no version'), null);
  assert.equal(compareVersions('0.177.3', '0.169.0'), 1);
  assert.equal(compareVersions('2.1.10', '2.1.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), -1);
  assert.equal(compareVersions('x', '1.0.0'), null);
});

test('the update route follows how a CLI was installed', async () => {
  const root = '/opt/mb-cli';
  assert.equal((await installMethod('codex', '/opt/mb-cli/codex/0.177.3/vendor/x/bin/codex', root)).method, 'managed');
  assert.equal((await installMethod('codex', '/home/u/.local/opt/mambabot-codex/0.169.0/vendor/x/bin/codex', root)).method, 'manual');
  const npm = await installMethod('codex', '/usr/local/lib/node_modules/@openai/codex/bin/codex.js', root);
  assert.deepEqual([npm.method, npm.prefix, npm.global], ['npm', '/usr/local', true]);
  const local = await installMethod('gemini', '/home/u/.local/opt/gemini-cli/node_modules/@google/gemini-cli/bundle/gemini.js', root);
  assert.deepEqual([local.method, local.prefix, local.global], ['npm', '/home/u/.local/opt/gemini-cli', false]);
  assert.equal((await installMethod('agy', '/home/u/.local/opt/antigravity-cli/bin/agy', root)).method, 'self');
  assert.equal((await installMethod('claude', '/home/u/.local/share/claude/versions/2.1.311', root)).method, 'manual');
  assert.equal(versionDir(root, 'codex', '/opt/mb-cli/codex/0.177.3/vendor/x/bin/codex'), '/opt/mb-cli/codex/0.177.3');
  assert.equal(versionDir(root, 'codex', '/elsewhere/codex'), null);
  assert.equal(platformPackage('codex', '0.177.3', 'linux-x64').version, '0.177.3-linux-x64');
  assert.match(platformPackage('claude', '2.1.346', 'linux-x64').pkg, /^@anthropic-ai\/claude-code-linux-x64/);
});

/** A fake npm registry serving one Codex platform package built here. */
async function fakeRegistry(dir, { corrupt = false } = {}) {
  const pkg = join(dir, 'build', 'package');
  await mkdir(join(pkg, 'vendor', 'x86_64-unknown-linux-musl', 'bin'), { recursive: true });
  await writeFile(join(pkg, 'vendor', 'x86_64-unknown-linux-musl', 'bin', 'codex'), '#!/bin/sh\necho codex-cli 9.9.9\n', { mode: 0o755 });
  const tgz = join(dir, 'pkg.tgz');
  execFileSync('tar', ['-czf', tgz, '-C', join(dir, 'build'), 'package']);
  const bytes = await readFile(tgz);
  const integrity = `sha512-${createHash('sha512').update(corrupt ? Buffer.from('other') : bytes).digest('base64')}`;
  const fetchImpl = async (url) => {
    if (url.endsWith('.tgz')) return new Response(bytes);
    return new Response(JSON.stringify({ version: '9.9.9', dist: { tarball: 'https://registry.test/pkg.tgz', integrity, unpackedSize: 1000 } }));
  };
  return fetchImpl;
}

test('a managed install unpacks a checked package into its own version directory', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cli-inst-'));
  try {
    const root = join(dir, 'root');
    const bin = await installManaged('codex', '9.9.9', root, { fetchImpl: await fakeRegistry(dir), readText: async () => '' });
    assert.ok(bin.startsWith(join(root, 'codex', '9.9.9')));
    assert.match(execFileSync(bin).toString(), /9\.9\.9/);
    assert.equal(await findManagedBin('codex', join(root, 'codex', '9.9.9')), bin);
    // Installing again keeps what is there.
    assert.equal(await installManaged('codex', '9.9.9', root, { fetchImpl: async () => { throw new Error('no network needed'); } }), bin);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a download whose sha512 does not match is thrown away', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cli-bad-'));
  try {
    const root = join(dir, 'root');
    await assert.rejects(installManaged('codex', '9.9.9', root, { fetchImpl: await fakeRegistry(dir, { corrupt: true }), readText: async () => '' }), /sha512/);
    await assert.rejects(stat(join(root, 'codex', '9.9.9')));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('old managed versions go, unless kept or still running', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cli-prune-'));
  try {
    for (const v of ['0.1.0', '0.2.0', '0.3.0', '0.4.0']) await mkdir(join(dir, 'codex', v, 'bin'), { recursive: true });
    const removed = await pruneManaged('codex', dir, [join(dir, 'codex', '0.4.0'), join(dir, 'codex', '0.3.0')], {
      inUse: async () => new Set([join(dir, 'codex', '0.1.0', 'bin', 'codex')]),
    });
    assert.deepEqual(removed, ['0.2.0']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Codex model lists keep each level the CLI offers, its description and the default', () => {
  const [m] = codexModels([{ model: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', defaultReasoningEffort: 'low', supportedReasoningEfforts: [
    { reasoningEffort: 'low', description: 'Fast' }, { reasoningEffort: 'persistent', description: 'Keep working on long-running tasks' },
  ] }]);
  assert.deepEqual(m.efforts, ['low', 'persistent']);
  assert.equal(m.defaultEffort, 'low');
  assert.equal(m.effortInfo.persistent, 'Keep working on long-running tasks');
  const [c] = normalizeModels([{ value: 'opus', supportsEffort: true, supportedEffortLevels: ['low', 'turbo', 'BAD LEVEL'] }]);
  assert.deepEqual(c.efforts, ['low', 'turbo']);
});

/** An updater over fakes: one local Codex at `0.169.0`, npm says `0.177.3`. */
async function rig({ verify = async () => ['ok'], prefs = {}, models = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cli-upd-'));
  const cfg = { configDir: dir, cliRoot: join(dir, 'root'), codexBin: '/old/codex', claudeBin: '', geminiBin: '', cliSeeds: { codexBin: '/old/codex' } };
  const calls = { install: 0, refresh: 0, prune: [], notes: [], prefs: [] };
  let list = models || [{ value: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol' }];
  const codex = { defaultModel: 'gpt-6.2-sol', refresh: async () => { calls.refresh += 1; }, version: null };
  let prefsNow = { provider: 'codex', model: 'gpt-6.2-sol', effort: null, ...prefs };
  const rt = {
    codex, remoteHosts: { items: [] }, serviceOf: (k) => (k === 'codex' ? codex : null),
    runtimeList: () => [{ id: 'codex', provider: 'codex', name: 'Codex · ChatGPT', models: list }],
  };
  const fetchImpl = async () => new Response(JSON.stringify({ version: '0.177.3' }));
  const up = new CliUpdater({
    cfg, log: quiet, fetchImpl,
    version: async (bin) => (bin === '/old/codex' ? '0.169.0' : '0.177.3'),
    install: async (tool, version, root) => { calls.install += 1; return join(root, tool, version, 'vendor', 'x', 'bin', 'codex'); },
    prune: async (tool, root, keep) => { calls.prune.push(keep); return []; },
    verifier: verify,
  });
  up.attach({
    rt, catalog: {}, notifications: { dispatch: async (n) => { calls.notes.push(n); } },
    getPrefs: () => prefsNow, setPrefs: async (p) => { prefsNow = p; calls.prefs.push(p); },
  });
  return {
    dir, cfg, up, calls, codex, prefs: () => prefsNow,
    setModels: (m, def) => { list = m; if (def) codex.defaultModel = def; },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test('an outdated Codex is replaced by a checked new version, which new replies then use', async () => {
  const r = await rig();
  try {
    const view = await r.up.checkAll();
    assert.equal(r.calls.install, 1);
    assert.equal(r.cfg.codexBin, join(r.cfg.cliRoot, 'codex', '0.177.3', 'vendor', 'x', 'bin', 'codex'));
    assert.equal(r.calls.refresh, 1);
    assert.equal(view.items[0].version, '0.177.3');
    assert.equal(view.items[0].upToDate, true);
    const saved = JSON.parse(await readFile(join(r.dir, 'cli-tools.json'), 'utf8'));
    assert.equal(saved.tools.codex.seedBin, '/old/codex');
    assert.equal(saved.tools.codex.previous.version, '0.169.0');
    // The next start uses that copy, while the owner's own setting stays as it was.
    const cfg2 = { configDir: r.dir, codexBin: '/old/codex', claudeBin: '', geminiBin: '', autoCheckServices: false };
    await mkdir(join(r.cfg.cliRoot, 'codex', '0.177.3', 'vendor', 'x', 'bin'), { recursive: true });
    await writeFile(r.cfg.codexBin, '');
    await prepareClis(cfg2, quiet);
    assert.equal(cfg2.codexBin, r.cfg.codexBin);
    // Naming another Codex in the settings wins over the managed copy.
    const cfg3 = { configDir: r.dir, codexBin: '/my/own/codex', claudeBin: '', geminiBin: '', autoCheckServices: false };
    await prepareClis(cfg3, quiet);
    assert.equal(cfg3.codexBin, '/my/own/codex');
  } finally { await r.cleanup(); }
});

test('a version that fails its check is not used, remembered, and not tried again', async () => {
  const r = await rig({ verify: async () => { throw new Error('unknown method thread/start'); } });
  try {
    await r.up.checkAll();
    assert.equal(r.cfg.codexBin, '/old/codex');
    const item = r.up.view().items[0];
    assert.equal(item.state, 'error');
    assert.match(item.message, /0\.177\.3 没有通过检查/);
    assert.equal(r.up.state.tools.codex.badVersion, '0.177.3');
    await r.up.checkAll();
    assert.equal(r.calls.install, 1);
    assert.equal(r.up.problems().length, 0); // the second round found nothing new to try
  } finally { await r.cleanup(); }
});

test('a check that failed for a passing reason (network, login) is tried again next time', async () => {
  let n = 0;
  const r = await rig({ verify: async () => { n += 1; if (n === 1) throw new Error('fetch failed: ECONNRESET'); return ['ok']; } });
  try {
    await r.up.checkAll();
    assert.equal(r.cfg.codexBin, '/old/codex');
    assert.equal(r.up.state.tools.codex.badVersion, undefined);
    await r.up.checkAll();
    assert.match(r.cfg.codexBin, /0\.177\.3/);
  } finally { await r.cleanup(); }
});

test('auto-update off: versions are read, nothing is installed', async () => {
  const r = await rig();
  try {
    r.cfg.cliAutoUpdate = false;
    const view = await r.up.checkAll();
    assert.equal(r.calls.install, 0);
    assert.equal(view.items[0].latest, '0.177.3');
    assert.equal(view.items[0].upToDate, false);
    assert.match(r.up.summary()[0].version, /可更新到 0\.177\.3/);
  } finally { await r.cleanup(); }
});

test('new models are noted once, and new chats follow the CLI default when they were on the old one', async () => {
  const r = await rig();
  try {
    r.cfg.cliAutoUpdate = false;
    await r.up.checkAll(); // first look: recorded, nothing announced
    assert.equal(r.calls.notes.length, 0);
    r.setModels([{ value: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', efforts: ['low'] }, { value: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol' }], 'gpt-6.3-astra');
    await r.up.checkAll();
    assert.equal(r.calls.notes.length, 1);
    assert.match(r.calls.notes[0].title, /GPT-6\.3-Astra/);
    assert.equal(r.calls.notes[0].severity, 'low');
    assert.match(r.calls.notes[0].body, /新对话默认改用 GPT-6\.3-Astra/);
    assert.equal(r.prefs().model, 'gpt-6.3-astra');
    assert.equal(r.up.isFresh({ value: 'gpt-6.3-astra' }), true);
    assert.equal(r.up.isFresh({ value: 'gpt-6.2-sol' }), false);
    await r.up.checkAll();
    assert.equal(r.calls.notes.length, 1);
  } finally { await r.cleanup(); }
});

test('an explicitly chosen model stays chosen when the CLI default moves', async () => {
  const r = await rig({ prefs: { model: 'gpt-6.1-terra' }, models: [{ value: 'gpt-6.1-terra' }, { value: 'gpt-6.2-sol' }] });
  try {
    r.cfg.cliAutoUpdate = false;
    await r.up.checkAll();
    r.setModels([{ value: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra' }, { value: 'gpt-6.1-terra' }, { value: 'gpt-6.2-sol' }], 'gpt-6.3-astra');
    await r.up.checkAll();
    assert.equal(r.prefs().model, 'gpt-6.1-terra');
    assert.equal(r.calls.prefs.length, 0);
    assert.match(r.calls.notes[0].body, /直接选用/);
  } finally { await r.cleanup(); }
});

test('the API lists the CLIs and Doctor reports a failing update', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  try {
    const c = await client(ctx);
    const view = await c.api('GET', '/api/clis');
    assert.equal(view.autoUpdate, true);
    assert.deepEqual(view.items, []); // the test's fake Claude is not a real CLI to update
    const log = await c.api('GET', '/api/version/changelog');
    assert.ok(Array.isArray(log.clis));
    ctx.app.clis.state.tools.codex = { lastError: 'x' };
    const doctor = await c.api('GET', '/api/doctor');
    assert.ok(doctor.checks.some((ch) => ch.id === 'cli-updates'));
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});
