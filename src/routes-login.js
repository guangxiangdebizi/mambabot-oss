// Signing in and out. Who may try is decided by login-guard.js; what happened goes to the audit
// log, and what the owner should know about (a new browser, someone guessing) to notifications.
import { passwordWeakness, readAuthRecord, verifyPassword } from './auth.js';
import { DEVICE_COOKIE, DEVICE_COOKIE_MAX_AGE, issueDevice, networkOf, readDevice } from './login-guard.js';
import { COOKIE, clientKey, readBody, readCookie, sendJson } from './http.js';

const ALERT_GAP_MS = 6 * 60 * 60 * 1000;
const WRONG_DELAY_MS = 300;

export function browserName(ua = '') {
  for (const [re, name] of [[/iPhone|iPad/i, 'iOS 设备'], [/Android/i, 'Android 设备'], [/Macintosh/i, 'macOS 浏览器'], [/Windows/i, 'Windows 浏览器'], [/Linux/i, 'Linux 浏览器']]) {
    if (re.test(ua)) return name;
  }
  return '未知设备';
}

export const tooMany = (res, gate) => sendJson(res, 429, {
  error: gate.busy ? '登录请求过于频繁，请稍后再试' : '尝试次数过多，请稍后再试', retryAfterSec: gate.retryAfterSec,
}, { 'Retry-After': String(gate.retryAfterSec) });

export function createLoginRoutes({ cfg, log, sessions, guard, twoFactor, audit, notifications, cookieFlags }) {
  const lastAlert = new Map();
  const deviceCookie = (record) => `${DEVICE_COOKIE}=${issueDevice(record)}; Max-Age=${DEVICE_COOKIE_MAX_AGE}; ${cookieFlags}`;

  const note = (action, summary, ip) => audit.record({ action, summary, ip, actor: action === 'login_ok' ? 'owner' : 'visitor' })
    .catch((err) => log.warn('登录记录写入失败', err.message));
  function alert(kind, title, body, gap = ALERT_GAP_MS) {
    if (Date.now() - (lastAlert.get(kind) ?? -Infinity) < gap) return;
    lastAlert.set(kind, Date.now());
    notifications.dispatch({ kind: 'security', severity: 'high', title, body }).catch(() => {});
  }

  async function login(req, res) {
    // Read first: a body that trickles in must not hold one of the few checking slots.
    const body = await readBody(req, 4096);
    const record = await readAuthRecord(cfg.configDir);
    const ip = clientKey(req, cfg.trustProxy);
    const ua = req.headers['user-agent'] || '';
    const device = readDevice(readCookie(req, DEVICE_COOKIE), record);
    const gate = guard.attempt({ ip, known: device && `device:${device}` });
    if (!gate.allowed) return tooMany(res, gate);

    const password = String(body.password || '');
    let right = null; // null: neither right nor wrong (an error, or the second step is still to come)
    let how = null;
    let keyOk = false;
    let lock;
    try {
      keyOk = await verifyPassword(password, record);
      if (!keyOk) right = false;
      else if (!twoFactor.enabled) right = true;
      else if (body.code) {
        how = await twoFactor.verify(body.code);
        right = Boolean(how);
      }
      if (right === false) await new Promise((r) => setTimeout(r, WRONG_DELAY_MS));
    } finally {
      lock = gate.done(right);
    }

    if (right === null) return sendJson(res, 401, { error: '请输入验证器里的 6 位数字', needCode: true });
    if (!right) {
      const minutes = Math.round(lock.lockedMs / 60000);
      note('login_failed', `${keyOk ? '登录密钥正确，两步验证没通过' : '登录密钥不正确'}（${browserName(ua)}${device ? '，登录过的浏览器' : ''}）${minutes ? `，暂停 ${minutes} 分钟` : ''}`, ip);
      if (!device && keyOk) alert('code', '有人输对了登录密钥，但没通过两步验证', `${browserName(ua)}，IP ${ip}。不是你的话，马上在 设置 › 登录与版本 更换登录密钥。`);
      else if (lock.flooded) alert('guess', '很多地址在试登录密钥', '没登录过的浏览器暂时不能登录。你登录过的浏览器不受影响。');
      else if (!device && lock.lockedMs) alert('guess', '有人在反复试登录密钥', `${networkOf(ip)} 连续输错 ${guard.burst} 次，已暂停 ${minutes} 分钟。你登录过的浏览器不受影响。`);
      return sendJson(res, 401, { error: keyOk ? '验证码不正确或已用过' : '登录密钥不正确', ...(keyOk ? { needCode: true } : {}) });
    }

    const fresh = !sessions.sessions.size && !audit.items.length; // a new installation: nobody to warn yet
    const token = await sessions.create({ ip, ua, weak: Boolean(passwordWeakness(password)) });
    note('login_ok', `${browserName(ua)}登录${device ? '' : '（第一次用的浏览器）'}${how === 'recovery' ? `，用了恢复码，还剩 ${twoFactor.status().recoveryLeft} 个` : ''}`, ip);
    if (!device && !fresh) alert('new', '有新的浏览器登录了', `${browserName(ua)}，IP ${ip}。不是你的话，在 设置 › 登录与版本 让它退出并更换登录密钥。`, 0);
    const cookies = [`${COOKIE}=${token}; Max-Age=${Math.floor(cfg.sessionTtlMs / 1000)}; ${cookieFlags}`];
    if (!device) cookies.push(deviceCookie(record));
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookies });
  }

  async function logout(res, token) {
    await sessions.destroy(token);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Max-Age=0; ${cookieFlags}` });
  }

  /** Browsers that signed in before device cookies existed, or before a key change, get theirs here. */
  async function session(req, res, authed) {
    const admin = authed && sessions.adminOf(readCookie(req, COOKIE));
    if (admin) return sendJson(res, 200, { authenticated: true, admin: { name: admin.name, accessUntil: admin.accessUntil } });
    const record = authed ? await readAuthRecord(cfg.configDir) : null;
    const missing = record && !readDevice(readCookie(req, DEVICE_COOKIE), record);
    return sendJson(res, 200, { authenticated: authed }, missing ? { 'Set-Cookie': deviceCookie(record) } : {});
  }

  return { login, logout, session, deviceCookie };
}
