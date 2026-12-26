// Each AI CLI's own settings (server: src/cli-settings.js): a sub-page per CLI under
// Settings › AI 服务 (the few that matter first, everything else searchable under 全部设置), the
// one-tap 「自动压缩」 row in the context ring's popover, and the 「安装」 rows for supported CLIs
// that are missing here or on a connected computer (src/cli-install.js).
import { el } from './dom.js';
import { icon } from './icons.js';
import { closePops, toast } from './popover-ui.js';
import { addContextPopSection, onContextMeterChange } from './context-meter.js';

const NAMES = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };
const COMPACT = '@compactAt';
const DEFAULT_EFFORT = '@defaultEffort';
const SHOW_MAX = 40;

/** `claude`, `codex@pc`, `gemini:acct` … → the CLI whose settings apply, or null. */
export function toolOf(id) {
  const s = String(id || '').toLowerCase();
  if (s.startsWith('claude')) return 'claude';
  if (s.startsWith('codex')) return 'codex';
  if (/^(gemini|agy|antigravity)/.test(s)) return 'agy';
  return null;
}

async function call(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method, credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `请求失败（${res.status}）`), { status: res.status });
  return data;
}

const openSettingsPage = (id) => document.dispatchEvent(new CustomEvent('mb-open-settings', { detail: id }));

export function seg(options, current, label, onPick) {
  const box = el('div', 'seg cli-seg');
  box.setAttribute('role', 'radiogroup');
  box.setAttribute('aria-label', label);
  for (const [val, text] of options) {
    const b = el('button', '', text);
    b.type = 'button';
    b.dataset.val = val;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(val === current));
    b.addEventListener('click', () => { if (b.getAttribute('aria-checked') !== 'true') onPick(val); });
    box.append(b);
  }
  return box;
}

const shown = (v) => (v === true ? '开' : v === false ? '关' : v === '' ? '（空）' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** One control for a field, saving on change; `save(value)` with null resets it. */
function control(f, save) {
  const set = f.value !== undefined;
  if (f.key === COMPACT) {
    const opts = [['', '默认'], ['70', '70%'], ['80', '80%'], ['90', '90%'], ['100', '100%']];
    if (set && !opts.some(([v]) => v === String(f.value))) opts.push([String(f.value), `${f.value}%`]);
    return seg(opts, set ? String(f.value) : '', f.label || '压缩时机', (v) => save(v === '' ? null : Number(v)));
  }
  if (f.type === 'boolean') {
    const sw = el('span', 'ui-switch');
    const inp = el('input');
    inp.type = 'checkbox';
    inp.checked = set ? f.value === true : f.default === true;
    inp.setAttribute('aria-label', f.label || f.key);
    inp.addEventListener('change', () => save(inp.checked));
    sw.append(inp, el('span', 'ui-switch-track'));
    return sw;
  }
  if (f.type === 'enum') {
    const sel = el('select', 'cli-input');
    sel.setAttribute('aria-label', f.label || f.key);
    const def = el('option', '', f.default !== undefined ? `默认（${shown(f.default)}）` : '默认');
    def.value = '\u0000';
    sel.append(def);
    for (const v of f.enum) {
      const o = el('option', '', shown(v));
      o.value = String(v);
      sel.append(o);
    }
    sel.value = set ? String(f.value) : '\u0000';
    sel.addEventListener('change', () => save(sel.value === '\u0000' ? null : sel.value));
    return sel;
  }
  const inp = el('input', 'cli-input');
  inp.type = f.type === 'integer' || f.type === 'number' ? 'number' : 'text';
  if (f.min !== undefined) inp.min = String(f.min);
  if (f.max !== undefined) inp.max = String(f.max);
  inp.setAttribute('aria-label', f.label || f.key);
  inp.value = set ? (typeof f.value === 'object' ? JSON.stringify(f.value) : String(f.value)) : '';
  inp.placeholder = f.default !== undefined && f.default !== null ? `默认 ${shown(f.default)}` : '默认';
  inp.enterKeyHint = 'done';
  inp.addEventListener('change', () => save(inp.value.trim() === '' ? null : inp.value.trim()));
  return inp;
}

function fieldRow(f, save, { featured = false } = {}) {
  const row = el('div', `cli-row${featured ? ' is-featured' : ''}${f.type === 'boolean' && f.key !== COMPACT ? ' is-inline' : ''}`);
  const text = el('div', 'cli-row-text');
  const head = el('div', 'cli-row-head');
  head.append(featured ? el('span', 'cli-row-title', f.label) : el('code', 'cli-key', f.key));
  if (f.value !== undefined) {
    const reset = el('button', 'cli-reset', '恢复默认');
    reset.type = 'button';
    reset.addEventListener('click', () => save(null));
    head.append(reset);
  }
  text.append(head);
  const desc = featured ? f.hint || f.description : f.description;
  if (desc) {
    const d = el('span', 'cli-desc', desc);
    if (!featured) {
      d.title = desc;
      d.addEventListener('click', () => d.classList.toggle('is-open'));
    }
    text.append(d);
  }
  const ctl = el('div', 'cli-row-ctl');
  ctl.append(control(f, save));
  row.append(text, ctl);
  return row;
}

/** Settings › AI 服务 › <CLI> 设置. */
function cliSettingsPage(tool, section, h) {
  const slot = el('div', 'set-slot cli-set');
  let view = null;
  let query = '';
  let listBox = null;
  const save = (f) => async (value) => {
    try {
      const r = await call(`/api/cli/settings/${tool}`, { method: 'PUT', body: { key: f.key, value } });
      if ([COMPACT, 'autoCompactEnabled', 'model_auto_compact_token_limit'].includes(f.key)) document.dispatchEvent(new Event('mb-compact-choice'));
      view = r.view;
      if (f.key === DEFAULT_EFFORT) h?.reloadModels?.();
      toast(`${f.label || f.key}：${value === null ? '已恢复默认' : `已设为 ${shown(r.changed.value)}${f.unit || ''}`}，从下一条回复起生效`);
    } catch (err) {
      if (err.status !== 401) toast(err.message);
    }
    render();
  };
  const renderList = () => {
    const q = query.trim().toLowerCase();
    const hits = view.fields.filter((f) => !q || f.key.toLowerCase().includes(q) || (f.description || '').toLowerCase().includes(q));
    const changed = hits.filter((f) => f.value !== undefined);
    const rest = hits.filter((f) => f.value === undefined);
    const list = [...changed, ...rest].slice(0, SHOW_MAX);
    listBox.replaceChildren(...list.map((f) => fieldRow(f, save(f))));
    if (!hits.length) listBox.append(el('p', 'sheet-muted', `没有和「${query}」相关的设置`));
    else if (hits.length > list.length) listBox.append(el('p', 'sheet-muted cli-more', `还有 ${hits.length - list.length} 项，输入关键词搜索`));
  };
  const render = () => {
    if (!slot.isConnected && slot.childElementCount) return;
    const frag = [];
    if (view.featured.length) {
      const sec = section('常用');
      for (const f of view.featured) sec.append(fieldRow(f, save(f), { featured: true }));
      frag.push(sec);
    }
    const all = section(`全部设置（${view.fields.length}）`);
    const search = el('input', 'cli-input cli-search');
    search.type = 'search';
    search.placeholder = '搜索设置名或说明，如 timeout';
    search.setAttribute('aria-label', '搜索全部设置');
    search.value = query;
    search.addEventListener('input', () => { query = search.value; renderList(); });
    listBox = el('div', 'cli-list');
    all.append(search, listBox);
    frag.push(all);
    const host = (() => { try { return new URL(view.source).host; } catch { return view.source === 'bundled' ? '随 MambaBot 附带的清单' : view.source; } })();
    frag.push(el('p', 'sheet-muted cli-foot', `只影响 MambaBot 发起的回复，你自己终端里的 ${view.name} 不变。设置清单来自 ${host}${view.version ? `（${view.name} ${view.version}）` : ''}，CLI 更新后新增的选项会自动出现。`));
    slot.replaceChildren(...frag);
    renderList();
  };
  slot.append(el('p', 'sheet-muted', '正在读取设置清单…'));
  call(`/api/cli/settings/${tool}`).then((v) => { view = v; render(); }, (err) => slot.replaceChildren(el('p', 'sheet-muted', err.message)));
  return slot;
}

export const CLI_SUBPAGES = Object.fromEntries(Object.entries(NAMES).map(([tool, name]) => [
  `cli-${tool}`, { parent: 'ai', title: `${name} 设置`, build: (sec, h) => [cliSettingsPage(tool, sec, h)] },
]));

/** 「CLI 设置」 on a service row of Settings › AI 服务 (any computer: the settings go with the CLI). */
export function cliSettingsLink(providerId, nav) {
  const tool = toolOf(providerId);
  if (!tool || !nav) return null;
  const b = el('button', 'link-btn cli-link', 'CLI 设置');
  b.type = 'button';
  b.addEventListener('click', () => nav.openSub(`cli-${tool}`));
  return b;
}

/* ---------------- one-tap install ---------------- */

/** What to run to sign in to a CLI, and where (src/login-step.js). */
export function loginBox(login) {
  const box = el('div', 'cli-login');
  box.append(el('span', 'cli-login-where', login.where));
  const line = el('div', 'cli-login-line');
  const code = el('code', 'cli-login-cmd', login.command);
  const copy = el('button', 'btn btn-sm btn-ghost cli-copy');
  copy.type = 'button';
  copy.append(icon('copy', 16), el('span', '', '复制'));
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(login.command); toast('已复制登录命令'); } catch { toast('复制失败，请长按命令手动复制'); }
  });
  line.append(code, copy);
  box.append(line);
  if (login.hint) box.append(el('span', 'cli-desc', login.hint));
  return box;
}

export function cliRecoverySection(section, h) {
  const slot = el('div', 'set-slot');
  const render = ({ items }) => {
    if (!items.length) { slot.replaceChildren(); return; }
    const sec = section('本机 CLI 版本恢复');
    for (const { id, name, version, previous, pausedVersion, blocked } of items) {
      const row = el('div', 'cli-inst');
      const info = el('div', 'cli-row-text');
      info.append(el('strong', 'cli-row-title', `${name} · ${version}`));
      info.append(el('span', 'cli-desc', pausedVersion ? `已暂停 ${pausedVersion}` : blocked || `可退回 ${previous}，切换前将检查文件和模型列表`));
      row.append(info);
      if (!blocked || pausedVersion) {
        const action = pausedVersion ? 'resume' : 'rollback';
        const label = pausedVersion ? '取消暂停' : '回退并暂停此版本';
        const btn = el('button', 'btn btn-sm btn-ghost', label);
        btn.type = 'button';
        btn.onclick = async () => {
          const effect = pausedVersion ? `允许后续更新再次选择 ${pausedVersion}。` : `从 ${version} 回退到 ${previous}，仅跳过 ${version}。只影响后续启动，运行中的任务保持原进程。`;
          if (!await h.confirmAction(`${name} · ${label}？`, effect, '确认')) return;
          btn.disabled = true;
          try {
            render(await call('/api/cli/recovery', { method: 'POST', body: { action, confirm: true, id, version, previous, pausedVersion } }));
            document.dispatchEvent(new CustomEvent('mb-cli-installed', { detail: id }));
            h.reloadModels?.();
            toast(pausedVersion ? '已恢复版本检查' : `已回退到 ${previous}`);
          } catch (err) { toast(err.message); btn.disabled = false; }
        };
        row.append(btn);
      }
      sec.append(row);
    }
    slot.replaceChildren(sec);
  };
  call('/api/cli/recovery').then(render).catch(() => {});
  return slot;
}

/** 「可以安装的 AI 服务」: nothing at all when every supported CLI is there. */
export function cliInstallSection(section, h) {
  const slot = el('div', 'set-slot');
  let timer = null;
  const done = new Set();
  const load = async () => {
    clearTimeout(timer);
    if (!slot.isConnected && slot.childElementCount) return;
    let items;
    try { ({ items } = await call('/api/cli/install')); } catch { return; }
    if (!items.length) { slot.replaceChildren(); return; }
    const sec = section('可以安装的 AI 服务');
    for (const it of items) {
      const row = el('div', `cli-inst is-${it.state}`);
      const text = el('div', 'cli-row-text');
      text.append(el('span', 'cli-row-title', `${it.name}${it.host ? ` · ${it.hostName || it.host}` : ''}`));
      const sub = it.state === 'installing' ? it.message || '正在安装…' : it.state === 'error' ? `安装失败：${it.message}`
        : it.state === 'installed' ? `已安装${it.version ? ' ' + it.version : ''}，请按提示登录` : `${it.host ? '这台电脑' : '本机'}还没有安装 · 用${it.how}安装`;
      text.append(el('span', `cli-desc${it.state === 'error' ? ' is-warn' : ''}`, sub));
      row.append(text);
      if (it.state !== 'installed') {
        const btn = el('button', 'btn btn-sm btn-primary cli-inst-btn', it.state === 'installing' ? '安装中…' : it.state === 'error' ? '重试' : '安装');
        btn.type = 'button';
        btn.disabled = it.state === 'installing';
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          btn.textContent = '安装中…';
          try { await call('/api/cli/install', { method: 'POST', body: { id: it.id } }); } catch (err) { toast(err.message); }
          load();
        });
        row.append(btn);
      }
      if (it.login) row.append(loginBox({ ...it.login, where: `下一步登录：${it.login.where}` }));
      if (it.state === 'installed' && !done.has(it.id)) {
        done.add(it.id);
        h.reloadModels?.();
        document.dispatchEvent(new CustomEvent('mb-cli-installed', { detail: it.id }));
      }
      sec.append(row);
    }
    slot.replaceChildren(sec);
    if (items.some((i) => i.state === 'installing')) timer = setTimeout(load, 2000);
  };
  load();
  return slot;
}

/* ---------------- 「自动压缩」 in the context ring's popover ---------------- */

let compact = null;
let loading = null;
export const loadCompact = () => (loading ||= call('/api/cli/settings')
  .then((r) => { compact = r.compact || {}; return compact; })
  .finally(() => { loading = null; }));
// Read before the popover first opens, so it opens at its full height.
onContextMeterChange((m) => { if (m && !compact) loadCompact().catch(() => {}); });

addContextPopSection((meter) => {
  const tool = toolOf(meter?.provider);
  if (!tool || meter?.machine) return null;
  const row = el('div', 'ctx-pop-cli');
  row.hidden = true;
  const fill = (all) => {
    const info = all?.[tool];
    if (!info?.supported) { row.hidden = true; return; }
    row.hidden = false;
    const head = el('div', 'ctx-pop-cli-head');
    head.append(el('span', 'ctx-pop-cli-label', tool === 'codex' ? '回合结束后压缩' : '自动压缩窗口'));
    const more = el('button', 'link-btn cli-link', 'CLI 设置 ›');
    more.type = 'button';
    more.addEventListener('click', () => { closePops(); openSettingsPage(`cli-${tool}`); });
    head.append(more);
    const opts = [...(info.canOff ? [['off', '关']] : []), ['', '默认'], ...[70, 80, 90, 100].map((p) => [String(p), p + '%'])];
    const cur = info.off ? 'off' : info.value ? String(info.value) : '';
    if (cur && !opts.some(([v]) => v === cur)) opts.push([cur, `${cur}%`]);
    const pick = async (v) => {
      try {
        const put = (key, value) => call(`/api/cli/settings/${tool}`, { method: 'PUT', body: { key, value } });
        if (v === 'off') await put('autoCompactEnabled', false);
        else {
          if (info.off) await put('autoCompactEnabled', null);
          await put(COMPACT, v === '' ? null : Number(v));
        }
        toast(v === 'off' ? `${info.name} 以后不自动压缩` : v === '' ? `${info.name} 按它自己的默认时机压缩` : `${info.name} 已设为 ${v}%，下一轮生效`);
        fill(await loadCompact());
        document.dispatchEvent(new Event('mb-compact-choice'));
      } catch (err) {
        if (err.status !== 401) toast(err.message);
      }
    };
    const settings = seg(opts, cur, '自动压缩时机', pick);
    settings.classList.add('compact-stops');
    const max = meter.maxTokens;
    if (max) {
      for (const b of settings.children) {
        const pct = Number(b.dataset.val);
        if (!pct) continue;
        b.append(el('small', '', Math.round(compactSize(tool, max, pct) / 1000) + 'k'));
      }
    }
    const detail = compactThreshold(tool, info, meter);
    row.replaceChildren(head, settings, el('p', 'ctx-pop-meta', detail + '影响此服务后续回复，推迟可能增加额度消耗。'));
  };
  fill(compact);
  loadCompact().then(fill, () => {});
  return row;
});

function compactSize(tool, max, pct) {
  return Math.max(tool === 'claude' ? 100000 : 0, Math.round(max * pct / 100));
}

export function compactThreshold(tool, info, meter) {
  if (info.off) return '自动压缩已关闭。';
  if (tool === 'codex') return info.tokenLimit ? '回合内另设阈值 ' + info.tokenLimit.toLocaleString() + ' tokens。'
    : '回合内按模型默认阈值压缩，未报告确切数值。';
  const max = meter.maxTokens;
  if (!max) return '等待引擎报告上下文窗口。';
  // Claude Code model-config: native 1M on auto normally uses 400k minus a reserve;
  // resumed conversations, managed settings and older versions can differ.
  const native = max === 1000000;
  const size = info.value ? compactSize(tool, max, info.value) : native ? 400000 : max;
  const reserve = meter.autocompactBufferTokens || (native ? 33000 : 0);
  if (!reserve || reserve >= size) return '窗口 ' + size.toLocaleString() + ' tokens，实际压缩前还会预留空间。';
  return (info.value ? '所选窗口' : native ? '原生 1M 默认通常' : '按预留量估算') +
    '约在 ' + (size - reserve).toLocaleString() + ' tokens 触发，具体取决于版本和会话。';
}
