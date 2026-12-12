// Shared flat setting UI primitives and focused section builders extracted from extras.js.
// Each section lazy-loads ONLY its own API when its Settings category is selected.
import { icon } from './icons.js';
import { el } from './dom.js';
import { whenInZone as when } from './tasks.js';

const NOTIFY_KEY = 'aw.notify';
const PER_RUN_MB = 400;

export function segControl(options, current, label, onPick) {
  const seg = el('div', 'seg');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', label);
  const pick = (val) => {
    for (const b of seg.children) {
      const on = b.dataset.val === val;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    onPick(val);
  };
  for (const [val, text] of options) {
    const b = el('button', '', text);
    b.type = 'button';
    b.dataset.val = val;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(val === current));
    b.tabIndex = val === current ? 0 : -1;
    b.addEventListener('click', () => { if (b.getAttribute('aria-checked') !== 'true') pick(val); });
    seg.append(b);
  }
  return seg;
}

export function toggleRow(title, desc, checked, onChange, { disabled = false, note = '' } = {}) {
  const row = el('label', `ui-toggle-row${disabled ? ' disabled' : ''}`);
  const text = el('span', 'ui-toggle-text');
  text.append(el('span', 'ui-toggle-title', title), el('span', 'ui-toggle-desc', note || desc));
  const sw = el('span', 'ui-switch');
  const inp = el('input');
  inp.type = 'checkbox';
  inp.checked = checked;
  inp.disabled = disabled;
  inp.addEventListener('change', () => onChange(inp.checked, inp));
  sw.append(inp, el('span', 'ui-switch-track'));
  row.append(text, sw);
  return row;
}

function linkBtn(text, cls, onClick) {
  const b = el('button', cls, text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

/* ---------------- AI providers & default Claude accounts ---------------- */

export function providersSection(section, h) {
  const slot = el('div', 'set-slot');
  const load = async () => {
    const frag = document.createDocumentFragment();
    try {
      const { providers, active } = await h.api('/api/providers');
      if (providers.length > 1) {
        const sec = section('新对话默认的 AI 服务');
        const group = el('div', 'perm-list');
        group.setAttribute('role', 'radiogroup');
        group.setAttribute('aria-label', 'AI 服务与账号');
        for (const p of providers) {
          const item = el('div', 'set-radio-item');
          const opt = el('label', 'perm-opt');
          const input = el('input');
          input.type = 'radio'; input.name = 'ai-provider'; input.value = p.id; input.checked = p.active;
          input.disabled = p.remote ? !p.remote.available && !p.active : Boolean(p.availability && !['ready', 'unknown'].includes(p.availability.state));
          input.dataset.available = String(!input.disabled);
          const text = el('span', 'perm-text');
          const desc = p.remote && !p.remote.available ? p.remote.message || '暂不可用' : p.email || '本机已登录账号';
          text.append(el('span', 'perm-label', p.name), el('span', 'perm-desc', desc));
          // Its CLI's version, kept current by MambaBot (cli-updater.js): 「Codex 0.177.3 · 最新」.
          if (p.cli?.text) text.append(el('span', `perm-desc set-cli-line${p.cli.state === 'error' ? ' is-warn' : ''}`, p.cli.text));
          opt.append(input, text);
          item.append(opt);
          if (p.availability) {
            const meta = el('div', 'set-radio-meta');
            const st = el('span', 'sheet-muted', p.availability.message);
            st.setAttribute('role', 'status');
            const label = p.id === 'codex' ? 'Codex' : 'Antigravity';
            const check = linkBtn(`检查 ${label} 连接`, 'link-btn', async () => {
              check.disabled = true;
              check.textContent = '检查中…';
              try {
                const result = await h.api(`/api/providers/${p.id}/check`, { method: 'POST', body: { force: true } });
                h.toast?.(result.availability.message);
                await h.reloadModels?.();
                load();
              } catch (err) {
                check.disabled = false; check.textContent = `检查 ${label} 连接`;
                if (err.status !== 401) h.toast?.(err.message);
              }
            });
            const web = el('a', 'link-btn', p.webLabel || `打开 ${label} 网页`);
            web.href = p.webUrl; web.target = '_blank'; web.rel = 'noopener noreferrer';
            const acts = el('div', 'set-radio-acts');
            acts.append(check, web);
            meta.append(st, acts);
            item.append(meta);
          }
          input.addEventListener('change', async () => {
            if (!input.checked) return;
            group.querySelectorAll('input').forEach((x) => { x.disabled = true; });
            try {
              const { prefs } = await h.api('/api/prefs', { method: 'PUT', body: p.machine ? { runtime: p.id } : { provider: p.id } });
              h.setPrefs?.(prefs);
              await h.reloadModels?.();
              h.toast?.(`新对话将默认使用 ${p.name}；已有对话和定时任务不变`);
              load();
            } catch (err) {
              input.checked = false;
              const old = group.querySelector(`input[value="${CSS.escape(active)}"]`);
              if (old) old.checked = true;
              group.querySelectorAll('input').forEach((x) => { x.disabled = x.dataset.available !== 'true'; });
              if (err.status !== 401) h.toast?.(err.message);
            }
          });
          group.append(item);
        }
        sec.append(group, el('p', 'sheet-muted', '仅决定新对话默认服务；已有对话与定时任务不受影响。'));
        frag.append(sec);
      } else if (providers.length === 1) {
        const only = providers[0];
        const sec = section('当前 AI 服务');
        const dl = el('dl', 'kv');
        dl.append(el('dt', '', '服务'), el('dd', '', only.name));
        if (only.email) dl.append(el('dt', '', '当前账号'), el('dd', '', only.email));
        sec.append(dl, el('p', 'sheet-muted', '实时额度与剩余重置时间可在侧栏左下角账户菜单 ›「额度与用量」中查看。'));
        frag.append(sec);
      }
    } catch { /* older servers */ }

    try {
      const { accounts } = await h.api('/api/claude-accounts');
      if (accounts?.length >= 2) {
        const sec = section('新对话默认的 Claude 账号');
        const group = el('div', 'perm-list');
        group.setAttribute('role', 'radiogroup');
        group.setAttribute('aria-label', '新对话默认的 Claude 账号');
        for (const a of accounts) {
          const opt = el('label', 'perm-opt');
          const r = el('input');
          r.type = 'radio'; r.name = 'claude-account'; r.value = a.id; r.checked = a.active;
          const text = el('span', 'perm-text');
          const desc = [a.email, a.plan, a.sharedHistory ? '共享对话记录和记忆' : '独立对话记录'].filter(Boolean).join(' · ');
          text.append(el('span', 'perm-label', a.name), el('span', 'perm-desc', desc));
          opt.append(r, text);
          r.addEventListener('change', async () => {
            if (!r.checked) return;
            group.querySelectorAll('input').forEach((x) => { x.disabled = true; });
            try {
              await h.api('/api/prefs', { method: 'PUT', body: { claudeAccount: a.id } });
              await h.reloadModels?.();
              h.toast?.(`新的 Claude 对话将默认使用“${a.name}”`);
              load();
            } catch (err) {
              if (err.status !== 401) h.toast?.(err.message);
              group.querySelectorAll('input').forEach((x) => { x.disabled = false; });
              const cur = accounts.find((x) => x.active);
              if (cur) group.querySelector(`input[value="${CSS.escape(cur.id)}"]`).checked = true;
            }
          });
          group.append(opt);
        }
        sec.append(group, el('p', 'sheet-muted', '仅显示已实际登录的 Claude 账号。已有对话和定时任务保持各自原账号。'));
        frag.append(sec);
      }
    } catch { /* ignore */ }

    try {
      const { accounts } = await h.api('/api/gemini-accounts');
      if (accounts?.length >= 2) {
        const sec = section('新对话默认的 Google AI 账号');
        const group = el('div', 'perm-list');
        group.setAttribute('role', 'radiogroup');
        group.setAttribute('aria-label', '新对话默认的 Google AI 账号');
        for (const a of accounts) {
          const opt = el('label', 'perm-opt');
          const r = el('input');
          r.type = 'radio'; r.name = 'gemini-account'; r.value = a.id; r.checked = a.active;
          const text = el('span', 'perm-text');
          const desc = [a.email, a.plan].filter(Boolean).join(' · ') || '已登录账号';
          text.append(el('span', 'perm-label', a.name), el('span', 'perm-desc', desc));
          opt.append(r, text);
          r.addEventListener('change', async () => {
            if (!r.checked) return;
            group.querySelectorAll('input').forEach((x) => { x.disabled = true; });
            try {
              await h.api('/api/prefs', { method: 'PUT', body: { geminiAccount: a.id } });
              await h.reloadModels?.();
              h.toast?.(`新的 Google AI 对话将默认使用“${a.name}”`);
              load();
            } catch (err) {
              if (err.status !== 401) h.toast?.(err.message);
              group.querySelectorAll('input').forEach((x) => { x.disabled = false; });
              const cur = accounts.find((x) => x.active);
              if (cur) group.querySelector(`input[value="${CSS.escape(cur.id)}"]`).checked = true;
            }
          });
          group.append(opt);
        }
        sec.append(group, el('p', 'sheet-muted', '仅显示已实际登录的 Google AI 账号。已有对话和定时任务保持各自原账号。'));
        frag.append(sec);
      }
    } catch { /* ignore */ }
    if (slot.isConnected) slot.replaceChildren(frag);
  };
  load();
  return slot;
}

/* ---------------- permissions & remote images ---------------- */

const PERM_OPTIONS = [
  ['manual', '逐条确认', '每次执行工具或命令前弹出审批卡片。'],
  ['acceptEdits', '自动允许改文件', '读写与编辑文件直接放行，运行命令仍需确认。'],
  ['auto', '自动判断', '常规操作自动放行，高风险动作弹出审批。'],
  ['bypassPermissions', '完全放行', '所有工具直接执行（删除、系统配置与外发仍须本人同意）。'],
];

export function permissionSection(section, h) {
  const sec = section('执行权限');
  const current = h.prefs?.().permissionMode || 'auto';
  const group = el('div', 'perm-list');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', '权限模式');
  const warn = el('p', 'perm-warn', '完全放行下，所有已登录设备与定时任务可直接执行命令，请保管好登录密钥。');
  warn.hidden = current !== 'bypassPermissions';
  for (const [value, label, desc] of PERM_OPTIONS) {
    const opt = el('label', `perm-opt${value === 'bypassPermissions' ? ' risky' : ''}`);
    const r = el('input');
    r.type = 'radio'; r.name = 'perm-mode'; r.value = value; r.checked = value === current;
    const text = el('span', 'perm-text');
    text.append(el('span', 'perm-label', label), el('span', 'perm-desc', desc));
    opt.append(r, text);
    r.addEventListener('change', async () => {
      if (!r.checked) return;
      group.querySelectorAll('input').forEach((x) => { x.disabled = true; });
      try {
        const { prefs } = await h.api('/api/prefs', { method: 'PUT', body: { permissionMode: value } });
        h.setPrefs?.(prefs);
        warn.hidden = value !== 'bypassPermissions';
        h.toast?.(`已切换为“${label}”，从下一条回复开始生效`);
      } catch (err) {
        if (err.status !== 401) h.toast?.(err.message);
        group.querySelector(`input[value="${h.prefs?.().permissionMode || 'auto'}"]`).checked = true;
      } finally {
        group.querySelectorAll('input').forEach((x) => { x.disabled = false; });
      }
    });
    group.append(opt);
  }
  sec.append(group, warn, el('p', 'sheet-muted', '对所有对话和定时任务生效；正在进行的回复保持原模式。'));
  return sec;
}

const REMOTE_OPTIONS = [
  ['auto', '自动显示', '回复中的外链图片由服务器代为加载并直接展示。'],
  ['click', '点击后显示', '先显示加载按钮，点击后再请求外部图片。'],
];

export function remoteImagesSection(section, h) {
  const sec = section('外链图片');
  const current = h.prefs?.().remoteImages || 'auto';
  const group = el('div', 'perm-list');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', '回复中的网络图片');
  for (const [value, label, desc] of REMOTE_OPTIONS) {
    const opt = el('label', 'perm-opt');
    const r = el('input');
    r.type = 'radio'; r.name = 'remote-images'; r.value = value; r.checked = value === current;
    const text = el('span', 'perm-text');
    text.append(el('span', 'perm-label', label), el('span', 'perm-desc', desc));
    opt.append(r, text);
    r.addEventListener('change', async () => {
      if (!r.checked) return;
      group.querySelectorAll('input').forEach((x) => { x.disabled = true; });
      try {
        const { prefs } = await h.api('/api/prefs', { method: 'PUT', body: { remoteImages: value } });
        h.setPrefs?.(prefs);
        h.rerender?.();
        h.toast?.(`网络图片：${label}`);
      } catch (err) {
        if (err.status !== 401) h.toast?.(err.message);
        group.querySelector(`input[value="${h.prefs?.().remoteImages || 'auto'}"]`).checked = true;
      } finally {
        group.querySelectorAll('input').forEach((x) => { x.disabled = false; });
      }
    });
    group.append(opt);
  }
  sec.append(group, el('p', 'sheet-muted', '服务器本地图片（截图、生成的图表）始终直接显示。'));
  return sec;
}

/* ---------------- concurrency, notifications, shares & site links ---------------- */

export function concurrencySection(section, h) {
  const sec = section('同时进行的回复');
  const row = el('div', 'inline-row');
  const sel = el('select');
  sel.id = 'max-runs';
  sel.setAttribute('aria-label', '最多同时进行的回复数');
  const info = el('p', 'sheet-muted', '读取服务器内存状态中…');
  row.append(el('label', 'run-label', '最多同时运行'), sel, el('span', '', '个回复'));
  sec.append(row, info);
  (async () => {
    let sys;
    try { sys = await h.api('/api/system'); } catch (err) { if (err.status !== 401) info.textContent = err.message; return; }
    for (let n = 1; n <= sys.maxRunsCap; n += 1) { const o = el('option', '', String(n)); o.value = String(n); sel.append(o); }
    sel.value = String(sys.maxRuns);
    const gb = (mb) => (mb / 1024).toFixed(1);
    const suggest = sys.memAvailableMb ? Math.max(1, Math.min(sys.maxRunsCap, Math.floor((sys.memAvailableMb + sys.activeRuns * PER_RUN_MB) / PER_RUN_MB))) : null;
    info.textContent = `每条进行中的回复约占 300–400 MB 内存；超限时新消息提示稍后再试，定时任务顺延。`
      + (sys.memTotalMb ? ` 当前可用 ${gb(sys.memAvailableMb)} GB / ${gb(sys.memTotalMb)} GB，进行中 ${sys.activeRuns} 个${suggest ? `，建议不超过 ${suggest} 个` : ''}。` : '');
    sel.addEventListener('change', async () => {
      sel.disabled = true;
      try {
        const { prefs } = await h.api('/api/prefs', { method: 'PUT', body: { maxRuns: Number(sel.value) } });
        h.setPrefs?.(prefs);
        h.toast?.(`最多同时 ${prefs.maxRuns} 个回复`);
      } catch (err) {
        if (err.status !== 401) h.toast?.(err.message);
        sel.value = String(sys.maxRuns);
      } finally { sel.disabled = false; }
    });
  })();
  return sec;
}

const notifySupported = () => typeof Notification !== 'undefined';
const notifyEnabled = () => { try { return localStorage.getItem(NOTIFY_KEY) === '1'; } catch { return false; } };

export function notifySection(section, h) {
  const sec = section('桌面与系统通知');
  const checked = notifyEnabled() && notifySupported() && Notification.permission === 'granted';
  const list = el('div', 'ui-toggle-list');
  const note = el('p', 'sheet-muted');
  const explain = () => {
    if (!notifySupported()) note.textContent = '当前浏览器不支持网页通知。iPhone 请先“添加到主屏幕”后从桌面打开。';
    else if (Notification.permission === 'denied') note.textContent = '浏览器已拦截本网站通知，需在浏览器网站设置里重新允许。';
    else note.textContent = '';
    note.hidden = !note.textContent;
  };
  list.append(toggleRow(
    '后台完成与授权提醒',
    '网页在后台时，回复完成、出错或需要授权时发送系统通知（仅当前设备生效）。',
    checked,
    async (want, inp) => {
      let on = want;
      if (on && Notification.permission !== 'granted') on = (await Notification.requestPermission()) === 'granted';
      inp.checked = on;
      try { localStorage.setItem(NOTIFY_KEY, on ? '1' : '0'); } catch { /* ignore */ }
      explain();
      if (on) h.toast?.('已开启通知');
    },
    { disabled: !notifySupported() },
  ));
  explain();
  sec.append(list, note);
  return sec;
}

export function sharesSection(section, h) {
  const sec = section('已分享的对话');
  const body = el('div');
  body.append(el('p', 'sheet-muted', '正在读取…'));
  sec.append(body);
  (async () => {
    let list;
    try { list = (await h.api('/api/shares')).shares; } catch (err) {
      if (err.status !== 401) body.replaceChildren(el('p', 'sheet-error', err.message));
      return;
    }
    if (!list.length) {
      body.replaceChildren(el('p', 'sheet-muted', '暂无正在分享的只读链接。在任意对话右上角「⋯」菜单可创建分享。'));
      return;
    }
    const ul = el('ul', 'share-list');
    for (const s of list) {
      const li = el('li', 'share-item');
      const a = el('a', '', s.title);
      a.href = `${location.origin}/s/${s.token}`;
      a.target = '_blank'; a.rel = 'noopener noreferrer';
      li.append(a, el('span', '', when(s.updatedAt)), linkBtn('停止分享', 'link-btn danger-text', async () => {
        try {
          await h.api(`/api/shares/${s.token}`, { method: 'DELETE' });
          h.toast?.('已停止分享');
          li.remove();
          if (!ul.children.length) body.replaceChildren(el('p', 'sheet-muted', '没有正在分享的对话。'));
        } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
      }));
      ul.append(li);
    }
    body.replaceChildren(ul);
  })();
  return sec;
}

export function accountLinksSection(section, h) {
  const slot = el('div');
  (async () => {
    let links;
    try { links = (await h.api('/api/account-links')).links; } catch { return; }
    if (!links?.length || !slot.isConnected) return;
    const sec = section('切换其他站点');
    const list = el('div', 'account-links');
    for (const link of links) {
      const current = new URL(link.url).host === location.host;
      const item = el(current ? 'span' : 'a', `account-link${current ? ' current' : ''}`);
      if (!current) item.href = link.url;
      item.append(el('span', '', link.name), el('span', 'account-link-note', current ? '当前' : new URL(link.url).host));
      list.append(item);
    }
    sec.append(list, el('p', 'sheet-muted', '每个站点为独立 MambaBot 实例，会话与配置互不相通。'));
    slot.replaceChildren(sec);
  })();
  return slot;
}
