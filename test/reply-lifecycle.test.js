import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { rm, writeFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { QuietWatch } from '../src/quiet-watch.js';
import { createSteerRoutes } from '../src/routes-steer.js';
import { DurableChild, HostConnection } from '../src/run-link.js';
import runHost from '../src/run-host.cjs';
import { RunManager } from '../src/runner.js';
import { ConversationStore } from '../src/store.js';
import { makeDirs, until } from './helpers.js';

const { FrameReader, frame } = runHost;
const quiet = { info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** A CLI process that says and does what the test tells it to. */
class FakeCli extends EventEmitter {
  constructor() {
    super();
    Object.assign(this, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: undefined, killed: [], outcome: { kind: 'cli' } });
    this.stdin.resume();
    this.stdin.on('end', () => { this.inputEnded = true; });
  }

  say(...lines) { for (const l of lines) this.stdout.write(`${JSON.stringify(l)}\n`); return sleep(5); }

  kill(signal) { this.killed.push(signal); this.end(null, signal); return true; }

  end(code, signal = null) { this.stdout.end(() => setImmediate(() => this.emit('close', code, signal))); this.stdout.resume(); }
}
const INIT = { type: 'system', subtype: 'init', session_id: 's' };
const RESULT = { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' };
const says = (text) => ({ type: 'assistant', uuid: `u-${text}`, message: { id: `m-${text}`, content: [{ type: 'text', text }] } });
const tool = (id) => ({ type: 'assistant', uuid: `u-${id}`, message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 9' } }] } });

async function reply(options = {}) {
  const dirs = await makeDirs();
  const store = new ConversationStore(join(dirs.dataDir, 'conversations'), { log: quiet });
  await store.load();
  const cli = new FakeCli();
  const cfg = { claudeBin: 'claude', claudePrefixArgs: [], claudeCwd: dirs.root, stopGraceMs: 20, approvalTimeoutMs: 60000, ...options };
  const runs = new RunManager({ cfg, store, log: quiet, spawnImpl: () => cli });
  const conv = await store.create({ provider: 'claude' });
  const user = { id: 'u', role: 'user', parentId: null, createdAt: new Date().toISOString(), status: 'done', parts: [{ type: 'text', text: 'hi' }] };
  const msg = { id: 'a', role: 'assistant', parentId: 'u', createdAt: user.createdAt, status: 'running', requested: { provider: 'claude', model: 'default' }, parts: [] };
  conv.messages.push(user, msg);
  conv.leafId = 'a';
  const run = runs.start(conv, msg, 'hi', { model: 'default' });
  const finish = async (code, signal) => { cli.end(code, signal); await run.donePromise; await dirs.cleanup(); return msg; };
  return { dirs, store, cli, runs, conv, msg, run, finish };
}

test('a reply cut off in a later turn is not "done" because an earlier turn was', async () => {
  const t = await reply();
  await t.cli.say(INIT, says('first'), RESULT, INIT, says('half way'), tool('t1'));
  const msg = await t.finish(null, 'SIGKILL');
  assert.equal(msg.status, 'error');
  assert.match(msg.error, /内存不够/);
  assert.equal(msg.tailUuid, undefined, 'not a point to continue from');
  assert.equal(msg.parts.at(-1).state, 'stopped', 'its last command is not shown as running');
  assert.deepEqual(msg.parts.filter((p) => p.type === 'text').map((p) => p.text), ['first', 'half way'], 'what it said stays');
});

test('a reply killed or lost while its background command ran is not "done" either; one that was finished is', async () => {
  const background = { type: 'system', subtype: 'background_tasks_changed', tasks: [{ id: 'b' }] };
  const a = await reply();
  await a.cli.say(INIT, says('started it'), background, RESULT);
  a.cli.outcome = { kind: 'lost' };
  assert.equal((await a.finish(255)).status, 'error');
  const b = await reply();
  await b.cli.say(INIT, says('all of it'), RESULT);
  assert.equal((await b.finish(0)).status, 'done');
  const c = await reply();
  await c.cli.say(INIT, says('all of it'), RESULT);
  assert.equal((await c.finish(null, 'SIGTERM')).status, 'done', 'complete before it went');
});

test('a process that stays after its answer is complete is ended, and the answer counts', async () => {
  const t = await reply({ exitWaitMs: 30 });
  await t.cli.say(INIT, says('complete'), RESULT);
  t.runs.closeInputIfDone(t.run);
  assert.equal(t.run.inputClosed, true);
  await t.run.donePromise;
  assert.deepEqual([t.cli.killed.length > 0, t.msg.status, t.msg.error], [true, 'done', undefined]);
  await t.dirs.cleanup();

  const more = await reply({ exitWaitMs: 30 });
  await more.cli.say(INIT, says('one'), RESULT);
  more.runs.closeInputIfDone(more.run);
  await more.cli.say(INIT, says('two')); // a turn of its own accord
  await sleep(60);
  assert.deepEqual(more.cli.killed, [], 'not in the middle of a turn');
  await more.cli.say(RESULT);
  assert.equal((await more.finish(0)).status, 'done');

  const late = await reply({ exitWaitMs: 30 });
  await late.cli.say(INIT, says('started it'), RESULT);
  late.runs.closeInputIfDone(late.run);
  await late.cli.say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ id: 'b' }] });
  await sleep(100);
  assert.deepEqual(late.cli.killed, [], 'not while a task it announced late still runs');
  await late.finish(0);
});

test('only the latest state of a tool is kept for pages that join, in order with the rest', async () => {
  const t = await reply();
  await t.cli.say(INIT, says('a'), tool('t1'));
  const { index } = t.run.events.findLast((e) => e.type === 'part' && e.part.type === 'tool');
  for (let i = 0; i < 50; i += 1) { t.msg.parts[index].output = `line ${i}`; t.run.translator.updatePart(index); }
  const kept = t.run.events.filter((e) => e.type === 'part' && e.index === index);
  assert.deepEqual(kept.map((e) => e.part.output), ['line 49']);
  const seqs = t.run.events.map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y));
  await t.cli.say(RESULT);
  await t.finish(0);
});

test('a finished reply keeps its replay without pinning the run or whole conversation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = { touch() {}, scheduleSave() {}, saveNow() {} };
  const runs = new RunManager({ cfg: {}, store, log: quiet });
  const conv = { id: 'chat', messages: [] };
  const finish = async (id) => {
    const msg = { id, role: 'assistant', parts: [] };
    conv.messages.push(msg);
    const run = runs.newRun({ id, conv, msg });
    run.outcome = { status: 'done' };
    run.seq = run.baseSeq = 100;
    run.translator.appendText('answer');
    runs.finish(run, 0);
    await run.donePromise;
    return run.events;
  };
  const read = (id, after) => {
    const events = [];
    const sub = runs.subscribe(conv.id, id, after, (ev) => events.push(ev));
    if (!sub) return null;
    assert.equal(sub.live, false);
    return events;
  };

  const first = await finish('first');
  const replay = runs.recent.get(conv.id);
  assert.equal(replay.conv, undefined);
  assert.equal(replay.events, first, 'no copy of the stream');
  assert.equal(read('first', 99), null, 'before the last recovery');
  assert.deepEqual(read('first', 100), first);
  assert.deepEqual(read('first', 102).map(e => e.type), ['status', 'end']);
  t.mock.timers.tick(60000);
  const second = await finish('second');
  assert.equal(read('first', 100), null);
  t.mock.timers.tick(60000);
  assert.deepEqual(read('second', 100), second);
  t.mock.timers.tick(60000);
  assert.equal(read('second', 100), null);
});

test('an interruption that cannot start the new turn puts the waiting messages back', async () => {
  const t = await reply();
  await t.cli.say(INIT, says('working'));
  t.cli.stdin.on('data', () => {});
  const entry = { id: 'f1', text: 'an important addition', createdAt: new Date().toISOString() };
  assert.equal(t.runs.followup(t.conv.id, entry, entry.text), true);
  const none = () => ({});
  const steer = createSteerRoutes({
    store: t.store, runs: t.runs, uploads: { get: () => null }, projects: { get: () => null }, side: {}, sends: {}, catalog: {}, getPrefs: none, providerName: String,
    resolveRuntime: () => ({ provider: 'claude' }), featuresOf: none, runtimeOf: () => ({ provider: 'claude' }), dirOf() {}, geminiDirOf() {}, cwdOf: () => t.dirs.root,
    selection: none, readInput: async () => ({ text: '', files: [] }), contentFor: async (x) => x, beginMessage: async () => assert.fail('not reached'),
    ensureRemote: async () => { throw Object.assign(new Error('offline'), { status: 409 }); }, remoteGate: async () => false,
  });
  const attempt = () => steer.steerConversation({}, {}, t.conv, { idemKey: `k${Math.random()}` });
  await assert.rejects(attempt(), /offline/);
  const waiting = () => t.msg.parts.filter((p) => p.type === 'followup');
  assert.deepEqual(waiting().map((p) => [p.text, p.undelivered]), [[entry.text, true]]);
  await assert.rejects(attempt(), /offline/);
  assert.equal(waiting().length, 1, 'a second try neither loses nor doubles it');
  assert.ok((await readFile(t.store.file(t.conv.id), 'utf8')).includes(entry.text), 'and it is saved');
  await t.dirs.cleanup();
});

/** A run host the test plays: `lines` are its connections, `got` what arrived on them. */
function fakeHost() {
  const host = { lines: [], got: [], up: true };
  host.link = { version: 'v', local: false, connect: () => {
    const conn = new HostConnection();
    conn.destroy = () => conn.ended({});
    const reader = new FrameReader((f, payload) => { host.got.push(payload?.length ? { ...f, text: payload.toString() } : f); });
    host.lines.push(conn);
    if (host.up) conn.ready({ write: (buf) => reader.push(buf) }); else setImmediate(() => conn.ended({}));
    return conn;
  } };
  host.say = (f, text) => host.lines.at(-1).emit('data', frame(f, text === undefined ? undefined : Buffer.from(text)));
  host.ops = (op) => host.got.filter((f) => f.op === op);
  return host;
}
const TIMING = { retryMs: 5, retryMaxMs: 10, graceMs: 60, killRetryMs: 10, killKeepMs: 5000 };

test('input typed while the line was down survives a restart of the server', async () => {
  const before = fakeHost();
  const child = new DurableChild({ id: 'r', link: before.link, spec: {}, timing: TIMING });
  await sleep(5);
  before.say({ op: 'open', pid: 1, in: 0 });
  child.stdin.write('first;');
  before.say({ op: 'in', at: 6 });
  assert.equal(child.unsent(), null, 'everything has arrived');
  before.up = false;
  before.lines.at(-1).destroy();
  child.stdin.write('second;');
  child.stdin.end();
  await sleep(5);
  const saved = JSON.parse(JSON.stringify(child.unsent()));
  child.detach();

  const after = fakeHost();
  const again = new DurableChild({ id: 'r', link: after.link, input: saved, timing: TIMING });
  await sleep(5);
  after.say({ op: 'open', pid: 1, in: 6 });
  assert.deepEqual(after.ops('in').map((f) => [f.at, f.text]), [[6, 'second;']]);
  assert.equal(after.ops('eof').length, 1);
  again.detach();

  const had = fakeHost(); // it had arrived after all: only the confirmation was lost
  const third = new DurableChild({ id: 'r', link: had.link, input: saved, timing: TIMING });
  await sleep(5);
  had.say({ op: 'open', pid: 1, in: 13 });
  assert.equal(had.ops('in').length, 0, 'not a second time');
  third.detach();

  const ahead = fakeHost(); // and more after it, which the checkpoint did not know of
  const fourth = new DurableChild({ id: 'r', link: ahead.link, input: { at: 6, data: saved.data }, timing: TIMING });
  await sleep(5);
  ahead.say({ op: 'open', pid: 1, in: 20 });
  fourth.stdin.write('next;');
  assert.deepEqual(ahead.ops('in').map((f) => [f.at, f.text]), [[20, 'next;']], 'whole, and after what is there');
  fourth.detach();
});

test('a reply given up because its computer was away is ended there once it is back', async () => {
  const host = fakeHost();
  const child = new DurableChild({ id: 'r', link: host.link, spec: {}, timing: TIMING });
  let closed = null;
  child.on('close', (code) => { closed = code; });
  child.stdout.resume();
  child.stderr.resume();
  await sleep(5);
  host.say({ op: 'open', pid: 1, in: 0 });
  host.up = false;
  host.lines.at(-1).destroy();
  await until(async () => closed !== null, 'the reply to be given up');
  assert.deepEqual([closed, child.outcome.kind], [255, 'lost']);
  host.got.length = 0;
  host.up = true;
  await until(async () => host.ops('open').length > 0, 'another attempt');
  host.say({ op: 'open', pid: 1, in: 0 });
  assert.deepEqual(host.ops('kill').map((f) => f.sig), ['SIGKILL']);
  host.say({ op: 'exit', code: null, signal: 'SIGKILL' });
  assert.equal(child.state, 'closed');
});

test('a conversation that cannot be written is kept and tried again; the owner is told', async () => {
  const dirs = await makeDirs();
  try {
    const dir = join(dirs.dataDir, 'conversations');
    const store = new ConversationStore(dir, { cacheBytes: 0, log: quiet });
    await store.load();
    const told = [];
    store.onSaving = (err) => told.push(err ? 'failed' : 'ok');
    const conv = await store.create();
    await rm(dir, { recursive: true });
    await writeFile(dir, 'in the way'); // stands for a full disk
    conv.title = 'must not be lost';
    await assert.rejects(store.saveNow(conv));
    await assert.rejects(store.saveNow(conv));
    assert.equal(store.items.get(conv.id), conv, 'stays whole although there is no room');
    await rm(dir);
    await mkdir(dir);
    await store.flushAll();
    assert.equal(JSON.parse(await readFile(store.file(conv.id), 'utf8')).title, 'must not be lost');
    assert.deepEqual(told, ['failed', 'ok'], 'once each');
  } finally { await dirs.cleanup(); }
});

test('a chat reply without a sign of life is told once; one that waits for something is not', () => {
  const notes = [];
  const clock = { t: 0 };
  const run = (id, extra = {}) => ({ id, offset: 0, seq: 0, approvals: new Map(), conv: { id: `c-${id}`, title: id }, ...extra, msg: extra.msg || {} });
  const all = [run('hung'), run('busy'), run('asks', { approvals: new Map([['a', {}]]) }), run('line', { msg: { link: {} } }), run('job', { msg: { background: 1 } }), run('task', { scheduledTaskId: 't' })];
  const watch = new QuietWatch({ runs: { active: new Map(all.map((r) => [r.id, r])) }, notifications: { dispatch: async (n) => { notes.push(n); } }, log: quiet, quietMs: 10 * 60000, now: () => clock.t });
  for (let i = 0; i < 30; i += 1) { watch.check(); all[1].offset += 1; clock.t += 60000; }
  assert.deepEqual(notes.map((n) => [n.kind, n.convId]), [['run_quiet', 'c-hung']]);
  all[0].seq += 1;
  for (let i = 0; i < 12; i += 1) { watch.check(); clock.t += 60000; }
  assert.equal(notes.filter((n) => n.convId === 'c-hung').length, 2, 'again after it had moved on');
});
