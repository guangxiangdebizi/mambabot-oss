// Voice input for the composer: the 'voice' widget (widget-registry.js), on the browser's own
// speech recognition. Without one the widget is unavailable, so no slot ever shows it. What is
// heard goes into the composer as it comes (at the caret); a second tap stops listening.
import { registerWidgetRunners, setWidgetState } from './widget-registry.js';
import { toast } from './popover-ui.js';

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition || null;
export const voiceSupported = Boolean(Recognition) && window.isSecureContext !== false;

const ERRORS = {
  'not-allowed': '浏览器没有允许使用麦克风，语音输入先关掉了',
  'service-not-allowed': '浏览器没有允许使用语音识别，语音输入先关掉了',
  'audio-capture': '没有找到可用的麦克风',
  network: '语音识别要联网，现在连不上识别服务',
  'no-speech': '没听到说话，已停止',
  'language-not-supported': '浏览器不支持这种语言的语音识别',
};

let rec = null;
let head = '';
let tail = '';
let written = '';
let from = 0;

const box = () => document.getElementById('input');

function show(active) {
  setWidgetState('voice', { active, tip: active ? '停止语音输入' : '语音输入', badge: active ? '正在听' : '' });
}

function write(text, caret) {
  const input = box();
  if (!input) return;
  input.value = text;
  written = text;
  input.setSelectionRange(caret, caret);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function start() {
  const input = box();
  if (!input) return;
  const r = new Recognition();
  r.lang = document.documentElement.lang || navigator.language || 'zh-CN';
  r.interimResults = true;
  r.continuous = true;
  const a = input.selectionStart ?? input.value.length;
  const b = input.selectionEnd ?? a;
  head = input.value.slice(0, a);
  tail = input.value.slice(b);
  written = input.value;
  from = 0;
  r.onresult = (e) => {
    // Typed over or sent meanwhile: keep the composer as it is now and add what is heard next.
    if (box()?.value !== written) { head = box()?.value || ''; tail = ''; from = e.resultIndex; }
    let heard = '';
    for (let i = from; i < e.results.length; i++) heard += e.results[i][0].transcript;
    write(`${head}${heard}${tail}`, head.length + heard.length);
  };
  r.onerror = (e) => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') setWidgetState('voice', { available: false });
    if (ERRORS[e.error]) toast(ERRORS[e.error]);
  };
  r.onend = () => { if (rec === r) rec = null; show(false); };
  try {
    r.start();
    rec = r;
    show(true);
  } catch {
    toast('语音输入没能启动');
  }
}

if (voiceSupported) registerWidgetRunners({ voice: () => (rec ? rec.stop() : start()) });
else setWidgetState('voice', { available: false });
