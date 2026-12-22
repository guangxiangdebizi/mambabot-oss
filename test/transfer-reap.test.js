import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MachineStore } from '../src/machines.js';
import { managedSpawnOptions, reapTree } from '../src/proc.js';
import { RemoteHosts } from '../src/remote-runtimes.js';
import { spawn } from 'node:child_process';
import { makeDirs } from './helpers.js';

// A transfer that starts a program of its own, as sftp starts ssh. `mode`: hang | ok | refused.
const PARENT = `
const { spawn } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const [log, mode] = process.argv.slice(2);
if (mode === 'refused') { process.stderr.write('ssh: connect to host x port 22: Connection refused\\n'); process.exit(255); }
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ' + (mode === 'ok' ? 20 : 60000) + ')'], { stdio: 'inherit' });
appendFileSync(log, process.pid + ' ' + child.pid + '\\n');
child.on('exit', () => process.exit(0));
`;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const settle = () => new Promise((r) => setTimeout(r, 150));

async function rig(t) {
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  const script = join(dirs.root, 'parent.cjs');
  await writeFile(script, PARENT);
  const pids = async (log) => (await readFile(log, 'utf8').catch(() => '')).trim().split(/\s+/).filter(Boolean).map(Number);
  return { dirs, script, pids };
}

test('a transfer that runs out of time takes the ssh it started with it (private #44)', { timeout: 18000 }, async (t) => {
  const { dirs, script, pids } = await rig(t);
  const log = join(dirs.root, 'pids');
  const store = (mode) => new MachineStore({ dataDir: dirs.root, sshBin: null, sftpBin: process.execPath, sftpPrefixArgs: [script, log, mode] });
  const m = { id: 'lab', host: 'offline.invalid' };
  // Two at a time, twenty in all; an unrelated transfer under way is left alone.
  const other = spawn(process.execPath, [script, join(dirs.root, 'other'), 'hang'], managedSpawnOptions({ stdio: 'ignore' }));
  for (let i = 0; i < 4; i += 1) {
    const out = await Promise.all(Array.from({ length: 5 }, () => store('hang').sftp(m, ['pwd'], 700)));
    assert.ok(out.every((r) => r.timedOut && r.code === 'timeout'));
  }
  await settle();
  const started = await pids(log);
  assert.equal(started.length, 40);
  assert.deepEqual(started.filter(alive), []);
  const [otherParent, otherChild] = await pids(join(dirs.root, 'other'));
  assert.ok(alive(otherParent) && alive(otherChild));
  await reapTree(other);
  await settle();
  assert.deepEqual([otherParent, otherChild].filter(alive), []);
  assert.equal((await store('ok').sftp(m, ['pwd'], 9000)).code, 0);
  const refused = await store('refused').sftp(m, ['pwd'], 9000);
  assert.equal(refused.code, 255);
  assert.equal(refused.timedOut, false);
});

test('file copies to a connected computer end the same way', async (t) => {
  const { dirs, script, pids } = await rig(t);
  const log = join(dirs.root, 'pids');
  const hosts = new RemoteHosts({ dataDir: dirs.root, sftpBin: process.execPath, sftpPrefixArgs: [script, log, 'hang'] }, console);
  const res = await hosts.sftp('pc', ['pwd'], 700, 0);
  assert.equal(res.timedOut, true);
  await settle();
  const started = await pids(log);
  assert.equal(started.length, 2);
  assert.deepEqual(started.filter(alive), []);
});

test('nothing is ended by name, and a child that never started is no error', async () => {
  await reapTree(null);
  await reapTree(new EventEmitter());
});
