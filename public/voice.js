// Voice input for the composer: the 'voice' widget (widget-registry.js). What is heard goes into the
// composer at the caret (dictation.js). There are two ways to hear:
//   browser  its own speech recognition: the words come while one speaks, and nothing is recorded or
//            uploaded here; a second tap stops listening
//   server   a recording that the server writes down when it has ended (voice-record.js)
// A browser that offers recognition need not be able to do it: the service behind it is out of
// reach in some countries, switched off, or, for a page on an iPhone's home screen, starts and never
// hears. So the browser's own way is the first choice until it fails, and one that has never written
// a word on this device is not tried again after that.
//
// The button is always there and never switches itself off: where neither way is open, a tap says
// why and leaves the caret in the composer, as the keyboard's own dictation works there all the same.
import { registerWidgetRunners, setWidgetState } from './widget-registry.js';
import { toast } from './popover-ui.js';
import { Dictation } from './dictation.js';
import { canRecord, createRecorder } from './voice-record.js';

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition || null;
const secure = window.isSecureContext !== false;
const touch = window.matchMedia('(pointer: coarse)');
const END_MS = 1500; // a recogniser that does not report its end is let go after this
const WORD_MS = 1000; // nobody has said anything in less
const KNOWN_KEY = 'aw.voice'; // 'works' once the browser's own way has written a word here, 'deaf' once it has failed before that

const WHY = {
  missing: '这个浏览器不支持网页语音识别',
  insecure: '网页语音识别要用 https 地址打开才行',
  silent: '语音识别没有启动',
  'not-allowed': '浏览器没有允许使用麦克风，可在网站权限里打开后再点',
  'service-not-allowed': '浏览器没有允许使用语音识别',
  'audio-capture': '没有找到可用的麦克风',
  network: '连不上浏览器的语音识别服务',
  'language-not-supported': '浏览器不支持这种语言的语音识别',
};
const NO_MICROPHONE = new Set(['insecure', 'not-allowed', 'audio-capture']); // a recording needs it as well

let h = null; // the page (initVoice); without it only the browser's own way is there
let recorder = null;
let now = null; // the browser's session: { rec, text: Dictation, at, single, started, any, got, stopping, timer }
let refused = false; // the last try ended in one of WHY
let spot = null; // where dictation left off, as a box without focus loses its caret

const box = () => document.getElementById('input');
const way = () => h?.prefs().voice?.by || 'auto';
const serverHears = () => Boolean(recorder && secure && canRecord() && h.serverHears());

const known = () => { try { return localStorage.getItem(KNOWN_KEY); } catch { return null; } };
function learn(what) {
  if (known() === what || (what === 'deaf' && known() === 'works')) return;
  try { localStorage.setItem(KNOWN_KEY, what); } catch { /* found out again next time */ }
}

function look() {
  const state = now && !now.stopping ? 'listen' : recorder?.state();
  const active = ['listen', 'open', 'record'].includes(state);
  setWidgetState('voice', {
    active, tip: state === 'listen' ? '停止语音输入' : active ? '说完了，转成文字' : '语音输入',
    badge: state === 'listen' ? '正在听' : active ? '正在录音' : state === 'write' ? '转成文字中' : '',
  });
}

function explain(why) {
  refused = true;
  toast(`${WHY[why]}。可以用${touch.matches ? '键盘' : '系统'}自带的听写说话输入`, { duration: 6000 });
  box()?.focus();
}

/** The browser's own way failed: the other one goes on at once, or the reason is told. */
function failed(why) {
  if (NO_MICROPHONE.has(why) || way() === 'browser' || !serverHears()) { explain(why); return; }
  learn('deaf');
  recorder.start(why === 'missing' ? '' : `${WHY[why]}，改为录音`);
}

/** It listened and heard nothing. On a device where it never did, that is more likely its fault. */
function silence(s) {
  if (s.stopping && Date.now() - s.at < WORD_MS) return; // tapped twice by mistake
  if (known() !== 'works' && way() === 'auto' && serverHears()) {
    learn('deaf');
    toast('浏览器没有听到说话。再点一次话筒，会改为录音，说完由服务器转成文字', { duration: 6000 });
  } else if (!s.stopping) toast('没听到说话，已停止');
}

function write(value, caret) {
  const input = box();
  if (input.value === value) return;
  input.value = value;
  spot = { value, caret };
  // Setting the selection of a box without focus gives it the focus in Safari, and the keyboard.
  if (document.activeElement === input) input.setSelectionRange(caret, caret);
  if (caret === value.length) input.scrollTop = input.scrollHeight;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Where the words go: the caret, or where the last ones ended when the box has lost it. */
function place() {
  const input = box();
  const { value } = input;
  const kept = document.activeElement !== input && spot?.value === value ? spot.caret : null;
  const from = kept ?? input.selectionStart ?? value.length;
  return new Dictation(value, from, kept ?? input.selectionEnd ?? from);
}

/* ---------- the browser's own way ---------- */

function end(s) {
  clearTimeout(s.timer);
  const { rec } = s;
  for (const on of ['onstart', 'onresult', 'onerror', 'onend']) rec[on] = null;
  try { rec.abort(); } catch { /* it has ended */ }
  if (now === s) { now = null; look(); }
}

/** One round. Speech makes the next one follow when it ends, silence does not. */
function listen(s) {
  const r = new Recognition();
  Object.assign(s, { rec: r, got: false });
  r.lang = document.documentElement.lang || navigator.language || 'zh-CN';
  r.interimResults = true;
  // Recognisers on phones are made for one utterance: asked to go on, they end at once or repeat
  // themselves. There, going on is up to us.
  s.single = touch.matches;
  r.continuous = !s.single;
  r.onstart = () => { s.started = true; };
  r.onresult = (e) => {
    const input = box();
    if (!input || input.readOnly) { end(s); return; } // locked while the message is translated
    s.started = true;
    const caret = s.text.hear(e.results, s.single, input.value);
    if (s.text.all.trim()) { s.got = true; s.any = true; learn('works'); }
    write(s.text.value, caret);
  };
  r.onerror = ({ error }) => {
    if (error === 'aborted' || error === 'no-speech') return; // its end follows
    const again = s.any && error.endsWith('not-allowed'); // only going on without a tap was refused
    end(s);
    if (!again && WHY[error]) failed(error);
  };
  r.onend = () => {
    if (s.got && !s.stopping && document.visibilityState !== 'hidden') {
      s.text.nextRound();
      listen(s);
      return;
    }
    end(s);
    if (!s.any) silence(s);
  };
  try {
    r.start();
  } catch {
    end(s);
    if (!s.any) failed('silent');
  }
}

function stop(s) {
  s.stopping = true;
  s.timer = setTimeout(() => { end(s); if (!s.any) silence(s); }, END_MS);
  look();
  try { s.rec.stop(); } catch { end(s); }
  if (s.started) return;
  end(s);
  if (serverHears() && way() !== 'browser') silence(s); else explain('silent');
}

/* ---------- the button ---------- */

function start() {
  const input = box();
  if (!input) return;
  if (input.readOnly) { toast('翻译中，发出后再说'); return; }
  const able = Recognition && secure;
  if (recorder?.state()) { toast(recorder.state() === 'write' ? '上一段还在转成文字，马上就好' : '上一段还没有转成文字，先重试或丢掉它'); return; }
  if (serverHears() && way() !== 'browser' && (way() === 'server' || !able || known() === 'deaf')) { recorder.start(); return; }
  if (!able) { explain(secure ? 'missing' : 'insecure'); return; }
  // Only a tap may open the keyboard, and the reason for another refusal comes too late for that.
  if (refused) input.focus();
  refused = false;
  now = { text: place(), at: Date.now(), started: false, any: false, stopping: false };
  look();
  listen(now);
}

/** Another chat's draft is about to be shown: what is said next is not meant for it. */
export function stopVoice() {
  if (now) end(now);
  recorder?.left();
}

/** The chat that was just begun has got its id. */
export const adoptVoice = (from, to) => recorder?.adopt(from, to);

/**
 * @param hooks  { api, deliver, prefs, chatKey, serverHears, addToDraft }: serverHears () → can this
 *   server write a recording down; the others as for voice-record.js
 */
export function initVoice(hooks) {
  h = hooks;
  recorder = createRecorder({ ...hooks, toast, place, write, value: () => box().value, explain, onChange: look });
}

// The button does not take the focus: an open keyboard stays open, a closed one closed, and the
// row does not move away under the finger.
document.addEventListener('mousedown', (e) => { if (e.target.closest?.('[data-widget-id="voice"]')) e.preventDefault(); });
registerWidgetRunners({
  voice: () => {
    if (now && !now.stopping) { stop(now); return; }
    if (['open', 'record'].includes(recorder?.state())) { recorder.finish(); return; }
    if (now) end(now);
    start();
  },
});
