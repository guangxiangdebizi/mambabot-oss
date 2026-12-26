// The parts of the page that decide where a message goes and what is asked first, without a browser
// (the rest: scripts/e2e-webhook-agent.mjs).
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { TEXT_SLOT, quoteSlots, stringsIn, swapStrings } from '../public/json-slots.js';
import { runtimeIdOf } from '../public/runtime-id.js';
import { cleanTemplate, fillTemplate } from '../src/json-template.js';
import { AGENT_PROVIDER, PROVIDERS, idOfRuntime } from '../src/runtimes.js';

const disk = new Map();
globalThis.localStorage = { getItem: (k) => disk.get(k) ?? null, setItem: (k, v) => disk.set(k, String(v)), removeItem: (k) => disk.delete(k) };
globalThis.window = { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
globalThis.requestAnimationFrame = () => 0;
globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] };
const { createOutbox } = await import('../public/outbox.js');
const { currentRuntime, currentSel, initModelPicker, modelsOf, setSelection } = await import('../public/model-picker.js');
beforeEach(() => disk.clear());

test('the page and the server name what a chat or a task is bound to alike', () => {
  for (const provider of [...PROVIDERS, AGENT_PROVIDER]) {
    for (const at of [{}, { account: null }, { account: '/home/x/.second' }, { machine: 'office-pc' }]) {
      assert.equal(runtimeIdOf({ provider, ...at }), idOfRuntime({ provider, ...at }), JSON.stringify({ provider, ...at }));
    }
  }
  assert.equal(runtimeIdOf(null), null);
});

const SAMPLE = '{\n  "msg_type": "text",\n  "ids": [1803656458590212345, 1.50],\n  "content": { "title": "日报 \\"周五\\"", "text": "请填写内容" },\n  "at": ["张三", {"note": ""}]\n}';

test('every text of a pasted sample can give way to the message, the rest stays as it was typed', () => {
  assert.deepEqual(stringsIn(SAMPLE).map((s) => s.name), ['msg_type', 'content.title', 'content.text', 'at.0', 'at.1.note']);
  for (const { name, literal } of stringsIn(SAMPLE)) {
    const made = swapStrings(SAMPLE, { [name]: TEXT_SLOT });
    assert.equal(made.replace(TEXT_SLOT, () => literal), SAMPLE);
    assert.equal(cleanTemplate(made), made, 'the server keeps it like that');
    const sent = fillTemplate(made, '说 "好"\n第二行');
    assert.ok(sent.includes('1803656458590212345') && sent.includes('"说 \\"好\\"\\n第二行"'), sent);
  }
  assert.equal(stringsIn('{"a": '), null);
  const typed = '{"q": {{ text }}, "note": "{{text}} 不变"}';
  assert.deepEqual(stringsIn(quoteSlots(typed)).map((s) => s.slot), [true, true], 'typed without quotes as well');
  assert.equal(quoteSlots(typed), cleanTemplate(typed));
});

/** A server that wants a message confirmed first; `log` holds what it was sent. */
function asking(log) {
  const question = { shown: 'a1@r1', label: '飞书 · 公司 · 日报', host: 'x.feishu.cn', text: '你好', again: false };
  return async (_path, { body }) => {
    log.push(body);
    if (body.confirmed === question.shown) return { ok: true };
    throw Object.assign(new Error('发给「飞书 · 公司 · 日报」之前要先确认'), { status: 409, data: { confirmSend: question } });
  };
}

test('what the server wants confirmed is put to the owner, and the same message goes once more', async () => {
  const log = [];
  const asked = [];
  const deliver = createOutbox(asking(log), { ask: async (q) => { asked.push(q.label); return { confirmed: q.shown, dontAskAgain: true }; } });
  assert.deepEqual(await deliver('/api/conversations/c1/messages', { text: '你好' }), { ok: true });
  assert.deepEqual(asked, ['飞书 · 公司 · 日报']);
  assert.equal(log[0].clientId, log[1].clientId, 'one message, so it cannot count twice');
  assert.deepEqual([log.length, log[1].confirmed, log[1].dontAskAgain], [2, 'a1@r1', true]);
});

test('thinking better of it sends nothing and is no error', async () => {
  const log = [];
  const deliver = createOutbox(asking(log), { ask: async () => null });
  await assert.rejects(deliver('/api/conversations/c1/messages', { text: '你好' }), { status: 409, declined: true });
  assert.equal(log.length, 1);
});

test('a message an earlier page was sending is not asked about out of the blue: its text goes back', async () => {
  disk.set('aw.outbox', JSON.stringify({ m1: { path: '/api/conversations/c1/messages', body: { text: '你好' }, draft: { key: 'c:c1', text: '你好', files: [] }, at: Date.now() - 6 * 60 * 1000 } }));
  const log = [];
  const back = [];
  await createOutbox(asking(log), { ask: () => assert.fail('nobody asked for this') }).resume({ sent: () => assert.fail('it was not sent'), back: (draft) => back.push(draft.text) });
  assert.deepEqual([back, log.length, disk.has('aw.outbox')], [['你好'], 1, false]);
});

const CLAUDE = { id: 'claude', provider: 'claude', name: 'Claude', available: true, models: [{ value: 'default', displayName: '默认', description: 'Opus', efforts: [] }], defaultModel: { model: 'default', effort: null } };
const AGENT = {
  id: 'webhook:a1', provider: 'webhook', account: 'a1', name: '飞书 · 公司 · 日报', short: '日报', available: true, agent: { platform: '飞书', org: '公司' },
  features: { standard: false }, models: [{ value: 'a1', resolvedModel: 'a1', displayName: '日报', description: '', efforts: [] }], defaultModel: { model: 'a1', effort: null },
};

/** The picker of a page that shows `conv` (null: a new chat); returns its state and what it sends. */
function picker(conv, runtimes = [CLAUDE, AGENT]) {
  const sent = [];
  const control = () => new Proxy({ hidden: true, replaceChildren() {}, setAttribute() {}, append() {} }, { get: (t, k) => t[k] ?? '', set: () => true });
  const state = { conv, runtimes, models: CLAUDE.models, defaultRuntime: 'claude', prefs: { model: 'default', effort: null }, draftSel: null, projects: [] };
  initModelPicker({
    state, ui: new Proxy({}, { get: () => control() }), toast() {}, announce() {}, showBanner() {}, isLive: () => false, keepLimit: async () => null,
    api: async (path, opts) => { sent.push([opts?.method, path, opts?.body?.runtime ?? opts?.body?.settings?.runtime]); return {}; },
  });
  return { state, sent };
}

test('an agent is picked for one chat: never the default, and still the one while that chat is being created', async () => {
  const { state, sent } = picker(null);
  assert.notEqual(await setSelection('a1', null, 'webhook:a1'), false);
  assert.deepEqual([currentRuntime(), currentSel().model, state.defaultRuntime, state.prefs.model], ['webhook:a1', 'a1', 'claude', 'default']);
  assert.deepEqual(sent, [], 'what new chats start with is not touched');
  state.conv = { id: null, pending: true, settings: null, messages: [] }; // sent, and not answered yet
  assert.deepEqual([currentRuntime(), currentSel().model], ['webhook:a1', 'a1'], 'or the message would go to the default service');
});

test('one that was removed leaves its place empty, for a chat and for one not begun', () => {
  const settings = { provider: 'webhook', account: 'a1', model: 'a1' };
  for (const conv of [{ id: 'c1', settings, messages: [] }, null]) {
    const { state } = picker(conv, [CLAUDE]);
    if (!conv) state.draftSel = { runtime: 'webhook:a1', model: 'a1' };
    assert.equal(currentRuntime(), 'webhook:a1');
    assert.deepEqual([modelsOf(), currentSel().model], [[], null], 'nothing to send with');
  }
});
