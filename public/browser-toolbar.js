// Native BrowserOS control toolbar mounted inside #browser-panel above #bp-screen:
// Back / Forward / Reload / Address Bar / Tab Switcher / New & Close Tab / 1-click Screenshot to AI.
import { el } from './dom.js';
import { icon } from './icons.js';

export function initBrowserToolbar({ container, getHooks, getState }) {
  if (!container) return { sync() {} };

  let tabs = [];
  let activeTabId = null;
  let lastFetchAt = 0;
  let busy = false;

  const backBtn = el('button', 'icon-btn bp-tb-btn');
  backBtn.type = 'button';
  backBtn.title = '后退';
  backBtn.setAttribute('aria-label', '后退');
  backBtn.append(icon('chevron-left', 15));

  const fwdBtn = el('button', 'icon-btn bp-tb-btn');
  fwdBtn.type = 'button';
  fwdBtn.title = '前进';
  fwdBtn.setAttribute('aria-label', '前进');
  fwdBtn.append(icon('chevron-right', 15));

  const reloadBtn = el('button', 'icon-btn bp-tb-btn');
  reloadBtn.type = 'button';
  reloadBtn.title = '刷新网页';
  reloadBtn.setAttribute('aria-label', '刷新网页');
  reloadBtn.append(icon('refresh', 14));

  const urlForm = el('form', 'bp-url-form');
  const urlInput = el('input', 'bp-url-input');
  urlInput.type = 'text';
  urlInput.placeholder = '输入网址并回车…';
  urlInput.autocomplete = 'off';
  urlInput.spellcheck = false;
  urlInput.setAttribute('aria-label', '浏览器地址栏');
  urlForm.append(urlInput);

  const tabSel = el('select', 'bp-tab-sel');
  tabSel.setAttribute('aria-label', '切换标签页');

  const newTabBtn = el('button', 'icon-btn bp-tb-btn');
  newTabBtn.type = 'button';
  newTabBtn.title = '新建标签页';
  newTabBtn.setAttribute('aria-label', '新建标签页');
  newTabBtn.append(icon('plus', 15));

  const closeTabBtn = el('button', 'icon-btn bp-tb-btn');
  closeTabBtn.type = 'button';
  closeTabBtn.title = '关闭当前标签页';
  closeTabBtn.setAttribute('aria-label', '关闭当前标签页');
  closeTabBtn.append(icon('x', 14));

  const shotBtn = el('button', 'btn btn-ghost btn-sm bp-shot-btn', '截屏发给 AI');
  shotBtn.type = 'button';
  shotBtn.title = '将当前页面截屏作为附件发给 AI';

  const row1 = el('div', 'bp-tb-row');
  row1.append(backBtn, fwdBtn, reloadBtn, urlForm);
  const row2 = el('div', 'bp-tb-row bp-tb-tabs');
  row2.append(tabSel, newTabBtn, closeTabBtn, shotBtn);
  container.replaceChildren(row1, row2);

  const api = () => getHooks()?.api;
  const toast = (m) => getHooks()?.toast?.(m);

  const renderTabs = () => {
    tabSel.replaceChildren();
    if (!tabs.length) {
      const o = document.createElement('option');
      o.value = '';
      o.textContent = '（无页面标签）';
      tabSel.append(o);
      return;
    }
    if (!activeTabId || !tabs.some((t) => t.id === activeTabId)) activeTabId = tabs[0].id;
    for (const t of tabs) {
      const o = document.createElement('option');
      o.value = t.id;
      const label = (t.title || t.url || '新标签页').slice(0, 36);
      o.textContent = label;
      tabSel.append(o);
    }
    tabSel.value = activeTabId;
    const cur = tabs.find((t) => t.id === activeTabId);
    if (cur && document.activeElement !== urlInput) urlInput.value = cur.url || '';
  };

  async function refreshTabs(force = false) {
    if (getState()?.state !== 'ready') return;
    if (!force && Date.now() - lastFetchAt < 2500) return;
    lastFetchAt = Date.now();
    try {
      const res = await api()('/api/browser/control/tabs');
      tabs = res.tabs || [];
      renderTabs();
    } catch { /* CDP may still be warming up */ }
  }

  async function runAction(fn) {
    if (busy || getState()?.state !== 'ready') return;
    busy = true;
    try {
      await fn();
      setTimeout(() => refreshTabs(true), 350);
    } catch (err) {
      if (err.status !== 401) toast(err.message);
    } finally {
      busy = false;
    }
  }

  backBtn.addEventListener('click', () => runAction(() => api()('/api/browser/control/nav', { method: 'POST', body: { tabId: activeTabId, action: 'back' } })));
  fwdBtn.addEventListener('click', () => runAction(() => api()('/api/browser/control/nav', { method: 'POST', body: { tabId: activeTabId, action: 'forward' } })));
  reloadBtn.addEventListener('click', () => runAction(() => api()('/api/browser/control/nav', { method: 'POST', body: { tabId: activeTabId, action: 'reload' } })));

  urlForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const u = urlInput.value.trim();
    if (!u) return;
    urlInput.blur();
    runAction(() => api()('/api/browser/control/navigate', { method: 'POST', body: { tabId: activeTabId, url: u } }));
  });

  tabSel.addEventListener('change', () => {
    activeTabId = tabSel.value || null;
    if (!activeTabId) return;
    runAction(() => api()('/api/browser/control/activate', { method: 'POST', body: { tabId: activeTabId } }));
  });

  newTabBtn.addEventListener('click', () => runAction(async () => {
    const r = await api()('/api/browser/control/new', { method: 'POST', body: { url: 'about:blank' } });
    if (r?.id) activeTabId = r.id;
  }));

  closeTabBtn.addEventListener('click', () => {
    if (!activeTabId || tabs.length <= 1) { toast('保留最后一个标签页'); return; }
    const id = activeTabId;
    activeTabId = null;
    runAction(() => api()('/api/browser/control/close', { method: 'POST', body: { tabId: id } }));
  });

  shotBtn.addEventListener('click', () => runAction(async () => {
    shotBtn.disabled = true;
    shotBtn.textContent = '截屏中…';
    try {
      const r = await api()('/api/browser/control/screenshot', { method: 'POST', body: { tabId: activeTabId } });
      if (r?.attachment) {
        window.dispatchEvent(new CustomEvent('mambabot:attach', { detail: r.attachment }));
        toast('已截取浏览器画面并附到输入框');
      }
    } finally {
      shotBtn.disabled = false;
      shotBtn.textContent = '截屏发给 AI';
    }
  }));

  return {
    sync(snap, isOpen) {
      const ready = snap?.state === 'ready';
      container.hidden = !ready;
      if (ready && isOpen) refreshTabs(false);
    },
  };
}
