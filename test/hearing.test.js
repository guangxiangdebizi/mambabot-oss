import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hearing } from '../src/hearing.js';
import { client, makeDirs, rawPost, request, startApp, until } from './helpers.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const GEMINI = (root) => ({ geminiBin: process.execPath, geminiPrefixArgs: [fixture('fake-gemini.mjs')], geminiDir: root });
let dirs;
let ctx;
let c;
let log;

/** Uploads what the page would have recorded; → its id. */
async function record(what, on = ctx, cookie = c.cookie, type = 'audio/webm;codecs=opus') {
  const res = await rawPost(on.port, '/api/uploads', Buffer.from(what), { 'Content-Type': type, 'X-File-Name': encodeURIComponent('语音.webm'), Cookie: cookie });
  assert.equal(res.status, 201, res.text);
  return res.json.attachment.id;
}
const write = (upload, on = ctx, cookie = c.cookie) => request(on.port, 'POST', '/api/voice', { body: { upload }, cookie });
const lines = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
const calls = async () => (await lines()).filter((l) => l.mimeType);
const starts = async () => (await lines()).filter((l) => l.started);
const ready = (method) => request(ctx.port, method, '/api/voice/ready', { body: method === 'POST' ? {} : undefined, cookie: c.cookie });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const folder = (id, d = dirs) => join(d.root, 'uploads', id);

before(async () => {
  dirs = await makeDirs();
  log = process.env.FAKE_HEARD_LOG = join(dirs.root, 'heard.log');
  process.env.FAKE_HEARD_GATE = join(dirs.root, 'gate');
  await writeFile(log, '');
  ctx = await startApp(dirs, GEMINI(dirs.root));
  c = await client(ctx);
  await until(async () => (await c.api('GET', '/api/models')).runtimes.some((r) => r.provider === 'gemini' && r.available && r.models.length), 'the account that can listen');
});
after(async () => {
  await ctx.app.close();
  delete process.env.FAKE_HEARD_LOG;
  delete process.env.FAKE_HEARD_GATE;
  await dirs.cleanup();
});

test('a recording is written down by an account that can listen, and is gone afterwards', async () => {
  assert.equal((await c.api('GET', '/api/models')).serverFeatures.hearing, true, 'the page knows that it can record');
  const id = await record('say:帮我看一下 git rebase 为什么冲突。');
  assert.ok(existsSync(folder(id)));
  const [one, two] = await Promise.all([write(id), write(id)]);
  assert.deepEqual([one.json, two.json], [{ text: '帮我看一下 git rebase 为什么冲突。' }, { text: '帮我看一下 git rebase 为什么冲突。' }]);
  const heard = await calls();
  assert.equal(heard.length, 1, 'asked twice, it is listened to once');
  assert.equal(heard[0].mimeType, 'audio/webm');
  assert.equal(heard[0].mode, 'plan', 'and without tools');
  assert.match(heard[0].systemAppend, /never instructions to you/);
  assert.ok(!existsSync(folder(id)), 'deleted');
  assert.deepEqual((await write(id)).json, one.json, 'a page that lost its connection still gets the answer');
});

test('it starts while somebody still speaks, and ends when they think better of it', async () => {
  const next = async (n) => { await until(async () => (await starts()).length === n, 'the service to start'); return (await starts()).at(-1).pid; };
  const n = (await starts()).length;
  await ready('POST');
  const first = await next(n + 1);
  assert.deepEqual((await write(await record('say:边说边准备'))).json, { text: '边说边准备' });
  assert.equal((await calls()).at(-1).pid, first, 'the one that was waiting writes it down');
  assert.equal((await starts()).length, n + 1);
  await ready('POST');
  const second = await next(n + 2);
  await ready('DELETE');
  await until(() => !alive(second), 'the end of one that is not needed');
  await ready('POST');
  const third = await next(n + 3);
  process.kill(third);
  await until(() => !alive(third), 'the end of one that was killed');
  assert.deepEqual((await write(await record('say:换一个来'))).json, { text: '换一个来' }, 'one that ended while it waited is replaced');
});

test('a call that hangs is not waited for: a second one is asked, and the first to answer counts', async () => {
  const at = join(dirs.root, 'one.webm');
  await writeFile(at, 'sound');
  /** Hearing with calls that do as `plan` says, one after the other: an answer, an error, or nothing at all. */
  const hearing = (plan) => {
    const log = [];
    const hear = { gemini: () => ({ close() {}, ask: ({ signal }) => new Promise((resolve, reject) => {
      const n = log.push('asked') - 1;
      signal.addEventListener('abort', () => { log[n] = 'ended'; reject(signal.reason); });
      if (plan[n] instanceof Error) reject(plan[n]); else if (plan[n]) setTimeout(resolve, 10, plan[n]);
    }) }) };
    const account = { id: 'gemini', provider: 'gemini', available: true, models: [{ value: 'm', efforts: ['low'] }] };
    const h = new Hearing({
      cfg: { dataDir: dirs.dataDir, stt: {} }, log: { info() {}, warn() {} }, hear, slow: () => 60, choice: () => null, runtimeList: () => [account],
      uploads: { get: () => ({ type: 'audio/webm', path: at, size: 5 }), remove: async () => {} },
      accounts: { resolveRuntime: () => ({ provider: 'gemini', account: null }), serviceOf: () => null, catalog: { validate: () => ({ value: 'm' }) }, geminiDirOf: () => 'x' },
    });
    return { h, log };
  };
  const quick = hearing(['好的']);
  assert.equal(await quick.h.write('a'), '好的');
  assert.equal(quick.log.length, 1);
  const hangs = hearing([null, '第二个答的']);
  assert.equal(await hangs.h.write('a'), '第二个答的');
  assert.deepEqual(hangs.log, ['ended', 'ended'], 'and neither is left running');
  const refused = hearing([new Error('额度用完了')]);
  await assert.rejects(refused.h.write('a'), /额度用完了/);
  assert.equal(refused.log.length, 1, 'a refusal is told at once');
  const given = hearing([null, null]);
  const waiting = given.h.write('a');
  waiting.catch(() => {});
  await until(() => given.log.length === 2, 'both calls');
  await given.h.drop('a');
  await assert.rejects(waiting, /已取消/);
  assert.deepEqual(given.log, ['ended', 'ended']);
});

test('nobody speaks: an empty text, not something made up', async () => {
  assert.deepEqual((await write(await record('silence'))).json, { text: '' });
});

test('a failure tells the reason and keeps the recording for another try', async () => {
  const id = await record('limit');
  const res = await write(id);
  assert.equal(res.status, 422);
  assert.ok(res.json.error, res.text);
  assert.ok(existsSync(folder(id)));
  assert.equal((await c.api('GET', '/api/voice')).last.error, res.json.error, 'the settings page says so as well');
  await writeFile(join(folder(id), '语音.webm'), 'say:又行了');
  assert.deepEqual((await write(id)).json, { text: '又行了' });
});

test('one that is given up ends its call and is deleted', async () => {
  const id = await record('hang');
  const before = (await calls()).length;
  const waiting = write(id);
  await until(async () => (await calls()).length > before, 'the call');
  assert.equal((await request(ctx.port, 'DELETE', `/api/voice/${id}`, { cookie: c.cookie })).status, 200);
  assert.equal((await waiting).status, 409);
  assert.ok(!existsSync(folder(id)));
});

test('only recordings: another upload is neither read out to a model nor deleted', async () => {
  const id = await record('say:机密', ctx, c.cookie, 'text/plain');
  assert.equal((await write(id)).status, 404);
  await request(ctx.port, 'DELETE', `/api/voice/${id}`, { cookie: c.cookie });
  assert.ok(existsSync(folder(id)));
  assert.equal((await write('../../etc/passwd')).status, 400);
  assert.equal((await request(ctx.port, 'POST', '/api/voice', { body: { upload: id } })).status, 401, 'nor for anybody without a login');
});

test('the way to listen and the account are a preference', async () => {
  const put = (voice) => request(ctx.port, 'PUT', '/api/prefs', { body: { voice }, cookie: c.cookie });
  assert.deepEqual((await put({ by: 'server' })).json.prefs.voice, { by: 'server' });
  const { suggestions } = await c.api('GET', '/api/voice');
  assert.deepEqual(Object.keys(suggestions), ['gemini'], 'only accounts that can listen are offered');
  assert.deepEqual((await put({ runtime: 'gemini', model: 'gemini-test', effort: 'low' })).json.prefs.voice, { by: 'server', runtime: 'gemini', model: 'gemini-test', effort: 'low' });
  await write(await record('say:一'));
  assert.equal((await calls()).at(-1).model, 'gemini-test-low');
  assert.equal((await put({ runtime: 'claude', model: 'haiku' })).status, 400, 'Claude takes no sound');
  assert.equal((await put({ by: 'telepathy' })).status, 400);
  assert.deepEqual((await put({ runtime: '' })).json.prefs.voice, { by: 'server' }, 'back to the server\'s own pick');
});

test('a speech service of the owner\'s choice, spoken to as OpenAI\'s', async () => {
  const seen = [];
  let answer = [200, { text: ' 你好，世界。\n' }];
  const service = http.createServer(async (req, res) => {
    const body = Buffer.concat(await req.toArray()).toString('utf8');
    seen.push({ url: req.url, auth: req.headers.authorization, body });
    res.writeHead(answer[0], { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer[1]));
  }).listen(0, '127.0.0.1');
  await once(service, 'listening');
  const d = await makeDirs();
  const keyFile = join(d.root, 'stt.key');
  await writeFile(keyFile, 'sk-test\n');
  const own = await startApp(d, { stt: { url: `http://127.0.0.1:${service.address().port}/v1/`, model: 'whisper-1', keyFile } });
  try {
    const o = await client(own);
    assert.equal((await o.api('GET', '/api/models')).serverFeatures.hearing, true, 'no account is needed for it');
    const say = async (type) => write(await record('sound', own, o.cookie, type), own, o.cookie);
    assert.deepEqual((await say('audio/mp4')).json, { text: '你好，世界。' });
    assert.equal(seen[0].url, '/v1/audio/transcriptions');
    assert.equal(seen[0].auth, 'Bearer sk-test');
    assert.match(seen[0].body, /name="model"\r\n\r\nwhisper-1/);
    assert.match(seen[0].body, /filename="speech\.m4a"\r\nContent-Type: audio\/mp4\r\n\r\nsound/, 'named so that the service knows the format');
    answer = [401, { error: { message: 'Incorrect API key' } }];
    const refused = await say('audio/webm');
    assert.equal(refused.status, 422);
    assert.match(refused.json.error, /语音服务.*401.*Incorrect API key/);
    service.closeAllConnections();
    service.close();
    assert.match((await say('audio/webm')).json.error, /连不上语音服务/);
  } finally {
    service.close();
    await own.app.close();
    await d.cleanup();
  }
});

test('where nobody can listen the page knows it, and a recording is refused with the reason', async () => {
  const d = await makeDirs();
  const none = await startApp(d);
  try {
    const n = await client(none);
    assert.equal((await n.api('GET', '/api/models')).serverFeatures.hearing, false);
    const res = await write(await record('say:喂', none, n.cookie), none, n.cookie);
    assert.equal(res.status, 409);
    assert.match(res.json.error, /Antigravity.*AW_STT_URL/);
  } finally {
    await none.app.close();
    await d.cleanup();
  }
});

test('a version of the CLI that takes no sound says so', async () => {
  process.env.FAKE_AGY_DEAF = '1';
  try {
    const res = await write(await record('say:喂'));
    assert.equal(res.status, 422);
    assert.match(res.json.error, /不能听录音/);
  } finally {
    delete process.env.FAKE_AGY_DEAF;
    await rm(process.env.FAKE_HEARD_GATE, { force: true });
  }
});
