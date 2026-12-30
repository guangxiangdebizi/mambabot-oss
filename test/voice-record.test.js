// The second way to hear: a recording the server writes down, and when the button takes it.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fakeDocument, pending, tick } from './fake-dom.js';

const ui = fakeDocument({ input: 'textarea', 'voice-strip': 'div', toast: 'div' });
const { input } = ui;
const strip = ui['voice-strip'];
const listeners = {};
Object.assign(document, { visibilityState: 'visible', documentElement: { lang: 'zh-CN', dataset: {} }, addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); } });
input.setSelectionRange = (a, b) => { document.activeElement = input; Object.assign(input, { selectionStart: a, selectionEnd: b }); };
input.dispatchEvent = () => {};
globalThis.window = globalThis;
globalThis.isSecureContext = true;
globalThis.requestAnimationFrame = () => 1;
globalThis.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
const [later, often] = [globalThis.setTimeout, globalThis.setInterval];
globalThis.setTimeout = (...a) => { const t = later(...a); t.unref(); return t; };
globalThis.setInterval = (...a) => { const t = often(...a); t.unref(); return t; };
let kept = {};
globalThis.localStorage = { getItem: (k) => kept[k] ?? null, setItem: (k, v) => { kept[k] = String(v); } };

const recs = [];
globalThis.webkitSpeechRecognition = class {
  constructor() { recs.push(this); }
  start() {}
  stop() { this.stopped = true; }
  abort() {}
  say(text) { this.onresult?.({ results: [Object.assign([{ transcript: text, confidence: 0.9 }], { isFinal: true })] }); }
};
const mics = []; // every microphone that was opened: { stopped }
let refuse = null;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language: 'zh-CN', mediaDevices: {
  async getUserMedia() {
    if (refuse) throw Object.assign(new Error('no'), { name: refuse });
    const mic = { stopped: false };
    mics.push(mic);
    return { getTracks: () => [{ stop() { mic.stopped = true; } }] };
  },
} } });
let recorded = 'sound';
globalThis.MediaRecorder = class {
  static isTypeSupported(t) { return t === 'audio/mp4'; } // Safari
  constructor(stream, options) { Object.assign(this, { mimeType: options.mimeType, options, state: 'inactive' }); }
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; this.ondataavailable({ data: new Blob([recorded]) }); this.onstop(); }
};
let sent = [];
globalThis.XMLHttpRequest = class {
  constructor() { this.upload = {}; this.headers = {}; }
  open(method, url) { this.url = url; }
  setRequestHeader(k, v) { this.headers[k] = v; }
  abort() {}
  send() {
    sent.push(this);
    Object.assign(this, { status: 201, responseText: JSON.stringify({ attachment: { id: `up-${sent.length}` } }) });
    queueMicrotask(() => this.onload());
  }
};

const { getWidgetState, runWidget } = await import('../public/widget-registry.js');
const { adoptVoice, initVoice, stopVoice } = await import('../public/voice.js');
const said = () => ui.toast.textContent;
const tap = async () => { runWidget('voice'); await tick(); };
const press = async (label) => { strip.querySelectorAll('button').find((b) => b.textContent === label).click(); await tick(); };
const rec = () => recs.at(-1);

/** The page: `asked` holds every recording waiting for the server's answer. */
let page;
function open({ by, chat = 'c:1', hears = true } = {}) {
  page = { chat, asked: [], drafts: [], dropped: [], prefs: by ? { voice: { by } } : {} };
  initVoice({
    api: async (path, o) => { page.dropped.push(`${o?.method} ${path}`); return {}; },
    deliver: (path, body) => { const p = pending(); page.asked.push({ path, ...body, ...p }); return p.promise; },
    prefs: () => page.prefs, chatKey: () => page.chat, serverHears: () => hears,
    addToDraft: (key, text) => page.drafts.push([key, text]),
  });
}
const show = (chat, draft = '') => { page.chat = chat; stopVoice(); input.value = draft; };
const until = async (fn) => { for (let n = 0; n < 200 && !fn(); n += 1) await tick(); assert.ok(fn(), 'in time'); };
const answered = async (text) => { await until(() => page.asked.length); page.asked.at(-1).resolve({ text }); await tick(); await tick(); };

beforeEach(async () => {
  while (strip.querySelectorAll('button').length) strip.querySelectorAll('button').find((b) => /取消|丢掉/.test(b.textContent)).click();
  stopVoice();
  Object.assign(input, { value: '', selectionStart: 0, selectionEnd: 0, readOnly: false });
  [recs, mics].forEach((a) => a.splice(0));
  sent = [];
  kept = {};
  refuse = null;
  recorded = 'sound';
  document.activeElement = null;
  document.visibilityState = 'visible';
  ui.toast.textContent = '';
  open();
});

test('refused by the browser: goes on as a recording at once, and the next tap records right away', async () => {
  Object.assign(input, { value: '前后', selectionStart: 1, selectionEnd: 1 });
  document.activeElement = input;
  await tap();
  rec().onerror({ error: 'service-not-allowed' });
  await tick();
  assert.match(strip.textContent, /没有允许使用语音识别，改为录音。正在录音 0:00取消说完了/);
  assert.ok(getWidgetState('voice').active);
  await tap();
  assert.ok(mics[0].stopped, 'the second tap ends it and lets go of the microphone');
  assert.match(strip.textContent, /正在转成文字/);
  assert.ok(!getWidgetState('voice').active);
  await answered('中间的话');
  assert.equal(input.value, '前中间的话后', 'where the caret was');
  assert.ok(strip.hidden);
  assert.match(sent[0].headers['X-File-Name'], /m4a$/);
  assert.equal(sent[0].headers['Content-Type'], 'audio/mp4');
  assert.deepEqual(page.asked[0].upload, 'up-1');
  await tap();
  assert.equal(recs.length, 1, 'the browser is not asked again');
  assert.equal(mics.length, 2);
});

test('one that starts and never hears: said once, then it records', async () => {
  await tap();
  rec().onstart();
  rec().onend();
  assert.match(said(), /再点一次话筒，会改为录音/);
  await tap();
  assert.match(strip.textContent, /正在录音/);
});

test('ended by the owner without a word: the same; tapped twice by mistake: nothing', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  await tap();
  rec().onstart();
  runWidget('voice');
  rec().onend();
  assert.equal(said(), '');
  await tap();
  rec().onstart();
  t.mock.timers.tick(4000);
  runWidget('voice');
  rec().onend();
  assert.match(said(), /改为录音/);
});

test('a recogniser that has worked here is not given up for one failure', async () => {
  await tap();
  rec().say('好用');
  rec().onend();
  rec().onend();
  assert.equal(said(), '', 'silence is silence');
  await tap();
  rec().onerror({ error: 'network' });
  await tick();
  assert.match(strip.textContent, /连不上浏览器的语音识别服务，改为录音/, 'this time the server helps');
  await press('取消');
  await tap();
  assert.equal(recs.length, 4, 'next time the browser is asked first again');
});

test('no microphone: nobody can hear, and the reason is told', async () => {
  await tap();
  rec().onerror({ error: 'not-allowed' });
  assert.match(said(), /没有允许使用麦克风.*键盘自带的听写/);
  assert.equal(mics.length, 0);
  open({ by: 'server' });
  for (const [name, why] of [['NotAllowedError', /没有允许使用麦克风/], ['NotFoundError', /没有找到可用的麦克风/]]) {
    refuse = name;
    await tap();
    assert.match(said(), why);
    assert.ok(strip.hidden && !getWidgetState('voice').active);
  }
});

test('the preference decides: always the browser, or always a recording', async () => {
  open({ by: 'browser' });
  await tap();
  rec().onerror({ error: 'network' });
  assert.match(said(), /连不上.*键盘自带的听写/);
  assert.equal(mics.length, 0);
  open({ by: 'server' });
  await tap();
  assert.equal(recs.length, 1);
  assert.equal(mics.length, 1);
});

test('a server without anybody to listen: as if there were no second way', async () => {
  open({ hears: false, by: 'server' });
  await tap();
  assert.equal(recs.length, 1);
  rec().onerror({ error: 'service-not-allowed' });
  assert.match(said(), /键盘自带的听写/);
});

test('another chat is shown meanwhile: the words go into the draft they were said for', async () => {
  open({ by: 'server' });
  input.value = '甲';
  await tap();
  show('c:2', '乙的草稿');
  assert.ok(mics[0].stopped, 'nothing said from now on is meant for it');
  assert.ok(strip.hidden, 'and this chat has no recording');
  await answered('写给甲');
  assert.equal(input.value, '乙的草稿');
  assert.deepEqual(page.drafts, [['c:1', '写给甲']]);
  assert.match(said(), /原来那个对话/);
});

test('back in time: the strip is there again, and the words land in the composer', async () => {
  open({ by: 'server' });
  await tap();
  show('c:2');
  show('c:1', '甲');
  assert.match(strip.textContent, /正在转成文字/);
  Object.assign(input, { value: '甲，改过' });
  await answered('还有这句');
  assert.equal(input.value, '甲，改过还有这句', 'after what was typed meanwhile');
  assert.deepEqual(page.drafts, []);
});

test('a new chat that gets its id while the words are on their way keeps them', async () => {
  open({ by: 'server', chat: 'new:' });
  await tap();
  await tap();
  adoptVoice('new:', 'c:9');
  page.chat = 'c:9';
  await answered('接着说');
  assert.equal(input.value, '接着说');
});

test('a failure keeps the recording: again without speaking or uploading again, or dropped for good', async () => {
  open({ by: 'server' });
  await tap();
  await tap();
  await until(() => page.asked.length);
  page.asked[0].reject(Object.assign(new Error('额度用完了'), { status: 422 }));
  await tick();
  assert.match(strip.textContent, /没有转成文字：额度用完了重试丢掉录音/);
  assert.ok(strip.classes().includes('is-failed'));
  await tap();
  assert.match(said(), /先重试或丢掉它/);
  assert.equal(mics.length, 1, 'and is not lost by another tap');
  await press('重试');
  await until(() => page.asked.length === 2);
  assert.equal(page.asked[1].upload, 'up-1');
  assert.equal(sent.length, 1);
  page.asked[1].reject(Object.assign(new Error('还是不行'), { status: 422 }));
  await tick();
  await press('丢掉录音');
  assert.ok(strip.hidden);
  assert.deepEqual(page.dropped, ['POST /api/voice/ready', 'DELETE /api/voice/up-1']);
});

test('cancelled: the microphone is free, and nothing is written whatever still comes', async () => {
  open({ by: 'server' });
  await tap();
  await press('取消');
  assert.ok(mics[0].stopped && strip.hidden);
  assert.equal(sent.length, 0);
  assert.deepEqual(page.dropped.splice(0), ['POST /api/voice/ready', 'DELETE /api/voice/ready'], 'and what was started for it on the server ends');
  await tap();
  await tap();
  await until(() => page.asked.length);
  await press('取消');
  page.asked[0].resolve({ text: '迟到了' });
  await tick();
  assert.equal(input.value, '');
  assert.deepEqual(page.dropped, ['POST /api/voice/ready', 'DELETE /api/voice/up-1']);
});

test('nobody spoke, or nothing was recorded: said, and the composer stays as it is', async () => {
  open({ by: 'server' });
  await tap();
  await tap();
  await answered('');
  assert.match(said(), /没听到说话/);
  recorded = '';
  await tap();
  await tap();
  assert.match(said(), /没有录到声音/);
  assert.equal(input.value, '');
  assert.ok(strip.hidden);
});

test('a page that goes into the background writes down what was said until then', async () => {
  open({ by: 'server' });
  await tap();
  document.visibilityState = 'hidden';
  listeners.visibilitychange.forEach((fn) => fn());
  await answered('切出去之前说的');
  assert.equal(input.value, '切出去之前说的');
});

test('a recording the server has outlives the page: offered again in its chat, written down once', async () => {
  open({ by: 'server' });
  Object.assign(input, { value: '前后', selectionStart: 1, selectionEnd: 1 });
  document.activeElement = input;
  await tap();
  await press('说完了');
  await until(() => page.asked.length);
  page.asked[0].reject(Object.assign(new Error('没有应答'), { status: 502 }));
  await until(() => /重试/.test(strip.textContent));

  open({ by: 'server', chat: 'c:2' }); // the page is loaded afresh, on another chat
  await tick();
  assert.ok(strip.hidden, 'not offered where it was not said');
  show('c:1', '前后');
  await tick();
  assert.match(strip.textContent, /重试/);
  await press('重试');
  await answered('中间的话');
  assert.equal(input.value, '前中间的话后', 'at the caret of that time');
  assert.equal(sent.length, 1, 'not uploaded a second time');

  open({ by: 'server' });
  await tick();
  assert.ok(strip.hidden, 'nothing is left over');
});

test('a recording the server no longer has is not offered for ever', async () => {
  kept['aw.voice.jobs'] = JSON.stringify({ 'c:1': { id: 'up-gone', value: '', caret: 0 } });
  open({ by: 'server' });
  await tick();
  await press('重试');
  await until(() => page.asked.length);
  page.asked[0].reject(Object.assign(new Error('没有这个文件'), { status: 404 }));
  await until(() => strip.hidden);
  assert.match(said(), /已经没有了/);
  assert.equal(JSON.parse(kept['aw.voice.jobs'])['c:1'], undefined);
});
