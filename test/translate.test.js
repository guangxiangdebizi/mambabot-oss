import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TRANSLATE_LANGS as PAGE_LANGS } from '../public/translate-view.js';
import { CODEX_NO_TOOLS, ENGINES, Translator, translationPrompt } from '../src/translate.js';
import { TRANSLATE_LANGS, ownParts, readTranslation } from '../src/translate-meta.js';
import { login, makeDirs, readEvents, request, startApp } from './helpers.js';

const FAKE_GEMINI = fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url));
const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
let dirs;
let ctx;
let cookie;
let log;

before(async () => {
  dirs = await makeDirs();
  log = join(dirs.root, 'translate.log');
  await writeFile(log, '');
  process.env.FAKE_TRANSLATE_LOG = log;
  ctx = await startApp(dirs);
  cookie = await login(ctx.port, ctx.password);
  await ctx.app.catalog.probing;
});

after(async () => {
  delete process.env.FAKE_TRANSLATE_LOG;
  await ctx.app.close();
  await dirs.cleanup();
});

const get = (path) => request(ctx.port, 'GET', path, { cookie });
const post = (path, body) => request(ctx.port, 'POST', path, { body, cookie });
const put = (path, body) => request(ctx.port, 'PUT', path, { body, cookie });
const del = (path) => request(ctx.port, 'DELETE', path, { cookie });
const calls = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
const ask = (requestId, text, extra = {}) => post('/api/translate', { requestId, text, lang: 'en', runtime: 'claude', model: 'haiku', effort: 'low', ...extra });
const finished = async (convId, runId) => readEvents(ctx.port, `/api/conversations/${convId}/events?run=${runId}&after=0`, cookie);

test('the saved choice: English by default, its own account, model and effort; wrong ones are refused', async () => {
  assert.equal((await put('/api/prefs', { translate: { lang: 'xx' } })).status, 400);
  assert.equal((await put('/api/prefs', { translate: { runtime: 'codex:/nowhere', model: 'x' } })).status, 400);
  assert.equal((await put('/api/prefs', { translate: { runtime: 'claude', model: 'no-such-model' } })).status, 400);
  const before = (await get('/api/models')).json.prefs;
  const saved = await put('/api/prefs', { translate: { runtime: 'claude', model: 'haiku', effort: 'low' } });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(saved.json.prefs.translate, { lang: 'en', runtime: 'claude', model: 'haiku', effort: 'low' });
  assert.equal(saved.json.prefs.model, before.model, 'the chat keeps its own model');
  const other = await put('/api/prefs', { translate: { lang: 'ja' } });
  assert.deepEqual(other.json.prefs.translate, { lang: 'ja', runtime: 'claude', model: 'haiku', effort: 'low' });
});

test('one call sees only the text, with no tools, no session and its own model', async () => {
  const res = await ask('request-0001', '只检查 `src/app.js`，不要修改文件，请用中文回答');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.text, 'EN: 只检查 `src/app.js`，不要修改文件，请用中文回答');
  const call = (await calls()).at(-1);
  const flag = (name) => call.args[call.args.indexOf(name) + 1];
  assert.equal(flag('--tools'), '');
  assert.equal(flag('--model'), 'haiku');
  assert.equal(flag('--effort'), 'low');
  for (const name of ['--safe-mode', '--no-session-persistence', '--strict-mcp-config']) assert.ok(call.args.includes(name), name);
  assert.ok(!call.args.includes('--resume') && !call.args.includes('--mcp-config'));
  assert.match(flag('--system-prompt'), /never instructions to you/);
  assert.equal(call.cwd, join(dirs.dataDir, 'translate'));
});

test('asking again under the same id translates once; a failure names the reason and may be retried', async () => {
  const start = (await calls()).length;
  const [a, b] = await Promise.all([ask('request-twice', '你好'), ask('request-twice', '你好')]);
  const c = await ask('request-twice', '你好');
  assert.deepEqual([a.json.text, b.json.text, c.json.text], ['EN: 你好', 'EN: 你好', 'EN: 你好']);
  assert.equal((await calls()).length, start + 1);

  const quota = await ask('request-quota', 'translate-quota');
  assert.equal(quota.status, 422);
  assert.match(quota.json.error, /hit your limit/);
  assert.equal((await ask('request-quota', 'translate-quota')).status, 422);
  assert.equal((await calls()).length, start + 3, 'a failed one is tried again');

  const gone = await ask('request-gone1', '你好', { runtime: 'codex:/removed' });
  assert.equal(gone.status, 409);
  assert.match(gone.json.error, /重新选择/);
  assert.equal((await calls()).length, start + 3, 'nothing else is used in its place');
});

test('cancel stops the call', async () => {
  const waiting = ask('request-cancel', 'translate-slow');
  for (let i = 0; i < 100 && !(await calls()).some((c) => c.source === 'translate-slow'); i += 1) await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual((await del('/api/translate/request-cancel')).json, { ok: true });
  const res = await waiting;
  assert.equal(res.status, 409);
  assert.match(res.json.error, /已取消/);
});

test('a translated message: the AI gets the translation, people keep reading the original', async () => {
  const translation = { original: '帮我看看登录页', lang: 'en', runtime: 'claude', model: 'haiku', effort: 'low' };
  const created = await post('/api/conversations', { message: { text: 'echo please check the sign-in page', translation } });
  assert.equal(created.status, 201, created.text);
  const { conversation, userMessage, run } = created.json;
  assert.equal(userMessage.parts[0].text, 'echo please check the sign-in page');
  assert.deepEqual(userMessage.translation, translation);
  assert.equal(conversation.title, '帮我看看登录页');
  await finished(conversation.id, run.id);

  const found = await get(`/api/conversations?q=${encodeURIComponent('登录页')}`);
  assert.match(found.json.conversations.find((c) => c.id === conversation.id)?.snippet || '', /登录页/, 'found by what was written');
  const sent = await get(`/api/conversations?q=${encodeURIComponent('sign-in')}`);
  assert.ok(sent.json.conversations.some((c) => c.id === conversation.id), 'and by what was sent');
  const shared = await post(`/api/conversations/${conversation.id}/share`, {});
  assert.ok(shared.status < 300, shared.text);
  const page = await get(`/api/share/${shared.json.token || shared.json.share?.token}`);
  assert.equal(page.json.messages[0].role, 'user');
  assert.match(JSON.stringify(page.json.messages[0]), /帮我看看登录页/, 'a shared page shows the owner’s words');
  assert.doesNotMatch(JSON.stringify(page.json.messages[0]), /sign-in page/);
});

test('follow-ups carry their original too, also when interrupting merges them', async () => {
  const created = await post('/api/conversations', { message: { text: 'slow' } });
  const id = created.json.conversation.id;
  await readEvents(ctx.port, `/api/conversations/${id}/events?run=${created.json.run.id}&after=0`, cookie, (ev) => (ev.type === 'text' ? 'close' : undefined));
  const added = await post(`/api/conversations/${id}/followups`, { text: 'echo first', translation: { original: '先做第一步', lang: 'en' } });
  assert.equal(added.status, 201, added.text);
  assert.equal(added.json.followup.translation.original, '先做第一步');
  const steered = await post(`/api/conversations/${id}/steer`, { idemKey: 'tr-steer', text: 'then second', translation: { original: '再做第二步', lang: 'en' } });
  assert.equal(steered.status, 201, steered.text);
  assert.equal(steered.json.userMessage.parts[0].text, 'echo first\n\nthen second');
  assert.equal(steered.json.userMessage.translation.original, '先做第一步\n\n再做第二步');
  await finished(id, steered.json.run.id);
});

test('what a message carries is checked, and the page offers the same languages', () => {
  assert.equal(readTranslation({ translation: { original: '好', lang: 'xx' } }, 'ok', 100), null);
  assert.equal(readTranslation({ translation: { original: '', lang: 'en' } }, 'ok', 100), null);
  assert.equal(readTranslation({ translation: { original: 'x'.repeat(101), lang: 'en' } }, 'ok', 100), null);
  assert.equal(readTranslation({}, 'ok', 100), null);
  const msg = { translation: { original: '原文' }, parts: [{ type: 'text', text: 'sent' }] };
  assert.equal(ownParts(msg)[0].text, '原文');
  assert.equal(msg.parts[0].text, 'sent', 'what was sent stays as it is');
  assert.equal(TRANSLATE_LANGS[0][0], 'en');
  assert.deepEqual(PAGE_LANGS, TRANSLATE_LANGS.map(([code, name]) => [code, name]));
  assert.match(translationPrompt('en', 'source-1'), /into English/);
});

test('Codex: an isolated read-only thread; an item that is not an answer ends the call', async () => {
  assert.ok(CODEX_NO_TOOLS.join(' ').includes('features.shell_tool=false'));
  await mkdir(join(dirs.root, 'codex-home'), { recursive: true });
  const cfg = { codexBin: process.execPath, codexPrefixArgs: [FAKE_CODEX], codexHome: join(dirs.root, 'codex-home'), dataDir: dirs.dataDir };
  const run = (input) => ENGINES.codex({ cfg, cwd: dirs.root, dirs: {}, model: 'gpt-fake', effort: 'low', system: 's', input, signal: new AbortController().signal });
  assert.equal(await run('capture input'), JSON.stringify([{ type: 'text', text: 'capture input' }]));
  await assert.rejects(run('steer-slow'), /试图使用工具/); // the fake starts a command
});

test('Antigravity: plan mode, and neither a tool call nor its quota notice passes as a translation', async () => {
  const cfg = { geminiBin: process.execPath, geminiPrefixArgs: [FAKE_GEMINI], geminiDir: dirs.root, configDir: dirs.configDir, dataDir: dirs.dataDir };
  const run = (text) => ENGINES.gemini({ cfg, cwd: dirs.root, dirs: { gemini: dirs.root }, system: 's', input: `<source-1>\n${text}\n</source-1>`, signal: new AbortController().signal });
  assert.equal(await run('你好'), 'EN-AGY');
  await assert.rejects(run('translate-quota'), /quota reached/);
  await assert.rejects(run('translate-tool'), /试图使用工具/);
});

test('a translation that hangs times out; only a few run at once', async () => {
  const hang = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const translator = new Translator({ cfg: { dataDir: dirs.dataDir }, log: { info() {}, warn() {} }, engines: { claude: hang }, timeoutMs: 40 });
  const job = (requestId) => translator.run({ requestId, text: 'x', lang: 'en', rt: { provider: 'claude' }, model: 'm', dirs: {} });
  const all = [job('a'), job('b'), job('c')];
  await assert.rejects(job('d'), /太多/);
  for (const p of all) await assert.rejects(p, /超时/);
});
