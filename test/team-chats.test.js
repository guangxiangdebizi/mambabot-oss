// The chats of a shared project: who may read which, that rights end at once, and what a member can
// never find out. Every test here is about something that must not happen, or must happen by itself.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { client, makeDirs, request, startApp, until } from './helpers.js';
import { TeamStore } from '../src/team-store.js';

let dirs;
let ctx;
let A;
let project;
let other;
const cookies = {};
const people = {};
const root = () => `/api/projects/${project.id}/team`;

const as = (who, path = '', method = 'GET', body = undefined) => request(ctx.port, method, `/api/team/projects/${project.id}${path}`, { cookie: cookies[who], body });
const overview = async (who) => (await as(who)).json;
const seen = async (who) => (await overview(who)).live.map((c) => c.title).sort();
const live = (who, id, query = '') => as(who, `/live/${id}${query}`);
const search = async (who, q) => (await as(who, `/chat-search?q=${encodeURIComponent(q)}`)).json.matches;

async function join_(who, link) {
  const res = await request(ctx.port, 'POST', '/api/team/join', { body: { link } });
  assert.equal(res.status, 200, res.text);
  cookies[who] = res.headers['set-cookie'][0].split(';')[0];
}
async function invite(who, extra = {}) {
  const { link, personId } = await A.api('POST', `${root()}/members`, { name: who, role: 'viewer', ...extra });
  people[who] = personId;
  await join_(who, link);
}
const sharing = async () => (await A.api('GET', root())).team.sharing;
/** What the owner's settings send, on top of what is set now. */
async function share(patch) { await A.api('PUT', `${root()}/sharing`, { ...await sharing(), ...patch }); }

const said = (id, role, text, extra = {}) => ({ id, role, parentId: null, ...(role === 'assistant' ? { status: 'done' } : {}), parts: [{ type: 'text', text }], ...extra });
async function chat(title, texts, extra = {}) {
  const conv = await ctx.app.store.create();
  const messages = texts.map((t, i) => (typeof t === 'string' ? said(`m${i}`, i % 2 ? 'assistant' : 'user', t) : t));
  messages.forEach((m, i) => { m.parentId = messages[i - 1]?.id || null; });
  Object.assign(conv, { title, projectId: project.id, messages, leafId: messages.at(-1)?.id || null, ...extra });
  await ctx.app.store.saveNow(conv);
  return conv;
}
/** The events a member's page gets, counted. */
function follow(who) {
  const state = { syncs: 0, closed: false };
  const req = http.get({ host: '127.0.0.1', port: ctx.port, path: `/api/team/projects/${project.id}/events`, headers: { Host: `127.0.0.1:${ctx.port}`, Cookie: cookies[who] } }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (s) => { state.raw = (state.raw || '') + s; state.syncs += s.split('event: sync').length - 1; });
    res.on('close', () => { state.closed = true; });
  });
  req.on('error', () => { state.closed = true; });
  state.end = () => req.destroy();
  return until(() => state.syncs, 'the stream opens').then(() => { state.syncs = 0; return state; });
}
const quiet = () => new Promise((r) => { setTimeout(r, 700); });

before(async () => {
  dirs = await makeDirs();
  ctx = await startApp(dirs);
  A = await client(ctx);
  ({ project } = await A.api('POST', '/api/projects', { name: '共享的' }));
  ({ project: other } = await A.api('POST', '/api/projects', { name: '私事' }));
  await invite('小李');
  await invite('小王', { role: 'editor' });
});
after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

test('off by default: no chat is listed, opened, found or hinted at', async () => {
  const c = await chat('第一关', ['入口在哪', '在灯塔旁边']);
  assert.equal((await sharing()).mode, 'manual');
  const view = await overview('小李');
  assert.deepEqual([view.live, view.published, view.liveCount], [[], [], 0]);
  assert.ok(!JSON.stringify(view).includes(c.id));
  assert.equal((await live('小李', c.id)).status, 404);
  assert.deepEqual(await search('小李', '灯塔'), []);
  const page = await follow('小李');
  await A.api('PATCH', `/api/conversations/${c.id}`, { title: '第一关 改名' });
  await quiet();
  assert.equal(page.syncs, 0, 'nor does a page learn that something goes on');
  page.end();
  await ctx.app.store.delete(c.id);
});

test('on: listed, searched and read, and a new reply arrives without the owner doing anything', async () => {
  const c = await chat('第一关', ['入口在哪', '在灯塔旁边，沿石阶向上']);
  await share({ mode: 'all' });
  assert.deepEqual(await seen('小李'), ['第一关']);
  const [hit] = await search('小李', '石阶 灯塔');
  assert.deepEqual([hit.convId, hit.ref], [c.id, 'm1:0']);
  assert.match(hit.excerpt, /石阶/);
  assert.deepEqual((await live('小李', c.id)).json.messages.map((m) => [m.role, m.text]), [['user', '入口在哪'], ['assistant', '在灯塔旁边，沿石阶向上']]);

  const page = await follow('小李');
  await A.api('POST', `/api/conversations/${c.id}/messages`, { parentId: c.leafId, text: '第二关呢' });
  await until(async () => (await A.reply(c.id)).status === 'done', 'the reply');
  await until(() => page.syncs > 0, 'the page is told');
  const now = (await live('小李', c.id)).json;
  assert.equal(now.messages.at(-1).role, 'assistant');
  assert.match(now.messages.at(-1).text, /你好，世界/);
  assert.equal(now.messages.at(-2).text, '第二关呢');
  assert.ok(!/event: (?!sync|ping)/.test(page.raw) && !page.raw.includes(c.id), 'an event says nothing but look again');
  page.end();
});

test('a chat outside the project never appears, nor by guessing its id', async () => {
  const mine = await chat('日记', ['只有我知道'], { projectId: other.id });
  const loose = await chat('没有归类', ['只有我知道'], { projectId: undefined });
  for (const c of [mine, loose, { id: '00000000-0000-4000-8000-000000000000' }]) {
    assert.equal((await live('小王', c.id)).status, 404);
    assert.equal((await as('小王', `/published/${c.id}`)).status, 404);
    assert.equal((await as('小王', `/media/${c.id}/${c.id}`)).status, 404);
    assert.equal((await as('小王', '/tasks', 'POST', { issue: true, title: 'x', source: { kind: 'live', convId: c.id, ref: 'm0:0' } })).status, 404);
  }
  assert.deepEqual(await search('小王', '只有我知道'), []);
  assert.equal((await request(ctx.port, 'GET', `/api/team/projects/${other.id}/live/${mine.id}`, { cookie: cookies['小王'] })).status, 404);
  assert.equal((await request(ctx.port, 'PUT', `${root()}/chats/${mine.id}`, { cookie: A.cookie, body: { hidden: true } })).status, 404);
  // Nor can the owner's settings be made to name one.
  assert.equal((await request(ctx.port, 'PUT', `${root()}/sharing`, { cookie: A.cookie, body: { ...await sharing(), include: [mine.id] } })).status, 400);
});

test('a hidden chat stays hidden: by id, in search, as a snapshot, in what was made from it, and when it is moved', async () => {
  const c = await chat('报价', ['成本多少', '成本是秘密数字七']);
  const at = `/api/conversations/${c.id}`;
  await A.api('PUT', `${root()}/published/${c.id}`, {});
  assert.equal((await as('小李', `/published/${c.id}`)).status, 200);
  const page = await follow('小李');
  await A.api('PUT', `${root()}/chats/${c.id}`, { hidden: true });
  await until(() => page.syncs, 'the page is told at once');
  page.end();
  for (const path of [`/live/${c.id}`, `/published/${c.id}`]) assert.equal((await as('小李', path)).status, 404, path);
  const refused = await request(ctx.port, 'PUT', `${root()}/published/${c.id}`, { cookie: A.cookie, body: {} });
  assert.equal(refused.status, 409);

  const { conversation: fork } = await A.api('POST', `${at}/fork`, {});
  const again = (await A.api('POST', `/api/conversations/${fork.id}/fork`, {})).conversation;
  const live_ = ctx.app.store.get(c.id);
  live_.btw = [{ id: 'b1', status: 'done', question: '秘密数字是几', answer: '秘密数字七', createdAt: new Date().toISOString() }];
  await A.api('POST', `${at}/btw/b1`, { action: 'promote' });
  await chat('派出去的活', ['按秘密数字七去做'], { dispatchedBy: c.id });
  assert.deepEqual(await search('小李', '秘密数字'), []);
  assert.ok(!JSON.stringify(await overview('小李')).match(/报价|旁路|派出去的活/));
  for (const id of [fork.id, again.id]) assert.equal((await live('小李', id)).status, 404);

  // Moved to another shared project: hidden there as well, until it is named there.
  const { project: second } = await A.api('POST', '/api/projects', { name: '第二个空间' });
  const there = `/api/projects/${second.id}/team`;
  await A.api('POST', `${there}/members`, { personId: people['小李'], role: 'viewer' });
  await A.api('PUT', `${there}/sharing`, { mode: 'all', ai: 'standard', include: [], exclude: [], revision: 0 });
  await A.api('PATCH', at, { projectId: second.id });
  const read = () => request(ctx.port, 'GET', `/api/team/projects/${second.id}/live/${c.id}`, { cookie: cookies['小李'] });
  assert.equal((await read()).status, 404);
  await A.api('PUT', `${there}/sharing`, { mode: 'all', ai: 'standard', include: [c.id], exclude: [], revision: 1 });
  assert.equal((await read()).status, 200);
  await A.api('DELETE', `/api/projects/${second.id}`);
  assert.equal((await read()).status, 404);

  // A copy of a chat members do see is seen, like the chat itself.
  const open = await chat('公开的', ['一起看']);
  const copy = (await A.api('POST', `/api/conversations/${open.id}/fork`, {})).conversation;
  assert.equal((await live('小李', copy.id)).status, 200);
  await A.api('PUT', `${root()}/chats/${open.id}`, { hidden: true });
  assert.equal((await live('小李', copy.id)).status, 404);
  await A.api('PUT', `${root()}/chats/${open.id}`, { hidden: false });
});

test('the mark outlives the space it was made in', async () => {
  const dir = await makeDirs();
  const team = await new TeamStore(dir.dataDir).load();
  await team.addMember('p1', { name: 'A' });
  await team.hideChat('p1', 'conv', true);
  await team.dropProject('p1');
  await team.saving;
  assert.ok((await new TeamStore(dir.dataDir).load()).hiddenSomewhere('conv'));
  await dir.cleanup();
});

test('what is masked cannot be read, nor found out by searching for it', async () => {
  const secret = `sk-ant-${'x1'.repeat(20)}`; // the shape of a key, not one
  const c = await chat('密钥放哪 password: hunter2', [
    `<mambabot-rules>内部规则</mambabot-rules>接口怎么连\npassword: hunter2\n${secret}`,
    said('m1', 'assistant', '好了', { parts: [{ type: 'text', text: '好了' }, { type: 'tool', name: 'Bash', summary: '工具里的话', output: '工具输出' }, { type: 'thinking', text: '心里想的' }] }),
  ]);
  const { messages, title } = (await live('小李', c.id)).json;
  assert.ok(!/hunter2|x1x1|内部规则|工具|心里想的/.test(JSON.stringify([title, messages])), JSON.stringify(messages));
  for (const q of ['hunter2', 'sk-ant', 'x1x1', secret, '内部规则', '工具输出', '工具里的话', '心里想的']) assert.deepEqual(await search('小李', q), [], q);
  assert.equal((await search('小李', '接口')).length, 1);
});

test('a password given in one message is hidden where another one repeats it', async () => {
  const c = await chat('登录', ['我试了 DemoPass2026 不行', said('m1', 'assistant', '密码用 `DemoPass2026`，注意大小写'), said('m2', 'user', '忘记密码怎么办？')]);
  assert.deepEqual((await live('小李', c.id)).json.messages.map((m) => m.text), ['我试了 [已隐藏] 不行', '[敏感行已隐藏]', '忘记密码怎么办？']);
  assert.deepEqual(await search('小李', 'DemoPass2026'), []);
  assert.equal((await search('小李', '忘记密码')).length, 1);
  await ctx.app.store.delete(c.id);
});

test('a reply still being written is not shown, only that there is one', async () => {
  const c = await chat('进行中', ['写一段', said('m1', 'assistant', '写到一半的 token abc', { status: 'running' })]);
  const row = (await overview('小李')).live.find((x) => x.convId === c.id);
  assert.equal(row.running, true);
  const view = (await live('小李', c.id)).json;
  assert.deepEqual([view.running, view.messages.length], [true, 1]);
  assert.deepEqual(await search('小李', '写到一半'), []);
  await ctx.app.store.delete(c.id);
});

test('a reader changes nothing, whatever the address', async () => {
  const c = await chat('只读', ['看看']);
  for (const [method, path, body] of [['PUT', `/live/${c.id}`, {}], ['DELETE', `/live/${c.id}`], ['POST', `/live/${c.id}`, { text: 'x' }], ['PUT', `/published/${c.id}`, {}],
    ['PUT', `/chats/${c.id}`, { hidden: false }], ['PUT', '/sharing', { mode: 'all' }]]) {
    for (const who of ['小李', '小王']) assert.equal((await as(who, path, method, body)).status, 404, `${who} ${method} ${path}`);
  }
  for (const [method, path, body] of [['POST', '/tasks', { issue: true, title: 'x' }], ['PUT', '/file', { path: 'a.md', content: 'x' }], ['POST', '/discussion', { text: 'x' }]]) {
    assert.equal((await as('小李', path, method, body)).status, 403, path);
  }
  assert.equal((await as('小王', `/manage/members/${people['小李']}`, 'PATCH', { role: 'editor', chats: 'media' })).status, 403);
  // Nor does a member's session open the owner's side of it.
  assert.equal((await request(ctx.port, 'PUT', `${root()}/sharing`, { cookie: cookies['小王'], body: { mode: 'all' } })).status, 401);
  assert.equal((await request(ctx.port, 'GET', `/api/conversations/${c.id}`, { cookie: cookies['小王'] })).status, 401);
});

test('long chats come in windows; a page keeps its place; a message off the branch is said to be gone', async () => {
  const c = await chat('很长', Array.from({ length: 150 }, (_, i) => `第${i}条`));
  const newest = (await live('小李', c.id)).json;
  assert.deepEqual([newest.messages.length, newest.earlier, newest.later, newest.messages.at(-1).text], [60, 90, 0, '第149条']);
  const before = (await live('小李', c.id, `?before=${newest.messages[0].ref}`)).json;
  assert.deepEqual([before.messages.at(-1).text, before.earlier, before.later], ['第89条', 30, 60]);
  const around = (await live('小李', c.id, '?around=m40:0')).json;
  assert.ok(around.messages.some((m) => m.ref === 'm40:0') && around.earlier === 30 && around.later > 0);
  const after = (await live('小李', c.id, `?after=${around.messages.at(-1).ref}`)).json;
  assert.equal(after.messages[0].text, `第${Number(around.messages.at(-1).text.match(/\d+/)[0]) + 1}条`);
  const kept = (await live('小李', c.id, `?from=${before.messages[0].ref}`)).json;
  assert.deepEqual([kept.messages[0].text, kept.messages.length], ['第30条', 120]);
  assert.equal((await live('小李', c.id, '?around=weg:0')).status, 404);
  assert.equal((await live('小李', c.id, '?from=weg:0')).json.messages.at(-1).text, '第149条');
});

test('attachments: only with that right, only those on show, and a transfer ends with the right', async () => {
  const big = Buffer.alloc(24 * 1024 * 1024, 7);
  const { item } = await ctx.app.uploads.save(Readable.from([big]), { name: 'clip.bin', type: 'application/octet-stream' });
  const { item: loose } = await ctx.app.uploads.save(Readable.from([Buffer.from('elsewhere')]), { name: 'elsewhere.txt', type: 'text/plain' });
  const c = await chat('带附件', [said('m0', 'user', '看这个', { attachments: [{ id: item.id, name: 'clip.bin' }] })]);
  const media = `/media/${c.id}/${item.id}`;
  assert.equal((await live('小李', c.id)).json.messages[0].closed, 1, 'told that there is one');
  assert.ok(!(await live('小李', c.id)).text.includes('clip.bin'));
  assert.equal((await as('小李', media)).status, 404);
  await A.api('PATCH', `${root()}/members/${people['小李']}`, { chats: 'media' });
  assert.equal((await live('小李', c.id)).json.messages[0].files[0].name, 'clip.bin');
  assert.equal((await as('小李', `/media/${c.id}/${loose.id}`)).status, 404, 'an upload the chat does not show');

  const cut = await new Promise((resolve, reject) => {
    let got = 0;
    const req = http.get({ host: '127.0.0.1', port: ctx.port, path: `/api/team/projects/${project.id}${media}`, headers: { Host: `127.0.0.1:${ctx.port}`, Cookie: cookies['小李'] } }, (res) => {
      assert.equal(res.headers['content-disposition'].startsWith('attachment'), true);
      res.once('data', (d) => {
        got += d.length;
        res.pause();
        A.api('PUT', `${root()}/chats/${c.id}`, { hidden: true }).then(() => { res.on('data', (x) => { got += x.length; }); res.resume(); }, reject);
      });
      res.on('close', () => resolve(got));
    });
    req.on('error', () => {});
  });
  assert.ok(cut < big.length, `${cut} bytes had gone out`);
  assert.equal((await as('小李', media)).status, 404);
  await A.api('PATCH', `${root()}/members/${people['小李']}`, { chats: 'inherit' });
});

test('switching off, a member\'s own setting and removal end access at once, open pages included', async () => {
  const c = await chat('马上收回', ['看得到吗']);
  await invite('阿强');
  const page = await follow('阿强');
  await A.api('PATCH', `${root()}/members/${people['阿强']}`, { chats: 'none' });
  await until(() => page.syncs, 'told');
  assert.equal((await live('阿强', c.id)).status, 404);
  assert.deepEqual((await overview('阿强')).live, []);
  assert.equal((await live('小李', c.id)).status, 200, 'the others keep it');
  await A.api('PATCH', `${root()}/members/${people['阿强']}`, { chats: 'inherit' });
  assert.equal((await live('阿强', c.id)).status, 200);

  await share({ mode: 'manual' });
  assert.equal((await live('小李', c.id)).status, 404);
  assert.deepEqual(await search('小李', '看得到吗'), []);
  await share({ mode: 'all' });

  await A.api('DELETE', `${root()}/members/${people['阿强']}`);
  await until(() => page.closed, 'the stream of a removed member ends');
  for (const path of ['', `/live/${c.id}`, '/chat-search?q=x', '/events']) assert.ok([401, 404].includes((await as('阿强', path)).status), path);
});

test('rights that end while an answer is being prepared: the answer does not go out', async () => {
  const c = await chat('慢慢读', ['正在读']);
  await invite('阿慢');
  const { store } = ctx.app;
  // Everything read from disk waits until the member is gone.
  let release;
  const gate = new Promise((r) => { release = r; });
  const { peek } = store;
  store.peek = async function slow(...args) { await gate; return peek.apply(this, args); };
  const asked = [live('阿慢', c.id), as('阿慢', `/chat-search?q=${encodeURIComponent('正在读')}`)];
  await new Promise((r) => { setTimeout(r, 100); });
  await A.api('DELETE', `${root()}/members/${people['阿慢']}`);
  release();
  for (const res of await Promise.all(asked)) assert.ok([401, 404].includes(res.status) && !res.text.includes('正在读'), `${res.status}`);
  store.peek = peek;
});

test('a chat made private while somebody is opening it does not go out either', async () => {
  const c = await chat('gerade noch', ['gleich privat']);
  const { store } = ctx.app;
  const { peek } = store;
  let release;
  const gate = new Promise((r) => { release = r; });
  store.peek = async function slow(...args) { await gate; return peek.apply(this, args); };
  const asked = live('小李', c.id);
  await new Promise((r) => { setTimeout(r, 100); });
  await A.api('PUT', `${root()}/chats/${c.id}`, { hidden: true });
  release();
  const res = await asked;
  store.peek = peek;
  assert.deepEqual([res.status, res.text.includes('gleich privat')], [404, false]);
});

test('an invitation that has run out opens nothing, and neither does one that was used', async () => {
  const { link } = await A.api('POST', `${root()}/members`, { name: '过期', role: 'viewer', accessUntil: Date.now() + 700 });
  await new Promise((r) => { setTimeout(r, 900); });
  assert.equal((await request(ctx.port, 'POST', '/api/team/join', { body: { link } })).status, 410);
  assert.equal((await request(ctx.port, 'POST', '/api/team/federation/preview', { body: { link }, headers: { 'X-Mamba-Workspace': '1', Origin: null } })).status, 410);
});

test('members from before chats could be shared gain nothing by themselves, only when the owner names them', async () => {
  await invite('老成员');
  await ctx.app.close();
  const file = join(dirs.dataDir, 'team.json');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  const space = saved.projects[project.id];
  const old = space.members.find((m) => m.personId === people['老成员']);
  delete old.chats;
  delete old.aiMode;
  await writeFile(file, JSON.stringify(saved));
  ctx = await startApp(dirs);
  A = await client(ctx);
  const c = await chat('新的对话', ['你好']);
  assert.equal((await sharing()).mode, 'all');
  assert.equal((await live('老成员', c.id)).status, 404);
  assert.deepEqual((await overview('老成员')).live, []);
  assert.equal((await overview('老成员')).me.chats, 'snapshots');
  assert.equal((await request(ctx.port, 'PUT', `${root()}/sharing`, { cookie: A.cookie, body: { ...await sharing(), welcome: ['nobody'] } })).status, 400);
  await share({ welcome: [people['老成员']] });
  assert.equal((await live('老成员', c.id)).status, 200);
});

test('searches wait for each other, and only a few of them', async () => {
  const { store } = ctx.app;
  const { peek } = store;
  const q = `/chat-search?q=${encodeURIComponent('你好')}`;
  let running = 0;
  let most = 0;
  store.peek = async function counted(...args) {
    running += 1;
    most = Math.max(most, running);
    await new Promise((r) => { setTimeout(r, 10); });
    try { return await peek.apply(this, args); } finally { running -= 1; }
  };
  const all = await Promise.all(Array.from({ length: 12 }, () => as('小李', q)));
  store.peek = peek;
  assert.equal(most, 1);
  assert.ok(all.some((r) => r.status === 200) && all.some((r) => r.status === 429));
  assert.ok(all.every((r) => [200, 429].includes(r.status)));
  assert.equal((await as('小李', q)).status, 200, 'the line empties');
});

test('an Issue: raised from a message or a file, led back, commented, given away, closed and reopened by those it concerns', async () => {
  const c = await chat('问题在哪', ['为什么黑屏', '因为素材路径写错了']);
  await writeFile(join(project.dir, 'plan.md'), 'x');
  const raise = async (source, title = '黑屏') => as('小王', '/tasks', 'POST', { issue: true, title, note: '说明', source });
  for (const source of [{ kind: 'live', convId: c.id, ref: 'm9:0' }, { kind: 'live', convId: c.id }, { kind: 'file', path: '../x' }, { kind: 'file', path: '.env' }, { kind: 'file', path: 'weg.md' }, { kind: 'file' },
    { kind: 'file', path: ['plan.md'] }, { kind: 'url', path: 'https://x' }, 'plan.md']) {
    const res = await raise(source);
    assert.ok(res.status >= 400 && res.status < 500, `${JSON.stringify(source)}: ${res.status}`);
  }
  const { task } = (await raise({ kind: 'live', convId: c.id, ref: 'm1:0', evil: 'x' })).json;
  assert.deepEqual(task.source, { kind: 'live', convId: c.id, ref: 'm1:0' });
  assert.equal((await raise({ kind: 'file', path: './plan.md' }, '文案')).json.task.source.path, 'plan.md');
  const step = (who, body) => as(who, `/tasks/${task.id}`, 'PATCH', body);
  assert.equal((await step('小李', { action: 'comment', text: 'x' })).status, 403);
  assert.equal((await step('小王', { action: 'comment', text: '' })).status, 400);
  await invite('阿土', { role: 'editor' });
  assert.equal((await step('阿土', { action: 'close' })).status, 403, 'neither raised by nor given to');
  assert.equal((await step('小王', { action: 'assign', assignee: people['小李'] })).status, 400, 'a reader cannot be given work');
  assert.equal((await step('小王', { action: 'assign', assignee: people['阿土'] })).json.task.assigneeName, '阿土');
  assert.equal((await step('阿土', { action: 'comment', text: '看过了' })).status, 200);
  const now = (await as('阿土', '/file?path=plan.md')).json.file;
  assert.equal((await as('阿土', '/file', 'PUT', { path: 'plan.md', content: 'fixed', mtimeMs: now.mtimeMs, issueId: task.id })).status, 200);
  const shownTo = async (who) => (await overview(who)).tasks.find((t) => t.id === task.id);
  assert.deepEqual((await shownTo('小李')).comments.map((x) => [x.who, x.text, x.file]), [['阿土', '看过了', undefined], ['阿土', '保存了文件改动', 'plan.md']]);
  assert.equal((await step('阿土', { action: 'close' })).status, 200);
  assert.equal((await as('阿土', '/file', 'PUT', { path: 'plan.md', content: 'again', mtimeMs: 1, issueId: task.id })).status, 409, 'closed meanwhile');
  assert.equal((await step('小王', { action: 'reopen' })).status, 200);

  // The owner's AI works on it as well, and a plain task is no Issue.
  const tool = (args) => ctx.app.taskMcp.call('update_project_team_task', { projectId: project.id, id: task.id, ...args });
  assert.equal((await tool({ action: 'comment', text: '验证过了' })).task.comments.at(-1).who, '主人的助理');
  assert.equal((await tool({ action: 'close' })).task.status, 'done');
  const plain = (await as('小王', '/tasks', 'POST', { title: '普通任务' })).json.task;
  assert.equal(plain.issue, undefined);
  assert.equal((await as('小王', `/tasks/${plain.id}`, 'PATCH', { action: 'comment', text: 'x' })).status, 400);

  // Whoever may not read the chat is not told which one it was.
  await A.api('PUT', `${root()}/chats/${c.id}`, { hidden: true });
  assert.deepEqual((await shownTo('小王')).source, { kind: 'withdrawn' });
  assert.ok(!(await as('小王')).text.includes(c.id));
  assert.deepEqual((await step('小王', { action: 'edit', title: '黑屏了' })).json.task.source, { kind: 'withdrawn' });
  assert.ok(!(await overview('小王')).activity.some((a) => /私密|收回/.test(a.what)), 'nor that one was hidden');
});

test('settings of one space: attachments for all, no notifications; another space keeps its own', async () => {
  const told = () => ctx.app.notifications.list().items?.length ?? ctx.app.notifications.list().length;
  const { item } = await ctx.app.uploads.save(Readable.from([Buffer.from('bild')]), { name: 'bild.png', type: 'image/png' });
  const c = await chat('有图', [said('m0', 'user', '看图', { attachments: [{ id: item.id, name: 'bild.png' }] })]);
  const media = `/media/${c.id}/${item.id}`;
  assert.equal((await as('小李', media)).status, 404);
  await share({ files: true });
  assert.equal((await as('小李', media)).text, 'bild');
  await A.api('PATCH', `${root()}/members/${people['小李']}`, { chats: 'text' });
  assert.equal((await as('小李', media)).status, 404, 'a member\'s own setting comes first');
  await A.api('PATCH', `${root()}/members/${people['小李']}`, { chats: 'inherit' });

  const before = told();
  await as('小王', '/tasks', 'POST', { issue: true, title: '会通知' });
  await until(() => told() > before, 'the owner is told');
  await share({ notify: false });
  const after_ = told();
  await as('小王', '/tasks', 'POST', { issue: true, title: '不通知' });
  await quiet();
  assert.equal(told(), after_);
  const { sharing: untouched } = (await A.api('GET', `/api/projects/${other.id}/team`)).team;
  assert.deepEqual([untouched.mode, untouched.files, untouched.ai, untouched.notify], ['manual', false, 'standard', true]);
  // Two tabs: the second one is not to overwrite what the first one saved.
  const stale = { ...await sharing(), revision: (await sharing()).revision - 1, mode: 'manual' };
  assert.equal((await request(ctx.port, 'PUT', `${root()}/sharing`, { cookie: A.cookie, body: stale })).status, 409);
  await share({ files: false, notify: true });
});
