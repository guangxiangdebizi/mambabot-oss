// Voice input for the composer: the 'voice' widget (widget-registry.js), on the browser's own
// speech recognition; nothing is recorded or uploaded here. What is heard goes into the composer
// as it comes (at the caret, dictation.js); a second tap stops listening. The button is always
// there and never switches itself off: where recognition is missing or refused, a tap says why and
// leaves the caret in the composer, as the keyboard's own dictation works there all the same.
import { registerWidgetRunners, setWidgetState } from './widget-registry.js';
import { toast } from './popover-ui.js';
import { Dictation } from './dictation.js';

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition || null;
const secure = window.isSecureContext !== false;
const touch = window.matchMedia('(pointer: coarse)');
const END_MS = 1500; // a recogniser that does not report its end is let go after this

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

let now = null; // the session: { rec, text: Dictation, single, started, any, got, stopping, timer }
let refused = false; // the last try ended in one of WHY
let spot = null; // where dictation left off, as a box without focus loses its caret

const box = () => document.getElementById('input');

function show(active) {
  setWidgetState('voice', { active, tip: active ? '停止语音输入' : '语音输入', badge: active ? '正在听' : '' });
}

function explain(why) {
  refused = true;
  toast(`${WHY[why]}。可以用${touch.matches ? '键盘' : '系统'}自带的听写说话输入`, { duration: 6000 });
  box()?.focus();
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

function end(s) {
  clearTimeout(s.timer);
  const { rec } = s;
  for (const on of ['onstart', 'onresult', 'onerror', 'onend']) rec[on] = null;
  try { rec.abort(); } catch { /* it has ended */ }
  if (now === s) { now = null; show(false); }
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
    if (s.text.all.trim()) { s.got = true; s.any = true; }
    write(s.text.value, caret);
  };
  r.onerror = ({ error }) => {
    if (error === 'aborted' || error === 'no-speech') return; // its end follows
    const again = s.any && error.endsWith('not-allowed'); // only going on without a tap was refused
    end(s);
    if (!again && WHY[error]) explain(error);
  };
  r.onend = () => {
    if (s.got && !s.stopping && document.visibilityState !== 'hidden') {
      s.text.nextRound();
      listen(s);
      return;
    }
    const quiet = !s.any && !s.stopping;
    end(s);
    if (quiet) toast('没听到说话，已停止');
  };
  try {
    r.start();
  } catch {
    end(s);
    if (!s.any) explain('silent');
  }
}

function start() {
  const input = box();
  if (!input) return;
  if (!Recognition || !secure) { explain(secure ? 'missing' : 'insecure'); return; }
  if (input.readOnly) { toast('翻译中，发出后再说'); return; }
  // Only a tap may open the keyboard, and the reason for another refusal comes too late for that.
  if (refused) input.focus();
  refused = false;
  const { value } = input;
  const kept = document.activeElement !== input && spot?.value === value ? spot.caret : null;
  const from = kept ?? input.selectionStart ?? value.length;
  now = { text: new Dictation(value, from, kept ?? input.selectionEnd ?? from), started: false, any: false, stopping: false };
  show(true);
  listen(now);
}

function stop(s) {
  s.stopping = true;
  s.timer = setTimeout(() => end(s), END_MS);
  show(false);
  try { s.rec.stop(); } catch { end(s); }
  if (!s.started) { end(s); explain('silent'); }
}

/** The composer is about to show another chat's draft: what is said next is not meant for it. */
export function stopVoice() { if (now) end(now); }

// The button does not take the focus: an open keyboard stays open, a closed one closed, and the
// row does not move away under the finger.
document.addEventListener('mousedown', (e) => { if (e.target.closest?.('[data-widget-id="voice"]')) e.preventDefault(); });
registerWidgetRunners({
  voice: () => {
    if (now && !now.stopping) { stop(now); return; }
    stopVoice();
    start();
  },
});
