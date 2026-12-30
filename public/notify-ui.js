// Service Worker registration, reliable OS notifications (fixing Android Chrome),
// live Notification Inbox popover, and Settings › Outbound Push Channels configurator
// (Bark / ntfy / Telegram / Feishu / DingTalk / WeCom / Webhook).
import { icon } from './icons.js';
import { el } from './dom.js';
import { setWidgetState } from './widget-registry.js';
import { liveAnchor } from './popover-ui.js';
import { whenInZone as when } from './tasks.js';
import { segControl, toggleRow } from './settings-sections.js';
import { devicePushRow } from './push-ui.js';
import { openPlace } from './places.js';

const NOTIFY_KEY = 'aw.notify';
const $ = (id) => document.getElementById(id);

const CHANNEL_META = {
  bark: { label: 'Bark (iOS)', urlHint: 'https://api.day.app/<你的Key>' },
  ntfy: { label: 'ntfy', urlHint: 'https://ntfy.sh/<主题名>' },
  telegram: { label: 'Telegram Bot', urlHint: 'https://api.telegram.org（可选反代）' },
  feishu: { label: '飞书机器人', urlHint: 'https://open.feishu.cn/open-apis/bot/v2/hook/...' },
  dingtalk: { label: '钉钉机器人', urlHint: 'https://oapi.dingtalk.com/robot/send?access_token=...' },
  wecom: { label: '企业微信机器人', urlHint: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...' },
  webhook: { label: '通用 Webhook', urlHint: 'https://your-server.example/hook' },
};
const LEVEL_OPTS = [['all', '全部通知'], ['important', '重要与紧急'], ['urgent', '仅紧急审批/求助']];

let h = null;
let swReg = null;
let unreadCount = 0;
let inboxOpen = false;
let inboxAnchor = null;

export function registerServiceWorker(onOpenConv) {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js').then((reg) => { swReg = reg; }).catch(() => {});
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type !== 'mambabot:open-conv') return;
    if (e.data.convId) onOpenConv?.(e.data.convId);
    else openPlace(String(e.data.url || '').replace(/^\//, ''));
  });
}

const notifyEnabled = () => { try { return localStorage.getItem(NOTIFY_KEY) === '1'; } catch { return false; } };

export function showSystemNotification(title, body, { convId = null, tag = null, open = null } = {}) {
  if (document.visibilityState === 'visible') return;
  if (!document.title.startsWith('● ')) document.title = `● ${document.title}`;
  if (!notifyEnabled() || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const opts = { body: body || title, tag: tag || (convId ? `mb-${convId}` : `mb-${Date.now()}`), icon: '/icon.svg', data: { convId, ...(open ? { url: `/#${open}` } : {}) } };
  if (swReg?.showNotification) {
    swReg.showNotification(title || 'MambaBot', opts).catch(() => {});
    return;
  }
  try {
    const n = new Notification(title || 'MambaBot', opts);
    n.onclick = () => {
      window.focus();
      if (convId) h?.openConversation?.(convId);
      else openPlace(open);
      n.close();
    };
  } catch { /* ignored */ }
}

function syncBadge() {
  setWidgetState('notify', {
    dot: unreadCount > 0 ? 'warn' : 'none',
    badge: unreadCount > 0 ? `${unreadCount} 未读` : '',
    badgeTone: unreadCount > 0 ? 'warn' : '',
    tip: unreadCount > 0 ? `通知中心（${unreadCount} 条未读）` : '通知中心',
  });
  try {
    if ('setAppBadge' in navigator) {
      if (unreadCount > 0) navigator.setAppBadge(unreadCount).catch(() => {});
      else navigator.clearAppBadge?.().catch(() => {});
    }
  } catch { /* unsupported */ }
}

export function onNotifyEvent(payload) {
  if (!payload) return;
  if (typeof payload.unread === 'number') {
    unreadCount = payload.unread;
    syncBadge();
  }
  const it = payload.item;
  if (it) {
    if (it.severity === 'urgent' || it.severity === 'high') {
      if (document.visibilityState === 'visible' && it.convId !== h?.currentConvId?.()) {
        h?.showBanner?.(`${it.title}${it.body ? `：${it.body}` : ''}`, it.severity === 'urgent' ? 'warn' : 'info');
      }
      showSystemNotification(it.title, it.body, { convId: it.convId, tag: it.id, open: it.open });
    } else {
      showSystemNotification(it.title, it.body, { convId: it.convId, tag: it.id, open: it.open });
    }
  }
  if (inboxOpen) renderInbox();
}

export function closeNotifyInbox() {
  const pop = $('notify-pop');
  if (!pop || pop.hidden) return;
  pop.hidden = true;
  inboxOpen = false;
  setWidgetState('notify', { active: false });
  const scrim = $('pop-scrim');
  if (scrim && !document.querySelector('.popover:not([hidden])')) scrim.hidden = true;
}

export function openNotifyInbox(anchorEl = null) {
  const pop = $('notify-pop');
  if (!pop) return;
  if (inboxOpen) { closeNotifyInbox(); return; }
  h.closeOtherPopovers?.();
  pop.hidden = false;
  inboxOpen = true;
  setWidgetState('notify', { active: true });
  const scrim = $('pop-scrim');
  if (scrim) scrim.hidden = false;
  inboxAnchor = anchorEl;
  placeInbox();
  renderInbox();
}

/** Under its button on wide screens; a bottom sheet (stylesheet) on phones. */
function placeInbox() {
  const pop = $('notify-pop');
  if (window.innerWidth > 767) {
    const w = Math.min(360, window.innerWidth - 16);
    pop.style.width = `${w}px`;
    inboxAnchor = liveAnchor(inboxAnchor); // the bar is redrawn as soon as the bell reads as open
    const r = inboxAnchor?.isConnected ? inboxAnchor.getBoundingClientRect() : null;
    if (r && r.width > 0) {
      pop.style.left = `${Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))}px`;
      pop.style.top = `${r.bottom + 8}px`;
    } else {
      pop.style.left = `${Math.max(8, window.innerWidth - w - 12)}px`;
      pop.style.top = '52px';
    }
  } else {
    pop.style.width = '';
    pop.style.left = '';
    pop.style.top = '';
  }
}

let inboxRequest = 0;
async function renderInbox() {
  const request = ++inboxRequest;
  const pop = $('notify-pop');
  if (!pop) return;
  pop.replaceChildren(el('p', 'sheet-muted ni-empty', '读取通知中…'));
  try {
    const { items, unread } = await h.api('/api/notifications?limit=40');
    if (request !== inboxRequest || !inboxOpen) return;
    unreadCount = unread;
    syncBadge();
    const head = el('div', 'ni-head');
    head.append(el('strong', '', '通知中心'));
    const acts = el('div', 'ni-acts');
    if (unread > 0) {
      const rd = el('button', 'link-btn', '全部已读');
      rd.type = 'button';
      rd.addEventListener('click', async () => {
        await h.api('/api/notifications/read', { method: 'POST', body: { id: 'all' } });
        renderInbox();
      });
      acts.append(rd);
    }
    if (items.some((it) => it.read)) {
      const clr = el('button', 'link-btn', '清除已读');
      clr.type = 'button';
      clr.addEventListener('click', async () => {
        await h.api('/api/notifications', { method: 'DELETE' });
        renderInbox();
      });
      acts.append(clr);
    }
    const cfgBtn = el('button', 'link-btn', '推送设置');
    cfgBtn.type = 'button';
    cfgBtn.addEventListener('click', () => { closeNotifyInbox(); h.openSettings?.('push'); });
    acts.append(cfgBtn);
    head.append(acts);

    const list = el('div', 'ni-list');
    if (!items.length) {
      list.append(el('p', 'sheet-muted ni-empty', '暂无通知。待审批、浏览器求助、长任务完成或定时任务异常会汇总在这里。'));
    } else {
      for (const it of items) {
        const row = el('button', `ni-item sev-${it.resolved ? 'low' : it.severity}${it.read ? '' : ' unread'}`);
        row.type = 'button';
        const top = el('div', 'ni-item-top');
        top.append(el('span', 'ni-item-title', it.title), el('span', 'ni-item-time', it.resolved ? `已结束 · ${when(it.ts)}` : when(it.ts)));
        row.append(top);
        if (it.body) row.append(el('p', 'ni-item-body', it.body));
        row.addEventListener('click', async () => {
          if (!it.read) h.api('/api/notifications/read', { method: 'POST', body: { id: it.id } }).catch(() => {});
          closeNotifyInbox();
          if (it.convId) h.openConversation?.(it.convId);
          else openPlace(it.open);
        });
        list.append(row);
      }
    }
    pop.replaceChildren(head, list);
  } catch (err) {
    if (err.status !== 401) pop.replaceChildren(el('p', 'sheet-error ni-empty', err.message));
  }
}

export function initNotifyInbox(hooks) {
  h = hooks;
  registerServiceWorker((id) => h.openConversation?.(id));
  const pop = $('notify-pop');
  if (!pop) return;
  document.addEventListener('click', (e) => {
    if (inboxOpen && !pop.contains(e.target) && !e.target.closest('[data-widget-id="notify"]')) closeNotifyInbox();
  });
  window.addEventListener('resize', () => { if (inboxOpen) placeInbox(); });
}

/** Settings › 连接与通知: Server outbound push channels (Bark / ntfy / Telegram / IM / Webhook). */
export function pushChannelsSection(section, sh) {
  const slot = el('div', 'set-slot');
  const device = devicePushRow(sh); // kept across re-renders: it holds this browser's state
  let cfg = null;
  let adding = false;

  const save = async (patch) => {
    try {
      const res = await sh.api('/api/notifications/config', { method: 'PUT', body: patch });
      cfg = res.config;
      sh.toast?.('推送配置已保存');
      render();
    } catch (err) {
      if (err.status !== 401) sh.toast?.(err.message);
    }
  };

  const render = () => {
    const sec = section('服务端主动推送（锁屏 / 手机直达）');
    if (!cfg) {
      sec.append(el('p', 'sheet-muted', '正在读取推送配置…'));
      slot.replaceChildren(sec);
      return;
    }
    const list = el('div', 'ui-toggle-list');
    list.append(toggleRow(
      '启用服务端外推通道',
      '锁屏或切出网页时，将待审批、浏览器扫码求助与定时任务失败推送到手机或群机器人。',
      cfg.enabled !== false,
      (on) => save({ enabled: on }),
    ), device);
    sec.append(list);

    const lvl = el('div', 'ui-field');
    lvl.append(el('span', 'ui-field-label', '外推触发级别'), segControl(LEVEL_OPTS, cfg.level || 'important', '通知外推级别', (level) => save({ level })));
    sec.append(lvl);

    const qhRow = el('div', 'ui-toggle-list');
    qhRow.append(toggleRow(
      `免打扰时段（${cfg.quietHours?.start || '23:00'} – ${cfg.quietHours?.end || '08:00'}）`,
      '免打扰期间仅放行紧急审批/浏览器求助（可在通道里自定义时段）。',
      Boolean(cfg.quietHours?.enabled),
      (on) => save({ quietHours: { enabled: on } }),
    ));
    sec.append(qhRow);

    const chHead = el('div', 'sheet-section-head ni-ch-head');
    chHead.append(el('span', 'ui-field-label', `已配置通道（${cfg.channels.length}）`));
    const addBtn = el('button', 'btn btn-ghost btn-sm', adding ? '取消添加' : '+ 添加通道');
    addBtn.type = 'button';
    addBtn.addEventListener('click', () => { adding = !adding; render(); });
    chHead.append(addBtn);
    sec.append(chHead);

    if (adding) {
      const form = el('form', 'ni-form');
      const sel = el('select');
      for (const [k, m] of Object.entries(CHANNEL_META)) {
        const o = el('option', '', m.label); o.value = k; sel.append(o);
      }
      const nameIn = el('input'); nameIn.placeholder = '通道名称（如：我的 iPhone Bark）';
      const urlIn = el('input'); urlIn.placeholder = CHANNEL_META.bark.urlHint;
      const tokenIn = el('input'); tokenIn.placeholder = 'Token / Secret（可选，Telegram 必填）';
      const chatIn = el('input'); chatIn.placeholder = 'Telegram Chat ID（仅 Telegram 必填）';
      chatIn.hidden = true;
      sel.addEventListener('change', () => {
        urlIn.placeholder = CHANNEL_META[sel.value]?.urlHint || 'https://...';
        chatIn.hidden = sel.value !== 'telegram';
      });
      const sub = el('button', 'btn btn-primary btn-sm', '保存通道');
      sub.type = 'submit';
      form.append(sel, nameIn, urlIn, tokenIn, chatIn, sub);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const ch = {
          type: sel.value, name: nameIn.value.trim() || CHANNEL_META[sel.value].label,
          url: urlIn.value.trim(), token: tokenIn.value.trim(), chatId: chatIn.value.trim(),
          secret: sel.value === 'webhook' ? tokenIn.value.trim() : '', enabled: true,
        };
        await save({ channels: [...cfg.channels, ch] });
        adding = false;
        render();
      });
      sec.append(form);
    }

    const chList = el('div', 'ni-ch-list');
    for (const ch of cfg.channels) {
      const row = el('div', 'ni-ch-row');
      const info = el('div', 'ni-ch-info');
      info.append(el('strong', '', `${ch.name} (${CHANNEL_META[ch.type]?.label || ch.type})`), el('span', 'sheet-muted', ch.url || ch.chatId || '已配置'));
      const acts = el('div', 'ni-ch-acts');
      const testBtn = el('button', 'link-btn', '测试');
      testBtn.type = 'button';
      testBtn.addEventListener('click', async () => {
        testBtn.disabled = true; testBtn.textContent = '发送中…';
        try {
          const { result } = await sh.api('/api/notifications/test', { method: 'POST', body: { channelId: ch.id } });
          sh.toast?.(result.ok ? '测试推送已送达' : `推送失败：${result.error}`);
        } catch (err) { if (err.status !== 401) sh.toast?.(err.message); }
        finally { testBtn.disabled = false; testBtn.textContent = '测试'; }
      });
      const delBtn = el('button', 'link-btn danger-text', '删除');
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => save({ channels: cfg.channels.filter((x) => x.id !== ch.id) }));
      acts.append(testBtn, delBtn);
      row.append(info, acts);
      chList.append(row);
    }
    if (!cfg.channels.length && !adding) {
      chList.append(el('p', 'sheet-muted', '尚未添加推送通道。推荐 iOS 用 Bark、国内团队用飞书/钉钉/企微机器人，或跨平台 ntfy / Telegram。'));
    }
    sec.append(chList);
    slot.replaceChildren(sec);
  };

  render();
  sh.api('/api/notifications/config').then((r) => { cfg = r.config; if (slot.isConnected) render(); }).catch(() => {});
  return slot;
}
