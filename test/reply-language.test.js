import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPLY_LANGUAGES as PAGE_LANGUAGES } from '../public/translate-view.js';
import { LiveRules } from '../src/live-rules.js';
import { REPLY_LANGUAGES, languageChange, languageRule, replyLanguage } from '../src/reply-language.js';
import { buildHandoff } from '../src/runtimes.js';
import { client, makeDirs, readEvents, request, startApp, until } from './helpers.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const SERVICES = ['claude', 'codex', 'gemini'];
const ENGLISH = /By default reply in English/;
const CHANGED = /所有者在设置里改了回复语言/;
/** Whether `text` asks for Chinese, in whatever words, anywhere but in the rule for `language` itself. */
const asksForChinese = (text, language) => /简体中文|用中文|(?<!繁体)中文(?:回复|简述)/.test(text.replaceAll(languageRule(language), ''));
let dirs;
let ctx;
let c;
let native;

before(async () => {
  dirs = await makeDirs();
  native = join(dirs.root, 'native');
  await Promise.all([native, join(dirs.root, 'codex'), join(dirs.root, 'agy')].map((d) => mkdir(d)));
  // More than MEMORY.md lists, so it closes with how many are left.
  await Promise.all(Array.from({ length: 130 }, (_, i) => writeFile(join(native, `note-${i}.md`), `---\nname: Note ${i}\ndescription: ${'about '.repeat(12)}${i}\n---\nbody`)));
  ctx = await startApp(dirs, {
    nativeMemoryDir: native,
    codexBin: process.execPath, codexPrefixArgs: [fixture('fake-codex.mjs')], codexHome: join(dirs.root, 'codex'),
    geminiBin: process.execPath, geminiPrefixArgs: [fixture('fake-gemini.mjs')], geminiDir: join(dirs.root, 'agy'),
  });
  c = await client(ctx);
  await until(async () => (await c.api('GET', '/api/models')).runtimes.filter((r) => r.models.length).length === 3, 'the models of all three services');
});
after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

const set = (value) => c.api('PUT', '/api/prefs', { replyLanguage: value });
const settled = (id) => until(async () => (await c.reply(id))?.status === 'done', 'the reply');
/** What the AI answers to `text` in chat `id`, or in a new one on `runtime`; the stand-ins repeat what they got. */
async function say(text, { id = null, runtime = 'claude' } = {}) {
  const chat = id || (await c.api('POST', '/api/conversations', { runtime })).conversation.id;
  await c.api('POST', `/api/conversations/${chat}/messages`, { text, parentId: id && (await c.reply(id)).id });
  await settled(chat);
  return { id: chat, text: await c.text(chat) };
}

const REMOTE = { windows: { name: '家里', os: 'windows', mcp: true }, linux: { name: '工位', os: 'linux', mcp: false } };
const prompts = (language) => [
  ...SERVICES.map((provider) => [provider, buildHandoff({ mode: 'manual', cwd: '/w', provider, browserEnabled: true, language })]),
  ...SERVICES.flatMap((provider) => Object.values(REMOTE).map((remote) => [`${provider} on ${remote.os}`, buildHandoff({ mode: 'manual', cwd: '/w', provider, remote, language })])),
];

test('Simplified Chinese unless somebody chooses: the same sentence in every prompt as before', () => {
  assert.equal(REPLY_LANGUAGES[0][0], 'zh-Hans');
  assert.deepEqual(PAGE_LANGUAGES, REPLY_LANGUAGES, 'the page offers the same');
  for (const [where, text] of prompts()) assert.equal(text.split('不要在回复中输出密码、令牌或私钥。默认使用简体中文回复。').length, 2, where);
  assert.match(prompts()[0][1], /reason 用中文简述需要所有者做什么/);
  assert.deepEqual(prompts('zh-Hans'), prompts());
  assert.deepEqual(prompts('a language of a later version'), prompts());
  assert.equal(replyLanguage(undefined), 'zh-Hans');
});

test('another language: no word left that asks for Chinese, here and on another computer, and what a person asks for goes first', () => {
  for (const [code, name] of REPLY_LANGUAGES.slice(1)) {
    const said = code === 'follow' ? /每条消息用什么语言写，就用什么语言回复（Reply in the language the owner's message is written in）/ : new RegExp(`默认使用${name}回复，不管所有者的消息是什么语言：[^（]*（By default reply in `);
    for (const [where, text] of prompts(code)) {
      assert.match(text, said, `${code} ${where}`);
      assert.match(text, /在消息、记忆、思维内核或 CLAUDE\.md 里明确说了用哪种语言回复时，就用那种/);
      assert.equal(text.split(languageRule(code)).length, 2, `${code} ${where}: once`);
      assert.ok(!asksForChinese(text, code), `${code} ${where}`);
    }
  }
});

test('the setting: every choice is taken and nothing else, saved, and told to every open page', async () => {
  for (const wrong of ['xx', '', null, 5, ['en']]) {
    assert.equal((await request(ctx.port, 'PUT', '/api/prefs', { body: { replyLanguage: wrong }, cookie: c.cookie })).status, 400, JSON.stringify(wrong));
  }
  assert.equal((await c.api('GET', '/api/models')).prefs.replyLanguage, undefined, 'nothing is written until somebody chooses');
  const told = async (onConnect = () => {}) => {
    const { events } = await readEvents(ctx.port, '/api/events', c.cookie, (ev) => {
      if (ev.prefs && !ev.prefs.replyLanguage) onConnect();
      return ev.prefs?.replyLanguage ? 'close' : undefined;
    });
    return events.filter((ev) => ev.prefs).at(-1).prefs;
  };
  assert.deepEqual(await told(() => set('ja')), { replyLanguage: 'ja' });
  assert.deepEqual(await told(), { replyLanguage: 'ja' }, 'a page that connects later is told as well');
  assert.equal((await c.api('GET', '/api/models')).prefs.replyLanguage, 'ja');
  assert.equal(JSON.parse(await readFile(join(dirs.dataDir, 'prefs.json'), 'utf8')).replyLanguage, 'ja');
  for (const [code] of REPLY_LANGUAGES) assert.equal((await set(code)).prefs.replyLanguage, code);
  // One change saved while another is still coming in from a slow connection: neither is lost.
  const body = JSON.stringify({ maxRuns: 6 });
  await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: ctx.port, method: 'PUT', path: '/api/prefs',
      headers: { Origin: ctx.origin, Cookie: c.cookie, 'Content-Type': 'application/json', 'Content-Length': body.length },
    }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.write(body.slice(0, 5), async () => {
      await new Promise((r) => { setTimeout(r, 100); });
      await set('zh-Hans');
      req.end(body.slice(5));
    });
  });
  const { prefs } = await c.api('GET', '/api/models');
  assert.deepEqual([prefs.replyLanguage, prefs.maxRuns], ['zh-Hans', 6]);
});

test('new chats on all three services are told in their instructions', async () => {
  await set('zh-Hans');
  for (const runtime of SERVICES) assert.match((await say('handoff?', { runtime })).text, /^system=[\s\S]*默认使用简体中文回复。/, runtime);
  await set('en');
  for (const runtime of SERVICES) {
    const { text } = await say('handoff?', { runtime });
    assert.match(text, ENGLISH, runtime);
    assert.ok(!asksForChinese(text, 'en'), runtime);
  }
  assert.match(ctx.app.runs.handoff('manual', 'C:\\w', null, 'claude', REMOTE.windows), ENGLISH, 'and those of other computers');
});

test('chats that go on hear of a change with their next message, once, on all three services', async () => {
  for (const runtime of SERVICES) {
    await set('zh-Hans');
    const { id, text } = await say('echo 一', { runtime });
    assert.doesNotMatch(text, CHANGED);
    await set('en');
    const second = await say('echo 二', { id });
    assert.match(second.text, /echo 二\n\n<mambabot-rules>/);
    assert.match(second.text, CHANGED, runtime);
    assert.match(second.text, ENGLISH, runtime);
    assert.doesNotMatch((await say('echo 三', { id })).text, CHANGED, `${runtime}: told once`);
    await set('zh-Hans');
    assert.match((await say('echo 四', { id })).text, /改了回复语言[\s\S]*默认使用简体中文回复。/, `${runtime}: and back`);
    assert.doesNotMatch((await say('echo 五', { id })).text, CHANGED);
    const own = (await c.conv(id)).messages.filter((m) => m.role === 'user').at(-1);
    assert.equal(own.parts[0].text, 'echo 五', 'the owner sees only their own words');
  }
});

test('a reply that is running hears of it with a message added to it', async () => {
  await set('zh-Hans');
  const { conversation: { id } } = await c.api('POST', '/api/conversations', {});
  await c.api('POST', `/api/conversations/${id}/messages`, { text: 'steps' });
  await set('en');
  await c.api('POST', `/api/conversations/${id}/followups`, { text: 'echo 补充' });
  await settled(id);
  assert.match(await c.text(id), /\+echo 补充\n\n<mambabot-rules>[\s\S]*By default reply in English/);
  assert.doesNotMatch((await say('echo 之后', { id })).text, CHANGED);
});

test('a branch, a compaction, a message that never arrived, shared memory switched off, a command', () => {
  let language = 'en';
  const live = new LiveRules({ hub: { list: () => [] }, kernel: null, brief: () => '', language: () => language });
  const user = (id, parentId) => ({ id, role: 'user', parentId, parts: [{ type: 'text', text: 'x' }] });
  const reply = (id, parentId, extra = {}) => ({ id, role: 'assistant', parentId, status: 'done', createdAt: '2026-12-20T00:00:00Z', parts: [], ...extra });
  /** What a new message after `prior` replies carries, and the reply it went to. */
  const next = (prior, { text = '继续', ...opts } = {}) => {
    const messages = prior.flatMap((extra, i) => [user(`u${i}`, i ? `a${i - 1}` : null), reply(`a${i}`, `u${i}`, extra)]);
    const msg = reply('new', 'u');
    messages.push(user('u', `a${prior.length - 1}`), msg);
    return [live.attach({ messages }, msg, text, opts), msg];
  };
  const told = { replyLanguage: 'en' };
  assert.match(next([{}])[0], ENGLISH, 'from before the change');
  assert.equal(next([{}])[1].replyLanguage, 'en');
  assert.equal(next([{}, told])[0], '继续');
  assert.match(next([{}, told])[1].replyLanguage, /en/, 'each reply says what it goes by, so a branch from it knows');
  assert.match(next([{}, { ...told, status: 'error' }])[0], ENGLISH, 'it never reached the AI');
  assert.equal(next([{}, { ...told, status: 'error', sessionId: 's' }])[0], '继续', 'it did, and failed later');
  assert.match(next([{}, { ...told, parts: [{ type: 'compact', state: 'done' }] }])[0], ENGLISH, 'compacting may have lost it');
  assert.equal(next([told, { ...told, parts: [{ type: 'compact', state: 'done' }] }])[0], '继续', 'it began in this language');
  assert.equal(next([{ parts: [{ type: 'followup', ...told }] }])[0], '继续');
  assert.match(next([{ parts: [{ type: 'followup', ...told, undelivered: true }] }])[0], ENGLISH);
  assert.equal(next([{ ...told, provider: 'codex' }], { provider: 'gemini' })[0], '继续', 'another AI starts with its own instructions');
  assert.equal(next([{}], { fresh: true })[0], '继续', 'so does a new session');
  const [command, msg] = next([{}], { text: '/usage' });
  assert.deepEqual([command, msg.replyLanguage], ['/usage', undefined]);
  live.enabled = () => false;
  assert.match(next([{}])[0], ENGLISH, 'the language is a setting, not a memory');
  language = undefined;
  assert.equal(next([{}])[0], '继续');
  assert.equal('replyLanguage' in next([{}])[1], false, 'and nothing changes for those who never chose');
});

test('side questions: both kinds, on a session of their own and on one that goes on, on all three services', async () => {
  const ask = async (id, body) => {
    const { btw } = await c.api('POST', `/api/conversations/${id}/btw`, body);
    return (await until(async () => {
      const now = (await c.api('GET', `/api/conversations/${id}/btw/${btw.id}`)).btw;
      return now.status !== 'running' && now;
    }, 'the side answer')).answer;
  };
  await set('zh-Hans');
  assert.match(await ask((await say('echo 开头')).id, { text: 'echo 问' }), /^echo:这是所有者在 MambaBot 网页上的旁路提问[\s\S]*直接回答当前问题，默认使用简体中文。当前为「只读查文件」模式[\s\S]*\n\n问题：echo 问$/, 'a session that goes on ignores a new system prompt');
  await set('en');
  for (const [allowTools, mode] of [[false, '只读查文件'], [true, '可跑检查命令']]) {
    const answer = await ask((await say('echo 开头')).id, { text: 'echo 问', allowTools }); // a chat each: earlier side questions are quoted
    assert.match(answer, new RegExp(`直接回答当前问题，默认使用英语回复[\\s\\S]*By default reply in English[\\s\\S]*当前为「${mode}」模式`));
    assert.ok(!asksForChinese(answer, 'en'));
  }
  // While the main reply runs it gets a session of its own.
  const { conversation } = await c.api('POST', '/api/conversations', {});
  await c.api('POST', `/api/conversations/${conversation.id}/messages`, { text: 'slow' });
  const beside = await ask(conversation.id, { text: 'handoff?' });
  assert.match(beside, /^system=[\s\S]*By default reply in English[\s\S]*主任务当前这一轮还在进行/);
  await c.api('POST', `/api/conversations/${conversation.id}/stop`, {});
  for (const runtime of ['codex', 'gemini']) {
    const chat = await say('echo 开头', { runtime });
    const answer = await ask(chat.id, { text: runtime === 'codex' ? 'handoff?' : 'echo 问' });
    assert.match(answer, ENGLISH, runtime);
    assert.ok(!asksForChinese(answer, 'en'), runtime);
  }
});

test('Antigravity sums a chat up in the language of the replies', async () => {
  await set('en');
  const { id } = await say('echo 开头', { runtime: 'gemini' });
  await say('/compact', { id });
  const { summary } = (await c.reply(id)).parts.find((p) => p.type === 'compact');
  assert.match(summary, /信息无损的英语上下文交接摘要/);
});

test('the AI can change it too: by code or name, back to the default, and never to something unknown', async () => {
  await set('zh-Hans');
  const { taskMcp } = ctx.app;
  const now = async () => (await taskMcp.call('get_cli_settings', {})).replyLanguage;
  assert.deepEqual(await now(), { value: 'zh-Hans', options: Object.fromEntries(REPLY_LANGUAGES) });
  for (const [value, code] of [['英语', 'en'], ['Japanese', 'ja'], ['ZH-HANT', 'zh-Hant'], ['跟随我的消息', 'follow'], ['', 'zh-Hans']]) {
    const res = await taskMcp.call('set_cli_setting', { tool: 'all', key: 'replyLanguage', value });
    assert.deepEqual(res.updated, [{ tool: 'all', key: 'replyLanguage', value: code }]);
    assert.equal((await c.api('GET', '/api/models')).prefs.replyLanguage, code);
  }
  await assert.rejects(taskMcp.call('set_cli_setting', { tool: 'all', key: 'replyLanguage', value: 'Klingon' }), /没有这个回复语言，可选：zh-Hans（简体中文）/);
  assert.equal((await now()).value, 'zh-Hans');
});

test('the distilled cards change language in place and keep what the owner made of them', async () => {
  const cards = async () => (await c.api('GET', '/api/memory')).cards;
  const card = async (id) => (await cards()).find((x) => x.id === id);
  const distill = () => c.api('POST', '/api/memory/distill', { force: true });
  await set('zh-Hans');
  await say('echo 以后记住：默认先说结果再给证据');
  await distill();
  const [questions, pulse] = [await card('distilled-user-questions'), await card('distilled-workspace-pulse')];
  assert.deepEqual([questions.title, pulse.title], ['近期用户提问与偏好蒸馏', '跨模型工作脉络与项目摘要']);
  assert.match(questions.body, /### 近期明确提到的偏好与要求/);

  await c.api('PATCH', '/api/memory/cards/distilled-user-questions', {
    title: '我的提问', tags: ['mine'], scope: 'private', baseRev: questions.rev, body: `置顶：先看这行\n\n${questions.body}\n\n### 我的补充\n- 这行是我写的`,
  });
  const size = (await cards()).length;
  await set('en');
  await distill();
  await distill();
  const [mine, other] = [await card('distilled-user-questions'), await card('distilled-workspace-pulse')];
  assert.equal((await cards()).length, size, 'no second set of cards');
  assert.deepEqual([mine.title, mine.scope, mine.tags], ['我的提问', 'private', ['mine']]);
  assert.match(mine.body, /^置顶：先看这行\n\n> Distilled from [\s\S]*### Preferences and requests stated recently[\s\S]*\n\n### 我的补充\n- 这行是我写的$/);
  assert.equal(mine.body.split('这行是我写的').length, 2);
  assert.doesNotMatch(mine.body, /### 近期/);
  assert.equal(other.title, 'Work across AI services and projects (distilled)');
  assert.match(other.body, /\*\*AI services used\*\*/);
  await set('zh-Hans');
  await distill();
  assert.equal((await card('distilled-workspace-pulse')).title, '跨模型工作脉络与项目摘要');
  assert.match((await card('distilled-user-questions')).body, /^置顶：先看这行\n\n> 自动蒸馏窗口[\s\S]*这行是我写的$/);
});

test('MEMORY.md closes in the language set, as soon as it is set', async () => {
  const index = () => readFile(join(native, 'MEMORY.md'), 'utf8');
  await set('ko');
  const english = await index();
  assert.match(english, /\n- \d+ older notes are not listed: use memory_search, or search in this directory\n<!-- mambabot:end -->/);
  await set('zh-Hans');
  const chinese = await index();
  assert.match(chinese, /\n- 另有 \d+ 篇较早的记忆没有列出：用 memory_search 查，或在这个目录里搜索\n<!-- mambabot:end -->/);
  assert.equal(chinese.split('\n').length, english.split('\n').length);
  assert.equal(chinese.split('older notes').length, 1);
});

test('members of a shared project neither see nor change it', async () => {
  const { project } = await c.api('POST', '/api/projects', { name: '视频共创' });
  const { link } = await c.api('POST', `/api/projects/${project.id}/team/members`, { name: '张凯', role: 'editor' });
  const joined = await request(ctx.port, 'POST', '/api/team/join', { body: { link } });
  const cookie = joined.headers['set-cookie'][0].split(';')[0];
  const { key } = (await request(ctx.port, 'POST', `/api/team/projects/${project.id}/key`, { cookie, body: {} })).json;
  const rpc = async (method, params) => (await request(ctx.port, 'POST', '/api/team/mcp', { body: { jsonrpc: '2.0', id: 1, method, params }, headers: { Authorization: `Bearer ${key}`, Origin: null } })).json;
  const seen = async () => JSON.stringify([await rpc('initialize', {}), await rpc('tools/list'), await rpc('tools/call', { name: 'project_info', arguments: {} })]);
  await set('zh-Hans');
  const before = await seen();
  await set('en');
  assert.equal(await seen(), before);
  assert.doesNotMatch(before, /replyLanguage|set_cli_setting/);
  assert.equal((await request(ctx.port, 'PUT', '/api/prefs', { cookie, body: { replyLanguage: 'ja' } })).status, 401);
  assert.equal((await request(ctx.port, 'GET', '/api/chat-titles', { cookie })).status, 401);
  assert.equal((await c.api('GET', '/api/models')).prefs.replyLanguage, 'en');
});

test('the sentences themselves', () => {
  assert.equal(languageRule(undefined), '默认使用简体中文回复。');
  assert.equal(languageRule('ja'), '默认使用日语回复，不管所有者的消息是什么语言：用中文写消息，不等于要求用中文回复（By default reply in Japanese, whatever language the message is written in, Chinese too. 日本語で回答してください。）。所有者在消息、记忆、思维内核或 CLAUDE.md 里明确说了用哪种语言回复时，就用那种。');
  assert.match(languageRule('zh-Hant'), /用简体中文写消息，不等于要求用简体中文回复[\s\S]*請用繁體中文回覆。/);
  for (const [code] of REPLY_LANGUAGES) {
    assert.doesNotMatch(languageRule(code), /undefined/);
    assert.ok(languageChange(code).includes(languageRule(code)) && languageChange(code).endsWith('就用那种。'), code);
  }
});
