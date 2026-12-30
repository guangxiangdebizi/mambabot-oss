// The second way to hear (voice.js has the first): records what is said and has the server write it
// down (src/hearing.js). For browsers without speech recognition of their own, or with one that does
// not work. The strip above the composer shows how far it is, for the chat it belongs to; the words
// go to that chat's composer, or into its draft when another chat is shown by then.
import { el } from './dom.js';
import { Dictation } from './dictation.js';
import { untilAborted } from './request.js';
import { uploadFile } from './upload.js';

// What browsers record in, best first; Safari has only the last one. All are taken as they are.
const TYPES = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'];
const BITS = 32000; // a second; speech needs no more, and a minute is 240 KB on a slow connection

/**
 * @param h.api, h.deliver   the page's requests; h.toast
 * @param h.chatKey          () → the draft slot of the chat that is shown
 * @param h.place            () → a Dictation at the caret of the composer
 * @param h.write            (text, caret) into the composer; h.value () → what it holds
 * @param h.addToDraft       (key, text) for a chat that is not shown
 * @param h.explain          (why) when there is no microphone; h.onChange () the button's look
 */
export function createRecorder(h) {
  const jobs = new Map(); // chat key → { chat, state: 'open' | 'record' | 'write' | 'failed', … }
  let clock = null;

  // What has reached the server is remembered in this browser: a reload offers 重试 again.
  const KEPT = 'aw.voice.jobs';
  const kept = () => { try { return JSON.parse(localStorage.getItem(KEPT)) || {}; } catch { return {}; } };
  function remember(job, upload) {
    const all = kept();
    if (upload) all[job.chat] = { id: upload, value: job.text.value, caret: job.text.head.length };
    else delete all[job.chat];
    try { localStorage.setItem(KEPT, JSON.stringify(all)); } catch { /* it stays in this page only */ }
  }
  const unsent = (e) => { if ([...jobs.values()].some((j) => j.sound && !j.upload)) e.preventDefault(); };
  globalThis.addEventListener?.('beforeunload', unsent);

  const shown = () => jobs.get(h.chatKey());
  const active = () => [...jobs.values()].find((j) => j.state === 'open' || j.state === 'record') || null;

  function change(job, state) {
    job.state = state;
    render();
    h.onChange();
  }

  function forget(job) {
    job.gone = true;
    remember(job, null);
    job.controller.abort();
    job.stream?.getTracks().forEach((t) => t.stop());
    if (jobs.get(job.chat) === job) jobs.delete(job.chat);
    const left = job.upload?.id || (job.state === 'record' ? 'ready' : null);
    if (left) h.api(`/api/voice/${left}`, { method: 'DELETE' }).catch(() => {});
    render();
    h.onChange();
  }

  async function start(note = '') {
    if (shown()) return;
    const job = { chat: h.chatKey(), text: h.place(), note, controller: new AbortController(), upload: null };
    jobs.set(job.chat, job);
    change(job, 'open');
    try {
      job.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (job.gone) return;
      forget(job);
      h.explain(err.name === 'NotFoundError' ? 'audio-capture' : 'not-allowed');
      return;
    }
    if (job.gone) { job.stream.getTracks().forEach((t) => t.stop()); return; }
    const mimeType = TYPES.find((t) => MediaRecorder.isTypeSupported(t));
    const rec = new MediaRecorder(job.stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: BITS });
    const parts = [];
    rec.ondataavailable = (e) => { if (e.data?.size) parts.push(e.data); };
    // Also when it ends by itself: a call comes in, the microphone is pulled out.
    rec.onstop = () => {
      job.stream.getTracks().forEach((t) => t.stop());
      if (job.gone) return;
      job.sound = new Blob(parts, { type: rec.mimeType || mimeType || 'audio/webm' });
      if (job.sound.size) writeDown(job); else { forget(job); h.toast('没有录到声音'); }
    };
    rec.start();
    Object.assign(job, { rec, since: Date.now() });
    change(job, 'record');
    h.api('/api/voice/ready', { method: 'POST', body: {} }).catch(() => {}); // it starts then, only later
  }

  function finish(job = active()) {
    if (job?.state === 'open') forget(job);
    else if (job?.state === 'record' && job.rec.state !== 'inactive') job.rec.stop();
  }

  async function writeDown(job) {
    change(job, 'write');
    const { signal } = job.controller;
    try {
      if (!job.upload) {
        const { type } = job.sound;
        job.upload = await uploadFile(job.sound, { name: `语音.${/mp4/.test(type) ? 'm4a' : /ogg/.test(type) ? 'ogg' : 'webm'}`, type, signal, ask: h.api });
      }
      remember(job, job.upload.id);
      const { text } = await untilAborted(h.deliver('/api/voice', { upload: job.upload.id }, { signal }), signal);
      job.upload = null; // the server has deleted it
      const { chat } = job;
      const here = h.chatKey() === chat;
      forget(job);
      if (!text) h.toast('没听到说话');
      else if (here) h.write(...insert(job.text, text));
      else { h.addToDraft(chat, text); h.toast('录音已转成文字，放进了原来那个对话的输入框'); }
    } catch (err) {
      if (job.gone || err.status === 401) return;
      if (err.status === 404) {
        job.upload = null; // it is uploaded again
        remember(job, null);
        if (!job.sound) { forget(job); h.toast('这段录音在服务器上已经没有了'); return; }
      }
      job.error = err.message;
      change(job, 'failed');
      if (h.chatKey() !== job.chat) h.toast('另一个对话里的录音没有转成文字，回到那里可以重试');
    }
  }

  function insert(place, text) {
    const caret = place.hear([Object.assign([{ transcript: text, confidence: 1 }], { isFinal: true })], true, h.value());
    return [place.value, caret];
  }

  /* ---------- the strip ---------- */

  const button = (label, run, main = false) => {
    const b = el('button', `link-btn${main ? ' is-main' : ''}`, label);
    b.type = 'button';
    b.addEventListener('mousedown', (e) => e.preventDefault()); // an open keyboard stays open
    b.addEventListener('click', run);
    return b;
  };

  const LOOK = {
    open: (job) => [el('span', 'tr-spin'), el('span', 'tr-strip-text', '正在打开麦克风…'), button('取消', () => forget(job))],
    record: (job) => {
      const text = el('span', 'tr-strip-text', `${job.note ? `${job.note}。` : ''}正在录音`);
      const time = el('span', 'voice-time');
      time.setAttribute('aria-hidden', 'true'); // not read out every second
      text.append(' ', time);
      const actions = el('span', 'tr-strip-actions');
      actions.append(button('取消', () => forget(job)), button('说完了', () => finish(job), true));
      return [el('span', 'voice-dot'), text, actions];
    },
    write: (job) => [el('span', 'tr-spin'), el('span', 'tr-strip-text', '正在转成文字…'), button('取消', () => forget(job))],
    failed: (job) => {
      const actions = el('span', 'tr-strip-actions');
      actions.append(button('重试', () => writeDown(job), true), button('丢掉录音', () => forget(job)));
      return [el('span', 'tr-strip-text', `没有转成文字：${job.error}`), actions];
    },
  };

  function tick() {
    const job = shown();
    const time = document.getElementById('voice-strip')?.querySelector('.voice-time');
    if (job?.state !== 'record' || !time) { clearInterval(clock); clock = null; return; }
    const s = Math.floor((Date.now() - job.since) / 1000);
    time.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function render() {
    const box = document.getElementById('voice-strip');
    if (!box) return;
    const job = shown();
    box.hidden = !job;
    box.classList.toggle('is-failed', job?.state === 'failed');
    box.replaceChildren(...(job ? LOOK[job.state](job) : []));
    tick();
    if (job?.state === 'record') clock ||= setInterval(tick, 500);
  }

  // What an earlier load of this page had not written down yet.
  for (const [chat, k] of Object.entries(kept())) {
    jobs.set(chat, { chat, state: 'failed', error: '上次离开时还没转完', text: new Dictation(k.value, k.caret), upload: { id: k.id }, controller: new AbortController() });
  }
  queueMicrotask(() => { render(); h.onChange(); });

  // A phone takes the microphone from a page in the background: what was said until then counts.
  document.addEventListener('visibilitychange', () => {
    const job = active();
    if (document.visibilityState === 'hidden' && job?.state === 'record') finish(job);
  });

  return {
    start, finish, render,
    /** How far it is in the chat that is shown: a key of LOOK, or null. */
    state: () => shown()?.state || null,
    /** A chat that was just created is the page it was begun on. */
    adopt(from, to) {
      const job = jobs.get(from);
      if (!job) return;
      jobs.delete(from);
      const was = kept()[from];
      if (was) remember(job, null);
      job.chat = to;
      jobs.set(to, job);
      if (was) remember(job, was.id);
      render();
    },
    /** Another chat is shown: what was said so far is written down for the one it was said to. */
    left() {
      const job = active();
      if (job && job.chat !== h.chatKey()) finish(job);
      render();
      h.onChange();
    },
  };
}

export const canRecord = () => Boolean(navigator.mediaDevices?.getUserMedia && globalThis.MediaRecorder);
