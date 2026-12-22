import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { makeDirs, startApp } from './helpers.js';
import { RemoteHosts } from '../src/remote-runtimes.js';

test('2 MiB pull via HTTP loopback: single use, exact bytes, no shell arguments with tickets', async t => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, { monitorEnabled: false });
  t.after(async () => { await ctx.app.close(); await dirs.cleanup(); });
  const hosts = ctx.app.devices.remoteHosts;
  hosts.items.push({ host: 'demo' });
  hosts.homeOf = () => dirs.root;
  hosts.osOf = () => process.platform === 'win32' ? 'windows' : 'linux';
  hosts.pull.url = ctx.origin + '/api/attachment-pull';
  hosts.sftp = async () => { throw Error('unexpected fallback'); };
  let ticket;
  hosts.spawn = (host, bin, args) => {
    ticket = [...hosts.pull.pending.keys()][0];
    assert.ok(!args.join(' ').includes(ticket));
    return spawn(process.execPath, args, { cwd: dirs.root, env: { ...process.env, USERPROFILE: dirs.root, HOME: dirs.root } });
  };
  const data = randomBytes(2 * 1024 * 1024);
  const path = join(dirs.root, 'source');
  await writeFile(path, data);
  const files = [{ id: 'test', path, name: '报告 (1).pdf', size: data.length }];
  const result = await hosts.upload('demo', files);
  assert.ok(data.equals(await readFile(result.get('test'))));
  assert.equal((await fetch(hosts.pull.url, { headers: { Authorization: 'Bearer ' + ticket } })).status, 404);
  assert.equal(hosts.pull.pending.size, 0);
});

test('reject insecure origin, revoke on failure and fall back to SFTP', async () => {
  assert.throws(() => new RemoteHosts({ dataDir: '.', attachmentOrigin: 'http://example.org' }));
  const hosts = new RemoteHosts({ dataDir: '.', attachmentOrigin: 'https://example.org' });
  hosts.items.push({ host: 'demo' });
  hosts.homeOf = () => '/demo';
  hosts.osOf = () => 'linux';
  hosts.spawn = () => { throw Error('offline'); };
  let count = 0;
  hosts.sftp = async () => { count++; return { code: 0 }; };
  await hosts.upload('demo', [{ id: 'abc', name: 'file', size: 400000 }]);
  assert.equal(count, 1);
  assert.equal(hosts.pull.pending.size, 0);
});
