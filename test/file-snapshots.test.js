import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashFile } from '../src/blob-store.js';
import { changedFiles, walkChanged } from '../src/changed-files.js';
import { CheckpointStore } from '../src/checkpoints.js';
import { pathsIn } from '../src/command-paths.js';
import { beforeDiff, beforeEdits } from '../src/patch-reverse.js';
import { gitStage, gitStatus } from '../src/project-git.js';
import { Snapshots } from '../src/snapshots.js';
import { TurnFiles } from '../src/turn-files.js';
import { makeDirs } from './helpers.js';

// The parts below undoing a turn (turn-files.test.js has the whole): the way back from an edit's own
// record, the walk over a folder, the files a command names, and clearing out contents.

const POSIX = process.platform !== 'win32';
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const sha = (text) => createHash('sha256').update(text).digest('hex');

/* ---------- the way back from an edit's own record ---------- */

test('a diff leads back to the text before it, or nowhere', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mb-diff-'));
  try {
    // git's own diffs of random texts, with every kind of line end and with repeated lines.
    let seed = 7;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const line = () => ['', 'a', 'b', '}', 'x y', '\\ No newline', '-- x', '++ y'][rnd(8)] + ['\n', '\n', '\n', '\r\n'][rnd(4)];
    const text = (n) => Array.from({ length: n }, line).join('');
    let used = 0;
    for (let i = 0; i < 90; i += 1) {
      const before = text(1 + rnd(14)) + (rnd(3) ? '' : 'end');
      const rows = before.match(/[^\n]*\n|[^\n]+$/g);
      for (let k = 0; k <= rnd(3); k += 1) rows.splice(rnd(rows.length + 1), rnd(3), ...(rnd(3) ? [line()] : []));
      const after = rows.join('');
      if (after === before) continue;
      writeFileSync(join(dir, 'a'), before);
      writeFileSync(join(dir, 'b'), after);
      let diff = '';
      try { execFileSync('git', ['diff', '--no-index', '--no-color', 'a', 'b'], { cwd: dir }); } catch (err) { diff = err.stdout.toString('latin1'); }
      if (!diff) continue;
      assert.equal(beforeDiff(after, diff.slice(diff.indexOf('@@'))), before, `case ${i}\n${diff}`);
      used += 1;
    }
    assert.ok(used > 40, `${used} cases`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const diff = '@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n';
  assert.equal(beforeDiff('one\nTWO\nthree\nfour\n', diff), 'one\ntwo\nthree\nfour\n');
  assert.equal(beforeDiff('one\ntwo\nthree\n', diff), undefined, 'a text it was not applied to');
  assert.equal(beforeDiff('zero\none\nTWO\nthree\n', diff), undefined, 'a text that moved on');
  assert.equal(beforeDiff('one\nTWO\nthree\n', '@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n'), undefined, 'a diff cut short');
  assert.equal(beforeDiff('x\n', 'not a diff'), undefined);
});

test('an edit reported as old and new text leads back, or nowhere', () => {
  const back = (text, edits, isNew = false) => beforeEdits(text, edits, { isNew });
  assert.equal(back('new whole\n', [{ oldText: 'old whole\n', newText: 'new whole\n' }]), 'old whole\n');
  assert.equal(back('a NEW c', [{ oldText: 'old', newText: 'NEW' }]), 'a old c');
  assert.equal(back('a 2 1', [{ oldText: 'x', newText: '1' }, { oldText: 'y', newText: '2' }]), 'a y x');
  assert.equal(back('aa aa', [{ oldText: 'x', newText: 'aa' }]), undefined, 'it could be either place');
  assert.equal(back('aXbXc', [{ oldText: '1', newText: 'X' }]), undefined);
  assert.equal(back('abab a', [{ oldText: '1', newText: 'ab' }]), undefined);
  assert.equal(back('aaa', [{ oldText: '1', newText: 'aa' }]), undefined, 'places that overlap are two as well');
  assert.equal(back('something else', [{ oldText: 'x', newText: 'y' }]), undefined);
  assert.equal(back('anything', [{ oldText: 'gone', newText: '' }]), undefined, 'nobody can tell where it was');
  assert.equal(back('made\n', [{ newText: 'made\n' }], true), null, 'it did not exist');
  assert.equal(back('made\n', [{ oldText: '', newText: 'made\n' }], false), '', 'it was there, and empty');
  assert.equal(back('made\nmore\n', [{ newText: 'made\n' }], true), undefined, 'changed again since it was made');
});

/* ---------- the files a command names ---------- */

test('the files a command names, as it writes them and as seen after its cd', () => {
  const cases = {
    'rm notes.md': ['notes.md'],
    "sed -i 's/a.b/c/' conf/app.json": ['conf/app.json', 's/a.b/c/'],
    'mv "my file.txt" ./b.txt && echo done': ['my file.txt', 'file.txt', './b.txt'],
    'cd web && rm -f a.js /abs/b.js': ['a.js', 'web/a.js', '/abs/b.js'],
    'cd a && cd b/c; rm x.txt && cd - && rm y.txt': ['x.txt', 'a/b/c/x.txt', 'y.txt'],
    'cd /srv/www && rm ./x.txt': ['./x.txt', '/srv/www/./x.txt'],
    "/bin/bash -lc 'cd src; rm x.ts'": ['/bin/bash', 'cd src; rm x.ts', 'x.ts', 'src/x.ts'],
    'cat > out.txt <<EOF\nnot/a.file here\nEOF\nrm last.md': ['out.txt', 'last.md'],
    'rm *.log $OUT/x.txt `which a.b`': [],
    'rm ~/a.txt "$HOME/b.txt" && cd ~ && rm c.txt': [`${homedir()}/a.txt`, `${homedir()}/b.txt`, 'c.txt', `${homedir()}/c.txt`],
    'curl -o page.html https://example.com/a.html --data=@in.json': ['page.html', '@in.json'],
    'python build.py --out=dist/x.bin >log.txt 2>&1': ['build.py', 'dist/x.bin', 'log.txt'],
    '': [],
  };
  for (const [command, paths] of Object.entries(cases)) assert.deepEqual([...pathsIn(command).keys()].sort(), paths.sort(), command);
  // Those it names to take them away.
  const taken = {
    'rm a.txt && cat b.txt': ['a.txt'], 'sudo rm -f /srv/x.log; ls ./y': ['/srv/x.log'], 'mv a.txt b.txt': ['a.txt', 'b.txt'],
    "/bin/bash -lc 'cd src && /bin/rm x.ts'": ['x.ts', 'src/x.ts'], "sed -i 's/rm/mv/' c.txt": [], 'git log origin/main > rm.txt': [],
  };
  for (const [command, paths] of Object.entries(taken)) assert.deepEqual([...pathsIn(command)].filter(([, t]) => t).map(([p]) => p).sort(), paths.sort(), command);
});

/* ---------- the walk ---------- */

test('the walk finds what changed since, says a new folder once, and stays inside', async () => {
  const dirs = await makeDirs();
  const at = (...p) => join(dirs.root, 'work', ...p);
  try {
    for (const d of ['src', 'node_modules/x', 'old-name', 'skipped']) mkdirSync(at(d), { recursive: true });
    for (const f of ['src/a.js', 'src/b.js', 'node_modules/x/i.js', 'old-name/1.txt', 'skipped/s.txt', 'same.txt', 'dated.txt']) writeFileSync(at(f), '1');
    writeFileSync(join(dirs.root, 'outside.txt'), '1');
    if (POSIX) symlinkSync(dirs.root, at('up'));
    await wait(30);
    const since = Date.now();
    await wait(30);
    for (const f of ['src/a.js', 'node_modules/x/i.js', 'skipped/s.txt']) writeFileSync(at(f), '2');
    writeFileSync(join(dirs.root, 'outside.txt'), '2');
    writeFileSync(at('dated.txt'), '2');
    utimesSync(at('dated.txt'), new Date(1e12), new Date(1e12)); // an unpacked archive keeps old dates
    mkdirSync(at('new/deep'), { recursive: true });
    for (const f of ['new/1.txt', 'new/2.txt', 'new/deep/3.txt', 'known.txt']) writeFileSync(at(f), '1');
    mkdirSync(at('empty'));
    renameSync(at('old-name'), at('new-name'));
    const what = { dir: at(), since, known: [at('known.txt')], skip: [at('skipped')], skipNames: ['node_modules'] };
    const expected = [
      { path: at('dated.txt') }, { path: at('new'), count: 3 }, { path: at('new-name'), moved: true }, { path: at('src', 'a.js') },
    ];
    assert.deepEqual(walkChanged(what), expected);
    assert.deepEqual(await changedFiles(what), expected, 'the same on its own thread');
    assert.deepEqual(walkChanged({ ...what, until: since + 1 }), [], 'nothing after the end counts');
    assert.equal(await changedFiles(what, { signal: AbortSignal.abort() }), null, 'given up is not the same as nothing');
    assert.deepEqual(walkChanged({ dir: at('no-such-folder'), since }), []);
  } finally { await dirs.cleanup(); }
});

test('a turn includes its last ISO millisecond of filesystem changes but not the following one', async () => {
  const dirs = await makeDirs();
  try {
    const path = join(dirs.root, 'last.txt');
    writeFileSync(path, 'final');
    const ms = Date.parse(new Date(statSync(path).ctimeMs).toISOString());
    const range = { dir: dirs.root, since: ms, until: ms };
    for (const walk of [walkChanged, changedFiles]) {
      assert.deepEqual(await walk(range), [{ path }]);
      assert.deepEqual(await walk({ ...range, since: ms - 1, until: ms - 1 }), []);
      assert.deepEqual(await walk({ ...range, since: ms + 1, until: ms + 1 }), []);
    }
  } finally { await dirs.cleanup(); }
});

test('uploads are no change of a turn, however the folder is reached', { skip: !POSIX }, async () => {
  const dirs = await makeDirs();
  try {
    const cps = new CheckpointStore(dirs.dataDir);
    const [folder, cwd] = [join(dirs.root, 'folder'), join(dirs.root, 'link')];
    mkdirSync(join(folder, 'uploads/1'), { recursive: true });
    writeFileSync(join(folder, 'uploads/1/sent.txt'), '1');
    symlinkSync(folder, cwd);
    await wait(30);
    const files = new TurnFiles({ checkpoints: cps, skip: [join(cwd, 'uploads')] });
    const run = { cwd, conv: { id: 'chat' }, msg: { id: 'reply', createdAt: new Date().toISOString() } };
    files.begin(run);
    files.ran(run);
    await wait(30);
    writeFileSync(join(folder, 'a.txt'), '1');
    linkSync(join(folder, 'uploads/1/sent.txt'), join(dirs.root, 'sent.txt')); // as the daily snapshot does: that sets the change time
    await files.end(run);
    assert.deepEqual((await cps.detail('chat', 'reply')).touched.list, [{ path: 'a.txt' }]);
  } finally { await dirs.cleanup(); }
});

/* ---------- Git folders ---------- */

test('a Git folder whose present state cannot be kept first is not rolled back', async () => {
  const dirs = await makeDirs();
  try {
    const cps = new CheckpointStore(dirs.dataDir);
    const work = join(dirs.root, 'repo');
    const git = (dir) => { mkdirSync(dir, { recursive: true }); execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'pipe' }); };
    git(work);
    writeFileSync(join(work, 'a.txt'), 'one\n');
    assert.equal((await cps.capture({ convId: 'c', msgId: 'm', cwd: work })).kind, 'git');
    writeFileSync(join(work, 'a.txt'), 'two\n');
    git(join(work, 'sub')); // `git add` refuses one without a commit
    await assert.rejects(cps.capture({ convId: 'c', msgId: 'm2', cwd: work }), /'sub\/' does not have a commit checked out/);
    await assert.rejects(cps.revert('c', 'm'), /所以没有回滚.*sub/);
    assert.equal(readFileSync(join(work, 'a.txt'), 'utf8'), 'two\n');
    rmSync(join(work, 'sub'), { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    await cps.revert('c', 'm');
    assert.equal(readFileSync(join(work, 'a.txt'), 'utf8').trim(), 'one');
    assert.equal((await cps.list('c')).length, 2, 'the snapshot from before the way back is there');
  } finally { await dirs.cleanup(); }
});

/* ---------- clearing out ---------- */

test('contents nothing refers to are gone after the next daily run, one that is referred to never', async () => {
  const dirs = await makeDirs();
  try {
    const cps = new CheckpointStore(dirs.dataDir);
    await cps.init();
    const keep = async (text) => (await cps.blobs.put(Buffer.from(text))).hash;
    const has = async (text) => cps.blobs.has(sha(text));
    const state = async (text) => ({ hash: await keep(text), size: text.length, mode: 0o644 });
    await cps.append('kept', { msgId: 'm1', convId: 'kept', kind: 'turn', files: { 'a.txt': { before: await state('before a'), after: { hash: sha('after a'), size: 7 } } }, touched: { count: 1, list: await keep('[list]') } });
    await cps.append('kept', { msgId: 'm2', convId: 'kept', kind: 'fs', fileCount: 1, files: { 'b.txt': await keep('old kind') } });
    await cps.append('deleted', { msgId: 'm1', convId: 'deleted', kind: 'turn', files: { 'c.txt': { before: await state('of a deleted chat'), after: null }, 'd.txt': { before: await state('before a'), after: null } } });
    writeFileSync(join(cps.root, 'damaged.json.damaged-20261226'), `{"items":[{"files":{"x":"${await keep('named in a damaged file')}"`);
    await keep('nobody wants this');
    writeFileSync(join(cps.blobsDir, '.half-written'), 'x');

    const freed = await cps.collect((id) => id !== 'deleted');
    assert.equal(freed.files, 3);
    for (const text of ['before a', '[list]', 'old kind', 'named in a damaged file']) assert.ok(await has(text), text);
    assert.deepEqual([await has('of a deleted chat'), await has('nobody wants this')], [false, false]);
    assert.deepEqual(readdirSync(cps.root).filter((n) => n.includes('.json')).sort(), ['damaged.json.damaged-20261226', 'kept.json']);
    assert.ok(!existsSync(join(cps.blobsDir, '.half-written')));
  } finally { await dirs.cleanup(); }
});

test('the clean-up never takes what a turn, a snapshot or an undo is writing at that moment', async () => {
  const dirs = await makeDirs();
  try {
    const cps = new CheckpointStore(dirs.dataDir);
    await cps.init();
    const work = join(dirs.root, 'work');
    mkdirSync(work);
    const jobs = [];
    for (let i = 0; i < 40; i += 1) {
      jobs.push(cps.exclusive(async () => {
        const before = { ...(await cps.blobs.put(Buffer.from(`turn ${i}`))), mode: 0o644 };
        await wait(1);
        await cps.append(`c${i}`, { msgId: 'm', convId: `c${i}`, kind: 'turn', cwd: work, files: { [`f${i}.txt`]: { before, after: null } } });
      }));
      if (i % 4 === 0) jobs.push(cps.collect(() => true));
      if (i % 10 === 0) { writeFileSync(join(work, `s${i}.txt`), `snapshot ${i}`); jobs.push(cps.capture({ convId: `s${i}`, msgId: 'm', cwd: work })); }
    }
    await Promise.all(jobs);
    await cps.collect(() => true);
    for (let i = 0; i < 40; i += 1) assert.equal((await cps.blobs.read(sha(`turn ${i}`))).toString(), `turn ${i}`);
    // Files that are there now are kept before the undo puts the old ones back.
    writeFileSync(join(work, 'f1.txt'), 'present');
    const [undone] = await Promise.all([cps.revert('c1', 'm'), cps.collect(() => true)]);
    assert.equal(readFileSync(join(work, 'f1.txt'), 'utf8'), 'turn 1');
    await cps.revert('c1', undone.undoId);
    assert.equal(readFileSync(join(work, 'f1.txt'), 'utf8'), 'present');
  } finally { await dirs.cleanup(); }
});

test('entries beyond the number kept per chat go, and the number can be set', async () => {
  const dirs = await makeDirs();
  try {
    const cps = new CheckpointStore(dirs.dataDir, { keepEntries: 2 });
    for (const m of ['m1', 'm2', 'm3']) await cps.append('c', { msgId: m, kind: 'turn', files: {} });
    assert.deepEqual((await cps.list('c')).map((x) => x.msgId), ['m2', 'm3']);
  } finally { await dirs.cleanup(); }
});

test('edits, creations and deletions after undo capture are skipped and never replayed', async (t) => {
  const dirs = await makeDirs();
  t.after(() => dirs.cleanup());
  const cps = new CheckpointStore(dirs.dataDir);
  const cwd = join(dirs.root, 'work');
  mkdirSync(cwd);
  const file = (name) => join(cwd, name);
  const write = (name, text) => writeFileSync(file(name), text);
  const before = await cps.blobs.put(Buffer.from('old'));
  const after = { hash: sha('new'), size: 3 };
  const files = {
    edited: { before, after }, created: { before, after: null }, removed: { before, after },
    trash: { before: null, after }, stable: { before, after },
  };
  for (const [name, f] of Object.entries(files)) if (f.after) write(name, 'new');
  const stamp = new Date(1e12);
  utimesSync(file('edited'), stamp, stamp);
  await cps.append('c', { msgId: 'm', convId: 'c', kind: 'turn', cwd, files });
  const append = cps.append.bind(cps);
  cps.append = async (...args) => {
    await append(...args);
    write('edited', 'xyz');
    utimesSync(file('edited'), stamp, stamp); // neither timestamp nor size distinguishes it
    write('created', 'outside');
    rmSync(file('removed'));
    write('trash', 'keep');
  };
  const result = await cps.revert('c', 'm');
  assert.deepEqual([result.restoredFiles, result.trashed], [1, 0]);
  assert.deepEqual(result.failed.map((f) => f.path), ['edited', 'created', 'removed', 'trash']);
  assert.ok(result.failed.every((f) => f.why.includes('已变化')));
  assert.deepEqual(Object.keys((await cps.find('c', result.undoId)).files), ['stable']);
  const check = (stable) => {
    assert.equal(existsSync(file('removed')), false);
    assert.deepEqual(['edited', 'created', 'trash', 'stable'].map((f) => readFileSync(file(f), 'utf8')), ['xyz', 'outside', 'keep', stable]);
  };
  check('old');
  cps.append = append;
  await cps.revert('c', result.undoId);
  check('new');
});

test('when every path changed, no undo is offered and no earlier checkpoint is evicted', async (t) => {
  const dirs = await makeDirs();
  t.after(() => dirs.cleanup());
  const cps = new CheckpointStore(dirs.dataDir, { keepEntries: 1 });
  const cwd = join(dirs.root, 'work');
  mkdirSync(cwd);
  const path = join(cwd, 'a');
  const before = await cps.blobs.put(Buffer.from('original'));
  await cps.append('c', { msgId: 'm', convId: 'c', kind: 'fs', cwd, files: { a: before.hash } });
  const append = cps.append.bind(cps);
  cps.append = async (...args) => {
    await append(...args);
    writeFileSync(path, 'outside');
  };
  const result = await cps.revert('c', 'm');
  assert.deepEqual([result.undoId, result.restoredFiles, result.trashed, result.failed.length], [null, 0, 0, 1]);
  assert.equal(readFileSync(path, 'utf8'), 'outside');
  assert.deepEqual((await cps.list('c')).map((entry) => entry.msgId), ['m']);
  cps.append = append;
  renameSync(path, join(cwd, 'outside'));
  assert.equal((await cps.revert('c', 'm')).restoredFiles, 1);
  assert.equal(readFileSync(path, 'utf8'), 'original');
});

test('a damaged copy is not put back, and the file stays as it is', async () => {
  const dirs = await makeDirs();
  try {
    const cps = new CheckpointStore(dirs.dataDir);
    const work = join(dirs.root, 'work');
    mkdirSync(work);
    writeFileSync(join(work, 'a.txt'), 'now');
    const before = { ...(await cps.blobs.put(Buffer.from('then'))), mode: 0o644 };
    await cps.append('c', { msgId: 'm', convId: 'c', kind: 'turn', cwd: work, files: { 'a.txt': { before, after: null } } });
    writeFileSync(cps.blobs.path(before.hash), 'thEn');
    const res = await cps.revert('c', 'm');
    assert.deepEqual(res.failed, [{ path: 'a.txt', why: '留下的副本已损坏' }]);
    assert.equal(readFileSync(join(work, 'a.txt'), 'utf8'), 'now');
    assert.deepEqual(readdirSync(work), ['a.txt'], 'nothing half-written beside it');
  } finally { await dirs.cleanup(); }
});

test('a copy never shares its file with the original: writing into the original leaves it alone', async () => {
  const dirs = await makeDirs();
  try {
    const cps = new CheckpointStore(dirs.dataDir);
    const file = join(dirs.root, 'a.txt');
    writeFileSync(file, 'one');
    linkSync(file, join(dirs.root, 'second-name.txt'));
    const { hash } = await cps.blobs.add(file);
    writeFileSync(file, 'two');
    assert.equal((await cps.blobs.read(hash)).toString(), 'one');
  } finally { await dirs.cleanup(); }
});

test('manual diff compares the current file even when it grew or the old blob is missing or truncated', async () => {
  const dirs = await makeDirs();
  try {
    const cps = new CheckpointStore(dirs.dataDir);
    const cwd = join(dirs.root, 'work');
    mkdirSync(cwd);
    const path = join(cwd, 'data.bin');
    const data = Buffer.alloc(768 * 1024 + 3, 0xa5);
    data.write('end', data.length - 3);
    writeFileSync(path, data);
    writeFileSync(join(cwd, 'empty.txt'), '');
    const { files } = await cps.capture({ convId: 'c', msgId: 'm', cwd });
    const diff = async () => (await cps.diff('c', 'm')).diff;
    assert.deepEqual(await hashFile(path), { size: data.length, hash: sha(data) });
    assert.equal(files['empty.txt'], sha(''));
    assert.match(await diff(), /一致/);
    writeFileSync(path, Buffer.alloc(3 * 1024 * 1024));
    assert.equal(await diff(), 'M data.bin');
    writeFileSync(path, data);
    const blob = cps.blobs.path(files['data.bin']);
    writeFileSync(blob, 'cut short');
    assert.match(await diff(), /一致/);
    rmSync(blob);
    assert.match(await diff(), /一致/);
    data[data.length - 1] ^= 1;
    writeFileSync(path, data);
    assert.equal(await diff(), 'M data.bin');
    rmSync(path);
    assert.equal(await diff(), 'D data.bin');
  } finally { await dirs.cleanup(); }
});

test('an undo reuses only a verified copy of the present file, even after a later edit or same-size damage', async () => {
  const dirs = await makeDirs();
  try {
    const cps = new CheckpointStore(dirs.dataDir);
    const cwd = join(dirs.root, 'work');
    mkdirSync(cwd);
    const path = join(cwd, 'a.txt');
    writeFileSync(path, 'old');
    await cps.capture({ convId: 'c', msgId: 'm', cwd });
    writeFileSync(path, 'new');
    const hint = await cps.blobs.add(path);
    const blob = cps.blobs.path(hint.hash);
    const original = statSync(blob).ino;
    const undone = await cps.revert('c', 'm');
    assert.equal(readFileSync(path, 'utf8'), 'old');
    assert.equal(statSync(blob).ino, original);
    await cps.revert('c', undone.undoId);
    assert.equal(readFileSync(path, 'utf8'), 'new');
    writeFileSync(blob, 'bad');
    assert.deepEqual(await cps.blobs.add(path, { hint }), hint);
    assert.equal(readFileSync(blob, 'utf8'), 'new');
    writeFileSync(path, 'now');
    writeFileSync(cps.blobs.path(sha('now')), 'bad'); // the later edit's blob can be damaged too
    const saved = await cps.blobs.add(path, { hint });
    assert.equal(saved.hash, sha('now'));
    assert.equal(readFileSync(blob, 'utf8'), 'new');
    assert.equal((await cps.blobs.read(saved.hash)).toString(), 'now');
  } finally { await dirs.cleanup(); }
});

test('what is done once a day is done with snapshots off, when they fail, and once', async () => {
  const dirs = await makeDirs();
  const errors = [];
  const log = { info() {}, warn() {}, error: (...a) => errors.push(a.join(' ')) };
  try {
    let day = new Date(2026, 11, 26, 9);
    const done = [];
    const chores = [['坏的', async () => { throw new Error('x'); }], ['好的', async () => { done.push(day.getDate()); }]];
    const off = new Snapshots({ dataDir: dirs.dataDir, keepDays: 0, chores, log, now: () => day });
    await off.tick();
    await off.tick();
    assert.deepEqual([done, errors, existsSync(off.root)], [[26], ['坏的没有做成 x'], false]);
    day = new Date(2026, 11, 27, 9);
    await off.tick();
    assert.deepEqual(done, [26, 27]);
    mkdirSync(dirs.dataDir, { recursive: true });
    writeFileSync(`${dirs.dataDir}-snapshots`, 'a file where the folder should be');
    const failing = new Snapshots({ dataDir: dirs.dataDir, keepDays: 7, chores: [chores[1]], log, now: () => day });
    await failing.tick().catch(() => {});
    assert.deepEqual(done, [26, 27, 27]);
  } finally { await dirs.cleanup(); }
});

/* ---------- names ---------- */

test('git: a file with a Chinese name is shown, staged and compared under that name', async () => {
  const dirs = await makeDirs();
  try {
    const work = join(dirs.root, 'work');
    mkdirSync(work);
    const git = (...args) => execFileSync('git', ['-C', work, ...args], { stdio: 'pipe' });
    git('init', '-q');
    writeFileSync(join(work, '清单.md'), 'one\n');
    const cps = new CheckpointStore(dirs.dataDir);
    const taken = await cps.capture({ convId: 'c', msgId: 'm', cwd: work });
    writeFileSync(join(work, '清单.md'), 'two\n');
    assert.match((await cps.diff('c', taken.msgId)).diff, /^\+\+\+ b\/清单\.md$/m);
    assert.deepEqual((await gitStatus(work)).untracked, [{ path: '清单.md', status: '?' }]);
    assert.deepEqual((await gitStage(work, ['清单.md'])).staged, [{ path: '清单.md', status: 'A' }]);
  } finally { await dirs.cleanup(); }
});
