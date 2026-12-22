import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MachineStore } from '../src/machines.js';
import { RemoteHosts, RemoteServices } from '../src/remote-runtimes.js';
import { unavailableCause } from '../src/failover.js';

const failed = { code: 255, stderr: 'Connection timed out during banner exchange' };
const ok = { code: 0, stdout: 'sftp> pwd' };

function setup() {
  const store = new MachineStore({ dataDir: '.' });
  const machine = { id: 'pc', host: 'pc', roots: ['/work'] };
  store.items.push(machine);
  const calls = [];
  store.sftp = async (...args) => {
    const { promise, resolve } = Promise.withResolvers();
    calls.push({ args, resolve });
    return promise;
  };
  return { store, machine, calls };
}

test('a manual probe bypasses the master, supersedes ordinary checks, and concurrent checks share one result', async () => {
  for (const [older, newer] of [[failed, ok], [ok, failed]]) {
    const { store, calls } = setup();
    const old = [store.check('pc'), store.check('pc')];
    const recent = [store.check('pc', { force: true }), store.check('pc', { force: true }), store.check('pc')];
    assert.equal(calls.length, 2);
    assert.equal(calls[1].args.at(-1).fresh, true);
    assert.ok(store.sshOptions(true).includes('ControlPath=none'));
    calls[1].resolve(newer);
    await Promise.all(recent);
    calls[0].resolve(older);
    for (const view of await Promise.all([...old, ...recent, store.check('pc')])) {
      assert.equal(view.online, newer === ok);
      assert.equal(view.stage, newer === ok ? null : 'handshakeTimeout');
    }
  }
});

test('old file sessions, local errors and changed machine settings cannot overwrite current connection evidence', async () => {
  const { store, machine, calls } = setup();
  const stale = store.observe(machine);
  const first = store.batch(machine, ['pwd']);
  store.observe(machine)(ok);
  calls[0].resolve(failed);
  await first;
  stale(failed);
  for (const res of [{ code: -1 }, { timedOut: true }, { code: 1, stderr: 'stat /folder/connection refused: No such file or directory' }]) {
    store.observe(machine)(res);
    assert.equal(store.view(machine).online, true);
    assert.notEqual(store.fail(machine, res).status, 503);
  }
  const pending = store.check('pc', { force: true });
  store.validate = async () => ({ host: 'other' });
  store.save = async () => {};
  const updated = await store.update('pc', {});
  calls[1].resolve(failed);
  await assert.rejects(pending, { status: 409 });
  stale(failed);
  assert.equal(store.view(updated).online, null);
});

test('launcher failure and SSH failure yield different service availability and failover decisions', async () => {
  const cfg = { dataDir: '.' };
  const hosts = new RemoteHosts(cfg);
  hosts.items = [{ host: 'pc', name: 'PC', tools: ['claude'] }];
  const services = new RemoteServices({ cfg, hosts });
  for (const failure of [{ stage: 'refused' }, null, { stage: 'unknown' }]) {
    hosts.exec = async () => ({ failure, error: 'probe did not return' });
    const availability = await services.refresh('claude@pc', { force: true });
    const offline = failure?.stage === 'refused';
    assert.equal(availability.state, offline ? 'offline' : 'error');
    assert.equal(unavailableCause(availability)?.kind, offline ? 'offline' : undefined);
  }
});

test('direct launcher reserves SSH exit 255 even when a real process returns it', async () => {
  const { spawnSync } = await import('node:child_process');
  const { LAUNCHER, launcherInput } = await import('../src/remote-launcher.js');
  const { sshFailure } = await import('../src/ssh-diagnostics.js');
  const spec = { mode: 'run', direct: true, bin: process.execPath, args: ['-e', 'console.error("database connection refused"); process.exit(255)'] };
  const { status, stderr } = spawnSync(process.execPath, ['-e', LAUNCHER], {
    encoding: 'utf8', input: launcherInput(spec), timeout: 5000,
  });
  assert.equal(status, 1);
  assert.match(stderr, /database connection refused/);
  assert.equal(sshFailure({ code: status, stderr }), null);
});

test('late HTTP responses from a probe or list never undo a later recovery in the browser', async () => {
  const { initMachines, loadMachines, checkMachine, findMachine, acceptMachine } = await import('../public/machines.js');
  const calls = [];
  initMachines({ api() {
    const { promise, resolve } = Promise.withResolvers();
    calls.push(resolve);
    return promise;
  } });
  const down = { id: 'pc', host: 'test', checkedAt: '2026-01-01T00:00:00Z', online: false };
  const up = { ...down, checkedAt: '2026-01-01T00:00:01Z', online: true };
  const initial = loadMachines();
  calls[0]({ machines: [down] });
  await initial;
  const list = loadMachines(true);
  const old = checkMachine('pc');
  const latest = checkMachine('pc', true);
  calls[3]({ machine: up });
  await latest;
  calls[2]({ machine: down });
  calls[1]({ machines: [down] });
  await Promise.all([list, old]);
  acceptMachine(down);
  assert.equal(findMachine('pc').online, true);
});
