import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LiveRules } from '../src/live-rules.js';
import { MemoryHub } from '../src/memory-hub.js';
import { login, makeDirs, readEvents, request, startApp } from './helpers.js';

const T0 = Date.parse('2026-12-20T00:00:00Z');
const user = (id, parentId, text) => ({ id, role: 'user', parentId, parts: [{ type: 'text', text }] });
const reply = (id, parentId, extra = {}) => ({ id, role: 'assistant', parentId, status: 'done', createdAt: new Date(T0).toISOString(), parts: [], ...extra });

async function setup(dirs) {
  const clock = { now: T0 };
  const hub = new MemoryHub(dirs.dataDir, { now: () => clock.now });
  await hub.load();
  const live = new LiveRules({
    hub, now: () => clock.now, brief: (p) => hub.buildHandoffBrief({ projectId: p }),
    kernel: { state: { enabled: true, blocks: [] } },
    profileDir: join(dirs.root, 'profile'), nativeDir: join(dirs.root, 'native'),
  });
  return { clock, hub, live };
}

test('a rule changed elsewhere reaches an ongoing conversation once, on its next message', async () => {
  const dirs = await makeDirs();
  try {
    const { clock, hub, live } = await setup(dirs);
    await hub.upsert({ id: 'fmt', title: '画幅', body: '竖屏' });
    const conv = { messages: [user('u1', null, '你好'), reply('a1', 'u1')] };
    clock.now += 1000;
    assert.equal(live.attach(conv, conv.messages[1], '你好', { fresh: true }), '你好', 'a new session has it all in its system prompt');

    clock.now += 1000;
    await hub.upsert({ id: 'fmt', title: '画幅', body: '改为横屏' });
    await hub.upsert({ id: 'mind-event-x', title: '听厌了算账文案', kind: 'lesson', status: 'candidate', body: '换写法' });
    await hub.upsert({ id: 'digest', title: '摘要', kind: 'distilled', body: '噪音' });
    clock.now += 1000;
    conv.messages.push(user('u2', 'a1', '继续'), reply('a2', 'u2'));
    const second = live.attach(conv, conv.messages[3], '继续');
    assert.match(second, /^继续\n\n<mambabot-rules>/);
    assert.match(second, /改为横屏/);
    assert.match(second, /听厌了算账文案/, 'corrections awaiting the weekly merge count');
    assert.doesNotMatch(second, /噪音/);

    clock.now += 1000;
    conv.messages.push(user('u3', 'a2', '继续'), reply('a3', 'u3'));
    assert.equal(live.attach(conv, conv.messages[5], '继续'), '继续', 'told once');

    // A branch from the first reply never saw the second turn.
    conv.messages.push(user('u4', 'a1', '换个问法'), reply('a4', 'u4'));
    assert.match(live.attach(conv, conv.messages[7], '换个问法'), /改为横屏/);

    clock.now += 1000;
    await hub.archive('fmt');
    clock.now += 1000;
    conv.messages.push(user('u5', 'a3', '继续'), reply('a5', 'u5'));
    assert.match(live.attach(conv, conv.messages[9], [{ type: 'text', text: '继续' }]).at(-1).text, /已作废:fmt/);
  } finally { await dirs.cleanup(); }
});

test('conversations from before, compacted ones and failed deliveries are told again; commands stay untouched', async () => {
  const dirs = await makeDirs();
  try {
    const { clock, hub, live } = await setup(dirs);
    const empty = { messages: [user('u1', null, 'x'), reply('a1', 'u1'), user('u2', 'a1', '继续'), reply('a2', 'u2')] };
    assert.equal(live.attach(empty, empty.messages[3], '继续'), '继续', 'nothing to tell adds nothing');
    await hub.upsert({ id: 'fmt', title: '画幅', body: '横屏' });
    const run = (prior, text = '继续', opts) => {
      clock.now += 1000;
      const conv = { messages: [user('u1', null, 'x'), prior, user('u2', 'a1', text), reply('a2', 'u2', opts?.msg)] };
      return [live.attach(conv, conv.messages[3], text, opts), conv.messages[3]];
    };
    assert.match(run(reply('a1', 'u1'))[0], /全部规矩的目录[\s\S]*画幅/);
    const told = { rulesAt: T0 + 500 };
    assert.equal(run(reply('a1', 'u1', told))[0], '继续');
    assert.match(run(reply('a1', 'u1', { ...told, parts: [{ type: 'compact', state: 'done' }] }))[0], /全部规矩的目录/);
    assert.match(run(reply('a1', 'u1', { ...told, status: 'error' }))[0], /全部规矩的目录/);
    assert.equal(run(reply('a1', 'u1', { ...told, provider: 'codex' }), '继续', { provider: 'gemini' })[0], '继续', 'another AI starts its own session');
    const [command, msg] = run(reply('a1', 'u1'), '/compact');
    assert.equal(command, '/compact');
    assert.equal(msg.rulesAt, undefined, 'and still owes the update');
    assert.match(run(reply('a1', 'u1', told), '以后都用横屏')[0], /memory_upsert/);
    assert.equal(run(reply('a1', 'u1', told), '以后都用横屏', { msg: { scheduledTaskId: 't' } })[0], '以后都用横屏');
    live.enabled = () => false;
    assert.equal(run(reply('a1', 'u1'))[0], '继续');
  } finally { await dirs.cleanup(); }
});

test('a running reply, the shared rule file and Claude\'s own memory', async () => {
  const dirs = await makeDirs();
  try {
    const { clock, hub, live } = await setup(dirs);
    const at = (path, ms) => utimes(path, ms / 1000, ms / 1000);
    const [a, b] = ['a'.repeat(64), 'b'.repeat(64)];
    await mkdir(join(dirs.root, 'profile'));
    await mkdir(join(dirs.root, 'native'));
    const put = async (path, text, ms) => { await writeFile(join(dirs.root, path), text); await at(join(dirs.root, path), ms); };
    await put(`profile/${a}`, '- 用中文\n- 旧条目要删\n', T0 - 1000);
    await put(`profile/${b}`, '- 用中文\n- 新增条目\n', T0 + 5000);
    await put('profile/head', b, T0 + 5000);
    await put('native/pref.md', '---\nname: pref\ndescription: "验证码交本人"\nmetadata:\n  type: feedback\n---\n正文', T0 + 5000);
    await put('native/proj.md', '---\nname: proj\ndescription: 进度\nmetadata:\n  type: project\n---\n正文', T0 + 5000);
    clock.now = T0 + 9000;
    const run = { conv: {}, msg: { rulesAt: T0, parts: [] } };
    const entry = {};
    const out = live.attachFollowup(run, entry, '再看看');
    assert.match(out, /新增条目/);
    assert.match(out, /已删除\] 旧条目要删/);
    assert.match(out, /验证码交本人/);
    assert.doesNotMatch(out, /用中文|进度/);
    assert.equal(entry.rulesAt, clock.now);
    assert.equal(run.msg.rulesAt, T0, 'a withdrawn follow-up must not count as told');
    run.msg.parts.push({ type: 'followup', ...entry });
    assert.equal(live.attachFollowup(run, {}, '再看看'), '再看看');
    assert.equal(hub.list().length, 0);
  } finally { await dirs.cleanup(); }
});

test('end to end: the CLI receives a card saved between two turns; the owner sees only their own words', async () => {
  const dirs = await makeDirs();
  const { app, port, password } = await startApp(dirs);
  try {
    const cookie = await login(port, password);
    const api = (method, path, body) => request(port, method, path, { body, cookie });
    const send = async (id, body) => {
      const res = await api('POST', `/api/conversations/${id}/messages`, body);
      assert.ok(res.status < 300, res.text);
      const { run } = res.json;
      await readEvents(port, `/api/conversations/${id}/events?run=${run.id}&after=0`, cookie);
      return app.store.get(id).messages.at(-1);
    };
    const conv = (await api('POST', '/api/conversations', {})).json.conversation.id;
    const first = await send(conv, { text: 'echo 第一轮', parentId: null });
    assert.equal((await api('POST', '/api/memory/cards', { id: 'fmt', title: '画幅改横屏', body: '一律 16:9' })).status, 200);
    const second = await send(conv, { text: 'echo 第二轮', parentId: first.id });
    const said = JSON.stringify(second.parts);
    assert.match(said, /画幅改横屏/);
    const shown = app.store.get(conv).messages.filter((m) => m.role === 'user').at(-1);
    assert.equal(shown.parts[0].text, 'echo 第二轮');
  } finally {
    await app.close();
    await dirs.cleanup();
  }
});
