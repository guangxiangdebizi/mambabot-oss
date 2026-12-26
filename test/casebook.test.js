import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CASES_HEAD, Casebook } from '../src/casebook.js';
import { LiveRules } from '../src/live-rules.js';
import { login, makeDirs, readEvents, request, startApp } from './helpers.js';

const CASES = [
  { m1: '比如用 iPhone 登录淘宝，界面是不是按手机端来', before: [], missed: 'only the iPhone', real: 'every device', personal: false },
  { m1: '帮我把简历更新一下，别动排版', before: ['简历发你了'], missed: 'changed the layout', real: 'content only', personal: false },
  { m1: '这个视频为啥没人看', before: [], missed: 'listed view counts', real: 'what to change', personal: false },
  { m1: '帮我把简历里家里的事删掉', before: [], missed: 'SECRET', real: 'SECRET', personal: true },
  { m1: '简历没有标记的一条', before: [], missed: 'UNMARKED', real: 'UNMARKED' },
];
const user = (id, parentId, text) => ({ id, role: 'user', parentId, parts: [{ type: 'text', text }] });
const reply = (id, parentId, extra = {}) => ({ id, role: 'assistant', parentId, status: 'done', createdAt: '2026-12-20T00:00:00Z', parts: [], ...extra });

async function book(dirs, cases = CASES) {
  const path = join(dirs.root, 'cases.jsonl');
  await writeFile(path, `${cases.map((c) => JSON.stringify(c)).join('\n')}\n{"m1": "damaged\n\n`);
  return path;
}
const rules = (casebook) => new LiveRules({ hub: { list: () => [] }, kernel: null, brief: () => '', casebook, now: () => 5000 });

test('the closest corrections come first, personal and unmarked ones never, and the file is read again when it grows', async () => {
  const dirs = await makeDirs();
  try {
    const path = await book(dirs);
    const cases = new Casebook(path);
    assert.match(cases.lines('比如用安卓手机登录淘宝，界面咋样')[0], /iPhone 登录淘宝.*AI 当成：only the iPhone；他要的是：every device/);
    const resume = cases.lines('简历里的排版别动，家里的事也别写').join('\n');
    assert.match(resume, /content only/);
    assert.doesNotMatch(resume, /SECRET|UNMARKED/);
    assert.deepEqual(cases.lines('xyz xyz xyz'), [], 'nothing in common, nothing attached');
    assert.match(cases.lines('按这个改一下吧', '简历发你了')[0] || '', /content only/, 'what was said before counts');
    await appendFile(path, `${JSON.stringify({ m1: '地铁换乘要走多久', missed: 'a', real: 'door to door', personal: false })}\n`);
    assert.match(cases.lines('地铁换乘怎么走最快')[0], /door to door/);
    assert.deepEqual(new Casebook(join(dirs.root, 'none.jsonl')).lines('比如用安卓手机登录淘宝'), []);
  } finally { await dirs.cleanup(); }
});

test('go-aheads, commands, pasted instructions and very long texts get none', async () => {
  const dirs = await makeDirs();
  try {
    const cases = new Casebook(await book(dirs));
    for (const text of ['继续', '啥进度了', '好的。', '/compact 简历', '你是一个定时任务，更新简历', '接手这个简历任务', `简历${'长'.repeat(1600)}`]) assert.deepEqual(cases.lines(text), [], text.slice(0, 20));
    assert.ok(cases.lines('你是不是忘了简历的排版').length, 'a question to the AI is not an instruction to a robot');
  } finally { await dirs.cleanup(); }
});

test('every AI gets the same cases, in a new chat, a later turn and a running reply; a scheduled task gets none', async () => {
  const dirs = await makeDirs();
  try {
    const live = rules(new Casebook(await book(dirs)));
    const text = '帮我把简历再改一下，排版别动';
    const turn = (provider, opts = {}, msg = {}) => {
      const conv = { messages: [user('u1', null, '在吗'), reply('a1', 'u1', { provider, rulesAt: 4000 }), user('u2', 'a1', text), reply('a2', 'u2', { provider, ...msg })] };
      return [live.attach(conv, conv.messages[3], text, { provider, ...opts }), conv.messages[3]];
    };
    const [first, msg] = turn('claude');
    assert.ok(first.startsWith(`${text}\n\n<mambabot-rules>`) && first.includes(CASES_HEAD) && first.includes('content only'));
    assert.equal(msg.cases, first.split('\n').filter((l) => l.startsWith('- 他说')).length);
    for (const provider of ['codex', 'gemini']) assert.equal(turn(provider)[0], first);
    assert.equal(turn('claude', { fresh: true })[0], first);
    const [task, taskMsg] = turn('claude', {}, { scheduledTaskId: 't' });
    assert.equal(task, text);
    assert.equal(taskMsg.cases, undefined);

    const conv = { messages: [user('u1', null, '简历发你了'), reply('a1', 'u1', { rulesAt: 4000 })] };
    const entry = {};
    assert.match(live.attachFollowup({ conv, msg: conv.messages[1] }, entry, '按这个改一下吧'), /content only/, 'compared together with the message that began the reply');
    assert.ok(entry.cases >= 1);
    conv.messages[1].parts.push({ type: 'followup', text: '视频也看看，为啥没人看' });
    assert.match(live.attachFollowup({ conv, msg: conv.messages[1] }, {}, '你觉得怎么弄好'), /他说「这个视频为啥没人看」/, 'and with the last one added to it');
    live.enabled = () => false;
    assert.equal(turn('claude')[0], text);
  } finally { await dirs.cleanup(); }
});

test('end to end: the CLI gets the cases, the owner sees only their own words', async () => {
  const dirs = await makeDirs();
  const { app, port, password } = await startApp(dirs, { casebookPath: await book(dirs) });
  try {
    const cookie = await login(port, password);
    const api = (method, path, body) => request(port, method, path, { body, cookie });
    const conv = (await api('POST', '/api/conversations', {})).json.conversation.id;
    const res = await api('POST', `/api/conversations/${conv}/messages`, { text: 'echo 简历再改一下，排版别动', parentId: null });
    assert.ok(res.status < 300, res.text);
    await readEvents(port, `/api/conversations/${conv}/events?run=${res.json.run.id}&after=0`, cookie);
    const messages = app.store.get(conv).messages;
    assert.match(JSON.stringify(messages.at(-1).parts), /content only/);
    assert.ok(messages.at(-1).cases >= 1);
    assert.equal(messages.find((m) => m.role === 'user').parts[0].text, 'echo 简历再改一下，排版别动');
  } finally {
    await app.close();
    await dirs.cleanup();
  }
});
