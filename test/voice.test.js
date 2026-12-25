import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Dictation, heard } from '../public/dictation.js';

const result = (transcript, isFinal = true, confidence = 0.9) => Object.assign([{ transcript, confidence }], { isFinal });
const hear = (d, results, single = true, now = d.value) => { d.hear(results, single, now); return d.value; };

/* ---------- a page with a composer and a recogniser that does what it is told ---------- */

const listeners = {};
const node = () => ({ classList: { toggle() {}, remove() {} }, dataset: {}, textContent: '', append() {}, setAttribute() {}, addEventListener() {}, replaceChildren(...n) { this.textContent = n.map((x) => x.textContent).join(''); } });
const said = node();
const input = {
  value: '', selectionStart: 0, selectionEnd: 0, readOnly: false, scrollHeight: 0,
  setSelectionRange(a, b) { document.activeElement = this; this.selectionStart = a; this.selectionEnd = b; },
  focus() { document.activeElement = this; }, dispatchEvent() {},
};
let coarse = true;
globalThis.window = globalThis;
const later = globalThis.setTimeout;
globalThis.setTimeout = (...a) => { const t = later(...a); t.unref(); return t; }; // a toast's timer holds nothing up
globalThis.isSecureContext = true;
globalThis.requestAnimationFrame = () => 1;
globalThis.matchMedia = () => ({ get matches() { return coarse; }, addEventListener() {}, removeEventListener() {} });
globalThis.document = {
  activeElement: null, visibilityState: 'visible', documentElement: { lang: 'zh-CN', dataset: {} },
  getElementById: (id) => ({ input, toast: said })[id] || null,
  createElement: node, addEventListener: (type, fn) => { listeners[type] = fn; },
};
const recs = [];
globalThis.webkitSpeechRecognition = class {
  constructor() { recs.push(this); }
  start() { if (this.constructor.broken) throw new Error('InvalidStateError'); this.running = true; }
  stop() { this.stopped = true; }
  abort() { this.running = false; }
  say(...results) { this.onresult?.({ resultIndex: results.length - 1, results }); }
  finish() { this.running = false; this.onend?.(); }
  fail(error) { this.onerror?.({ error }); this.finish(); }
};
const { getWidgetState, runWidget } = await import('../public/widget-registry.js');
const { stopVoice } = await import('../public/voice.js');
const tap = () => runWidget('voice');
const rec = () => recs.at(-1);
const listening = () => Boolean(getWidgetState('voice').active);

beforeEach(() => {
  stopVoice();
  recs.length = 0;
  coarse = true;
  said.textContent = '';
  document.activeElement = null;
  Object.assign(input, { value: '', selectionStart: 0, selectionEnd: 0, readOnly: false });
});

/* ---------- the words ---------- */

test('Android: results that repeat the ones before them count once', () => {
  const growing = [result('今天', true, 0), result('今天天气', true, 0), result('今天天气很好', true)];
  assert.equal(heard(growing, true), '今天天气很好');
  assert.equal(heard(growing, false), '今天天气很好', 'also where a phone was taken for a desktop');
  assert.equal(heard([result('你好', true, 0), result('你好', true, 0)], false), '你好');
});

test('a desktop: what was said twice is there twice, and pauses do not lose a word', () => {
  assert.equal(heard([result('好的'), result('好的'), result('好的明白', false)]), '好的好的好的明白');
});

test('goes in at the caret, and only what comes later is added to a text that was changed or sent', () => {
  const d = new Dictation('前后', 1);
  assert.equal(hear(d, [result('中', false)]), '前中后');
  assert.equal(hear(d, [result('中间', false)]), '前中间后');
  assert.equal(hear(d, [result('中间的话', false)], true, '前中间后。'), '前中间后。的话');
  const sent = new Dictation('', 0);
  hear(sent, [result('第一句', false)]);
  assert.equal(hear(sent, [result('第一句', true)], true, ''), '', 'sent: its final version does not come back');
  assert.equal(hear(sent, [result('第一句'), result('第二句', false)], false), '第二句');
});

test('rounds follow each other; English gets its space', () => {
  const d = new Dictation('', 0);
  hear(d, [result('hello world')]);
  d.nextRound();
  assert.equal(hear(d, [result('how are you')]), 'hello world how are you');
  d.nextRound();
  assert.equal(hear(d, [result('你好')]), 'hello world how are you你好');
});

/* ---------- the button ---------- */

test('on a phone: one utterance at a time, going on while there is speech, ending in silence', () => {
  tap();
  assert.equal(rec().continuous, false);
  rec().onstart();
  rec().say(result('打开', false));
  rec().say(result('打开门'));
  rec().say(result('打开门')); // Android reports the final one again
  rec().finish();
  assert.equal(recs.length, 2, 'listens on');
  rec().say(result('再关上'));
  rec().finish();
  assert.equal(input.value, '打开门再关上');
  assert.ok(listening());
  rec().fail('no-speech');
  assert.equal(recs.length, 3, 'silence ends it');
  assert.ok(!listening());
  assert.equal(said.textContent, '', 'without a word, as something was heard');
  assert.equal(document.activeElement, null, 'and without opening the keyboard');
  tap();
  assert.equal(recs.length, 4, 'and it can be tapped again');
});

test('a recogniser that ends at once is not started over and over', () => {
  tap();
  rec().onstart();
  rec().finish();
  assert.equal(recs.length, 1);
  assert.ok(!listening());
  assert.match(said.textContent, /没听到说话/);
});

test('a second tap keeps the last words, and a recogniser that never ends does not block the button', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  tap();
  rec().onstart();
  rec().say(result('最后', false));
  tap();
  assert.ok(rec().stopped);
  rec().say(result('最后一句'));
  assert.equal(input.value, '最后一句');
  t.mock.timers.tick(2000);
  tap();
  assert.equal(recs.length, 2);
  assert.ok(listening());
  recs[0].say(result('迟到的结果'));
  assert.equal(input.value, '最后一句', 'the old one is not listened to any more');
});

test('refused or offline: says why, puts the caret in the box, and works again on the next tap', () => {
  for (const [error, text] of [['service-not-allowed', /语音识别/], ['network', /连不上/], ['not-allowed', /麦克风/]]) {
    document.activeElement = null;
    tap();
    rec().fail(error);
    assert.match(said.textContent, text);
    assert.match(said.textContent, /键盘自带的听写/);
    assert.equal(document.activeElement, input);
    assert.ok(!listening());
    assert.notEqual(getWidgetState('voice').available, false, `${error}: the button stays`);
  }
  tap();
  rec().say(result('又好了'));
  assert.equal(input.value, '又好了');
});

test('one that never starts, or throws: a tap explains instead of listening forever', () => {
  tap();
  tap();
  assert.match(said.textContent, /没有启动/);
  assert.ok(!listening());
  webkitSpeechRecognition.broken = true;
  try { said.textContent = ''; tap(); } finally { webkitSpeechRecognition.broken = false; }
  assert.match(said.textContent, /没有启动/);
  assert.ok(!listening());
});

test('another chat is shown: what is said next does not land there', () => {
  tap();
  rec().say(result('写给甲', false));
  const old = rec();
  stopVoice();
  input.value = '乙的草稿';
  old.say(result('写给甲的话'));
  assert.equal(input.value, '乙的草稿');
  assert.ok(!listening());
});

test('a box without focus keeps it so, and the button does not take the focus', () => {
  tap();
  rec().say(result('不弹键盘'));
  assert.equal(document.activeElement, null, 'setSelectionRange would open the keyboard in Safari');
  let kept = false;
  listeners.mousedown({ target: { closest: (sel) => sel.includes('voice') }, preventDefault() { kept = true; } });
  assert.ok(kept);
});

test('on a desktop it listens through the pauses', () => {
  coarse = false;
  tap();
  assert.equal(rec().continuous, true);
});

test('without speech recognition the button is there and says what to do', async () => {
  const had = globalThis.webkitSpeechRecognition;
  delete globalThis.webkitSpeechRecognition;
  try {
    await import('../public/voice.js?none');
    assert.notEqual(getWidgetState('voice').available, false);
    tap();
    assert.match(said.textContent, /不支持网页语音识别.*键盘自带的听写/);
    assert.equal(document.activeElement, input);
  } finally { globalThis.webkitSpeechRecognition = had; }
});
