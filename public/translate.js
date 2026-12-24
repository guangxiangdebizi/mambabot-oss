// 发送前翻译: a per-chat switch beside 发送. When it is on, 发送 first has the message translated
// by the service chosen for this (src/translate.js), then sends it. The text stays in the composer
// until it has gone, so nothing is lost by cancelling, failing, reloading or switching chats.
import { el } from './dom.js';
import { openMenu } from './popover-ui.js';
import { registerWidgetRunners, setWidgetState } from './widget-registry.js';
import { TRANSLATE_LANGS, langName } from './translate-view.js';

const CHATS_KEY = 'aw.translate.chats';
const TOLD_KEY = 'aw.translate.told';
const ENGINES = new Set(['claude', 'codex', 'gemini']); // those this server can call without tools
const COMMAND_RE = /^\/[A-Za-z][\w:.-]*(?:\s|$)/;
const MAX_CHATS = 200;
const EFFORTS = { low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: 'Ultra' };

const newId = () => globalThis.crypto?.randomUUID?.()
  || `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const stored = () => {
  try { return new Set(JSON.parse(localStorage.getItem(CHATS_KEY) || '[]')); } catch { return new Set(); }
};

let h = null;
let on = stored(); // chat keys with the switch on
const jobs = new Map(); // chat key → the message being translated there
const done = new Map(); // (setup, text) → translation: a failed delivery is not translated twice

const config = () => h.prefs().translate || null;
const targetLang = () => config()?.lang || 'en';
const eligible = () => h.runtimes().filter((r) => !r.machine && ENGINES.has(r.provider));

function keep(key, value) {
  on = stored();
  if (value) on.add(key); else on.delete(key);
  try { localStorage.setItem(CHATS_KEY, JSON.stringify([...on].slice(-MAX_CHATS))); } catch { /* storage unavailable */ }
}

/** A new chat begins with the switch off; the one that was just created keeps it. */
export function adoptChat(fromKey, toKey) {
  if (!on.has(fromKey)) return;
  keep(toKey, true);
  keep(fromKey, false);
}
export function resetChat(key) { if (!jobs.has(key)) keep(key, false); }

export const translating = () => {
  const job = jobs.get(h.chatKey());
  return Boolean(job && job.kind !== 'edit');
};

/* ---------------- switch ---------------- */

async function save(patch) {
  const { prefs } = await h.api('/api/prefs', { method: 'PUT', body: { translate: patch } });
  h.setPrefs(prefs);
  syncTranslate();
}

function turn(value) {
  keep(h.chatKey(), value);
  syncTranslate();
  h.onChange();
}

function pressed(anchor) {
  if (!on.has(h.chatKey())) {
    let told = false;
    try { told = localStorage.getItem(TOLD_KEY) === '1'; } catch { /* show it again */ }
    if (told && config()?.runtime) turn(true);
    else openTranslateSettings({ enable: true });
    return;
  }
  openMenu(anchor, [
    ...TRANSLATE_LANGS.map(([code, name]) => ({
      icon: code === targetLang() ? 'check' : 'languages',
      label: `译为${name}`,
      active: code === targetLang(),
      run: () => save({ lang: code }).catch((err) => h.toast(err.message)),
    })),
    { divider: true },
    { icon: 'sliders', label: '翻译模型…', run: () => openTranslateSettings() },
    { icon: 'x', label: '关闭翻译', run: () => turn(false) },
  ]);
}

/* ---------------- setup dialog ---------------- */

const option = (value, text) => Object.assign(el('option', '', text), { value });

function field(label, control, id) {
  const wrap = el('div', 'field');
  const l = el('label', 'field-label', label);
  l.htmlFor = control.id = id;
  wrap.append(l, control);
  return wrap;
}

export function openTranslateSettings({ enable = false, onClose = null } = {}) {
  const list = eligible();
  if (!list.length) { h.toast('没有可用于翻译的账号：需要服务器上的 Claude、Codex 或 Antigravity'); return; }
  const saved = config() || {};
  const dlg = el('dialog', 'dialog tr-dialog');
  dlg.setAttribute('aria-label', '发送前翻译');
  const lang = el('select');
  const runtime = el('select');
  const model = el('select');
  const effort = el('select');
  lang.append(...TRANSLATE_LANGS.map(([code, name]) => option(code, name)));
  lang.value = saved.lang || 'en';
  runtime.append(...list.map((r) => option(r.id, r.available ? r.name : `${r.name}（不可用）`)));
  const current = h.currentRuntime();
  runtime.value = [saved.runtime, current].find((id) => list.some((r) => r.id === id)) || list.find((r) => r.available)?.id || list[0].id;

  const chosen = () => list.find((r) => r.id === runtime.value);
  const fillEffort = (keepEffort) => {
    const levels = chosen()?.models.find((m) => m.value === model.value)?.efforts || [];
    effort.replaceChildren(...(levels.length ? levels.map((e) => option(e, EFFORTS[e] || e)) : [option('', '模型默认')]));
    effort.value = [keepEffort, 'low', levels[0]].find((e) => levels.includes(e)) || '';
    effort.disabled = !levels.length;
  };
  const fillModels = (keepModel, keepEffort) => {
    const models = chosen()?.models || [];
    model.replaceChildren(...models.map((m) => option(m.value, m.displayName)));
    model.value = models.some((m) => m.value === keepModel) ? keepModel : (chosen()?.defaultModel?.model || models[0]?.value || '');
    fillEffort(keepEffort);
  };
  fillModels(saved.runtime === runtime.value ? saved.model : null, saved.effort);
  runtime.addEventListener('change', () => fillModels());
  model.addEventListener('change', () => fillEffort(effort.value));

  const error = el('p', 'tr-dialog-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const cancel = el('button', 'btn btn-ghost', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', () => dlg.close());
  const ok = el('button', 'btn btn-primary', enable ? '开启' : '保存');
  ok.type = 'submit';
  const actions = el('div', 'dialog-actions');
  actions.append(cancel, ok);
  const form = el('form');
  form.method = 'dialog';
  form.append(
    el('h2', 'dialog-title', '发送前翻译'),
    el('p', 'dialog-text', '开启后，发送时先把这条消息的正文交给下面选的模型翻译，再发给当前对话的 AI。每条多一次调用，会多花一点时间和用量。附件、对话历史和项目文件不会交给翻译模型。'),
    field('译为', lang, 'tr-lang'), field('套餐 / 账号', runtime, 'tr-runtime'), field('模型', model, 'tr-model'), field('推理强度', effort, 'tr-effort'),
    error, actions,
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    ok.disabled = true;
    try {
      await save({ lang: lang.value, runtime: runtime.value, model: model.value, effort: effort.value || null });
      try { localStorage.setItem(TOLD_KEY, '1'); } catch { /* asked again next time */ }
      dlg.close();
      if (enable) turn(true);
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      ok.disabled = false;
    }
  });
  dlg.append(form);
  dlg.addEventListener('close', () => { dlg.remove(); onClose?.(); });
  document.body.append(dlg);
  dlg.showModal();
}

/** The settings row's reading: 「英语 · GPT-6.3 Astra」. */
export function translateSummary() {
  const c = config();
  if (!c?.runtime) return '未设置';
  const model = h.runtimes().find((r) => r.id === c.runtime)?.models.find((m) => m.value === c.model);
  return `${langName(c.lang)} · ${model?.displayName || c.model}`;
}

/* ---------------- one message ---------------- */

async function ask(job, text, conf) {
  const key = JSON.stringify([conf.runtime, conf.model, conf.effort, conf.lang, text]);
  if (done.has(key)) return done.get(key);
  job.requestId = newId();
  const signal = job.controller.signal;
  const aborted = new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError'))));
  const request = h.deliver('/api/translate', {
    requestId: job.requestId, text, lang: conf.lang, runtime: conf.runtime, model: conf.model, effort: conf.effort || undefined,
  }, { signal });
  request.catch(() => {}); // after a cancel nothing waits for it
  const res = await Promise.race([request, aborted]);
  done.set(key, res.text);
  if (done.size > 20) done.delete(done.keys().next().value);
  return res.text;
}

function cancel(job) {
  job.cancelled = true;
  job.controller.abort();
  if (job.requestId) h.api(`/api/translate/${job.requestId}`, { method: 'DELETE' }).catch(() => {});
  job.choose?.('cancel');
}

function stripButton(label, run, cls = 'link-btn') {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', run);
  return b;
}

function renderStrip() {
  const box = document.getElementById('translate-strip');
  if (!box) return;
  const job = jobs.get(h.chatKey());
  const signature = job ? `${job.id}:${job.state}:${job.error || ''}` : '';
  if (box.dataset.signature === signature) return; // redrawn often; a button must not move under a finger
  box.dataset.signature = signature;
  box.hidden = !job;
  box.replaceChildren();
  if (!job) return;
  box.classList.toggle('is-failed', job.state === 'failed');
  if (job.state === 'sending') {
    box.append(el('span', 'tr-spin'), el('span', 'tr-strip-text', '译好了，正在发送…'));
    return;
  }
  if (job.state !== 'failed') {
    box.append(el('span', 'tr-spin'), el('span', 'tr-strip-text', `正在译为${langName(job.lang)}，译完自动发送…`), stripButton('取消', () => cancel(job)));
    return;
  }
  const actions = el('span', 'tr-strip-actions');
  actions.append(
    stripButton('重试翻译', () => job.choose('retry')),
    stripButton('本次发原文', () => job.choose('original')),
    stripButton('翻译模型…', () => openTranslateSettings()),
    stripButton('取消', () => cancel(job)),
  );
  box.append(el('span', 'tr-strip-text', `翻译失败：${job.error}`), actions);
}

/** → `{ text, translation }` to send (translation null: 发原文), or null when nothing is sent. */
async function prepare(text, kind) {
  const chat = h.chatKey();
  if (jobs.has(chat)) {
    if (kind === 'edit' || jobs.get(chat).kind === 'edit') h.toast('上一条还在翻译中');
    return null;
  }
  let conf = { ...config() };
  if (!conf.runtime) { openTranslateSettings(); return null; }
  const job = { id: newId(), chat, kind, lang: conf.lang, state: 'run', controller: new AbortController() };
  jobs.set(chat, job);
  h.saveDraft();
  h.onChange();
  for (;;) {
    try {
      const out = await ask(job, text, conf);
      if (job.cancelled) return null;
      const { lang, runtime, model, effort } = conf;
      return { text: out, translation: { original: text, lang, runtime, model, ...(effort ? { effort } : {}) } };
    } catch (err) {
      if (job.cancelled || err.status === 401) return null;
      job.state = 'failed';
      job.error = err.message;
      if (h.chatKey() !== chat) h.toast('另一个对话的翻译失败了，原文还在它的输入框里');
      h.onChange();
      const choice = await new Promise((resolve) => { job.choose = resolve; });
      job.choose = null;
      if (choice === 'cancel') return null;
      if (choice === 'original') return { text, translation: null };
      conf = { ...config() }; // the model may have been picked again
      Object.assign(job, { state: 'run', error: '', lang: conf.lang, controller: new AbortController() });
      h.onChange();
    }
  }
}

/** The chat it was written in is no longer shown: send it there, with what was pinned at 发送. */
async function sendElsewhere(pin, sent) {
  const message = { text: sent.text, attachments: pin.attachments, ...(sent.translation ? { translation: sent.translation } : {}) };
  const original = sent.translation?.original || sent.text;
  const base = `/api/conversations/${pin.convId}`;
  const asNext = () => h.deliver(`${base}/messages`, { ...message, parentId: pin.parentId, ...pin.sel });
  const asFollowup = () => h.deliver(`${base}/followups`, message);
  try {
    if (!pin.convId) {
      const res = await h.deliver('/api/conversations', { ...pin.sel, projectId: pin.projectId || undefined, message });
      adoptChat(pin.chat, `c:${res.conversation.id}`);
    } else if (pin.kind === 'steer') {
      await h.api(`${base}/steer`, { method: 'POST', body: { ...message, idemKey: newId(), ...pin.sel } });
    } else if (pin.live) {
      await asFollowup().catch((err) => { if (err.status !== 409) throw err; return asNext(); });
    } else {
      await asNext().catch((err) => { if (err.status !== 409 || pin.kind === 'edit') throw err; return asFollowup(); });
    }
    if (pin.kind !== 'edit') h.dropDraft(pin.chat, original);
    h.toast('已译好并发到原来的对话');
  } catch (err) {
    if (err.status !== 401) h.toast(`另一个对话没有发出：${err.message}。原文还在那里`);
  }
  h.refreshList();
}

/**
 * The step between 发送 and sending. Resolves to what to send, or null when the caller has nothing
 * to do: cancelled, already under way, or sent from here because the chat was switched.
 * `override`: what differs from the composer's own send (steer, edit).
 */
export async function translated(text, override = {}) {
  const kind = override.kind || 'send';
  const pin = { ...h.pin(), chat: h.chatKey(), kind, ...override };
  if (jobs.has(pin.chat)) return prepare(text, kind); // already under way: nothing more to send
  try {
    const sent = await prepare(text, kind);
    if (!sent) return null;
    if (h.chatKey() === pin.chat) return checked(sent, text, kind);
    // Still this chat's job until it is through, so coming back cannot send it a second time.
    Object.assign(jobs.get(pin.chat), { state: 'sending' });
    h.onChange();
    await sendElsewhere(pin, sent);
    return null;
  } finally {
    jobs.delete(pin.chat);
    h.onChange();
  }
}

function checked(sent, text, kind) {
  if (kind !== 'edit' && h.composerText() !== text) {
    h.toast('翻译期间输入框内容变了，没有发送；请再点一次发送');
    return null;
  }
  return sent;
}

export const wantsTranslation = (text) => Boolean(text) && on.has(h.chatKey()) && !COMMAND_RE.test(text);

/** Widget, strip and composer lock follow the shown chat. Cheap; called whenever it may change. */
export function syncTranslate() {
  if (!h) return;
  const active = on.has(h.chatKey());
  const name = langName(targetLang());
  setWidgetState('translate', { active, shortBadge: `译为${name}`, tip: active ? `发送前翻译：译为${name}（点这里换语言或关闭）` : '发送前翻译' });
  renderStrip();
  const locked = translating();
  h.input.readOnly = locked;
  h.input.closest('form')?.classList.toggle('tr-locked', locked);
}

export function initTranslate(hooks) {
  h = hooks;
  window.addEventListener('storage', (e) => { if (e.key === CHATS_KEY) { on = stored(); syncTranslate(); } });
  registerWidgetRunners({ translate: (anchor) => pressed(anchor) });
}
