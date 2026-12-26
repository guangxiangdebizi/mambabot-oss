import test from 'node:test';
import assert from 'node:assert/strict';
import { failedConversation } from '../public/conversation-load.js';

globalThis.window = { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
globalThis.requestAnimationFrame = () => 0; // the row of tools is not drawn here
const { initModelPicker, setSelection } = await import('../public/model-picker.js');

const MODELS = [
  { value: 'default', displayName: '默认', description: 'Opus', efforts: ['low', 'high'] },
  { value: 'haiku', displayName: 'Haiku', description: 'Fast', efforts: ['low', 'high'] },
];
const RUNTIME = { id: 'claude', provider: 'claude', name: 'Claude', status: 'ready', models: MODELS, defaultModel: { model: 'default', effort: null } };

/** The picker of a page that shows `conv`; returns what it sends and says. `answer`: what the server does with it. */
function picker(conv, answer = async () => ({})) {
  const sent = [];
  const said = [];
  const control = () => new Proxy({ hidden: true, replaceChildren() {}, setAttribute() {}, append() {} }, { get: (t, k) => t[k] ?? '', set: () => true });
  const state = { conv, runtimes: [RUNTIME], models: MODELS, defaultRuntime: 'claude', prefs: { model: 'default', effort: null }, draftSel: null, projects: [] };
  globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] };
  initModelPicker({
    state, ui: new Proxy({}, { get: () => control() }), toast: (t) => said.push(t), announce() {}, showBanner() {}, isLive: () => false, keepLimit: async () => null,
    api: (path, opts) => { sent.push([path, opts?.body]); return answer(path, opts?.body); },
  });
  return { sent, said, state };
}

test('a chat that could not be read keeps its model: nothing is sent, and the page says why', async () => {
  const conv = failedConversation({ id: 'c1', message: '磁盘忙' });
  const { sent, said, state } = picker(conv);
  assert.equal(await setSelection('default', 'high', 'claude'), false);
  assert.equal(await setSelection('default', null, 'claude', null, 200000), false, 'nor its context limit');
  assert.deepEqual(sent, []);
  assert.equal(state.conv.settings, null);
  assert.match(said[0], /先重试/);
});

test('the same while it is still being read', async () => {
  const { sent } = picker({ id: 'c1', messages: [], settings: null });
  assert.equal(await setSelection('haiku', 'high', 'claude'), false);
  assert.deepEqual(sent, []);
});

test('a chat that is open, and a new one, take the choice', async () => {
  const open = picker({ id: 'c1', messages: [], settings: { provider: 'claude', account: null, model: 'default', effort: null } });
  assert.equal(await setSelection('haiku', 'high', 'claude'), true);
  assert.equal(open.sent[0][1].settings.model, 'haiku');
  const draft = picker(null);
  assert.equal(await setSelection('haiku', 'high', 'claude'), true);
  assert.equal(draft.sent[0][0], '/api/prefs');
});

const chat = (id, model, title = id) => ({ id, title, messages: [], settings: { provider: 'claude', account: null, model, effort: null } });
/** Every request waits in `calls` until the test answers it. */
function waiting(conv) {
  const calls = [];
  const page = picker(conv, () => new Promise((resolve, reject) => calls.push({ resolve, fail: () => reject(new Error('网络断开')) })));
  return { ...page, calls };
}
const ran = (c) => [c.settings.model, c.settings.effort];

test('a change that fails is taken back in the chat it was made in, and nowhere else', async () => {
  const a = chat('a', 'default', '整理清单');
  const b = chat('b', 'haiku');
  const { state, calls, said } = waiting(a);
  const change = setSelection('haiku', 'low', 'claude');
  assert.deepEqual(ran(a), ['haiku', 'low'], 'shown at once');
  state.conv = b;
  calls[0].fail();
  assert.equal(await change, false);
  assert.deepEqual(ran(b), ['haiku', null]);
  assert.deepEqual(ran(a), ['default', null]);
  assert.match(said.at(-1), /「整理清单」的模型选择没有保存/);
  // On the page it was made on it says so plainly.
  const again = setSelection('default', 'low', 'claude');
  calls[1].fail();
  await again;
  assert.deepEqual(ran(b), ['haiku', null]);
  assert.equal(said.at(-1), '保存失败：网络断开');
});

test('of several changes on their way the newest counts, and failing ones go back to what the server has', async () => {
  for (const [first, second, left] of [['fail', 'fail', ['default', null]], ['take', 'fail', ['haiku', 'low']], ['fail', 'take', ['haiku', 'high']]]) {
    for (const order of [[0, 1], [1, 0]]) {
      const a = chat('a', 'default');
      const { calls, said } = waiting(a);
      const both = [setSelection('haiku', 'low', 'claude'), setSelection('haiku', 'high', 'claude')];
      const answer = (i) => ([first, second][i] === 'fail' ? calls[i].fail() : calls[i].resolve({ conversation: { settings: { provider: 'claude', account: null, model: 'haiku', effort: ['low', 'high'][i] } } }));
      for (const i of order) { answer(i); await both[i]; }
      assert.deepEqual(ran(a), left, `${first} ${second} ${order}`);
      if (second === 'take') assert.deepEqual(said, [], 'the choice that counts was saved: nothing to report');
    }
  }
});

test('a message that went out with the choice has settled it: the late failure changes nothing', async () => {
  const a = chat('a', 'default');
  const { calls, said } = waiting(a);
  const change = setSelection('haiku', 'low', 'claude');
  a.settings = { ...a.settings }; // what the server answered to the message (afterStart in app.js)
  calls[0].fail();
  assert.equal(await change, false);
  assert.deepEqual(ran(a), ['haiku', 'low']);
  assert.deepEqual(said, []);
});

test('the choice for new chats fails after a chat was opened, and the other way round', async () => {
  const b = chat('b', 'haiku');
  const draft = waiting(null);
  const change = setSelection('haiku', 'high', 'claude');
  draft.state.conv = b;
  draft.calls[0].fail();
  await change;
  assert.deepEqual(ran(b), ['haiku', null]);
  assert.deepEqual([draft.state.draftSel, draft.state.prefs.model, draft.state.prefs.effort], [null, 'default', null]);
  assert.match(draft.said.at(-1), /^新对话的模型选择没有保存/);
  const a = chat('a', 'default');
  const open = waiting(a);
  const other = setSelection('haiku', 'high', 'claude');
  open.state.conv = null;
  open.calls[0].fail();
  await other;
  assert.deepEqual(ran(a), ['default', null]);
  assert.deepEqual([open.state.draftSel, open.state.prefs.model], [null, 'default']);
});

test('a change saved after another chat was opened is not announced there', async () => {
  const a = chat('a', 'default');
  const b = chat('b', 'default');
  const { state, calls, said } = waiting(a);
  const change = setSelection('haiku', 'low', 'claude');
  state.conv = b;
  calls[0].resolve({ conversation: { settings: { provider: 'claude', account: null, model: 'haiku', effort: 'low' } }, contextMeter: { state: 'ready' } });
  assert.equal(await change, true);
  assert.deepEqual([ran(b), b.contextMeter, said], [['default', null], undefined, []]);
});
