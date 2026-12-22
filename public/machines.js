// Remote machines (远程机器): the owner's own computers, reached from the server with an SSH
// alias in its ~/.ssh/config and browsed over SFTP (see src/machines.js), read-only unless the
// owner turns on 「允许写入」 for a machine. This module keeps the list, renders the settings
// section and the folder picker of the project dialog.
import { icon } from './icons.js';
import { el } from './dom.js';

let h = null;
const cache = { machines: [], sshHosts: [], loaded: false, loading: null };
const listeners = new Set();

const enc = encodeURIComponent;

export function initMachines(hooks) { h = hooks; }
export const machines = () => cache.machines;
export const findMachine = (id) => cache.machines.find((m) => m.id === id) || null;
export function onMachinesChange(fn) { listeners.add(fn); }
function changed() { for (const fn of listeners) fn(cache.machines); }

let generation = 0;
const checked = new Map();
const checking = new Map();

// A delayed list or status response cannot replace a newer observation or
// resurrect a machine removed while that request was travelling.
function latest(machine) {
  const old = findMachine(machine.id);
  return old && old.host === machine.host && (old.checkedAt || '') > (machine.checkedAt || '') ? old : machine;
}

function configure({ machines, sshHosts }) {
  generation++;
  checked.clear();
  checking.clear();
  Object.assign(cache, { machines, sshHosts, loaded: true });
  changed();
}

export function acceptMachine(machine) {
  if (!machine?.checkedAt) return;
  const i = cache.machines.findIndex((m) => m.id === machine.id && m.host === machine.host);
  if (i < 0 || latest(machine) !== machine || cache.machines[i].checkedAt === machine.checkedAt) return;
  cache.machines[i] = machine;
  changed();
}

export async function loadMachines(force = false) {
  if (cache.loaded && !force) return cache.machines;
  if (cache.loading && !force) return cache.loading;
  const version = generation;
  const request = h.api('/api/machines').then((d) => {
    if (version === generation && cache.loading === request) {
      Object.assign(cache, { machines: d.machines.map(latest), sshHosts: d.sshHosts, loaded: true });
      changed();
    }
    return cache.machines;
  }).catch(() => cache.machines).finally(() => {
    if (cache.loading === request) cache.loading = null;
  });
  cache.loading = request;
  return request;
}

export async function checkMachine(id, force = false) {
  const active = checking.get(id);
  if (active && (!force || active.force)) return active.promise;
  if (!force && Date.now() - (checked.get(id) || 0) < 60000) return findMachine(id);
  const check = { force };
  check.promise = h.api(`/api/machines/${enc(id)}/status${force ? '?force=1' : ''}`).then(({ machine }) => {
    if (checking.get(id) === check) {
      if (!cache.loaded && !findMachine(id)) cache.machines.push(machine);
      acceptMachine(machine);
      checked.set(id, Date.now());
    }
    return findMachine(id);
  }).catch(() => findMachine(id)).finally(() => {
    if (checking.get(id) === check) checking.delete(id);
  });
  checking.set(id, check);
  return check.promise;
}

export const onlineText = (m) => (m.online === true ? '在线' : m.online === false ? '暂时连不上' : m.error ? '检查未通过' : '未检查');

/* ---------------- settings: 远程机器 ---------------- */

/** The settings section: list, add, edit, remove, check. `section(title)` builds the frame. */
export function machinesSection(section) {
  const sec = section('远程机器');
  const body = el('div', 'mc-body');
  sec.append(body);
  let editing = null; // null | 'new' | machine id
  let error = '';

  const render = () => {
    body.replaceChildren();
    if (!cache.loaded) { body.append(el('p', 'sheet-muted', '正在读取…')); return; }
    if (editing) { body.append(form(editing === 'new' ? null : findMachine(editing))); return; }
    if (!cache.machines.length) body.append(el('p', 'sheet-muted', '还没有添加。添加后，文件面板可以切换到这台电脑的目录，新建项目时也可以选它上面的文件夹。'));
    const list = el('ul', 'mc-list');
    for (const m of cache.machines) {
      const li = el('li', 'mc-item');
      const top = el('div', 'mc-top');
      const name = el('span', 'mc-name');
      name.append(icon('monitor', 16), el('span', '', `${m.name} · ${m.host}`));
      const badge = el('span', `mc-state ${m.online === true ? 'on' : m.online === false ? 'off' : ''}`, onlineText(m));
      if (m.error) badge.title = m.error;
      top.append(name, badge);
      const roots = el('div', 'mc-roots');
      for (const r of m.roots) roots.append(el('code', '', r.display));
      roots.append(el('span', 'mc-rw', m.writable ? '允许写入' : '只读'));
      const actions = el('div', 'mc-actions');
      const btn = (text, fn, cls = 'link-btn') => { const b = el('button', cls, text); b.type = 'button'; b.addEventListener('click', fn); return b; };
      actions.append(
        btn('检查连接', async (e) => { e.target.disabled = true; e.target.textContent = '检查中…'; await checkMachine(m.id, true); render(); }),
        btn('编辑', () => { editing = m.id; error = ''; render(); }),
        btn('删除', async () => {
          if (!(await h.confirm('删除远程机器？', `将删除“${m.name}”的配置（不会动那台电脑上的任何文件）。`))) return;
          try {
            const d = await h.api(`/api/machines/${enc(m.id)}`, { method: 'DELETE' });
            configure(d);
          } catch (err) { if (err.status !== 401) h.toast(err.message); }
          render();
        }, 'link-btn danger'),
      );
      li.append(top, roots, actions);
      if (m.error) li.append(el('p', 'sheet-muted', `上次检查：${m.error}`));
      list.append(li);
    }
    if (cache.machines.length) body.append(list);
    const add = el('button', 'btn btn-ghost btn-sm', '添加远程机器');
    add.type = 'button';
    add.prepend(icon('plus', 16));
    add.addEventListener('click', () => { editing = 'new'; error = ''; render(); });
    body.append(add, el('p', 'sheet-muted', '用服务器上已经配置好的 SSH 别名（~/.ssh/config 里的 Host）连接你的电脑，通过 sftp 浏览下面列出的目录：可以预览和下载；打开「允许写入」后还能在网页上编辑、新建、重命名和删除。MambaBot 不保存密码，也不生成或导出密钥；.ssh、私钥、.env、AppData 等位置不会显示，也不能修改。'));
  };

  const form = (m) => {
    const f = el('form', 'mc-form');
    f.noValidate = true;
    const field = (label, control, id, hint) => {
      const wrap = el('div', 'field');
      const l = el('label', 'field-label', label);
      l.htmlFor = id;
      control.id = id;
      wrap.append(l, control);
      if (hint) wrap.append(el('p', 'sheet-muted', hint));
      return wrap;
    };
    const name = el('input');
    name.maxLength = 40;
    name.value = m?.name || '';
    name.placeholder = '例如：我的电脑';
    const host = el('select');
    const hosts = [...new Set([...(cache.sshHosts || []), ...(m ? [m.host] : [])])];
    for (const x of hosts) {
      const o = el('option', '', x);
      o.value = x;
      host.append(o);
    }
    if (m) host.value = m.host;
    const roots = el('textarea');
    roots.rows = 3;
    roots.spellcheck = false;
    roots.placeholder = 'D:\\Projects\n/home/me/work';
    roots.value = m ? m.roots.map((r) => r.display).join('\n') : '';
    f.append(field('名称', name, 'mc-name'));
    if (!hosts.length) {
      f.append(el('p', 'sheet-error', '服务器的 ~/.ssh/config 里还没有可用的 Host 别名。先在服务器上配置好 SSH（能用 ssh 别名 免密登录），再回来添加。'));
    } else {
      f.append(field('SSH 主机别名', host, 'mc-host', '来自服务器的 ~/.ssh/config。'));
    }
    f.append(field('允许浏览的目录（每行一个）', roots, 'mc-roots', 'Windows 写 D:\\Projects，Linux/macOS 写 /home/me/work。不能是整个磁盘。'));
    // Off by default; on, files in these folders (and in this machine's projects) can be changed from the page.
    const writable = el('input');
    writable.type = 'checkbox';
    writable.id = 'mc-writable';
    writable.checked = Boolean(m?.writable);
    const toggle = el('label', 'ui-toggle-row mc-toggle');
    toggle.htmlFor = writable.id;
    const text = el('span', 'ui-toggle-text');
    text.append(el('span', 'ui-toggle-title', '允许写入'), el('span', 'ui-toggle-desc', '在网页上编辑、新建、重命名和删除这些目录里的文件。保存前会检查文件有没有被别处改过。'));
    const sw = el('span', 'ui-switch');
    sw.append(writable, el('span', 'ui-switch-track'));
    toggle.append(text, sw);
    f.append(toggle);
    if (error) f.append(el('p', 'sheet-error', error));
    const actions = el('div', 'dialog-actions');
    const cancel = el('button', 'btn btn-ghost btn-sm', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', () => { editing = null; error = ''; render(); });
    const save = el('button', 'btn btn-primary btn-sm', '保存');
    save.type = 'submit';
    save.disabled = !hosts.length;
    actions.append(cancel, save);
    f.append(actions);
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      save.disabled = true;
      const body = { name: name.value, host: host.value, roots: roots.value.split('\n'), writable: writable.checked };
      try {
        const d = await h.api(m ? `/api/machines/${enc(m.id)}` : '/api/machines', { method: m ? 'PATCH' : 'POST', body });
        configure(d);
        const id = m ? m.id : d.machine.id;
        editing = null;
        error = '';
        render();
        h.toast('已保存，正在检查连接…');
        await checkMachine(id, true);
        render();
      } catch (err) {
        if (err.status === 401) return;
        error = err.message;
        render();
      }
    });
    requestAnimationFrame(() => name.focus());
    return f;
  };

  render();
  loadMachines(true).then(render);
  return sec;
}

/* ---------------- folder picker (new project on a remote machine) ---------------- */

const MAX_FILES_SHOWN = 30;
const lastKey = (id) => `aw-picker-${id}`;

/**
 * Explorer-style folder picker for creating a project on a remote machine: starts from "此电脑"
 * (all drives on Windows, `/` on Linux/macOS) or any configured shortcut root, with breadcrumbs,
 * quick filter, folders to open, greyed files for recognition, and the chosen folder path.
 * Calls `onChange(path)` with a selectable absolute remote path, or '' when at a disk root.
 */
export function folderPicker(machine, onChange) {
  const box = el('div', 'picker');
  const bar = el('div', 'picker-bar');
  const jumpSel = el('select', 'picker-root');
  jumpSel.setAttribute('aria-label', '快速跳转');
  const addOpt = (value, text) => {
    const o = el('option', '', text);
    o.value = value;
    jumpSel.append(o);
    return o;
  };
  addOpt('', '此电脑（全部磁盘）');
  for (const r of machine.roots) addOpt(r.path, `常用：${r.display}`);
  let homeAdded = false;

  const filterInput = el('input', 'picker-filter');
  filterInput.type = 'search';
  filterInput.placeholder = '筛选当前文件夹…';
  filterInput.setAttribute('aria-label', '筛选当前文件夹');
  bar.append(jumpSel, filterInput);

  const crumbs = el('nav', 'picker-crumbs');
  crumbs.setAttribute('aria-label', '当前位置');
  const list = el('ul', 'picker-list');
  list.setAttribute('aria-label', '文件夹内容');
  const chosen = el('p', 'picker-chosen');
  chosen.setAttribute('aria-live', 'polite');
  box.append(bar, crumbs, list, chosen);

  const seen = new Map();
  let curPath = '';
  let lastData = null;
  let seq = 0;
  try {
    const last = JSON.parse(localStorage.getItem(lastKey(machine.id)) || 'null');
    if (last && typeof last.path === 'string') curPath = last.path;
  } catch { /* storage unavailable */ }

  const open = (next) => {
    curPath = next;
    filterInput.value = '';
    load();
  };
  const note = (text, cls = '') => el('li', `picker-note${cls ? ` ${cls}` : ''}`, text);

  const syncJump = (path) => {
    const has = [...jumpSel.options].some((o) => o.value === path);
    if (has) jumpSel.value = path;
  };

  const buildCrumbs = (d) => {
    crumbs.replaceChildren();
    if (d && d.parent !== null && d.parent !== undefined) {
      const up = el('button', 'picker-up');
      up.type = 'button';
      up.setAttribute('aria-label', '上一级');
      up.title = d.parentDisplay ? `返回 ${d.parentDisplay}` : '上一级';
      up.append(icon('chevron-left', 16));
      up.addEventListener('click', () => open(d.parent));
      crumbs.append(up);
    }
    const items = [];
    if (!curPath || (d && d.isComputer)) {
      items.push({ label: '此电脑', path: '' });
    } else if (/^\/[A-Za-z]:(\/|$)/.test(curPath)) {
      items.push({ label: '此电脑', path: '' });
      const m = curPath.match(/^\/([A-Za-z]):(\/.*)?$/);
      const drive = m[1].toUpperCase();
      items.push({ label: `${drive}:\\`, path: `/${drive}:/` });
      const parts = (m[2] || '').split('/').filter(Boolean);
      parts.forEach((part, idx) => {
        items.push({ label: part, path: `/${drive}:/${parts.slice(0, idx + 1).join('/')}` });
      });
    } else {
      items.push({ label: '/', path: '/' });
      const parts = curPath.split('/').filter(Boolean);
      parts.forEach((part, idx) => {
        items.push({ label: part, path: `/${parts.slice(0, idx + 1).join('/')}` });
      });
    }
    items.forEach((item, i) => {
      if (i) crumbs.append(el('span', 'picker-sep', '›'));
      const last = i === items.length - 1;
      const b = el(last ? 'span' : 'button', last ? 'picker-crumb current' : 'picker-crumb', item.label);
      if (!last) {
        b.type = 'button';
        b.addEventListener('click', () => open(item.path));
      } else b.setAttribute('aria-current', 'location');
      crumbs.append(b);
    });
  };

  const renderEntries = (d) => {
    list.classList.remove('loading');
    list.replaceChildren();
    const q = filterInput.value.trim().toLowerCase();
    const all = d.entries || [];
    const matched = q ? all.filter((e) => e.name.toLowerCase().includes(q)) : all;
    const navs = matched.filter((e) => e.type === 'drive' || e.type === 'dir');
    const files = matched.filter((e) => e.type === 'file');
    for (const e of navs) {
      const li = el('li', 'picker-item');
      const b = el('button');
      b.type = 'button';
      b.append(icon(e.type === 'drive' ? 'monitor' : 'folder', 16), el('span', 'picker-name', e.name), icon('chevron-right', 14));
      b.addEventListener('click', () => open(e.path));
      li.append(b);
      list.append(li);
    }
    for (const e of files.slice(0, MAX_FILES_SHOWN)) {
      const li = el('li', 'picker-file');
      li.append(icon('file', 16), el('span', 'picker-name', e.name));
      list.append(li);
    }
    if (files.length > MAX_FILES_SHOWN) list.append(note(`还有 ${files.length - MAX_FILES_SHOWN} 个文件`));
    if (!matched.length) list.append(note(q ? '没有匹配的文件夹或文件' : '空文件夹'));
  };

  const show = (d) => {
    lastData = d;
    if (d.home && !homeAdded && ![...jumpSel.options].some((o) => o.value === d.home)) {
      const homeOpt = el('option', '', `主目录：${d.homeDisplay || d.home}`);
      homeOpt.value = d.home;
      jumpSel.insertBefore(homeOpt, jumpSel.options[1] || null);
      homeAdded = true;
    }
    if (typeof d.path === 'string' && d.path !== curPath) curPath = d.path;
    syncJump(curPath);
    buildCrumbs(d);
    renderEntries(d);
    if (d.selectable) {
      chosen.replaceChildren(icon('check', 14), el('span', '', `将使用：${d.display}`));
      chosen.classList.remove('error');
      onChange(d.path);
    } else {
      chosen.textContent = d.isComputer ? '请先选择一个磁盘，再点进具体的项目文件夹' : '请点进具体的项目文件夹（不能直接选整个磁盘）';
      chosen.classList.remove('error');
      onChange('');
    }
    try { localStorage.setItem(lastKey(machine.id), JSON.stringify({ path: curPath })); } catch { /* storage unavailable */ }
  };

  const load = async () => {
    const mySeq = ++seq;
    const key = curPath;
    buildCrumbs(lastData);
    if (seen.has(key)) { show(seen.get(key)); return; }
    onChange('');
    list.classList.add('loading');
    if (!list.children.length) list.append(note('读取中…'));
    chosen.textContent = `正在读取 ${machine.name} 上的文件夹…`;
    chosen.classList.remove('error');
    try {
      const d = await h.api(`/api/machines/${enc(machine.id)}/browse?path=${enc(curPath)}`);
      if (mySeq !== seq) return;
      seen.set(key, d);
      if (typeof d.path === 'string') seen.set(d.path, d);
      show(d);
    } catch (err) {
      if (mySeq !== seq || err.status === 401) return;
      // A remembered folder that is gone or blocked: fall back to "此电脑".
      if ((err.status === 404 || err.status === 403) && curPath) { open(''); return; }
      list.classList.remove('loading');
      const retry = el('button', 'link-btn', '重试');
      retry.type = 'button';
      retry.addEventListener('click', load);
      const li = note(err.message, 'error');
      li.append(' ', retry);
      list.replaceChildren(li);
      chosen.textContent = err.status === 503 ? '电脑连上后点“重试”，或展开下面手动填写路径' : '可以展开下面手动填写路径';
      chosen.classList.add('error');
    }
  };

  jumpSel.addEventListener('change', () => open(jumpSel.value));
  filterInput.addEventListener('input', () => { if (lastData) renderEntries(lastData); });
  load();
  return box;
}
