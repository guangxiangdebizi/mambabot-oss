// Shared flat setting UI primitives and focused section builders extracted from extras.js.
// Each section lazy-loads ONLY its own API when its Settings category is selected.
import { icon } from './icons.js';
import { openGeminiLogin } from './gemini-login.js';
import { openCodexLogin } from './codex-login.js';
import { invalidateUsage } from './usage.js';
import { el } from './dom.js';
import { whenInZone as when } from './tasks.js';
import { cliSettingsLink } from './cli-settings.js';

const NOTIFY_KEY = 'aw.notify';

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

export function providersSection(section, h, nav = null) {
  const slot = el('div', 'set-slot');
  // A CLI installed from 可以安装的 AI 服务 shows up here at once.
  const onInstalled = () => { if (slot.isConnected) load(); else document.removeEventListener('mb-cli-installed', onInstalled); };
  document.addEventListener('mb-cli-installed', onInstalled);
  const load = async () => {
    const frag = document.createDocumentFragment();
    try {
      const { providers } = await h.api('/api/providers');
      if (providers.length) {
        // A readout, not a second switch: which service new conversations use is chosen in the
        // model picker at the top of the chat, the one place that also picks the model.
        const sec = section(providers.length > 1 ? '已接入的 AI 服务' : '当前 AI 服务');
        const list = el('div', 'perm-list');
        for (const p of providers) {
          const item = el('div', 'set-radio-item');
          const row = el('div', `perm-opt set-provider${p.active ? ' is-default' : ''}`);
          const text = el('span', 'perm-text');
          const desc = p.remote && !p.remote.available ? p.remote.message || '暂不可用' : p.email || '本机已登录账号';
          const name = el('span', 'perm-label', p.name);
          if (p.active && providers.length > 1) name.append(el('span', 'set-default-tag', '新对话默认'));
          text.append(name, el('span', 'perm-desc', desc));
          // Its CLI's version, kept current by MambaBot (cli-updater.js): 「Codex 0.177.3 · 最新」.
          if (p.cli?.text) text.append(el('span', `perm-desc set-cli-line${p.cli.state === 'error' ? ' is-warn' : ''}`, p.cli.text));
          row.append(text);
          item.append(row);
          const cli = cliSettingsLink(p.id, nav);
          const claude = /^claude(@|$)/.test(p.id) && (p.machine ? p.id : h.runtimes?.().find((r) => r.provider === 'claude' && !r.machine)?.id);
          const signIn = claude && h.openUsage ? linkBtn('登录到期与重新登录', 'link-btn', () => h.openUsage(claude)) : null;
          if (p.availability) {
            const meta = el('div', 'set-radio-meta');
            const st = el('span', 'sheet-muted', p.availability.message);
            st.setAttribute('role', 'status');
            const label = p.name;
            const caption = p.multi ? '检查默认账号' : `检查 ${label} 连接`;
            const check = linkBtn(caption, 'link-btn', async () => {
              check.disabled = true;
              check.textContent = '检查中…';
              try {
                const result = await h.api(`/api/providers/${p.id}/check`, { method: 'POST', body: { force: true, account: p.account } });
                h.toast?.(result.availability.message);
                await h.reloadModels?.();
                load();
              } catch (err) {
                check.disabled = false; check.textContent = caption;
                if (err.status !== 401) h.toast?.(err.message);
              }
            });
            const web = el('a', 'link-btn', p.webLabel || `打开 ${label} 网页`);
            web.href = p.webUrl; web.target = '_blank'; web.rel = 'noopener noreferrer';
            const acts = el('div', 'set-radio-acts');
            acts.append(check);
            if (p.webUrl) acts.append(web);
            if (cli) acts.append(cli);
            meta.append(st, acts);
            item.append(meta);
          } else if (cli || signIn) {
            const meta = el('div', 'set-radio-meta set-radio-meta-end');
            meta.append(...[signIn, cli].filter(Boolean));
            item.append(meta);
          }
          list.append(item);
        }
        sec.append(list);
        if (providers.length > 1) {
          const foot = el('p', 'sheet-muted set-provider-foot');
          foot.append(document.createTextNode('新对话默认用哪个服务，在对话顶部的模型选择器里切换。'));
          if (h.openModelPop) foot.append(linkBtn('去切换 →', 'link-btn', () => h.openModelPop()));
          sec.append(foot);
        }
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
      const { accounts, login } = await h.api('/api/gemini-accounts');
      if (accounts?.length >= 2 || (accounts?.length && login?.supported)) {
        const sec = section(accounts.length >= 2 ? '新对话默认的 Google AI 账号' : 'Google AI 账号');
        const group = el('div', 'perm-list');
        group.setAttribute('role', 'radiogroup');
        group.setAttribute('aria-label', '新对话默认的 Google AI 账号');
        for (const a of accounts) {
          const opt = el('label', 'perm-opt');
          const r = el('input');
          r.type = 'radio'; r.name = 'gemini-account'; r.value = a.id; r.checked = a.active;
          const text = el('span', 'perm-text');
          const desc = [a.email, a.plan].filter(Boolean).join(' · ') || '尚未读取账号';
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
          const item = el('div', 'set-radio-item');
          item.append(opt);
          if (a.availability) {
            const meta = el('div', 'set-radio-meta');
            const { message, checkedAt } = a.availability;
            const status = el('span', 'sheet-muted', checkedAt ? `${message} · ${when(checkedAt)}` : message);
            status.setAttribute('role', 'status');
            const acts = el('div', 'set-radio-acts');
            const check = linkBtn('检查连接', 'link-btn', async () => {
              check.disabled = true;
              check.textContent = '检查中…';
              try {
                await h.api('/api/providers/gemini/check', { method: 'POST', body: { force: true, account: a.id } });
                await h.reloadModels?.();
                await load();
              } catch (err) {
                check.disabled = false; check.textContent = '检查连接';
                if (err.status !== 401) h.toast?.(err.message);
              }
            });
            check.setAttribute('aria-label', `检查 ${a.name} 连接`);
            acts.append(check);
            if (login?.supported && a.canRenew) {
              acts.append(linkBtn('重新登录', 'link-btn', () => openGeminiLogin({
                api: h.api, target: a, reloadModels: async () => {
                  invalidateUsage(a.id ? `gemini:${a.id}` : 'gemini');
                  await h.reloadModels?.();
                  await load();
                },
              })));
            }
            meta.append(status, acts);
            item.append(meta);
          }
          if (a.notice) item.append(el('p', 'sheet-error', a.notice));
          group.append(item);
        }
        sec.append(group);
        if (login?.supported) {
          const add = el('button', 'btn btn-ghost', '＋ 添加 Antigravity 账号');
          add.type = 'button';
          add.addEventListener('click', () => openGeminiLogin({ api: h.api, reloadModels: async () => { await h.reloadModels?.(); load(); } }));
          sec.append(add);
        }
        sec.append(el('p', 'sheet-muted', '检查连接会发送一次简短的模型请求。已有对话和定时任务保持各自原账号。'));
        frag.append(sec);
      }
    } catch { /* ignore */ }

    try {
      const { accounts, login } = await h.api('/api/codex-accounts');
      if (accounts?.length >= 2 || (accounts?.length && login?.supported)) {
        const sec = section(accounts.length >= 2 ? '新对话默认的 Codex 空间 / 账号' : 'Codex 空间 / 账号');
        const group = el('div', 'perm-list');
        group.setAttribute('role', 'radiogroup');
        group.setAttribute('aria-label', '新对话默认的 Codex 空间或账号');
        for (const a of accounts) {
          const opt = el('label', 'perm-opt');
          const r = el('input');
          r.type = 'radio'; r.name = 'codex-account'; r.value = a.id; r.checked = a.active;
          const text = el('span', 'perm-text');
          const desc = [a.email, a.plan].filter(Boolean).join(' · ') || '尚未读取账号';
          text.append(el('span', 'perm-label', a.name), el('span', 'perm-desc', desc));
          opt.append(r, text);
          r.addEventListener('change', async () => {
            if (!r.checked) return;
            group.querySelectorAll('input').forEach((x) => { x.disabled = true; });
            try {
              await h.api('/api/prefs', { method: 'PUT', body: { codexAccount: a.id } });
              await h.reloadModels?.();
              h.toast?.(`新的 Codex 对话将默认使用“${a.name}”`);
              load();
            } catch (err) {
              if (err.status !== 401) h.toast?.(err.message);
              group.querySelectorAll('input').forEach((x) => { x.disabled = false; });
              const cur = accounts.find((x) => x.active);
              if (cur) group.querySelector(`input[value="${CSS.escape(cur.id)}"]`).checked = true;
            }
          });
          const item = el('div', 'set-radio-item');
          item.append(opt);
          if (a.availability) {
            const meta = el('div', 'set-radio-meta');
            const { message, checkedAt } = a.availability;
            const status = el('span', 'sheet-muted', checkedAt ? `${message} · ${when(checkedAt)}` : message);
            status.setAttribute('role', 'status');
            const acts = el('div', 'set-radio-acts');
            const check = linkBtn('检查连接', 'link-btn', async () => {
              check.disabled = true; check.textContent = '检查中…';
              try {
                await h.api('/api/providers/codex/check', { method: 'POST', body: { force: true, account: a.id } });
                await h.reloadModels?.(); await load();
              } catch (err) {
                check.disabled = false; check.textContent = '检查连接';
                if (err.status !== 401) h.toast?.(err.message);
              }
            });
            check.setAttribute('aria-label', `检查 ${a.name} 连接`);
            acts.append(check);
            if (login?.supported && a.canRenew) {
              acts.append(linkBtn('重新登录', 'link-btn', () => openCodexLogin({
                api: h.api, target: a, reloadModels: async () => {
                  invalidateUsage(a.id ? `codex:${a.id}` : 'codex');
                  await h.reloadModels?.(); await load();
                },
              })));
            }
            if (a.managed && !a.primary) {
              acts.append(linkBtn('移除', 'link-btn', async () => {
                const ok = await h.confirmAction?.(`移除 Codex 空间「${a.name}」？`, '将删除本机保存的登录凭据，保留本地历史。绑定此空间的对话和定时任务需要重新选择空间。', '移除', true);
                if (!ok) return;
                try {
                  await h.api('/api/codex-accounts/remove', { method: 'POST', body: { account: a.id } });
                  invalidateUsage(`codex:${a.id}`);
                  await h.reloadModels?.(); await load();
                  h.toast?.(`已移除“${a.name}”`);
                } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
              }));
            }
            meta.append(status, acts);
            item.append(meta);
          }
          group.append(item);
        }
        sec.append(group);
        if (login?.supported) {
          const add = el('button', 'btn btn-ghost', '＋ 添加 Codex 空间 / 账号');
          add.type = 'button';
          add.addEventListener('click', () => openCodexLogin({ api: h.api, reloadModels: async () => { await h.reloadModels?.(); load(); } }));
          sec.append(add);
        }
        sec.append(el('p', 'sheet-muted', '同一个 ChatGPT 账号的多个 Team 空间可分别添加并一键切换，也可配置「额度用完时自动换用」。切换后，当前分支的文字和部分附件会随下一条消息发送到新空间。'));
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
  const sel = el('input');
  sel.id = 'max-runs';
  sel.type = 'number';
  sel.inputMode = 'numeric';
  sel.min = '1';
  sel.disabled = true;
  sel.setAttribute('aria-label', '最多同时进行的回复数');
  const info = el('p', 'sheet-muted', '读取服务器负载中…');
  const save = el('button', 'btn btn-ghost', '应用');
  save.type = 'button';
  save.disabled = true;
  const label = el('label', 'run-label', '最多同时运行');
  label.htmlFor = sel.id;
  row.append(label, sel, save);
  sec.append(row, info);
  (async () => {
    let sys;
    try { sys = await h.api('/api/system'); } catch (err) { if (err.status !== 401) info.textContent = err.message; return; }
    if (sys.maxRunsCap) sel.max = String(sys.maxRunsCap);
    sel.disabled = false;
    sel.value = String(sys.maxRuns);
    const gb = (mb) => (mb / 1024).toFixed(1);
    const detail = el('p', 'sheet-muted');
    sec.append(detail);
    const describe = () => {
      info.textContent = `系统上限：${sys.maxRunsCap ? sys.maxRunsCap + ' 个' : '未设'}。进行中 ${sys.activeRuns} 个，满额时普通消息排队，定时任务顺延。`;
      detail.textContent = `当前建议 ${sys.suggest} 个（主要看${sys.reason === 'cpu' ? ' CPU' : '内存'}）。可用内存 ${gb(sys.memAvailableMb)} / ${gb(sys.memTotalMb)} GB，CPU ${sys.cpuCount} 核`
        + (sys.load1 == null ? '' : '，1 分钟负载 ' + sys.load1.toFixed(1))
        + (sys.swapTotalMb ? `，交换空间剩余 ${gb(sys.swapFreeMb)} / ${gb(sys.swapTotalMb)} GB` : '')
        + `。为系统预留 ${gb(sys.reserveMb)} GB，按每个新增任务 ${sys.perRunMb} MB 和一核粗估，应用前会重新检查。`;
    };
    describe();
    const changed = () => { save.disabled = !sel.value || sel.valueAsNumber === sys.maxRuns; };
    sel.addEventListener('input', changed);
    save.addEventListener('click', async () => {
      if (!sel.reportValidity()) return;
      const n = sel.valueAsNumber;
      save.disabled = true;
      sel.disabled = true;
      try {
        sys = await h.api('/api/system');
        describe();
        if (n > sys.maxRuns && n > sys.suggest && !await h.confirmAction('提高并发上限？',
          `当前建议 ${sys.suggest} 个。设为 ${n} 个可能导致卡顿、内存不足或更快耗尽额度。排队消息将自动开始。`, '仍然应用', false)) return;
        const { prefs } = await h.api('/api/prefs', { method: 'PUT', body: { maxRuns: n } });
        sys.maxRuns = prefs.maxRuns;
        h.setPrefs?.(prefs);
        h.toast?.(`最多同时 ${prefs.maxRuns} 个回复`);
      } catch (err) {
        if (err.status !== 401) h.toast?.(err.message);
        sel.value = String(sys.maxRuns);
      } finally { sel.disabled = false; changed(); }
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
