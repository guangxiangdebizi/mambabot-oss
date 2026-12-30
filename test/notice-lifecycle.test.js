// A notice stops asking for attention when what it is about is over, and says so to the open pages.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { NotificationHub } from '../src/notify.js';
import { QuotaWatch } from '../src/quota-watch.js';
import { dropStaleNotices, wireTaskNotices } from '../src/run-hooks.js';
import { client, makeDirs, startApp, until } from './helpers.js';

async function hub(t, now = () => new Date()) {
  const dirs = await makeDirs();
  await mkdir(dirs.dataDir, { recursive: true });
  const told = [];
  const make = () => new NotificationHub({ dataDir: dirs.dataDir, now, fetchImpl: null, log: { info() {}, warn() {}, error() {} }, events: { emit: (type, data) => told.push(data) } }).load();
  t.after(() => dirs.cleanup());
  return { h: await make(), again: make, told, dirs };
}

test('a matter that is dealt with closes its own notice and no other', async (t) => {
  const { h, again, told } = await hub(t);
  await h.dispatch({ kind: 'approval_required', severity: 'urgent', subject: 'approval:r1:a', title: 'one' });
  await h.dispatch({ kind: 'approval_required', severity: 'urgent', subject: 'approval:r1:b', title: 'two' });
  await h.dispatch({ title: 'no subject, as older ones' });
  assert.equal(h.unreadCount(), 3);
  await h.resolve('approval:r1:a');
  assert.equal(told.at(-1).unread, 2, 'open pages hear of it');
  const [, two, one] = h.list().items;
  assert.deepEqual([one.read, one.resolved, two.read, two.resolved], [true, true, false, undefined]);
  const count = told.length;
  await h.resolve('approval:r1:a');
  assert.equal(told.length, count, 'said once');
  assert.equal((await again()).unreadCount(), 2, 'saved');
});

test('clearing takes what was read; what still waits stays', async (t) => {
  const { h } = await hub(t);
  await h.dispatch({ title: 'read', severity: 'normal' });
  await h.markRead('all');
  await h.dispatch({ title: 'waiting', severity: 'urgent' });
  const { items, unread } = await h.clear();
  assert.deepEqual([items.map((i) => i.title), unread], [['waiting'], 1]);
});

test('a notice with an end is over at that moment, without anyone looking, and after a restart', async (t) => {
  let now = Date.parse('2026-12-12T08:00:00Z');
  const { h, again, told } = await hub(t, () => new Date(now));
  await h.dispatch({ title: 'soon', until: new Date(now + 60).toISOString() });
  await h.dispatch({ title: 'later', until: '2027-02-12T08:00:00Z' }); // further off than one timer can hold
  assert.equal(h.unreadCount(), 2);
  now += 100;
  await until(() => told.at(-1).unread === 1, 'the page to hear of the end');
  assert.deepEqual(h.list().items.map((i) => Boolean(i.resolved)), [false, true]);
  now = Date.parse('2027-02-12T08:00:01Z');
  assert.equal((await again()).unreadCount(), 0, 'one that ended while the service was down');
});

test('a quota warning ends with its window', async (t) => {
  let now = Date.parse('2026-12-12T08:00:00Z');
  const { h, dirs } = await hub(t, () => new Date(now));
  const watch = await new QuotaWatch({ dataDir: dirs.dataDir, notifications: h, now: () => now, log: { info() {}, warn() {} } }).load();
  watch.seen({ id: 'claude', name: 'Claude', limits: [{ kind: 'session', percent: 100, resetsAt: '2026-12-12T10:00:00Z' }] });
  await watch.saving;
  assert.equal(h.unreadCount(), 1);
  now = Date.parse('2026-12-12T10:00:01Z');
  await h.expire();
  assert.equal(h.unreadCount(), 0);
});

test('help in the browser: over when it is handed back', async (t) => {
  const { h } = await hub(t);
  const browser = new EventEmitter();
  wireTaskNotices({ scheduler: {}, browser, store: { get: () => null }, notifications: h });
  browser.emit('change', { help: { id: 'h1', reason: 'code' } });
  await until(() => h.unreadCount() === 1, 'the notice');
  browser.emit('change', {});
  await until(() => h.unreadCount() === 0, 'its end');
});

test('after a restart only the approvals of replies that go on still ask', async (t) => {
  const { h } = await hub(t);
  for (const subject of ['approval:gone:1', 'approval:goes-on:1', 'help:1', 'takeover:1', 'link:pc', null]) await h.dispatch({ title: String(subject), subject });
  await dropStaleNotices(h, new Set(['goes-on']));
  assert.deepEqual(h.list().items.filter((i) => !i.resolved).map((i) => i.title).sort(), ['approval:goes-on:1', 'link:pc', 'null']);
});

test('an approval answered in the chat, and one whose reply was stopped, close their notices', async (t) => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  t.after(async () => { await ctx.app.close(); await dirs.cleanup(); });
  const c = await client(ctx);
  const waiting = async (n) => until(async () => {
    const { items } = await c.api('GET', '/api/notifications');
    return items.filter((i) => i.kind === 'approval_required' && !i.read).length === n && items;
  }, `${n} open approvals`);
  const ask = async () => {
    const { id } = await c.start('please run a tool');
    await waiting(1);
    return { id, approval: (await c.reply(id)).parts.find((p) => p.type === 'approval').id };
  };
  const first = await ask();
  ctx.app.runs.decide(first.id, first.approval, 'allow');
  await waiting(0);
  const second = await ask();
  await c.api('POST', `/api/conversations/${second.id}/stop`, {});
  await waiting(0);
});
