// Auth Sovereignty (web password change, multi-device sessions, portable data backup),
// Declarative Scoped Tool Policy rules, and Security Audit Log UI sections for Settings.
import { el } from './dom.js';
import { twoFactorCard } from './two-factor.js';

const EFFECT_LABEL = { allow: '自动放行', ask: '每次询问', deny: '直接拒绝' };

function fmtTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

function shortUa(ua = '') {
  if (/iPhone|iPad/i.test(ua)) return 'iOS 设备';
  if (/Android/i.test(ua)) return 'Android 设备';
  if (/Macintosh/i.test(ua)) return 'macOS 浏览器';
  if (/Windows/i.test(ua)) return 'Windows 浏览器';
  if (/Linux/i.test(ua)) return 'Linux 浏览器';
  return ua.slice(0, 32) || '未知设备';
}

/** Mounted in Settings › 登录与版本 (`about`): password change and the signed-in browsers. */
export function authSecuritySection(section, h) {
  const slot = el('div', 'set-slot');
  let sessions = null;
  let account = null; // { twoFactor, weakKey }

  const take = (res) => { sessions = res.sessions || []; account = res; };

  const loadSessions = async () => {
    try {
      const res = await h.api('/api/auth/sessions');
      take(res);
      if (slot.isConnected) render();
    } catch { /* ignore */ }
  };

  const render = () => {
    const sec = section('登录密钥与已登录的浏览器');

    if (account?.weakKey) sec.append(el('p', 'sec-warn', '现在的登录密钥太容易猜。换成 12 位以上、不含常见密码的。'));

    // 1. Change Password form
    const pwDetails = el('details', 'sec-card');
    pwDetails.append(el('summary', '', '修改网页登录密钥'));
    const pwForm = el('form', 'sec-form');
    const curIn = el('input'); curIn.type = 'password'; curIn.placeholder = '当前登录密钥'; curIn.required = true;
    const newIn = el('input'); newIn.type = 'password'; newIn.placeholder = '新密钥（至少 12 位）'; newIn.required = true;
    const cfmIn = el('input'); cfmIn.type = 'password'; cfmIn.placeholder = '再次输入新密钥'; cfmIn.required = true;
    const sub = el('button', 'btn btn-primary btn-sm', '更新密钥并让其他浏览器退出');
    sub.type = 'submit';
    pwForm.append(curIn, newIn, cfmIn, sub);
    pwForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (newIn.value !== cfmIn.value) { h.toast('两次输入的新密钥不一致'); return; }
      sub.disabled = true;
      try {
        await h.api('/api/auth/password', {
          method: 'POST',
          body: { currentPassword: curIn.value, newPassword: newIn.value, revokeOthers: true },
        });
        curIn.value = newIn.value = cfmIn.value = '';
        pwDetails.open = false;
        h.toast('登录密钥已更新，初始明文密钥文件已自动清理');
        loadSessions();
      } catch (err) {
        if (err.status !== 401) h.toast(err.message);
      } finally { sub.disabled = false; }
    });
    pwDetails.append(pwForm);
    sec.append(pwDetails);
    if (account?.twoFactor) sec.append(twoFactorCard(account.twoFactor, h, (res) => { take(res); render(); }));

    // 2. Active Sessions list
    const sesHead = el('div', 'sheet-section-head sec-sub-head');
    sesHead.append(el('span', 'ui-field-label', `已登录的浏览器（${sessions ? sessions.length : '…'}）`));
    if (sessions && sessions.length > 1) {
      const kickAll = el('button', 'link-btn danger-text', '让其他浏览器全部退出');
      kickAll.type = 'button';
      kickAll.addEventListener('click', async () => {
        const res = await h.api('/api/auth/sessions/revoke-others', { method: 'POST', body: {} });
        sessions = res.sessions || [];
        h.toast(`已让 ${res.revoked} 个其他浏览器退出登录`);
        render();
      });
      sesHead.append(kickAll);
    }
    sec.append(sesHead);

    const sesList = el('div', 'sec-list');
    if (!sessions) {
      sesList.append(el('p', 'sheet-muted', '正在读取已登录的浏览器…'));
    } else {
      for (const s of sessions) {
        const row = el('div', 'ni-ch-row');
        const info = el('div', 'ni-ch-info');
        info.append(
          el('strong', '', `${shortUa(s.ua)}${s.current ? '（就是这个）' : ''}`),
          el('span', 'sheet-muted', `IP ${s.ip || '本机'} · 最近活跃 ${fmtTime(s.lastSeenAt)}`),
        );
        row.append(info);
        if (!s.current) {
          const kick = el('button', 'link-btn danger-text', '让它退出');
          kick.type = 'button';
          kick.addEventListener('click', async () => {
            const res = await h.api(`/api/auth/sessions/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
            sessions = res.sessions || [];
            h.toast('已让这个浏览器退出登录');
            render();
          });
          row.append(kick);
        }
        sesList.append(row);
      }
    }
    sec.append(sesList);

    slot.replaceChildren(sec);
  };

  render();
  loadSessions();
  return slot;
}

/** Mounted in Settings › 权限与安全 (`security`): declarative tool rules + audit trail. */
export function policyAuditSection(section, h) {
  const slot = el('div', 'set-slot');
  let rules = null;
  let audit = null;

  const saveRules = async (next) => {
    try {
      const res = await h.api('/api/security/policy', { method: 'PUT', body: { rules: next } });
      rules = res.rules || [];
      h.toast('权限规则已更新');
      render();
    } catch (err) { if (err.status !== 401) h.toast(err.message); }
  };

  const render = () => {
    const sec = section('细粒度工具权限规则与操作审计');
    sec.append(el('p', 'sheet-muted', '按工具与关键词模式配置自动放行/询问/拒绝规则（跨 Claude / Codex / Antigravity 统一生效；系统级安全检查始终询问）。'));

    const addForm = el('form', 'sec-rule-form');
    const toolIn = el('input'); toolIn.placeholder = '工具名（如 Bash / Edit / *）'; toolIn.value = 'Bash';
    const patIn = el('input'); patIn.placeholder = '匹配模式（如 *rm -rf* 或 *npm test*）'; patIn.required = true;
    const effSel = el('select');
    for (const [k, l] of Object.entries(EFFECT_LABEL)) { const o = el('option', '', l); o.value = k; effSel.append(o); }
    effSel.value = 'deny';
    const addBtn = el('button', 'btn btn-primary btn-sm', '添加规则');
    addBtn.type = 'submit';
    addForm.append(toolIn, patIn, effSel, addBtn);
    addForm.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!patIn.value.trim()) return;
      saveRules([...(rules || []), { scope: 'global', tool: toolIn.value.trim() || '*', pattern: patIn.value.trim(), effect: effSel.value }]);
      patIn.value = '';
    });
    sec.append(addForm);

    const rList = el('div', 'sec-list');
    if (rules?.length) {
      for (const r of rules) {
        const row = el('div', 'ni-ch-row');
        const info = el('div', 'ni-ch-info');
        info.append(el('strong', '', `[${EFFECT_LABEL[r.effect] || r.effect}] ${r.tool}`), el('span', 'sheet-muted mono', r.pattern));
        const del = el('button', 'link-btn danger-text', '删除');
        del.type = 'button';
        del.addEventListener('click', () => saveRules(rules.filter((x) => x.id !== r.id)));
        row.append(info, del);
        rList.append(row);
      }
    } else if (rules) {
      rList.append(el('p', 'sheet-muted', '暂无自定义规则，当前完全遵循上方权限模式。'));
    }
    sec.append(rList);

    const audDet = el('details', 'sec-card');
    audDet.append(el('summary', '', `近期安全与授权审计日志（${audit ? audit.length : '…'} 条）`));
    const audList = el('div', 'sec-audit-list');
    if (audit?.length) {
      for (const a of audit.slice(0, 30)) {
        const row = el('div', 'sec-audit-row');
        row.append(
          el('span', 'sec-audit-ts', fmtTime(a.ts)),
          el('span', 'sec-audit-act', `${a.action}${a.decision ? `:${a.decision}` : ''}`),
          el('span', 'sec-audit-sum', a.summary || a.tool || ''),
        );
        audList.append(row);
      }
    } else {
      audList.append(el('p', 'sheet-muted', '暂无审计记录'));
    }
    audDet.append(audList);
    sec.append(audDet);

    slot.replaceChildren(sec);
  };

  render();
  Promise.all([h.api('/api/security/policy'), h.api('/api/security/audit?limit=50')])
    .then(([p, a]) => { rules = p.rules || []; audit = a.items || []; if (slot.isConnected) render(); })
    .catch(() => {});
  return slot;
}
