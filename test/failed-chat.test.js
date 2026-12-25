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

/** The picker of a page that shows `conv`; returns what it sends and says. */
function picker(conv) {
  const sent = [];
  const said = [];
  const control = () => new Proxy({ hidden: true, replaceChildren() {}, setAttribute() {}, append() {} }, { get: (t, k) => t[k] ?? '', set: () => true });
  const state = { conv, runtimes: [RUNTIME], models: MODELS, defaultRuntime: 'claude', prefs: { model: 'default', effort: null }, draftSel: null, projects: [] };
  globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] };
  initModelPicker({
    state, ui: new Proxy({}, { get: () => control() }), toast: (t) => said.push(t), announce() {}, showBanner() {}, isLive: () => false, keepLimit: async () => null,
    api: async (path, opts) => { sent.push([path, opts?.body]); return {}; },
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
