// 「这台设备接收系统通知」: this browser's Web Push subscription. With it the server's outbound
// notifications (same levels and quiet hours as the other channels) reach this device even with
// every tab closed or the phone locked; a tap opens the conversation (sw.js).
import { el } from './dom.js';
import { toggleRow } from './settings-sections.js';

const TITLE = '这台设备接收系统通知';
const DESC = '关掉网页、手机锁屏也能收到，点通知直达对应对话。';

const keyBytes = (b64u) => {
  const bin = atob(b64u.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const sameKey = (buf, b64u) => {
  if (!buf) return false;
  const a = new Uint8Array(buf);
  const k = keyBytes(b64u);
  return a.length === k.length && a.every((x, i) => x === k[i]);
};

const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;

/** Why this browser cannot subscribe ('' when it can). */
function blocker() {
  if (!window.isSecureContext) return '需要通过 HTTPS 地址打开 MambaBot 才能接收系统通知。';
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || typeof Notification === 'undefined') {
    return isIos() && !standalone()
      ? 'iPhone / iPad 需先在 Safari 里“添加到主屏幕”，再从桌面图标打开 MambaBot 开启。'
      : '当前浏览器不支持系统通知。';
  }
  if (Notification.permission === 'denied') return '浏览器已拦截本网站的通知，需在浏览器的网站设置里重新允许。';
  return '';
}

function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return [br, os].filter(Boolean).join(' · ');
}

const registration = () => Promise.race([
  navigator.serviceWorker.ready,
  new Promise((_, reject) => { setTimeout(() => reject(new Error('后台服务未就绪，请刷新页面后再试')), 8000); }),
]);

/** The switch row; `sh` is the settings hooks (api, toast). */
export function devicePushRow(sh) {
  const slot = el('div', 'push-device');
  let sub = null;
  let busy = false;
  let checking = !blocker();
  let vapidKey = null;

  const paint = () => {
    const why = blocker();
    const row = toggleRow(TITLE, DESC, Boolean(sub) && !why, (on, inp) => (on ? enable(inp) : disable()), {
      disabled: Boolean(why) || busy || checking, note: why || (busy ? '正在设置…' : ''),
    });
    row.dataset.state = why ? 'blocked' : sub ? 'on' : 'off';
    const nodes = [row];
    if (sub && !why && !busy) {
      const test = el('button', 'link-btn push-device-test', '发一条测试通知');
      test.type = 'button';
      test.addEventListener('click', sendTest);
      nodes.push(test);
    }
    slot.replaceChildren(...nodes);
  };

  async function register(current) {
    await sh.api('/api/notifications/push-sub', { method: 'POST', body: { subscription: current.toJSON(), label: deviceLabel() } });
    sub = current;
  }

  async function enable(inp) {
    busy = true;
    paint();
    try {
      const reg = await registration();
      vapidKey ||= (await sh.api('/api/notifications/vapid-key')).publicKey;
      let current = await reg.pushManager.getSubscription();
      if (current && !sameKey(current.options?.applicationServerKey, vapidKey)) {
        await current.unsubscribe();
        current = null;
      }
      // Asks for the notification permission itself, as close to the tap as it can (Safari wants that).
      current ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(vapidKey) });
      await register(current);
      sh.toast?.('这台设备会收到系统通知');
    } catch (err) {
      if (err.status === 401) return;
      sh.toast?.(Notification.permission === 'granted' ? `开启失败：${err.message}` : '没有获得通知权限');
    } finally {
      busy = false;
      if (inp) inp.checked = Boolean(sub);
      paint();
    }
  }

  async function disable() {
    busy = true;
    paint();
    try {
      const reg = await registration();
      const current = sub || await reg.pushManager.getSubscription();
      if (current) {
        await sh.api('/api/notifications/push-sub', { method: 'DELETE', body: { endpoint: current.endpoint } }).catch(() => {});
        await current.unsubscribe().catch(() => {});
      }
      sub = null;
    } catch (err) {
      if (err.status !== 401) sh.toast?.(err.message);
    } finally {
      busy = false;
      paint();
    }
  }

  async function sendTest() {
    try {
      const { result } = await sh.api('/api/notifications/push-test', { method: 'POST', body: { endpoint: sub.endpoint } });
      sh.toast?.(result.ok ? '测试通知已发出' : `发送失败：${result.error}`);
    } catch (err) {
      if (err.status === 404) { sub = null; paint(); }
      if (err.status !== 401) sh.toast?.(err.message);
    }
  }

  // What this browser already has; re-sent so the server knows it (and renewed after a key change).
  // The key is fetched now so that a tap on the switch goes straight to the browser's prompt.
  (async () => {
    if (!checking) return;
    const key = sh.api('/api/notifications/vapid-key').then((r) => { vapidKey = r.publicKey; return vapidKey; });
    key.catch(() => {});
    try {
      const reg = await registration();
      let current = await reg.pushManager.getSubscription();
      if (!current || Notification.permission !== 'granted') { await key; return; }
      sub = current;
      checking = false;
      paint();
      if (!sameKey(current.options?.applicationServerKey, await key)) {
        await current.unsubscribe();
        current = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(vapidKey) });
      }
      await register(current);
    } catch { /* shows what this browser has */ } finally {
      checking = false;
      paint();
    }
  })();

  paint();
  return slot;
}
