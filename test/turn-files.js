import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { client, makeDirs, startApp, until } from './helpers.js';

// Undoing what a reply did to files outside Git, for all three services: the fake CLIs really change
// files (fixtures/fake-files.mjs) and report it the way the real ones do.

export const POSIX = process.platform !== 'win32';
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const SERVICES = {
  claude: () => ({}),
  codex: (dirs) => ({ codexBin: process.execPath, codexPrefixArgs: [fixture('fake-codex.mjs')], codexHome: dirs.root }),
  gemini: (dirs) => ({ geminiBin: process.execPath, geminiPrefixArgs: [fixture('fake-gemini.mjs')], geminiDir: dirs.root, geminiEmail: 'g@example.test' }),
};
export const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** An app whose chats run in a folder `work` of their own. */
async function setup(provider) {
  const dirs = await makeDirs();
  const work = join(dirs.root, 'work');
  mkdirSync(work);
  const at = (name) => join(work, name);
  const cfg = SERVICES[provider](dirs);
  const ctx = await startApp({ ...dirs, claudeCwd: work }, cfg);
  const box = { ctx, dirs, work, at, swapped: [], text: (name) => (existsSync(at(name)) ? readFileSync(at(name), 'utf8') : null) };
  box.c = await client(ctx);
  await box.c.api('PUT', '/api/prefs', { provider });
  /** Has `obj` do something else for one test. */
  box.swap = (obj, key, value) => {
    const own = Object.hasOwn(obj, key);
    const was = obj[key];
    obj[key] = value;
    box.swapped.push(() => { if (own) obj[key] = was; else delete obj[key]; });
    return typeof was === 'function' ? was.bind(obj) : was;
  };
  /** Files as the owner has them before a turn. */
  box.put = async (files) => {
    for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(at(name)), { recursive: true }); writeFileSync(at(name), text); }
    await wait(20);
  };
  box.run = async (steps, convId = null) => {
    const prompt = `files ${JSON.stringify(steps)}`;
    const { id } = convId ? { id: convId } : (await box.c.api('POST', '/api/conversations', {})).conversation;
    await box.c.api('POST', `/api/conversations/${id}/messages`, { text: prompt });
    return box.over(id);
  };
  box.over = async (id) => {
    const reply = await until(async () => { const m = await box.c.reply(id); return m && m.status !== 'running' && m; }, 'the reply');
    assert.equal(reply.status, 'done', reply.error || '');
    await box.entries(id); // waits until the turn is written down
    return { id, reply };
  };
  box.entries = async (id) => (await box.c.api('GET', `/api/conversations/${id}/checkpoints`)).checkpoints;
  box.entry = async (id, msgId) => (await box.c.api('GET', `/api/conversations/${id}/checkpoints/${msgId}`)).checkpoint;
  box.undo = (id, msgId) => box.c.api('POST', `/api/conversations/${id}/checkpoints/${msgId}/revert`, {});
  box.restart = async (between = () => {}) => {
    await box.ctx.app.close();
    await between();
    box.ctx = await startApp({ ...dirs, claudeCwd: work }, cfg);
    box.c = await client(box.ctx, box.c.cookie);
  };
  box.end = async () => { await box.ctx.app.close(); await dirs.cleanup(); };
  return box;
}
// One app per service does for all tests: each starts with an empty folder and `files` in it.
const shared = new Map();
export async function shareBox(provider, files) {
  if (!shared.has(provider)) shared.set(provider, setup(provider));
  const box = await shared.get(provider);
  for (const back of box.swapped.splice(0)) back();
  for (const name of readdirSync(box.work)) rmSync(box.at(name), { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  await box.put(files);
  return box;
}
after(async () => { for (const box of shared.values()) await (await box).end(); });

export const changes = (entry) => Object.fromEntries(entry.files.map((f) => [f.path, f.change]));
const modeOf = (path) => statSync(path).mode & 0o777;

/** What holds for every service. */
export function turnFilesTests(provider) {
  test(`${provider}: a turn that made, changed and deleted files is undone completely, and the undo as well`, async () => {
    const box = await shareBox(provider, { 'a.txt': 'one\ntwo\nthree\n', 'run.sh': '#!/bin/sh\necho 1\n', 'notes/old.md': 'keep me\n', 'other.txt': 'mine\n' });
    if (POSIX) chmodSync(box.at('run.sh'), 0o755);
    await wait(20);
    const { id, reply } = await box.run([
      { edit: 'a.txt', from: 'two', to: 'TWO' }, { edit: 'a.txt', from: 'three', to: 'THREE' },
      { write: 'made/deep/new.txt', text: 'new\n' }, { write: 'run.sh', text: '#!/bin/sh\necho 2\n' },
      { run: 'chmod 644 run.sh && rm notes/old.md', does: [...(POSIX ? [{ chmod: 'run.sh', mode: 0o644 }] : []), { remove: 'notes/old.md' }] },
    ]);
    const list = await box.entries(id);
    assert.deepEqual(list.map((e) => [e.msgId, e.kind]), [[reply.id, 'turn']], 'one entry, under the reply that did it');
    assert.deepEqual(changes(list[0]), { 'a.txt': 'changed', 'made/deep/new.txt': 'created', 'run.sh': 'changed', 'notes/old.md': 'deleted' });
    assert.ok(!list[0].missed && !list[0].touched, 'nothing is left that cannot be undone');
    assert.ok(list[0].label.startsWith('files ['), 'listed by what was asked');

    const undone = await box.undo(id, reply.id);
    assert.deepEqual([undone.restoredFiles, undone.trashed, undone.failed], [3, 1, []]);
    assert.equal(box.text('a.txt'), 'one\ntwo\nthree\n');
    assert.equal(box.text('run.sh'), '#!/bin/sh\necho 1\n');
    assert.equal(box.text('notes/old.md'), 'keep me\n');
    assert.equal(box.text('other.txt'), 'mine\n');
    if (POSIX) assert.equal(modeOf(box.at('run.sh')), 0o755, 'the mode comes back as well');
    assert.ok(!existsSync(box.at('made')), 'folders made for the file go with it');
    const trash = readdirSync(box.at('.mambabot-trash'));
    assert.equal(trash.length, 1);
    assert.equal(readFileSync(join(box.at('.mambabot-trash'), trash[0]), 'utf8'), 'new\n', 'what the turn made is in the trash, not gone');

    const again = await box.undo(id, undone.undoId);
    assert.deepEqual(again.failed, []);
    assert.equal(box.text('a.txt'), 'one\nTWO\nTHREE\n');
    assert.equal(box.text('made/deep/new.txt'), 'new\n');
    assert.equal(box.text('run.sh'), '#!/bin/sh\necho 2\n');
    assert.equal(box.text('notes/old.md'), null);
    if (POSIX) assert.equal(modeOf(box.at('run.sh')), 0o644);
    assert.deepEqual((await box.entries(id)).map((e) => e.kind), ['turn', 'undo', 'undo']);
  });

  test(`${provider}: what a command changes unseen is listed as it is, not promised to be undone`, async () => {
    const box = await shareBox(provider, { 'data.csv': 'a,b\n', 'conf.ini': 'x=1\n', 'before.log': 'old\n' });
    const { id, reply } = await box.run([
      { run: 'make all', does: [{ write: 'data.csv', text: 'a,b,c\n' }, { write: 'out/1.o', text: '1' }, { write: 'out/2.o', text: '2' }] },
      { run: `sed -i s/1/2/ conf.ini`, does: [{ write: 'conf.ini', text: 'x=2\n' }] },
    ]);
    const [listed] = await box.entries(id);
    assert.deepEqual(changes(listed), { 'conf.ini': 'changed' }, 'a file the command names has a copy');
    assert.equal(listed.touched.count, 3);
    const entry = await box.entry(id, reply.id);
    assert.deepEqual(entry.touched.list, [{ path: 'data.csv' }, { path: 'out', count: 2 }]);
    const undone = await box.undo(id, reply.id);
    assert.deepEqual([undone.restoredFiles, undone.failed], [1, []]);
    assert.equal(box.text('conf.ini'), 'x=1\n');
    assert.equal(box.text('data.csv'), 'a,b,c\n', 'left as it is');
    assert.equal(box.text('before.log'), 'old\n');
  });

  test(`${provider}: what a command took away before anybody looked is named, and nothing that was never there`, async () => {
    const box = await shareBox(provider, { 'draft.txt': 'x\n', 'list.md': 'a\n', 'sub/kept.txt': '1\n' });
    const { id, reply } = await box.run([
      { run: 'rm -f sub/missing.txt', late: true, does: [] },
      { run: 'rm draft.txt && echo b >> list.md', late: true, does: [{ remove: 'draft.txt' }, { edit: 'list.md', from: 'a', to: 'a b' }] },
      { run: "sed 's/x/y/' no.txt; rm -f gone/too.txt; cat missing.txt", late: true, does: [] },
    ]);
    const entry = await box.entry(id, reply.id);
    assert.deepEqual([entry.files, entry.missed, entry.touched.list], [[], undefined, [{ path: 'draft.txt', gone: true, unsure: true }, { path: 'list.md' }]]);
  });

  test(`${provider}: files with credentials are never copied, and named as not covered`, async () => {
    const box = await shareBox(provider, { '.env': 'KEY=1\n', 'a.txt': 'x\n' });
    const { id, reply } = await box.run([{ edit: '.env', from: '1', to: '2' }, { edit: 'a.txt', from: 'x', to: 'y' }]);
    const entry = await box.entry(id, reply.id);
    assert.deepEqual(entry.missed, [{ path: '.env', why: 'secret' }]);
    assert.deepEqual(entry.files.map((f) => f.path), ['a.txt']);
    await box.undo(id, reply.id);
    assert.equal(box.text('.env'), 'KEY=2\n');
    const { blobsDir } = box.ctx.app.checkpoints;
    assert.ok(readdirSync(blobsDir).every((n) => !readFileSync(join(blobsDir, n), 'utf8').includes('KEY=')));
  });
}

/** What holds for services that tell what they change, but do not wait. */
export function toldAfterwardsTests(provider) {
  test(`${provider}: an edit that is on the disk before anybody hears of it is worked out from its own record`, async () => {
    const box = await shareBox(provider, { 'a.txt': 'one\ntwo\nthree\nfour\n', 'crlf.txt': 'eins\r\nzwei\r\n', 'uml.txt': 'Käse\nGrün' });
    const { id, reply } = await box.run([
      { edit: 'a.txt', from: 'two\n', to: '2\n2b\n', late: true, hunk: true }, { edit: 'crlf.txt', from: 'zwei', to: '2', late: true, hunk: true },
      { edit: 'uml.txt', from: 'Grün', to: 'Blau', late: true }, { write: 'made.txt', text: 'made\n', late: true },
      { wait: 400 }, { edit: 'a.txt', from: 'four', to: '4', late: true, hunk: true },
    ]);
    const entry = await box.entry(id, reply.id);
    assert.deepEqual(changes(entry), { 'a.txt': 'changed', 'crlf.txt': 'changed', 'uml.txt': 'changed', 'made.txt': 'created' });
    assert.equal(entry.missed, undefined);
    assert.deepEqual((await box.undo(id, reply.id)).failed, []);
    assert.equal(box.text('a.txt'), 'one\ntwo\nthree\nfour\n');
    assert.equal(box.text('crlf.txt'), 'eins\r\nzwei\r\n');
    assert.equal(box.text('uml.txt'), 'Käse\nGrün');
    assert.equal(box.text('made.txt'), null);
  });

  test(`${provider}: where the next change may already have been in the file, there is no copy rather than a wrong one`, async () => {
    const box = await shareBox(provider, { 'a.txt': 'one\ntwo\nthree\nfour\nfive\nsix\n', 'b.txt': 'one\ntwo\nthree\n' });
    const { id, reply } = await box.run([
      { edit: 'a.txt', from: 'one', to: '1', late: true, hunk: true }, { edit: 'a.txt', from: 'six', to: '6', late: true, hunk: true }, { wait: 400 },
      { edit: 'b.txt', from: 'one', to: '1', late: true, hunk: true }, { run: './fix', does: [{ edit: 'b.txt', from: 'three', to: '3' }] },
    ]);
    const entry = await box.entry(id, reply.id);
    assert.deepEqual([entry.files, entry.missed], [[], [{ path: 'a.txt', why: 'late' }, { path: 'b.txt', why: 'late' }]]);
  });

  test(`${provider}: a change that asks first has its copy before the answer`, async () => {
    const box = await shareBox(provider, { 'a.txt': 'one\n' });
    const { id } = await box.c.start(`files ${JSON.stringify([{ edit: 'a.txt', from: 'one', to: 'two', ask: true }])}`);
    const part = await until(async () => (await box.c.reply(id))?.parts.find((p) => p.type === 'approval' && p.state === 'pending'), 'the question');
    const order = [];
    const real = box.swap(box.ctx.app.turnFiles, 'before', async (...args) => { await wait(150); order.push(box.text('a.txt')); return real(...args); });
    await box.c.api('POST', `/api/conversations/${id}/approvals/${part.id}`, { decision: 'allow' });
    const { reply } = await box.over(id);
    assert.deepEqual(order, ['one\n'], 'unchanged until the copy was made');
    assert.equal(box.text('a.txt'), 'two\n');
    await box.undo(id, reply.id);
    assert.equal(box.text('a.txt'), 'one\n');
  });

  test(`${provider}: a restart between the owner's answer and the copy: the next server makes the copy and passes the answer on`, async () => {
    const box = await shareBox(provider, { 'a.txt': 'one\n' });
    box.swap(box.ctx.app.turnFiles, 'before', () => new Promise(() => {}));
    const { id } = await box.c.start(`files ${JSON.stringify([{ edit: 'a.txt', from: 'one', to: 'two', ask: true }])}`);
    const part = await until(async () => (await box.c.reply(id))?.parts.find((p) => p.type === 'approval' && p.state === 'pending'), 'the question');
    await box.c.api('POST', `/api/conversations/${id}/approvals/${part.id}`, { decision: 'allow' });
    await box.restart(() => assert.equal(box.text('a.txt'), 'one\n'));
    const { reply } = await box.over(id);
    assert.equal(box.text('a.txt'), 'two\n');
    assert.deepEqual(changes((await box.entries(id))[0]), { 'a.txt': 'changed' });
    await box.undo(id, reply.id);
    assert.equal(box.text('a.txt'), 'one\n');
  });
}
