// Zero-PII client-side behavior collector & calm proactive AI UX optimization card.
// Collects only allowlisted UI interaction slugs + coarse viewport/timing metrics, batched and
// flushed to this host (/api/behavior/events). Never reads or sends chat text, paths or URLs.
import { icon } from './icons.js';
import { el } from './dom.js';
import { getUiConfig, onUiConfigChange, saveUiPatch } from './ui-prefs.js';

const FLUSH_MS = 12000;
const MAX_QUEUE = 20;
const QUICK_DISMISS_MS = 1500;

let hooks = {};
let queue = [];
let flushTimer = null;
let insights = null;
let lastWorkspaceMenuAt = 0;
let sessionSent = false;
const openTimes = new Map(); // surface id -> { at, interacted }
const insightListeners = new Set();

function deviceBucket() {
  const w = window.innerWidth || 0;
  const fine = window.matchMedia?.('(hover: hover) and (pointer: fine)')?.matches;
  if (w < 768) return 'mobile';
  if (!fine && w < 1100) return 'tablet';
  return 'desktop';
}

function pointerKind() {
  return window.matchMedia?.('(pointer: fine)')?.matches ? 'fine' : 'coarse';
}

export function getBehaviorInsights() { return insights; }

export function onBehaviorInsightsChange(fn) {
  insightListeners.add(fn);
  return () => insightListeners.delete(fn);
}

export function setBehaviorInsights(next) {
  insights = next || null;
  for (const fn of insightListeners) {
    try { fn(insights); } catch { /* ignore */ }
  }
}

export function trackEvent(type, target = '', meta = {}) {
  if (!hooks.isAuthed?.() || getUiConfig().telemetry?.enabled === false) return;
  queue.push({
    ts: Date.now(),
    type,
    ...(target ? { target } : {}),
    meta: { device: deviceBucket(), pointer: pointerKind(), width: window.innerWidth || 0, ...meta },
  });
  if (queue.length >= MAX_QUEUE) flushEvents();
  else if (!flushTimer) flushTimer = setTimeout(() => flushEvents(), FLUSH_MS);
}

export function flushEvents({ beacon = false } = {}) {
  clearTimeout(flushTimer);
  flushTimer = null;
  if (!queue.length || !hooks.isAuthed?.() || getUiConfig().telemetry?.enabled === false) {
    queue = [];
    return;
  }
  const batch = queue.splice(0, 50);
  const payload = JSON.stringify({ events: batch });
  if (beacon && navigator.sendBeacon) {
    try {
      navigator.sendBeacon('/api/behavior/events', new Blob([payload], { type: 'application/json' }));
      return;
    } catch { /* fallback */ }
  }
  fetch('/api/behavior/events', {
    method: 'POST', credentials: 'same-origin', keepalive: beacon,
    headers: { 'Content-Type': 'application/json' }, body: payload,
  }).catch(() => { /* best effort */ });
}

export async function loadBehaviorInsights() {
  if (!hooks.isAuthed?.()) return null;
  try {
    const data = await hooks.api('/api/behavior/insights');
    setBehaviorInsights(data);
    return data;
  } catch {
    return insights;
  }
}

export async function ackBehavior(payload) {
  const data = await hooks.api('/api/behavior/ack', { method: 'POST', body: payload });
  setBehaviorInsights(data);
  return data;
}

export async function clearBehaviorData() {
  queue = [];
  const data = await hooks.api('/api/behavior', { method: 'DELETE' });
  setBehaviorInsights(data);
  hooks.toast?.('已清空本机使用行为记录');
  return data;
}

export function noteWorkspacePick() {
  lastWorkspaceMenuAt = Date.now();
}

/** Called once after successful auth so we record session_start and load proactive insights. */
export function onBehaviorAuthed() {
  if (!sessionSent) {
    sessionSent = true;
    trackEvent('session_start', '', { via: getUiConfig().preset || 'standard' });
  }
  loadBehaviorInsights();
}

export function onBehaviorLoggedOut() {
  flushEvents({ beacon: true });
  sessionSent = false;
  setBehaviorInsights(null);
}

/** Calm, dismissible proactive optimization card shown on the blank New Chat screen after cooldown. */
export function buildBehaviorNudge() {
  if (!insights?.shouldPrompt || !insights.suggestions?.length) return null;
  const top = insights.suggestions[0];
  const count = insights.suggestions.length;
  const card = el('div', 'bh-nudge');
  card.setAttribute('role', 'region');
  card.setAttribute('aria-label', 'AI 界面优化建议');

  const head = el('div', 'bh-nudge-head');
  head.append(
    icon('sparkles', 16),
    el('strong', '', count > 1 ? `AI 根据近期使用习惯，发现 ${count} 条可优化点` : 'AI 发现一条贴合你习惯的优化建议'),
  );
  const title = el('p', 'bh-nudge-title', top.title);
  const reason = el('p', 'bh-nudge-reason', top.reason);

  const actions = el('div', 'bh-nudge-actions');
  const chatBtn = el('button', 'btn btn-primary btn-sm');
  chatBtn.type = 'button';
  chatBtn.append(icon('sparkles', 14), el('span', '', '和 AI 聊聊优化'));
  chatBtn.addEventListener('click', () => {
    ackBehavior({ action: 'snooze_prompt' }).catch(() => {});
    hooks.askAi?.('请读取我最近的本机使用习惯洞察（get_behavior_insights），结合数据逐条跟我说说哪些界面或功能值得开启、调整或精简，等我确认后你再帮我改');
  });
  actions.append(chatBtn);

  if (top.suggestedPatch) {
    const applyBtn = el('button', 'btn btn-ghost btn-sm', '一键应用');
    applyBtn.type = 'button';
    applyBtn.addEventListener('click', async () => {
      applyBtn.disabled = true;
      try {
        await saveUiPatch(top.suggestedPatch, { silent: true });
        await ackBehavior({ id: top.id, action: 'applied' });
        hooks.toast?.(`已应用：${top.title}`);
      } catch (err) {
        applyBtn.disabled = false;
        if (err.status !== 401) hooks.toast?.(err.message);
      }
    });
    actions.append(applyBtn);
  }

  const snoozeBtn = el('button', 'link-btn', '暂不提醒');
  snoozeBtn.type = 'button';
  snoozeBtn.addEventListener('click', async () => {
    card.remove();
    try { await ackBehavior({ action: 'snooze_prompt' }); } catch { /* ignore */ }
  });
  actions.append(snoozeBtn);

  card.append(head, title, reason, actions);
  return card;
}

/* ---------------- passive DOM instrumentation ---------------- */

const PANEL_MAP = [
  ['files-panel', 'files'], ['term-panel', 'terminal'], ['browser-panel', 'browser'], ['side-panel', 'side'],
];
const DIALOG_MAP = [
  ['center-dialog', 'center'], ['tasks-dialog', 'tasks'], ['monitor-dialog', 'monitor'], ['settings-dialog', 'settings'],
];

function watchSurfaces() {
  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      const node = m.target;
      const pEntry = PANEL_MAP.find(([id]) => id === node.id);
      if (pEntry) {
        const [, name] = pEntry;
        const open = !node.hidden;
        if (open && !openTimes.has(name)) {
          const via = Date.now() - lastWorkspaceMenuAt < 800 ? 'workspace_menu' : 'direct';
          openTimes.set(name, { at: Date.now(), interacted: false });
          trackEvent('panel_open', name, { via });
        } else if (!open && openTimes.has(name)) {
          const rec = openTimes.get(name);
          openTimes.delete(name);
          const ms = Date.now() - rec.at;
          trackEvent('panel_close', name, { ms });
          if (ms < QUICK_DISMISS_MS && !rec.interacted) trackEvent('quick_dismiss', name, { ms });
        }
        continue;
      }
      const dEntry = DIALOG_MAP.find(([id]) => id === node.id);
      if (dEntry) {
        const [, name] = dEntry;
        const open = node.hasAttribute('open');
        if (open && !openTimes.has(name)) {
          openTimes.set(name, { at: Date.now(), interacted: false });
          if (name === 'center') trackEvent('center_open', 'center');
        } else if (!open && openTimes.has(name)) {
          const rec = openTimes.get(name);
          openTimes.delete(name);
          const ms = Date.now() - rec.at;
          if (ms < QUICK_DISMISS_MS && !rec.interacted && name !== 'center') trackEvent('quick_dismiss', name, { ms });
        }
      }
    }
  });
  for (const [id] of PANEL_MAP) {
    const elNode = document.getElementById(id);
    if (elNode) obs.observe(elNode, { attributes: true, attributeFilter: ['hidden'] });
  }
  for (const [id] of DIALOG_MAP) {
    const elNode = document.getElementById(id);
    if (elNode) obs.observe(elNode, { attributes: true, attributeFilter: ['open'] });
  }
}

export function initBehavior(h) {
  hooks = h;
  watchSurfaces();
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!(t instanceof Element)) return;
    // Mark open panel/dialog as interacted so normal fast reads aren't miscounted as quick_dismiss.
    const dlg = t.closest('dialog[open]');
    if (dlg && !t.closest('[data-close]') && t !== dlg) {
      const d = DIALOG_MAP.find(([id]) => id === dlg.id);
      if (d && openTimes.has(d[1])) openTimes.get(d[1]).interacted = true;
    }
    const pnl = t.closest('aside.bpanel');
    if (pnl && !t.closest('.bp-close, .bp-back')) {
      const p = PANEL_MAP.find(([id]) => id === pnl.id);
      if (p && openTimes.has(p[1])) openTimes.get(p[1]).interacted = true;
    }
    if (t.closest('#workspace-btn')) trackEvent('workspace_menu_open', 'workspace');
    const modBtn = t.closest('#center-dialog [data-module]');
    if (modBtn) trackEvent('center_module', modBtn.dataset.module);
    if (t.closest('#sb-collapse, #menu')) trackEvent('sidebar_toggle', 'sidebar');
    const stopBtn = t.closest('#stop');
    if (stopBtn) trackEvent(stopBtn.classList.contains('steer') ? 'reply_steer' : 'reply_stop', 'composer');
    const act = t.closest('button[data-action]');
    if (act?.dataset.action === 'edit') trackEvent('message_edit', 'message');
    if (act?.dataset.action === 'regenerate') trackEvent('message_regen', 'message');
    if (t.closest('#model-pop .model-opt')) trackEvent('model_switch', 'model');
    if (t.closest('#slash-pop .slash-opt')) trackEvent('slash_use', 'slash');
    if (t.closest('.starter-pill')) trackEvent('starter_click', 'empty');
    if (t.closest('.path-link, a[data-upload]')) trackEvent('file_preview', 'reader');
  }, { capture: true, passive: true });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushEvents({ beacon: true });
  });
  window.addEventListener('pagehide', () => flushEvents({ beacon: true }));
  onUiConfigChange((_, src) => { if (src === 'local') loadBehaviorInsights(); });
}
