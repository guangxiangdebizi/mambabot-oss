import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import runHost from '../src/run-host.cjs';
import { connectedTimeout } from '../src/connected-timeout.js';
import { DurableChild, HostConnection } from '../src/run-link.js';
import { unavailableCause } from '../src/failover.js';

// A reply sent to a computer whose line broke a moment ago waits for it, and starts exactly once.

const { FrameReader, frame } = runHost;
const REFUSED = { stderr: 'ssh: connect to host 127.0.0.1 port 23662: Connection refused', code: 255 };
const DENIED = { stderr: 'user@host: Permission denied (publickey).', code: 255 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A computer that fails `answers` in turn and then takes the run. */
function computer(answers, { patience = 0 } = {}) {
  const seen = [];
  return {
    seen,
    version: 'v',
    patience: () => patience,
    connect: ({ start }) => {
      const conn = new HostConnection();
      const answer = answers.shift();
      const reader = new FrameReader((f) => {
        seen.push(f.op === 'open' ? { start, spec: Boolean(f.spec) } : f.op);
        if (answer || f.op !== 'open') return;
        conn.emit('data', f.spec || seen.some((x) => x.spec && x.taken) ? frame({ op: 'open', in: 0, pid: 7 }) : frame({ op: 'fail', code: 255, text: 'MAMBABOT_GONE\n' }));
      });
      conn.destroy = () => conn.ended({});
      conn.ready({ write: (buf) => reader.push(buf) });
      if (answer && answer !== 'silent') setTimeout(() => conn.ended(answer), 5);
      return conn;
    },
  };
}

function start(link, timing = {}) {
  const child = new DurableChild({ id: 'r', spec: { bin: 'x' }, link, timing: { retryMs: 10, retryMaxMs: 20, openMs: 60, ...timing } });
  child.stdout.resume();
  child.stderr.resume();
  child.links = [];
  child.on('link', (l) => child.links.push(l));
  return child;
}

test('the computer was there just now: the reply waits, says so, and starts once', async () => {
  const link = computer([REFUSED, REFUSED, 'silent', REFUSED], { patience: 5000 });
  const child = start(link);
  while (child.state !== 'up') await sleep(5);
  assert.equal(link.seen.filter((x) => x.spec).length, 5);
  assert.deepEqual(child.links[0], { state: 'down', starting: true });
  assert.deepEqual(child.links.at(-1), { state: 'up', again: false });
  child.close();
});

test('no patience for a computer that has been gone, nor for a login that is refused', async () => {
  for (const [link, tries, stage] of [
    [computer([REFUSED, REFUSED]), 1, 'refused'],
    [computer([DENIED, DENIED], { patience: 5000 }), 1, 'auth'],
    [computer(['silent', 'silent']), 2, 'handshakeTimeout'],
  ]) {
    const child = start(link);
    await once(child, 'close');
    assert.equal(link.seen.length, tries, stage);
    assert.deepEqual([child.outcome.kind, child.outcome.failure?.stage, Boolean(child.outcome.error)], ['relay', stage, false]);
  }
});

test('the wait ends: the reply fails with the reason, so another AI can take over', async () => {
  const child = start(computer(Array(50).fill(REFUSED), { patience: 120 }));
  const from = Date.now();
  await once(child, 'close');
  assert.ok(Date.now() - from >= 110);
  assert.equal(child.outcome.failure.stage, 'refused');
});

test('stopped while waiting: it is never started when the computer comes back', async () => {
  const link = computer([REFUSED, REFUSED, REFUSED], { patience: 5000 });
  const child = start(link);
  await once(child, 'link');
  child.kill('SIGTERM');
  child.kill('SIGKILL');
  await once(child, 'close');
  const asked = link.seen.length;
  while (child.state !== 'closed') await sleep(5);
  assert.ok(link.seen.length > asked);
  assert.ok(link.seen.slice(asked).every((x) => typeof x === 'string' || (!x.spec && !x.start)), JSON.stringify(link.seen));
});

test('a lost reply is given up only after the computer has ended it', () => {
  const child = new DurableChild({ id: 'r', link: { connect: () => new HostConnection() } });
  assert.ok(child.t.graceMs > runHost.ORPHAN_MS + 60 * 1000);
  child.close();
});

test('time without a connection does not count against an answer', async () => {
  const child = Object.assign(new EventEmitter(), { state: 'connecting' });
  let fired = 0;
  connectedTimeout(child, 40, () => { fired += 1; });
  await sleep(80);
  assert.equal(fired, 0, 'not connected yet');
  child.emit('link', { state: 'up' });
  await sleep(15);
  child.emit('link', { state: 'down' });
  await sleep(80);
  assert.equal(fired, 0, 'the line is down');
  child.emit('link', { state: 'up' });
  await sleep(60);
  assert.equal(fired, 1);
  assert.equal(child.listenerCount('link'), 0);
  const plain = new EventEmitter();
  connectedTimeout(plain, 10, () => { fired += 1; });
  connectedTimeout(plain, 10, () => { fired += 1; }).clear();
  await sleep(40);
  assert.equal(fired, 2);
});

test('a service that is about to come back is not replaced yet', () => {
  assert.equal(unavailableCause({ state: 'offline', waitable: true, message: 'x' }), null);
  assert.equal(unavailableCause({ state: 'offline', message: 'x' }).kind, 'offline');
});
