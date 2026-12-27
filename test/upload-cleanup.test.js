import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cleanedNote, withMarks } from '../src/cleaned-files.js';
import { conversationToolCall } from '../src/conversation-read.js';
import { client, makeDirs, readEvents, request, startApp, until } from './helpers.js';

// Uploads as the owner looks after them: what is still needed, what a clean-up takes, what messages
// say afterwards, and the way back. One app; every test begins without chats and files.

let dirs;
let ctx;
let c;
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY).toISOString();
// Seven snapshots are kept: today's is gone on the seventh day after, the sixth has it for sure.
const lastDay = () => { const d = new Date(); d.setDate(d.getDate() + 6); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-'); };
const open = async () => { ctx = await startApp(dirs, { snapshotDays: 7 }); c = await client(ctx, c?.cookie); };
before(async () => { dirs = await makeDirs(); await open(); });
after(async () => { await ctx.app.close(); await dirs.cleanup(); });
beforeEach(async () => {
  for (const { id } of ctx.app.store.list()) await c.api('DELETE', `/api/conversations/${id}`);
  ctx.app.uploads.items.clear();
  ctx.app.uploadCleanup.report = null;
  rmSync(ctx.app.uploads.root, { recursive: true, force: true });
  rmSync(`${dirs.dataDir}-snapshots`, { recursive: true, force: true });
});

const get = (path, body) => request(ctx.port, body ? 'POST' : 'GET', path, { cookie: c.cookie, ...(body ? { body } : {}) });
const store = (path = '') => `/api/storage/uploads${path}`;
/** A finished upload of the owner's, or a file the AI showed (`from`), some days old. */
async function file(name, { days = 100, text = `${name} content`, from = null } = {}) {
  const id = crypto.randomUUID();
  const path = join(ctx.app.uploads.root, id, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  const type = name.endsWith('.png') ? 'image/png' : 'text/plain';
  const item = { id, name, type, size: Buffer.byteLength(text), path, createdAt: daysAgo(days), ...(from ? { source: 'claude', ...(from === true ? {} : { from }) } : {}) };
  ctx.app.uploads.items.set(id, item);
  await ctx.app.uploads.persist();
  return item;
}
const view = (u) => ctx.app.uploads.publicView(u);
/** A chat of one question and one answer; what each carries is given. */
async function chat(title, { attached = [], reply = [], media = null, answer = '好了', more = {} } = {}) {
  const conv = await ctx.app.store.create({ provider: 'claude' });
  const [q, a] = [crypto.randomUUID(), crypto.randomUUID()];
  conv.messages.push(
    { id: q, parentId: null, role: 'user', status: 'done', createdAt: daysAgo(100), parts: [{ type: 'text', text: 'echo 看一下' }], attachments: attached.map(view) },
    { id: a, parentId: q, role: 'assistant', status: 'done', provider: 'claude', sessionId: 's1', createdAt: daysAgo(100), finishedAt: daysAgo(100), parts: [{ type: 'text', text: answer }, ...reply], ...(media ? { media } : {}) },
  );
  Object.assign(conv, { title, leafId: a, cwd: dirs.claudeCwd, ...more });
  await ctx.app.store.saveNow(conv);
  return { id: conv.id, q, a };
}
const cleanUp = async (what) => { const { token } = await c.api('POST', store('/preview'), what); return c.api('POST', store('/clean'), { token }); };
const messages = async (id) => (await c.conv(id)).messages;
/** The one promise that matters: whatever a kept chat names is there, or said to be gone. */
async function nothingBroken() {
  for (const { id } of ctx.app.store.list()) {
    for (const m of await messages(id)) {
      const files = [...(m.attachments || []), ...Object.values(m.media || {}), ...m.parts.flatMap((p) => [p.attachment, ...(p.attachments || [])])].filter(Boolean);
      for (const f of files) {
        const { status } = await get(`/api/uploads/${f.id}`);
        assert.equal(status, f.cleaned ? 410 : 200, `${f.name} in ${m.id}`);
      }
    }
  }
}

test('the page marks cleaned drafts too, but the AI only hears about delivered uploads', () => {
  const followup = (id) => ({ type: 'followup', attachments: [{ id, name: id + '.png' }] });
  const m = { id: 'a', role: 'assistant', parts: [followup('sent'), { ...followup('draft'), undelivered: true }],
    queued: [followup('queued')] };
  const cleaned = () => ({ cleaned: '2026-12-24', createdAt: '2026-12-23' });
  const note = cleanedNote({ messages: [m] }, { parentId: 'a' }, { cleaned });
  assert.match(note, /sent\.png（所有者上传/);
  assert.doesNotMatch(note, /draft|queued/);
  const marked = withMarks(m, cleaned);
  assert.ok([...marked.parts, ...marked.queued].every(p => p.attachments[0].cleaned));
});

test('the page knows how much there is, by month and by chat, and what nothing needs any more', async () => {
  const [plan, photo, chart] = [await file('plan.txt'), await file('photo.png', { days: 40, text: 'x'.repeat(500) }), await file('chart.png', { days: 2, text: 'y'.repeat(50) })];
  await file('orphan.txt', { days: 9, text: 'z'.repeat(70) });
  await file('draft.txt', { days: 1, text: 'being written' });
  const big = await chat('大的', { attached: [photo], reply: [{ type: 'file', id: 'f1', attachment: view(plan) }] });
  const small = await chat('小的', { media: { '/tmp/chart.png': view(chart) }, more: { archived: true } });
  const o = await c.api('GET', store());
  assert.deepEqual([o.files, o.looking, o.days, o.until, o.unread], [5, false, 7, lastDay(), 0]);
  assert.equal(o.bytes, 500 + 50 + 70 + 13 + plan.size);
  assert.equal(o.months.reduce((n, m) => n + m.files, 0), 5);
  assert.ok(o.months.every((m, i) => !i || m.month < o.months[i - 1].month), 'the latest month first');
  assert.deepEqual(o.unused, { files: 1, bytes: 70 });
  assert.deepEqual([o.waiting.files, o.waiting.days], [1, 7], 'a file somebody may still be writing about is not called unused');
  assert.deepEqual(o.chats.map(({ id, title, files, bytes, archived }) => [id, title, files, bytes, archived]), [
    [big.id, '大的', 2, 500 + plan.size, false], [small.id, '小的', 1, 50, true],
  ]);
});

test('an id anywhere in what is kept counts as needed: branches, tasks, memory, handoff documents, shared links', async () => {
  const files = [];
  for (const name of ['branch.txt', 'todo.txt', 'memory.txt', 'handoff.txt', 'shared.txt', 'nobody.txt']) files.push(await file(name));
  const [branch, todo, memory, handoff, shared, nobody] = files;
  const { id, q } = await chat('有分支', { reply: [{ type: 'file', id: 'f', attachment: view(shared) }] });
  const conv = ctx.app.store.get(id);
  conv.messages.push({ id: crypto.randomUUID(), parentId: q, role: 'assistant', status: 'done', createdAt: daysAgo(99), parts: [{ type: 'tool', id: 't', name: 'Read', state: 'done', detail: `uploads/${branch.id}/branch.txt` }] });
  await c.api('POST', `/api/conversations/${id}/share`, {});
  // Gone from the chat, still in the link that was shared.
  conv.messages[1].parts = [{ type: 'text', text: '改过了' }];
  await ctx.app.store.saveNow(conv);
  await c.api('POST', '/api/todos', { text: `整理 ${todo.id}` });
  mkdirSync(join(dirs.dataDir, 'memory'), { recursive: true });
  writeFileSync(join(dirs.dataDir, 'memory', 'note.md'), `见 /srv/uploads/${memory.id}/memory.txt`);
  mkdirSync(join(dirs.claudeCwd, 'docs/handoffs'), { recursive: true });
  writeFileSync(join(dirs.claudeCwd, 'docs/handoffs/交接.md'), `![](../../uploads/${handoff.id}/handoff.txt)`);
  // What a write of the index has beside it for a moment names every file, and proves nothing.
  writeFileSync(join(dirs.dataDir, 'uploads.json.0a1b2c3d.tmp'), JSON.stringify(files));
  const p = await c.api('POST', store('/preview'), { kind: 'unused' });
  assert.deepEqual(p.list.map((f) => f.name), ['nobody.txt']);
  await c.api('POST', store('/clean'), { token: p.token });
  for (const f of files) assert.equal(existsSync(f.path), f !== nobody, f.name);
  rmSync(join(dirs.dataDir, 'uploads.json.0a1b2c3d.tmp'));
});

test('files nothing refers to go only after a look and a click, and can be brought back', async () => {
  const [a, b] = [await file('a.txt', { text: 'aaaa' }), await file('b.txt', { text: 'bb' })];
  const stray = join(ctx.app.uploads.root, crypto.randomUUID());
  mkdirSync(stray, { recursive: true });
  writeFileSync(join(stray, 'half.bin'), 'half');
  utimesSync(join(stray, 'half.bin'), new Date(daysAgo(30)), new Date(daysAgo(30)));
  const p = await c.api('POST', store('/preview'), { kind: 'unused' });
  assert.deepEqual([p.files, p.bytes, p.days, p.until, p.kept, p.chats], [3, 10, 7, lastDay(), [], []]);
  assert.ok(p.frees === null || p.frees <= p.bytes);
  assert.ok(existsSync(a.path) && existsSync(b.path), 'looking changes nothing');
  assert.equal((await get(store('/clean'), { token: 'made-up' })).status, 409);

  const done = await c.api('POST', store('/clean'), { token: p.token });
  assert.deepEqual([done.files, done.bytes, done.failed, done.until], [3, 10, 0, lastDay()]);
  assert.ok(!existsSync(dirname(a.path)) && !existsSync(dirname(b.path)) && !existsSync(stray));
  assert.equal((await get(store('/clean'), { token: p.token })).status, 409, 'once');
  const o = await c.api('GET', store());
  assert.deepEqual([o.files, o.unused.files, o.cleaned], [0, 0, [{ at: done.at, files: 3, bytes: 10, until: lastDay() }]]);

  const back = await c.api('POST', store('/restore'), { at: done.at });
  assert.deepEqual([back.files, back.missing], [3, 0]);
  assert.equal(readFileSync(a.path, 'utf8'), 'aaaa');
  assert.equal((await get(`/api/uploads/${a.id}`)).text, 'aaaa');
  assert.deepEqual((await c.api('GET', store())).cleaned, []);
});

test('old files go by chat: one that another chat, a task or a running reply needs stays', async () => {
  const [own, both, task, young] = [await file('own.txt'), await file('both.txt'), await file('task.txt'), await file('young.txt', { days: 10 })];
  const one = await chat('甲', { attached: [own, both, task, young] });
  const two = await chat('乙', { attached: [both] });
  await c.api('POST', '/api/todos', { text: `看 ${task.id}` });
  assert.deepEqual((await c.api('GET', store('/chats?days=90'))).chats.map((x) => [x.title, x.files]), [['甲', 3], ['乙', 1]]);
  assert.equal((await get(store('/preview'), { kind: 'old', days: 90, chats: [] })).status, 400);
  const ask = (chats) => c.api('POST', store('/preview'), { kind: 'old', days: 90, chats });
  const first = await ask([one.id]);
  assert.deepEqual([first.list.map((f) => f.name), first.kept.map((k) => [k.why, k.files])], [['own.txt'], [['other', 1], ['elsewhere', 1]]]);
  const all = await ask([one.id, two.id]);
  assert.deepEqual(all.list.map((f) => f.name).sort(), ['both.txt', 'own.txt']);
  assert.deepEqual(all.chats.map((x) => [x.title, x.files]), [['甲', 2], ['乙', 1]]);

  const { runs } = ctx.app;
  runs.isRunning = (id) => id === two.id;
  try { assert.deepEqual((await ask([one.id, two.id])).kept.map((k) => [k.why, k.files]), [['elsewhere', 1], ['running', 1]]); } finally { delete runs.isRunning; }

  // Between the look and the click `own.txt` came into use in another chat.
  await chat('丙', { attached: [own] });
  const done = await c.api('POST', store('/clean'), { token: all.token });
  assert.equal(done.files, 1);
  assert.deepEqual([own, both, task, young].map((f) => existsSync(f.path)), [true, false, true, true]);
  await nothingBroken();
});

test('a file that comes into use while the clean-up is at work stays', async () => {
  const [a, b] = [await file('a.txt'), await file('b.txt')];
  const { snapshots } = ctx.app;
  const hold = snapshots.hold.bind(snapshots);
  snapshots.hold = async (...what) => { const day = await hold(...what); await chat('刚发的', { attached: [a] }); return day; };
  try { assert.equal((await cleanUp({ kind: 'unused' })).files, 1); } finally { delete snapshots.hold; }
  assert.deepEqual([existsSync(a.path), existsSync(b.path)], [true, false]);
  await nothingBroken();
});

test('a kept chat says which of its files are gone, everywhere they were shown', async () => {
  const [sent, shown, pic, added] = [await file('报告.txt'), await file('成品.txt', { from: true }), await file('图.png', { from: true }), await file('追加.txt')];
  const { id } = await chat('留着的', {
    attached: [sent], media: { 'out/图.png': view(pic) }, answer: '看图：![](out/图.png)',
    reply: [
      { type: 'tool', id: 't1', name: 'mcp__assistant-media__show_file', state: 'done', summary: '', detail: JSON.stringify({ path: '/home/me/work/成品.txt', caption: '好了' }, null, 2) },
      { type: 'file', id: 'f1', attachment: view(shown), caption: '好了' }, { type: 'followup', id: 'u1', text: '还有这个', attachments: [view(added)], attachmentIds: [added.id] },
    ],
  });
  const { share } = await c.api('POST', `/api/conversations/${id}/share`, {});
  let listening;
  const open = new Promise((r) => { listening = r; });
  const heard = readEvents(ctx.port, '/api/events', c.cookie, (ev) => { listening(); return ev.ids ? 'close' : null; });
  await open;
  const done = await cleanUp({ kind: 'old', days: 90, chats: [id] });
  assert.equal(done.files, 4);
  const { ids, at } = (await heard).events.at(-1);
  assert.deepEqual([ids.length, at], [4, done.at], 'open pages hear of it');

  for (const [q, a] of [await messages(id), (await c.api('GET', `/api/conversations/${id}?view=window`)).conversation.messages]) {
    assert.deepEqual(q.attachments[0].cleaned, { at: done.at, addedAt: sent.createdAt });
    assert.deepEqual(a.media['out/图.png'].cleaned.from, { path: join(dirs.claudeCwd, 'out/图.png') }, 'where the picture lay, in full');
    assert.deepEqual(a.parts.find((p) => p.type === 'file').attachment.cleaned.from, { path: '/home/me/work/成品.txt' }, 'as its own tool call said');
    assert.ok(a.parts.find((p) => p.type === 'followup').attachments[0].cleaned);
  }
  await nothingBroken();
  const gone = await get(`/api/uploads/${sent.id}`);
  assert.deepEqual([gone.status, gone.json.error], [410, '文件已清理']);

  const page = await request(ctx.port, 'GET', `/api/share/${share.token}`);
  const [said] = page.json.messages.filter((m) => m.role === 'assistant');
  assert.equal(said.files[0].cleaned.at, done.at);
  assert.equal(said.mediaCleaned['out/图.png'].at, done.at);
  assert.ok(!page.text.includes('/home/me'), 'a shared link never tells where a file lay');
  assert.equal((await request(ctx.port, 'GET', `/api/share/${share.token}/media/${shown.id}`)).status, 410);

  await c.api('POST', store('/restore'), { at: done.at });
  assert.ok((await messages(id)).every((m) => !JSON.stringify(m).includes('cleaned')), 'and nothing of it once they are back');
  await nothingBroken();
});

test('an AI is told which files are gone: when it answers again, once in the next message, and when it reads the chat', async () => {
  const [sent, shown] = [await file('旧报告.txt'), await file('成品.txt', { from: { path: '/home/me/成品.txt' } })];
  const answer = async (prev = null) => until(async () => { const m = await c.reply(id); return m && m.id !== prev && m.status === 'done' && m; }, 'the answer');
  const { conversation: { id } } = await c.api('POST', '/api/conversations', {});
  await c.api('POST', `/api/conversations/${id}/messages`, { text: 'echo 看一下', attachments: [sent.id] });
  const { id: a, parentId: q } = await answer();
  ctx.app.store.get(id).messages.find((m) => m.id === a).parts.push({ type: 'file', id: 'f1', attachment: view(shown) });
  await ctx.app.store.saveNow(ctx.app.store.get(id));
  assert.equal((await cleanUp({ kind: 'old', days: 90, chats: [id] })).files, 2);
  const textOf = (m) => m.parts.filter((p) => p.type === 'text').map((p) => p.text).join('');
  const send = (text) => c.api('POST', `/api/conversations/${id}/messages`, { text, parentId: ctx.app.store.get(id).leafId });

  await send('echo 继续');
  const first = await answer(a);
  assert.match(textOf(first), /所有者清理了这个对话里的下列文件/);
  assert.match(textOf(first), /旧报告\.txt（所有者上传于 \d{4}-\d\d-\d\d）/);
  assert.match(textOf(first), /成品\.txt（回复中展示于 .*原文件在 \/home\/me\/成品\.txt）/);
  await send('echo 再继续');
  assert.ok(!textOf(await answer(first.id)).includes('清理了'), 'said once');

  await c.api('POST', `/api/conversations/${id}/regenerate`, { userMessageId: q });
  const again = await until(async () => { const m = ctx.app.store.get(id).messages.filter((x) => x.parentId === q).at(-1); return m.id !== a && m.status === 'done' && m; }, 'the other answer');
  assert.match(textOf(again), /旧报告\.txt/, 'the question it answers again had this file');

  const read = ctx.app.taskMcp.conversations;
  assert.match(JSON.stringify(conversationToolCall(read, { id })), /旧报告\.txt（文件已清理）/);
  const resend = await get(`/api/conversations/${id}/messages`, { text: '再看', attachments: [sent.id] });
  assert.deepEqual([resend.status, resend.json.error], [400, '附件 旧报告.txt 已经清理，请重新上传']);
});

test('a server that ends in the middle: the index and the files agree at the next start', async () => {
  const all = [await file('gone.txt'), await file('not yet.txt'), await file('half back.txt'), await file('other.txt')];
  const [gone, notYet, halfBack, other] = all;
  const { id } = await chat('留着的', { attached: all });
  const index = join(dirs.dataDir, 'uploads.json');
  await ctx.app.close();
  // The index said that three go. One went, one did not get its turn; one was being copied back.
  writeFileSync(index, JSON.stringify(JSON.parse(readFileSync(index, 'utf8')).map((u) => (u.id === other.id ? u : { ...u, cleaned: daysAgo(1) }))));
  rmSync(dirname(gone.path), { recursive: true });
  writeFileSync(halfBack.path, 'half');
  await open();
  assert.deepEqual(all.map((f) => existsSync(f.path)), [false, true, false, true], 'a whole file is kept, a piece of one is not');
  assert.deepEqual((await messages(id))[0].attachments.map((f) => Boolean(f.cleaned)), [true, false, true, false]);
  assert.deepEqual(JSON.parse(readFileSync(index, 'utf8')).filter((u) => u.cleaned).map((u) => u.id).sort(), [gone.id, halfBack.id].sort());
  assert.equal(readFileSync(notYet.path, 'utf8'), 'not yet.txt content');
  await nothingBroken();
});

test('with much to go through the page has the total at once, and hears when the rest is known', async () => {
  await file('nobody.txt');
  const { uploadCleanup } = ctx.app;
  const real = uploadCleanup.look.bind(uploadCleanup);
  let looks = 0;
  uploadCleanup.look = async () => { looks += 1; await new Promise((r) => { setTimeout(r, 1600); }); return real(); };
  try {
    const heard = readEvents(ctx.port, '/api/events', c.cookie, (_ev, all) => (looks && uploadCleanup.report && all.length ? 'close' : null));
    const first = await c.api('GET', store());
    assert.deepEqual([first.files, first.looking, first.unused], [1, true, undefined]);
    await heard;
    const then = await c.api('GET', store('?known=1'));
    assert.deepEqual([then.looking, then.unused.files, looks], [false, 1, 1], 'and asking for it starts no other look');
  } finally { delete uploadCleanup.look; }
});

test('a failed first snapshot leaves the files available and a new preview can retry', async () => {
  const a = await file('report.txt');
  const { snapshots } = ctx.app;
  const { token, until } = await c.api('POST', store('/preview'), { kind: 'unused' });
  assert.ok(until);
  snapshots.tick = async () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); };
  try {
    assert.equal((await get(store('/clean'), { token })).status, 507);
  } finally { delete snapshots.tick; }
  assert.equal(readFileSync(a.path, 'utf8'), 'report.txt content');
  assert.ok(ctx.app.uploads.get(a.id));
  const done = await cleanUp({ kind: 'unused' });
  assert.equal(done.files, 1);
  assert.equal((await c.api('POST', store('/restore'), { at: done.at })).files, 1);
  assert.equal(readFileSync(a.path, 'utf8'), 'report.txt content');
});

test('a truncated upload is kept even when its snapshot matches it', async () => {
  const a = await file('report.txt');
  writeFileSync(a.path, 'short');
  const { token } = await c.api('POST', store('/preview'), { kind: 'unused' });
  assert.equal((await get(store('/clean'), { token })).status, 409);
  assert.equal(readFileSync(a.path, 'utf8'), 'short');
  assert.ok(ctx.app.uploads.get(a.id));
});

test('a partial snapshot never replaces a whole attachment or counts as a successful restore', async () => {
  const a = await file('report.txt');
  const { snapshots, uploads } = ctx.app;
  const day = await snapshots.tick();
  const retained = join(snapshots.root, day, 'uploads', a.id, a.name);
  // Simulate an interrupted copy from a disk without hard links.
  rmSync(retained);
  for (const replacement of ['short', 'REPORT.TXT CONTENT']) {
    writeFileSync(retained, replacement);
    const { token } = await c.api('POST', store('/preview'), { kind: 'unused' });
    assert.equal((await get(store('/clean'), { token })).status, 409);
  }
  assert.equal(readFileSync(a.path, 'utf8'), 'report.txt content');
  assert.ok(uploads.get(a.id));

  writeFileSync(retained, 'report.txt content');
  const done = await cleanUp({ kind: 'unused' });
  assert.equal(done.files, 1);
  writeFileSync(retained, 'short');
  assert.equal((await get(store('/restore'), { at: done.at })).status, 409);
  assert.equal(uploads.cleaned(a.id).cleaned, done.at);
  assert.ok(!existsSync(a.path));
  writeFileSync(retained, 'report.txt content');
  assert.equal((await c.api('POST', store('/restore'), { at: done.at })).files, 1);
  assert.equal(readFileSync(a.path, 'utf8'), 'report.txt content');
});

test('a full disk: nothing goes when the clean-up cannot be written down', async () => {
  const a = await file('a.txt');
  const { uploads } = ctx.app;
  const { token } = await c.api('POST', store('/preview'), { kind: 'unused' });
  uploads.persist = async () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); };
  try {
    const res = await get(store('/clean'), { token });
    assert.equal(res.status, 507);
    assert.match(res.json.error, /磁盘已经写满/);
  } finally { delete uploads.persist; }
  assert.ok(existsSync(a.path) && uploads.get(a.id));
});

test('a text that cannot be read may name anything: nothing is called unused then', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  await file('a.txt');
  const secret = join(dirs.dataDir, 'unreadable.json');
  writeFileSync(secret, '{}', { mode: 0o000 });
  try {
    const o = await c.api('GET', store());
    assert.deepEqual([o.unread, o.unused.files, o.waiting.files], [1, 0, 1]);
  } finally { rmSync(secret, { force: true }); }
});

test('showing an old snapshot again protects it from both age filters and stale previews', async () => {
  const { snapshotReplyImages } = await import('../src/media.js');
  const source = join(dirs.claudeCwd, 'old.png');
  writeFileSync(source, 'one');
  const item = await file('old.png', { from: { path: source }, text: 'one' });
  const { id } = await chat('repeat', { media: { 'old.png': view(item) } });
  const preview = days => c.api('POST', store('/preview'), { kind: 'old', days, chats: [id] });
  const all = await preview(0);
  assert.equal(all.files, 1);
  const conv = ctx.app.store.get(id);
  const msg = { id: crypto.randomUUID(), role: 'assistant', parentId: conv.leafId, status: 'done',
    createdAt: new Date().toISOString(), parts: [{ type: 'text', text: '![again](old.png)' }] };
  conv.messages.push(msg);
  conv.leafId = msg.id;
  await snapshotReplyImages({ conv, msg, cwd: dirs.claudeCwd }, {
    hostFiles: { file: async () => ({ real: source, size: 3 }) }, uploads: ctx.app.uploads, runs: { emit() {} },
  });
  await ctx.app.store.saveNow(conv);
  assert.equal(msg.media['old.png'].id, item.id);
  assert.equal((await preview(30)).files, 0);
  assert.equal((await c.api('POST', store('/clean'), { token: all.token })).files, 0);
  assert.ok(existsSync(item.path));
  await ctx.app.close();
  await open();
  assert.equal((await preview(30)).files, 0, 'the protection survives a restart');
  assert.equal((await preview(0)).files, 1, 'a fresh explicit preview still sees the file');
});
