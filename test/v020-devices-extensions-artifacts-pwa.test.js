import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readSshHosts } from '../src/ssh-config.js';
import { DeviceRegistry } from '../src/devices.js';
import { ExtensionRegistry } from '../src/extensions.js';
import { UsageLedger } from '../src/usage-analytics.js';
import { buildPreview } from '../src/preview.js';
import { ShareStore } from '../src/shares.js';
import { login, makeDirs, request, startApp } from './helpers.js';

test('v0.20 SSH Config: readSshHosts follows recursive Include globs and prevents cycles', async () => {
  const dirs = await makeDirs();
  try {
    const sshDir = join(dirs.root, 'ssh');
    const confDir = join(sshDir, 'conf.d');
    await mkdir(confDir, { recursive: true });
    await writeFile(join(sshDir, 'config'), [
      '# Main ssh config',
      'Include conf.d/*.conf',
      'Host main-box *',
      '  HostName 10.0.0.1',
    ].join('\n'));
    await writeFile(join(confDir, 'a.conf'), [
      'Include conf.d/b.conf',
      'Host alpha-pc beta-pc # inline comment',
    ].join('\n'));
    await writeFile(join(confDir, 'b.conf'), [
      'Include conf.d/a.conf', // cycle back to a.conf!
      'Host gamma-srv',
    ].join('\n'));

    const hosts = await readSshHosts(join(sshDir, 'config'));
    assert.deepEqual(hosts, ['gamma-srv', 'alpha-pc', 'beta-pc', 'main-box']);
  } finally {
    await dirs.cleanup();
  }
});

test('v0.20 DeviceRegistry: unifies host tables and fires offline watcher alert on transition', async () => {
  const dirs = await makeDirs();
  try {
    const alerts = [];
    const notifications = { dispatch: async (a) => { alerts.push(a); } };
    let onlineNow = true;
    const reg = new DeviceRegistry({
      dataDir: dirs.dataDir,
      machines: { hosts: async () => ['box-a'], list: () => [{ id: 'm1', name: '主力机', host: 'box-a', roots: [], online: onlineNow }] },
      remoteHosts: { list: () => [{ host: 'box-a', name: '主力机', online: onlineNow, tools: { claude: { ok: true } } }] },
      remoteSvcs: {},
      monitor: { snapshot: async () => ({ machines: [{ id: 'box-a', label: '主力机', online: onlineNow, error: onlineNow ? '' : 'timeout' }] }) },
      linkStats: { view: () => ({ days: 7, page: 0, drop: 0 }) },
      notifications,
    });
    await reg.load();
    await reg.setWatcher('box-a', { enabled: true, notifyOffline: true });

    // First snapshot records lastOnline = true (no alert)
    const snap1 = await reg.snapshot();
    assert.equal(snap1.devices.length, 1);
    assert.equal(snap1.devices[0].host, 'box-a');
    assert.ok(snap1.devices[0].sftp && snap1.devices[0].remoteAi && snap1.devices[0].monitor);
    assert.equal(alerts.length, 0);

    // Transition online: true -> false fires offline notification
    onlineNow = false;
    await reg.snapshot();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].kind, 'device_offline');
    assert.match(alerts[0].title, /主力机/);
  } finally {
    await dirs.cleanup();
  }
});

test('v0.20 ExtensionRegistry: discovers builtin MCPs + skills and persists toggle state', async () => {
  const dirs = await makeDirs();
  try {
    const codexSkills = join(dirs.root, 'codex', 'skills', 'demo-skill');
    await mkdir(codexSkills, { recursive: true });
    await writeFile(join(codexSkills, 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo skill description\n---\n# Demo\n');

    const reg = new ExtensionRegistry({ dataDir: dirs.dataDir, codexHome: join(dirs.root, 'codex'), browserEnabled: true });
    await reg.load();
    const d1 = await reg.discover();
    assert.ok(d1.mcpServers.some((s) => s.id === 'mambabot:assistant-tasks'));
    assert.ok(d1.mcpServers.some((s) => s.id === 'mambabot:browseros-neo'));
    const demo = d1.skills.find((s) => s.id === 'codex:demo-skill');
    assert.ok(demo, 'discovered demo-skill');
    assert.equal(demo.enabled, true);

    await reg.setEnabled('codex:demo-skill', false);
    const reg2 = new ExtensionRegistry({ dataDir: dirs.dataDir, codexHome: join(dirs.root, 'codex'), browserEnabled: false });
    await reg2.load();
    const d2 = await reg2.discover();
    assert.equal(d2.skills.find((s) => s.id === 'codex:demo-skill')?.enabled, false);
  } finally {
    await dirs.cleanup();
  }
});

test('v0.20 UsageLedger: persists runs and computes 7d/30d provider/model/project attribution', async () => {
  const dirs = await makeDirs();
  try {
    const ledger = new UsageLedger(dirs.dataDir);
    await ledger.load();
    const now = new Date().toISOString();
    const tenDaysAgo = new Date(Date.now() - 10 * 86400 * 1000).toISOString();
    await ledger.record({ ts: now, provider: 'claude', model: 'sonnet', projectId: 'p1', inputTokens: 1000, outputTokens: 500, costUsd: 0.05 });
    await ledger.record({ ts: tenDaysAgo, provider: 'codex', model: 'gpt-5', projectId: null, scheduledTaskId: 't1', inputTokens: 2000, outputTokens: 200, costUsd: 0.02 });

    const ledger2 = new UsageLedger(dirs.dataDir);
    await ledger2.load();
    const projects = { get: (id) => (id === 'p1' ? { name: 'Alpha项目' } : null) };
    const s7 = ledger2.summarize({ days: 7, projects });
    assert.equal(s7.totalRuns, 1);
    assert.equal(s7.totalTokens, 1500);
    assert.equal(s7.byProject[0].label, 'Alpha项目');

    const s30 = ledger2.summarize({ days: 30, projects });
    assert.equal(s30.totalRuns, 2);
    assert.equal(s30.scheduledRuns, 1);
    assert.equal(s30.totalTokens, 3700);
    assert.equal(s30.totalCostUsd, 0.07);
  } finally {
    await dirs.cleanup();
  }
});

test('v0.20 Preview Tail Mode: reads tail 512KB of oversized log files cleanly', async () => {
  const dirs = await makeDirs();
  try {
    const logPath = join(dirs.root, 'huge.log');
    const filler = 'x'.repeat(600 * 1024);
    await writeFile(logPath, `HEAD_START_MARKER\n${filler}\nTAIL_END_MARKER\n`, 'utf8');

    const head = await buildPreview(logPath, { display: 'huge.log' });
    assert.equal(head.truncated, true);
    assert.equal(head.tailMode, undefined);
    assert.ok(head.text.includes('HEAD_START_MARKER'));
    assert.ok(!head.text.includes('TAIL_END_MARKER'));

    const tail = await buildPreview(logPath, { display: 'huge.log', tail: true });
    assert.equal(tail.truncated, true);
    assert.equal(tail.tailMode, true);
    assert.ok(tail.text.includes('TAIL_END_MARKER'));
    assert.ok(!tail.text.includes('HEAD_START_MARKER'));
  } finally {
    await dirs.cleanup();
  }
});

test('v0.20 ShareStore + HTTP: expiry enforcement, strict whitelisted media serving, ecosystem APIs & PWA assets', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { cookie, body });

    // 1. Ecosystem endpoints
    const devRes = await api('GET', '/api/devices');
    assert.equal(devRes.status, 200);
    assert.ok(Array.isArray(devRes.json.devices));

    const watchRes = await api('POST', '/api/devices/watchers', { host: 'test-host', enabled: true });
    assert.equal(watchRes.status, 200);
    assert.equal(watchRes.json.watcher.watched, true);

    const extRes = await api('GET', '/api/extensions');
    assert.equal(extRes.status, 200);
    assert.ok(Array.isArray(extRes.json.mcpServers));

    const togRes = await api('PUT', '/api/extensions/toggle', { id: 'claude:fake-mcp', enabled: false });
    assert.equal(togRes.status, 200);
    assert.equal(togRes.json.enabled, false);

    const docRes = await api('GET', '/api/doctor');
    assert.equal(docRes.status, 200);
    assert.ok(Array.isArray(docRes.json.checks) && docRes.json.checks.length >= 6);
    assert.equal(typeof docRes.json.needsSetup, 'boolean');

    const anRes = await api('GET', '/api/usage/analytics?days=7');
    assert.equal(anRes.status, 200);
    assert.equal(anRes.json.analytics.days, 7);

    // 2. PWA Manifest & PNG Icons
    const manRes = await request(ctx.port, 'GET', '/manifest.webmanifest');
    assert.equal(manRes.status, 200);
    assert.ok(manRes.json.icons.some((i) => i.src === '/icon-192.png'));
    assert.ok(manRes.json.icons.some((i) => i.src === '/icon-512.png'));
    assert.ok(Array.isArray(manRes.json.shortcuts) && manRes.json.shortcuts.length >= 2);
    assert.equal(manRes.json.share_target?.params?.text, 'shared_text');

    const iconRes = await fetch(`${ctx.origin}/icon-192.png`);
    assert.equal(iconRes.status, 200);
    assert.equal(iconRes.headers.get('content-type'), 'image/png');
    const iconBytes = new Uint8Array(await iconRes.arrayBuffer());
    assert.deepEqual([...iconBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

    // 3. Share media whitelist + expiry
    const f1 = join(dirs.claudeCwd, 'shared-report.txt');
    const f2 = join(dirs.claudeCwd, 'private-secret.txt');
    await writeFile(f1, 'PUBLIC_REPORT_DATA');
    await writeFile(f2, 'PRIVATE_DO_NOT_LEAK');
    const uShared = await ctx.app.uploads.importFile(f1);
    const uPrivate = await ctx.app.uploads.importFile(f2);

    const conv = await ctx.app.store.create({ provider: 'claude', model: 'default' });
    const msg = {
      id: '11111111-1111-4111-8111-111111111111', role: 'assistant', parentId: null,
      createdAt: new Date().toISOString(), status: 'done',
      parts: [
        { type: 'text', text: '这是报告附件。' },
        { type: 'file', attachment: ctx.app.uploads.publicView(uShared), caption: '公开报告' },
      ],
    };
    conv.messages.push(msg);
    conv.leafId = msg.id;
    await ctx.app.store.saveNow(conv);

    const shRes = await api('POST', `/api/conversations/${conv.id}/share`, { expiresInHours: 24 });
    assert.equal(shRes.status, 200);
    const share = shRes.json.share;
    assert.ok(share.expiresAt);
    assert.equal(share.mediaCount, 1);

    // Public unauthenticated fetch of whitelisted media succeeds
    const pubOk = await request(ctx.port, 'GET', `/api/share/${share.token}/media/${uShared.id}`);
    assert.equal(pubOk.status, 200);
    assert.equal(pubOk.text, 'PUBLIC_REPORT_DATA');
    assert.match(pubOk.headers['x-robots-tag'] || '', /noindex/);

    // Public unauthenticated fetch of non-whitelisted upload MUST fail with 404!
    const pubDeny = await request(ctx.port, 'GET', `/api/share/${share.token}/media/${uPrivate.id}`);
    assert.equal(pubDeny.status, 404);

    // Expired share returns 404 for both JSON and media!
    const store = new ShareStore(dirs.dataDir);
    await store.load();
    assert.ok(store.get(share.token));
    const expRes = await api('POST', `/api/conversations/${conv.id}/share`, { expiresInHours: 0.0001 });
    assert.equal(expRes.status, 200);
    await new Promise((r) => setTimeout(r, 450));
    assert.equal((await request(ctx.port, 'GET', `/api/share/${share.token}`)).status, 404);
    assert.equal((await request(ctx.port, 'GET', `/api/share/${share.token}/media/${uShared.id}`)).status, 404);

    // 4. Tail log over HTTP project file endpoint
    const bigFile = join(dirs.claudeCwd, 'server.log');
    await writeFile(bigFile, `START_LOG\n${'A'.repeat(600 * 1024)}\nEND_LOG_999\n`);
    const tailHttp = await api('GET', '/api/projects/default/file?path=server.log&tail=1');
    assert.equal(tailHttp.status, 200);
    assert.equal(tailHttp.json.file.tailMode, true);
    assert.ok(tailHttp.json.file.text.includes('END_LOG_999'));
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});
