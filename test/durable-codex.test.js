import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { durableTests, fixture, textOf } from './durable-rpc.js';
import { assertCounting, client, makeDirs, startApp, until } from './helpers.js';

durableTests('codex');

test('a Codex reply on another computer survives a lost connection and a restart', async () => {
  const dirs = await makeDirs();
  const sshConfig = join(dirs.root, 'ssh_config');
  await writeFile(sshConfig, 'Host pc1\n');
  const cut = join(dirs.root, 'cut');
  const saved = { ...process.env };
  Object.assign(process.env, {
    FAKE_REMOTE_HOME: join(dirs.root, 'remote'), FAKE_REMOTE_CLAUDE: fixture('fake-claude.mjs'), FAKE_REMOTE_CODEX: fixture('fake-codex.mjs'),
    FAKE_REMOTE_OFFLINE: '', FAKE_REMOTE_CUT: cut, CODEX_HOME: dirs.root,
  });
  const cfg = {
    remoteSshBin: process.execPath, remoteSshPrefixArgs: [fixture('fake-remote-ssh.mjs')], sshConfigPath: sshConfig,
    monitorEnabled: false, runLinkTiming: { retryMs: 100, retryMaxMs: 300 },
  };
  let ctx = await startApp(dirs, cfg);
  try {
    let c = await client(ctx);
    await c.api('POST', '/api/remote-hosts', { host: 'pc1', name: '测试电脑' });
    await until(async () => (await c.api('GET', '/api/models')).runtimes.find((r) => r.id === 'codex@pc1')?.available, 'codex there');
    const { id } = await c.start('count', { runtime: 'codex@pc1' });
    await until(async () => (await c.text(id)).includes('第5行'), 'the first lines');
    process.env.FAKE_REMOTE_OFFLINE = 'pc1';
    await writeFile(cut, '');
    await until(async () => (await c.reply(id)).link, 'the lost connection');
    await rm(cut, { force: true });
    process.env.FAKE_REMOTE_OFFLINE = '';
    await until(async () => !(await c.reply(id)).link, 'the connection');
    await ctx.app.close();
    ctx = await startApp(dirs, cfg);
    c = await client(ctx, c.cookie);
    const msg = await until(async () => { const m = await c.reply(id); return m.status !== 'running' && m; }, 'the end', 20000);
    assert.equal(msg.status, 'done', msg.error);
    assert.equal(assertCounting(textOf(msg)), 60);
  } finally {
    await ctx.app.close();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await dirs.cleanup();
  }
});
