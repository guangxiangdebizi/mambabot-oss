import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { createSteerRoutes } from '../src/routes-steer.js';
import { SideQuestions } from '../src/sidequestion.js';

// Exercise the route and both protocol clients without starting a CLI or opening a socket.
async function ask(provider, { status = 'done', turn = 'prior', tip = 'a', account = 'local',
  expire = false, advance = false, reuse = false, cwd = '/project' } = {}) {
  const calls = [];
  const prior = { id: 'a', role: 'assistant', parentId: 'u', provider, account, status, cwd,
    parts: [{ type: 'text', text: 'visible answer' }],
    ...(provider === 'codex' ? { codexPersistent: true, codexThreadId: 'main', codexTurnId: turn }
      : { geminiPersistent: true, geminiSessionId: 'main' }) };
  const key = provider + ':main';
  const conv = { id: 'chat', leafId: 'a', tips: { [key]: tip }, messages: [
    { id: 'u', role: 'user', parentId: null, parts: [{ type: 'text', text: 'visible request' }] }, prior,
    { id: 'sibling', role: 'assistant', parentId: 'u', parts: [{ type: 'text', text: 'hidden sibling' }] },
  ] };
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const emit = obj => child.stdout.write(JSON.stringify(obj) + '\n');
    child.stdin.on('data', data => {
      const { method, params, id } = JSON.parse(data);
      calls.push({ method, params });
      if (method === 'initialized') return;
      if (method === 'initialize') {
        if (advance) {
          conv.messages.push({ id: 'later', role: 'user', parentId: 'a', parts: [{ type: 'text', text: 'later message' }] });
          conv.leafId = conv.tips[key] = 'later';
        }
        emit({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: true } } } });
      } else if (method.endsWith('/fork') && expire) {
        emit({ id, error: { code: -32004, message: 'expired' } });
      } else if (method === 'thread/start' || method === 'thread/fork') {
        emit({ id, result: { thread: { id: reuse ? 'main' : 'side' } } });
      } else if (method === 'turn/start') {
        emit({ id, result: { turn: { id: 'side-turn' } } });
        emit({ method: 'turn/completed', params: { threadId: params.threadId, turn: { status: 'completed' } } });
      } else if (method === 'session/new' || method === 'session/fork') {
        emit({ id, result: { sessionId: reuse ? 'main' : 'side' } });
      } else if (method === 'session/prompt') emit({ id, result: { stopReason: 'end_turn' } });
      else assert.fail('unexpected RPC ' + method);
    });
    return child;
  };
  const side = new SideQuestions({ cfg: { codexSpawn: spawn, geminiSpawn: spawn }, log: { info() {}, warn() {} } });
  const done = Promise.withResolvers();
  side.onUpdate = (_conv, entry, final) => { if (final) done.resolve(entry); };
  const routes = createSteerRoutes({
    side, runs: { isRunning: () => false }, store: { async saveNow() {} },
    runtimeOf: () => ({ provider, account: 'local' }), featuresOf: () => ({ btw: true }),
    resolveRuntime: () => true, catalog: { find: () => null }, getPrefs: () => ({}), selection: () => ({}),
    cwdOf: () => '/project', dirOf: () => null, geminiDirOf: () => null,
  });
  const req = Readable.from([Buffer.from(JSON.stringify({ text: 'side question' }))]);
  req.headers = { 'content-type': 'application/json' };
  const res = { writeHead(status) { assert.equal(status, 202); }, end() {} };
  await routes.postSideQuestion(req, res, conv);
  const entry = await done.promise;
  if (reuse) {
    assert.equal(entry.status, 'error');
    assert.ok(!calls.some(c => ['turn/start', 'session/prompt', 'session/set_model', 'session/set_mode'].includes(c.method)));
    return;
  }
  assert.equal(entry.status, 'done', entry.error);
  assert.equal(entry.anchorId, 'a');
  const prompt = calls.find(c => c.method === 'turn/start' || c.method === 'session/prompt').params;
  assert.equal(prompt.threadId ?? prompt.sessionId, 'side');
  const text = (prompt.input ?? prompt.prompt)[0].text;
  assert.match(text, /side question$/);
  assert.doesNotMatch(text, /hidden sibling|later message/);
  return { text, fork: calls.find(c => c.method.endsWith('/fork'))?.params };
}

for (const provider of ['codex', 'gemini']) {
  test(provider + ' /btw: refuse to send on a fork returning the primary id', () => ask(provider, { reuse: true }));

  test(provider + ' /btw: native fork keeps the prompt free of duplicate main history', async () => {
    const { text, fork } = await ask(provider);
    assert.equal(fork.threadId ?? fork.sessionId, 'main');
    assert.doesNotMatch(text, /visible request|visible answer/);
    if (provider === 'codex') assert.equal(fork.lastTurnId, 'prior');
  });

  test(provider + ' /btw: stopped and foreign sessions use only visible history', async () => {
    for (const opts of [{ status: 'stopped' }, { account: 'other' }]) {
      const { text, fork } = await ask(provider, opts);
      assert.equal(fork, undefined);
      assert.match(text, /visible request[\s\S]+visible answer/);
    }
  });
}

test('Codex /btw: expired fork falls back to the original branch even if the chat advances', async () => {
  const { text, fork } = await ask('codex', { expire: true, advance: true });
  assert.equal(fork.lastTurnId, 'prior');
  assert.match(text, /visible request[\s\S]+visible answer/);
});

test('Codex /btw: an older branch requires a turn id even if the tip moved during initialization', async () => {
  for (const opts of [{ tip: 'sibling' }, { advance: true }]) {
    const { text, fork } = await ask('codex', { ...opts, turn: null });
    assert.equal(fork, undefined);
    assert.match(text, /visible request[\s\S]+visible answer/);
  }
  const { fork } = await ask('codex', { tip: 'sibling' });
  assert.equal(fork.lastTurnId, 'prior');
});

test('Gemini /btw: changing project directory invalidates the native session', async () => {
  const { text, fork } = await ask('gemini', { cwd: '/old-project' });
  assert.equal(fork, undefined);
  assert.match(text, /visible request[\s\S]+visible answer/);
});

test('Gemini /btw: a moving tip falls back to the original visible branch', async () => {
  const { text, fork } = await ask('gemini', { advance: true });
  assert.equal(fork, undefined);
  assert.match(text, /visible request[\s\S]+visible answer/);
});
