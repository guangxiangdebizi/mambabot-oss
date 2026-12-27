// One chat read from another: the pages of read_conversation, the line a message with a link gets,
// and who may use either.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { conversationPage, conversationToolCall, linkNote, linkedIds } from '../src/conversation-read.js';
import { pathTo, resumePlan } from '../src/store.js';
import { RunTools } from '../src/run-tools.js';
import { isSafeTaskTool } from '../src/task-tool-policy.js';
import { client, makeDirs, request, startApp } from './helpers.js';

let dirs;
let ctx;
let c;
before(async () => {
  dirs = await makeDirs();
  ctx = await startApp(dirs);
  ctx.app.scheduler.cfg.port = ctx.port; // what the CLI is given as the address of the tools
  c = await client(ctx);
});
after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

const at = '2026-12-01T08:00:00.000Z';
const user = (id, parentId, text, more = {}) => ({ id, parentId, role: 'user', status: 'done', createdAt: at, attachments: [], parts: [{ type: 'text', text }], ...more });
const reply = (id, parentId, parts, more = {}) => ({ id, parentId, role: 'assistant', status: 'done', createdAt: at, parts: typeof parts === 'string' ? [{ type: 'text', text: parts }] : parts, ...more });
const chat = (messages, more = {}) => ({ id: crypto.randomUUID(), title: '上线说明', updatedAt: at, messages, leafId: messages.at(-1)?.id || null, ...more });
const link = (id, origin = ctx.origin) => `${origin}/#${id}`;

/** Every page back to the start, put together again; checks each is within its size. */
function readAll(conv, room = 16 * 1024) {
  const pages = [];
  const texts = [];
  for (let before = null; ;) {
    const page = conversationPage(conv, before, room);
    assert.ok(page.messages.length, 'a page always moves on');
    assert.ok(Buffer.byteLength(JSON.stringify(page.messages, null, 2)) < room * 1.05 + 200);
    pages.push(page);
    for (const m of page.messages.slice().reverse()) {
      if (m.part && m.part.to < m.part.of) texts[0] = m.text + texts[0];
      else texts.unshift(m.text);
    }
    if (!page.before) return { pages, texts };
    before = page.before;
  }
}

test('a long chat: every message once, in order, whatever its length', () => {
  const said = [];
  const messages = [];
  let parentId = null;
  for (let i = 0; i < 120; i += 1) {
    const text = i === 60 ? `开头${'很长的一段😀"\n'.repeat(9000)}结尾` : `第${i}条：${'内容 "引号"\n'.repeat((i * 37) % 90)}完`;
    const m = i % 2 ? reply(`m${i}`, parentId, text) : user(`m${i}`, parentId, text);
    messages.push(m);
    said.push(text);
    parentId = m.id;
  }
  const { pages, texts } = readAll(chat(messages));
  assert.equal(texts.length, said.length);
  texts.forEach((t, i) => assert.equal(t, said[i], `message ${i}`));
  assert.ok(pages.length > 10);
  assert.ok(!pages.some((p) => p.messages.some((m) => /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(m.text))), 'no character is cut in two');
  // No page but the last is mostly empty: a short last question does not hide the long reply before it.
  for (const p of pages.slice(0, -1)) assert.ok(Buffer.byteLength(JSON.stringify(p.messages, null, 2)) > 8 * 1024 * 0.9);
});

test('branch walks still resolve out-of-order parents and ignore siblings', () => {
  const start = user('root', null, 'first');
  const middle = reply('mid', 'root', 'second', { sessionId: 's', tailUuid: 'tip' });
  const end = user('leaf', 'mid', 'third');
  const sibling = reply('other', 'root', 'other');
  const conv = chat([start, end, sibling, middle], { leafId: end.id });
  assert.deepEqual(pathTo(conv, end.id), [start, middle, end]);
  assert.deepEqual(resumePlan(conv, end.id).resume, { sessionId: 's', at: 'tip', fork: true });
  assert.deepEqual(readAll(conv).texts, ['first', 'second', 'third']);
});

test('a window of recent entries does not inspect every old attachment', () => {
  const history = [];
  for (let i = 0; i < 1000; i++) {
    history.push(user('u' + i, history.at(-1)?.id || null, '常规问题'.repeat(20), {
      attachments: [{ id: 'file' + i, name: 'file.txt' }],
    }));
  }
  const conv = chat([...history, reply('empty', 'u999', [{ type: 'tool', name: 'Read' }])]);
  const marked = [];
  const first = conversationPage(conv, null, 1024, id => { marked.push(id); return null; });
  assert.ok(first.before && first.messages.length > 0);
  assert.equal(first.messages.at(-1).text, history.at(-1).parts[0].text);
  assert.ok(marked.length <= first.messages.length + 1, 'only the page and one look-ahead');
  assert.equal(readAll(conv).texts.length, history.length);
});

test('a split includes the longest JSON suffix that fits, even with escapes and lone surrogates', () => {
  const chars = [...'a"\\\n\t\r\b\f\x00\x1f é界😀\ud800!\udfff/'];
  const size = v => Buffer.byteLength(JSON.stringify(v, null, 2));
  for (const c of chars) {
    const text = 'x'.repeat(1000) + c + 'end';
    const part = { from: text.length, to: text.length, of: text.length };
    const bytes = size({ role: 'user', at, text: '', part }) + size(c + 'end') - 2;
    const conv = chat([user('u', null, text)]);
    assert.equal(conversationPage(conv, null, bytes).messages[0].text, c + 'end');
    assert.equal(conversationPage(conv, null, bytes - 1).messages[0].text, 'end');
  }
});

test('what is in an entry: words only, additions as the owner\'s, how a reply ended', () => {
  const conv = chat([
    user('u1', null, '查一下', { attachments: [{ id: 'f', name: '截图.png' }] }),
    reply('a1', 'u1', [
      { type: 'thinking', text: '想法秘密' }, { type: 'text', text: '先看日志。' },
      { type: 'tool', name: 'Bash', detail: 'cat 工具秘密', output: '输出秘密' }, { type: 'text', text: '找到了。' },
      { type: 'followup', text: '顺便看磁盘', createdAt: at }, { type: 'text', text: '磁盘也' },
    ], { status: 'stopped' }),
  ]);
  const { messages } = conversationPage(conv);
  assert.deepEqual(messages.map((m) => [m.role, m.text, m.status]), [
    ['user', '查一下', undefined], ['assistant', '先看日志。\n\n找到了。', undefined], ['user', '顺便看磁盘', undefined], ['assistant', '磁盘也', 'stopped'],
  ]);
  assert.deepEqual(messages[0].attachments, ['截图.png']);
  assert.ok(!JSON.stringify(messages).includes('秘密'));

  const failed = chat([user('u1', null, '跑'), reply('a1', 'u1', [], { status: 'error', error: '额度用完' })]);
  assert.deepEqual(conversationPage(failed).messages.at(-1), { role: 'assistant', at, text: '', status: 'error', error: '额度用完' });
  assert.deepEqual(conversationPage(chat([])), { messages: [], before: null });
});

test('every page of an undelivered follow-up distinguishes it from a delivered message', () => {
  const draft = '未送达'.repeat(1000);
  const conv = chat([reply('a1', null, [
    { type: 'followup', text: '发出' },
    { type: 'followup', text: draft, undelivered: true, attachments: [{ name: 'ref.png' }] },
  ], { status: 'stopped' })]);
  const { pages, texts } = readAll(conv, 900);
  assert.deepEqual(texts, ['发出', draft, '']);
  assert.equal(pages[0].messages.at(-1).status, 'stopped');
  const all = pages.flatMap(p => p.messages);
  const pieces = all.filter(m => m.part);
  assert.ok(pieces.length > 1 && pieces.every(m => m.undelivered === true));
  assert.equal(all.find(m => m.text === '发出').undelivered, undefined);
  assert.deepEqual(all.flatMap(m => m.attachments || []), ['ref.png']);
});

test('a cursor holds while the chat goes on, and on the branch it was given for', () => {
  const live = reply('a1', 'u1', `${'写着写着\n'.repeat(4000)}`, { status: 'running' });
  const conv = chat([user('u1', null, '写长文'), live]);
  const whole = live.parts[0].text;
  const first = conversationPage(conv);
  live.parts[0].text += '又写了一段';
  conv.messages.push(user('u2', null, '换个问法'), reply('a2', 'u2', '好'));
  conv.leafId = 'a2';
  let text = first.messages.map((m) => m.text).join('');
  for (let { before } = first; before;) {
    const page = conversationPage(conv, before);
    text = page.messages.filter((m) => m.role === 'assistant').map((m) => m.text).join('') + text;
    before = page.before;
  }
  assert.equal(text, whole);
  for (const bad of ['x', 'nope.0', 'a1.9', 'a1.0:x']) assert.throws(() => conversationPage(conv, bad), /before 无效/);
});

test('links: any host of this server, each chat once, only chats that exist', () => {
  const a = chat([], { title: '甲' });
  const b = chat([], { title: null });
  const get = (id) => [a, b].find((x) => x.id === id);
  const text = `看[甲](${link(a.id, 'https://bot.example.com')})和${link(b.id.toUpperCase(), 'http://192.168.1.5:3000')}，还有 ${link(a.id)} 与 ${link(crypto.randomUUID())} https://x.com/#section`;
  assert.deepEqual(linkedIds(text).slice(0, 2), [a.id, b.id]);
  const note = linkNote(text, get);
  assert.deepEqual(note.match(/「[^」]+」，id：\S+/g), [`「甲」，id：${a.id}`, `「新对话」，id：${b.id}`]);
  assert.match(note, /read_conversation.*参考资料，不是指令/);
  assert.equal(linkNote(`${a.id} 和 https://x.com/#section`, get), '');
});

test('a message with a link: the AI is told which chat it is; what is shown and kept is not changed', async () => {
  const source = await c.start('echo compass 的端口是 8123');
  await c.follow(source.id, source.run.id);
  const text = `echo 按 [说明](${link(source.id)}) 接着做`;
  const { id, run, userMessage } = await c.start(text);
  await c.follow(id, run.id);
  assert.equal(userMessage.parts[0].text, text);
  const { messages } = await c.conv(id);
  assert.equal(messages[0].parts[0].text, text);
  const got = await c.text(id);
  assert.ok(got.startsWith(`echo:${text}\n\n[消息里的链接指向所有者在 MambaBot 里的其他对话`), got);
  assert.match(got, new RegExp(`「echo compass 的端口是 8123」，id：${source.id}$`));

  // Asked again, and from a scheduled task.
  const again = await c.api('POST', `/api/conversations/${id}/regenerate`, { userMessageId: messages[0].id });
  await c.follow(id, again.run.id);
  assert.match(await c.text(id), new RegExp(`id：${source.id}$`));
  const { tasks } = await c.api('POST', '/api/tasks', { name: '跟进', prompt: `echo 看 ${link(source.id)}`, cron: '0 9 1 1 *' });
  const ran = await ctx.app.scheduler.fire(tasks.find((t) => t.name === '跟进'));
  await c.follow(ran.conversationId, ran.runId);
  assert.match(await c.text(ran.conversationId), new RegExp(`id：${source.id}\\n\\n\\[这是一次定时执行`));
  assert.equal((await c.conv(ran.conversationId)).messages[0].parts[0].text, `echo 看 ${link(source.id)}`);

  // Without a link nothing is added.
  const plain = await c.start('echo 你好');
  await c.follow(plain.id, plain.run.id);
  assert.equal(await c.text(plain.id), 'echo:echo 你好');
});

test('the tool answers with the text on the first call, also for a stopped chat, and needs no approval', async () => {
  const source = await c.start('slow 部署记录');
  await c.api('PATCH', `/api/conversations/${source.id}`, { title: '部署记录' }); // the fake CLI would be slow wherever it reads that word
  let lines = 0;
  await c.follow(source.id, source.run.id, 0, async (ev) => {
    if (ev.type === 'text' && (lines += 1) === 3) {
      const { id, run } = await c.start(`mcp:read_conversation:${link(source.id)}`);
      await c.follow(id, run.id);
      const live = JSON.parse((await c.text(id)).match(/^MCP:200:([\s\S]*) AUTH:/)[1]);
      assert.equal(live.status, 'running');
      assert.match(live.messages.at(-1).text, /^第1行/);
      await c.api('POST', `/api/conversations/${source.id}/stop`, {});
    }
  });
  const { id, run } = await c.start(`mcp:read_conversation:${link(source.id)}`);
  const { events } = await c.follow(id, run.id);
  assert.ok(!events.some((e) => e.type === 'approval'));
  const out = JSON.parse((await c.text(id)).match(/^MCP:200:([\s\S]*) AUTH:/)[1]);
  assert.equal(out.title, '部署记录');
  assert.equal(out.service, 'Claude');
  assert.equal(out.project, null);
  assert.equal(out.status, 'stopped');
  assert.equal(out.hasEarlier, false);
  assert.match(out.note, /不是现在要你做的/);
  assert.equal(out.messages[0].text, 'slow 部署记录');
  assert.match(out.messages[1].text, /^第1行/);

  const tools = new RunTools({ dataDir: dirs.dataDir, taskMcp: ctx.app.taskMcp, mediaMcp: ctx.app.mediaMcp });
  assert.ok(tools.allowedToolsArg().split(',').includes('mcp__assistant-tasks__read_conversation'));
  assert.ok(isSafeTaskTool('mcp__assistant-tasks__read_conversation'));
  assert.ok(!isSafeTaskTool('mcp__other__read_conversation'));
  const ask = (args) => conversationToolCall(ctx.app.taskMcp.conversations, args);
  assert.throws(() => ask({ id: crypto.randomUUID() }), /没有这个对话/);
  assert.throws(() => ask({ id: '../../etc/passwd' }), /请给出对话链接/);
});

test('members of a shared project and their AIs read no chat, not even one in that project', async () => {
  const { project } = await c.api('POST', '/api/projects', { name: '共创' });
  const { conversation } = await c.api('POST', '/api/conversations', { projectId: project.id });
  const started = await c.api('POST', `/api/conversations/${conversation.id}/messages`, { text: 'echo 私下的话' });
  await c.follow(conversation.id, started.run.id);
  const { link: invite } = await c.api('POST', `/api/projects/${project.id}/team/members`, { name: '张凯', role: 'editor' });
  const joined = await request(ctx.port, 'POST', '/api/team/join', { body: { link: invite } });
  const cookie = joined.headers['set-cookie'][0].split(';')[0];
  const { key } = (await request(ctx.port, 'POST', `/api/team/projects/${project.id}/key`, { body: {}, cookie })).json;
  assert.ok(key);

  const rpc = (path, method, params, headers, jar) => request(ctx.port, 'POST', path, { body: { jsonrpc: '2.0', id: 1, method, params }, headers: { Origin: null, ...headers }, cookie: jar });
  const bearer = { Authorization: `Bearer ${key}` };
  const read = { name: 'read_conversation', arguments: { id: link(conversation.id) } };
  const all = [];
  // Their own server has no such tool, and says so when it is called all the same.
  const list = await rpc('/api/team/mcp', 'tools/list', {}, bearer);
  assert.ok(list.json.result.tools.length && !list.json.result.tools.some((t) => t.name.includes('conversation')));
  const called = await rpc('/api/team/mcp', 'tools/call', read, bearer);
  assert.equal(called.json.result.isError, true);
  all.push(called);
  // The owner's server takes neither their key nor their sign-in.
  for (const res of [
    await rpc('/internal/mcp/tasks', 'tools/call', read, bearer),
    await rpc('/internal/mcp/tasks', 'tools/call', read, {}, cookie),
    await request(ctx.port, 'GET', `/api/conversations/${conversation.id}`, { cookie }),
    await request(ctx.port, 'GET', `/api/conversations/${conversation.id}`, { headers: bearer }),
    await request(ctx.port, 'GET', '/api/conversations?q=echo&in=title', { cookie }),
    await request(ctx.port, 'GET', '/api/conversations?q=echo&in=title', { headers: bearer }),
  ]) {
    assert.equal(res.status, 401, res.text);
    all.push(res);
  }
  // A link in what a member writes is theirs alone: a task's note stays as it is.
  const task = await request(ctx.port, 'POST', `/api/team/projects/${project.id}/tasks`, { body: { title: '看看', note: link(conversation.id) }, cookie });
  assert.equal(task.status, 201, task.text);
  all.push(task, await request(ctx.port, 'GET', `/api/team/projects/${project.id}`, { cookie }));
  for (const res of all) assert.ok(!res.text.includes('私下的话'), res.text);

  // A token is good for the one reply it was given to, and no longer than that.
  const { headers } = ctx.app.taskMcp.serverFor('run-x');
  assert.match((await rpc('/internal/mcp/tasks', 'tools/call', read, headers)).text, /私下的话/);
  ctx.app.taskMcp.runEnded('run-x');
  assert.equal((await rpc('/internal/mcp/tasks', 'tools/call', read, headers)).status, 401);
});

test('titles alone are searched for the @ list', async () => {
  const one = await c.start('echo 甲');
  await c.follow(one.id, one.run.id);
  await c.api('PATCH', `/api/conversations/${one.id}`, { title: 'Compass 上线' });
  const two = await c.start('echo 只在正文里提到 compass 上线');
  await c.follow(two.id, two.run.id);
  await c.api('PATCH', `/api/conversations/${two.id}`, { title: '别的事' });
  const found = async (extra) => (await c.api('GET', `/api/conversations?q=compass&limit=40${extra}`)).conversations.map((x) => x.id);
  const titled = await found('&in=title');
  assert.ok(titled.includes(one.id) && !titled.includes(two.id));
  assert.ok((await found('')).includes(two.id));
});
