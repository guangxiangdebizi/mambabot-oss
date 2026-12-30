// File panel: the current project's directory tree (read-only) and the reader, which opens
// project files, any host file a reply names, and attachments (see reader.js for the kinds).
// The tree can also show a folder on one of the owner's computers (远程机器, over SFTP): the
// source picker at the top switches between this server and the machines' allowed folders, and
// a project that lives on a machine opens its remote folder by default.
import { acceptMachine, loadMachines } from './machines.js';
import { icon } from './icons.js';
import {
  fmtSize, hasSourceToggle, hostSource, markLine, projectSource, remoteSource, renderPreview, uploadSource,
} from './reader.js';
import { el, iconButton } from './dom.js';
import { asDownload } from './download.js';
import {
  closeFileEditor, deleteProjectItem, initFileEditor, isEditingFile, leaveFileEditor, openFileEditor, renameProjectItem,
} from './file-editor.js';
import { interruptedEdit } from './edit-keep.js';
import { initFileSearch } from './file-search.js';
import { focusWidget, setWidgetState } from './widget-registry.js';

const $ = (id) => document.getElementById(id);
const ui = {
  panel: $('files-panel'), back: $('fp-back'), close: $('fp-close'), refresh: $('fp-refresh'),
  rootName: $('fp-root-name'), rootDir: $('fp-root-dir'), tree: $('fp-tree'), view: $('fp-view'), up: $('fp-up'),
  path: $('fp-path'), source: $('fp-source'), download: $('fp-download'), body: $('fp-body'), wide: $('fp-wide'),
  src: $('fp-src'), toc: $('fp-toc'), tocList: $('fp-toc-list'),
  edit: $('fp-edit'), quote: $('fp-quote'), toolsRow: $('fp-tools-row'),
  newFile: $('fp-new-file'), newDir: $('fp-new-dir'),
};
const narrow = window.matchMedia('(max-width: 767px)');

let hooks = {};
let search = null;
const st = {
  key: null, // project id or 'default'
  name: '',
  dir: '',
  // A folder on a remote machine shown instead of the project's directory on this server:
  // { machineId, root (remote path), label (machine name), display }. `projectRemote` is the
  // current project's own remote folder (the default when the project lives on a machine).
  remote: null,
  projectRemote: null,
  projectRemoteKey: '',
  srcSig: '',
  dirs: new Map(), // relative dir -> { entries, truncated } | { error, offline }
  open: new Set(['']), // expanded dirs
  // The reader: where the open file comes from, its reader data, options (sheet), viewer handle.
  view: null, // { src, file, params, error, loading, showSource, handle }
  seq: 0,
};

const base = () => `/api/projects/${encodeURIComponent(st.key)}`;
const q = (path) => `?path=${encodeURIComponent(path)}`;

export function isFilesOpen() { return !ui.panel.hidden; }

/**
 * Which directory the panel shows: follows the chat (its project, or the default one). A
 * project on a remote machine passes its folder there as `projectRemote`.
 */
export function setFilesRoot(key, name, projectRemote = null) {
  const prKey = projectRemote ? `${projectRemote.machineId}|${projectRemote.root}` : '';
  if (key === st.key && prKey === st.projectRemoteKey) {
    if (projectRemote) st.projectRemote = projectRemote;
    st.name = name;
    renderRoot();
    return;
  }
  Object.assign(st, { key, name, projectRemote, projectRemoteKey: prKey, remote: projectRemote });
  resetTree();
  if (isFilesOpen()) load();
  renderRoot();
}

function resetTree() {
  st.dir = '';
  st.dirs.clear();
  st.open = new Set(['']);
  st.seq += 1;
  // A file from the tree belongs to the old root; files from replies and attachments stay open.
  // One being edited stays too: its editor saves to the folder it was opened from.
  if (st.view && !isEditingFile() && (st.view.src.type === 'project' || st.view.src.type === 'remote')) closeView();
  search?.reset();
}

/** Switches the tree between this server and a remote folder (value of the source picker). */
function setSource(value) {
  if (value === 'cloud') st.remote = null;
  else if (value === 'project') st.remote = st.projectRemote;
  else {
    const [, id, ...rest] = value.split(':');
    const root = rest.join(':');
    const m = (hooks.machines?.() || []).find((x) => x.id === id);
    if (!m) return;
    st.remote = { machineId: id, root, label: m.name, display: m.roots.find((r) => r.path === root)?.display || root };
  }
  resetTree();
  load();
  renderRoot();
}

/** Opens a file on a remote machine (a path a reply names in a remote project). */
export async function openRemote(machineId, root, path, label = '') {
  await openSource(remoteSource(machineId, root, path, label));
}

const treeUrl = (path, force = false) => (st.remote
  ? `/api/machines/${encodeURIComponent(st.remote.machineId)}/tree?root=${encodeURIComponent(st.remote.root)}&path=${encodeURIComponent(path)}${force ? '&force=1' : ''}`
  : `${base()}/tree${q(path)}`);
const treeSource = (path) => (st.remote ? remoteSource(st.remote.machineId, st.remote.root, path, st.remote.label) : projectSource(st.key, path));
const fromTree = (src) => (st.remote
  ? src.type === 'remote' && src.machineId === st.remote.machineId && src.root === st.remote.root
  : src.type === 'project');
// A folder on a remote machine can be changed only where the owner allowed writing (设置 › 远程机器).
const remoteWritable = (r) => Boolean((hooks.machines?.() || []).find((m) => m.id === r.machineId)?.writable);
const writable = () => !st.remote || remoteWritable(st.remote);

export function openFiles() {
  hooks.closeOthers?.();
  ui.panel.hidden = false;
  document.body.classList.add('bp-open');
  setWidgetState('files', { active: true });
  load();
  search?.sync();
  if (narrow.matches) ui.back.focus();
}

export function closeFiles({ focus = true } = {}) {
  if (ui.panel.hidden) return;
  ui.panel.hidden = true;
  document.body.classList.remove('bp-open');
  setWide(false);
  setWidgetState('files', { active: false });
  if (focus) focusWidget('files');
}

async function fetchDir(path, { force = false } = {}) {
  const seq = st.seq;
  try {
    const data = await hooks.api(treeUrl(path, force));
    if (seq !== st.seq) return;
    if (st.remote) acceptMachine(data.machine);
    st.dir = st.remote ? data.rootDisplay : data.root;
    st.dirs.set(path, { entries: data.entries, truncated: data.truncated });
  } catch (err) {
    if (seq !== st.seq || err.status === 401) return;
    if (st.remote && err.data?.offline) loadMachines(true);
    st.dirs.set(path, { error: err.message, offline: Boolean(err.data?.offline) });
    if (err.status === 404 || err.status === 403) st.open.delete(path);
  }
}

/** The connection is back: what failed to load meanwhile is asked for again. */
window.addEventListener('mb:back', () => {
  if (ui.panel && !ui.panel.hidden && [...st.dirs.values()].some((d) => d.error)) load();
});

/** (Re)loads every expanded directory, and the open file. */
async function load({ force = false } = {}) {
  if (!st.key) return;
  renderTree();
  await Promise.all([...st.open].map((p) => fetchDir(p, { force })));
  renderRoot();
  renderTree();
  if (st.view && !st.view.loading && !isEditingFile()) await loadView(st.view.src, { quiet: true, keepScroll: true });
}

let soon = null;
/** AI changed files: refresh once things settle, only while someone is looking. */
export function refreshFilesSoon() {
  if (!isFilesOpen()) return;
  clearTimeout(soon);
  soon = setTimeout(() => load({ force: true }), 800);
}

/**
 * Opens a path from a reply: relative to the chat's directory, or absolute anywhere on the
 * host (credential locations are refused by the server).
 */
export async function openPath(path, conv = null) {
  await openSource(hostSource(path, conv));
}

/** Opens an attachment (or a file Claude showed) in the reader. */
export async function openUpload(id, name) {
  await openSource(uploadSource(id, name));
}

export async function openSource(src) {
  if (!isFilesOpen()) openFiles();
  if (!(await leaveFileEditor())) return;
  await loadView(src, { browsed: false });
}

/** `path` in a project's folder, or in one on another computer, whatever the tree shows now. */
const sourceAt = ({ key, remote }, path) => (remote ? remoteSource(remote.machineId, remote.root, path, remote.label) : projectSource(key, path));

function editFile({ key, remote, path }, file) {
  const whole = typeof file?.text === 'string' && !file.truncated;
  return openFileEditor({ key, remote, path, text: whole ? file.text : null, revision: file?.revision, mtimeMs: file?.mtimeMs ?? null, size: file?.size ?? null, format: file?.format });
}

/** An edit the last page did not get to save: this tab goes on with its own, an older one is offered. */
export function resumeFileEdit() {
  const { edit, mine } = interruptedEdit() || {};
  if (!edit || isEditingFile()) return;
  const goOn = async () => {
    const src = sourceAt(edit, edit.path);
    await openSource(src);
    if (st.view?.src.id === src.id && !isEditingFile()) editFile(edit, st.view.file);
  };
  if (mine) goOn();
  else hooks.toast(`“${edit.path.split('/').pop()}”有没保存的修改`, { actionLabel: '继续编辑', onAction: goOn, duration: 12000 });
}

/** The view's own back arrow. */
export async function closeReadFile() { if (await leaveFileEditor()) closeView(); }

function closeView() {
  closeFileEditor();
  st.view?.handle?.destroy();
  st.view = null;
  renderView();
}

/** Fetches reader data for `src` and shows it, at `line` if given; `params` (e.g. sheet) persist for refreshes.
 *  `browsed`: chosen in the panel's tree or search, which is where Back leads. */
async function loadView(src, { quiet = false, keepScroll = false, params, line = 0, browsed = Boolean(st.view?.browsed) } = {}) {
  const same = st.view?.src.id === src.id;
  const scroll = keepScroll && same ? ui.body.scrollTop : 0;
  const view = {
    src, file: same ? st.view.file : null, params: params || (same ? st.view.params : {}) || {},
    showSource: same ? st.view.showSource : false, loading: true, quiet: quiet && same, browsed, handle: null,
  };
  if (!same || !quiet) {
    st.view?.handle?.destroy();
    st.view = view;
    if (!same) renderView();
  } else {
    view.handle = st.view.handle;
    st.view = view;
  }
  let file;
  try {
    ({ file } = await hooks.api(src.preview(view.params)));
  } catch (err) {
    if (st.view !== view || err.status === 401) return;
    view.loading = false;
    if (quiet && isEditingFile()) return;
    if (quiet) { if (err.status === 404) closeView(); return; }
    view.error = err.status === 404 ? `找不到文件：${src.path || src.name || ''}` : err.message;
    view.file = null;
    renderView();
    return;
  }
  if (st.view !== view) return;
  view.loading = false;
  // Editing began while a refresh was on its way: drawing it now would take the editor away. The
  // text shown stays the one being edited, and saving checks it against the file on disk.
  if (quiet && isEditingFile()) return;
  if (file.kind === 'dir' && fromTree(src)) {
    // Expand the folder and every parent in the tree.
    const parts = file.path ? file.path.split('/') : [];
    for (let i = 0; i <= parts.length; i += 1) st.open.add(parts.slice(0, i).join('/'));
    st.view = null;
    renderView();
    await load();
    return;
  }
  // A quiet refresh of an unchanged file keeps the viewer (and its scroll position) as it is.
  if (quiet && same && view.file && view.file.mtime === file.mtime && view.file.size === file.size) {
    view.file = file;
    return;
  }
  view.handle?.destroy();
  view.handle = null;
  view.file = file;
  if (line && hasSourceToggle(file)) view.showSource = true; // lines exist only in the source
  renderView();
  ui.body.scrollTop = scroll;
  if (line && !markLine(ui.body, line)) hooks.toast(`没有定位到第 ${line} 行`);
}

/* ---------- rendering ---------- */

// Long paths are cut at the start (direction: rtl in CSS); the LRMs keep their slashes in place.
function renderRoot() {
  ui.rootName.textContent = st.name || '默认工作目录';
  const ms = hooks.machines?.() || [];
  const picker = ms.length > 0 || Boolean(st.projectRemote);
  ui.src.hidden = !picker;
  ui.rootName.hidden = picker;
  if (picker) {
    const opts = [['cloud', `云机 · ${st.projectRemote ? '项目工作目录' : (st.name || '默认工作目录')}`]];
    if (st.projectRemote) opts.push(['project', `${st.projectRemote.label} · ${st.projectRemote.display}（项目目录）`]);
    for (const m of ms) {
      for (const r of m.roots) opts.push([`m:${m.id}:${r.path}`, `${m.name} · ${r.display}${m.online === false ? '（暂时连不上）' : ''}`]);
    }
    let value = 'cloud';
    if (st.remote) value = st.remote === st.projectRemote ? 'project' : `m:${st.remote.machineId}:${st.remote.root}`;
    if (!opts.some(([v]) => v === value)) opts.push([value, `${st.remote.label} · ${st.remote.display}`]);
    const sig = JSON.stringify(opts);
    // Rebuilt only when the choices change, so an open picker on a phone is not reset.
    if (sig !== st.srcSig) {
      st.srcSig = sig;
      ui.src.replaceChildren(...opts.map(([v, t]) => { const o = document.createElement('option'); o.value = v; o.textContent = t; return o; }));
    }
    ui.src.value = value;
  }
  if (ui.newFile) ui.newFile.hidden = !writable();
  if (ui.newDir) ui.newDir.hidden = !writable();
  ui.rootDir.textContent = st.dir ? `‎${st.dir}‎` : '';
  ui.rootDir.title = st.dir;
  const label = st.key && st.key !== 'default' ? `文件：${st.name}` : '文件与阅读器';
  setWidgetState('files', { tip: label });
}

function renderTree() {
  const top = st.dirs.get('');
  ui.tree.replaceChildren();
  if (!top) { ui.tree.append(el('p', 'fp-note', '加载中…')); return; }
  if (top.error) {
    ui.tree.append(el('p', 'fp-note', top.error));
    if (top.offline) ui.tree.append(el('p', 'fp-note', '连接恢复后，点右上角的刷新再试。'));
    return;
  }
  if (!top.entries.length) {
    ui.tree.append(el('p', 'fp-note', st.remote ? '目录是空的。' : '目录是空的。让 Claude 在这个项目里写的文档和代码会出现在这里。'));
    return;
  }
  ui.tree.append(branch('', 0));
}

const FILE_ICONS = { image: 'image' };
function kindIcon(name) {
  return /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i.test(name) ? FILE_ICONS.image : 'file';
}

function branch(path, depth) {
  const data = st.dirs.get(path);
  const ul = el('ul', 'fp-list');
  ul.setAttribute('role', depth ? 'group' : 'presentation');
  if (!data) { ul.append(el('li', 'fp-note', '加载中…')); return ul; }
  if (data.error) { ul.append(el('li', 'fp-note', data.error)); return ul; }
  const current = st.view && fromTree(st.view.src) ? st.view.src.path : null;
  for (const e of data.entries) {
    const rel = path ? `${path}/${e.name}` : e.name;
    const li = el('li');
    li.setAttribute('role', 'treeitem');
    const b = el('button', `fp-item${current === rel ? ' current' : ''}`);
    b.type = 'button';
    b.dataset.path = rel;
    b.dataset.type = e.type;
    b.style.paddingLeft = `${8 + depth * 16}px`;
    if (e.type === 'dir') {
      const open = st.open.has(rel);
      li.setAttribute('aria-expanded', String(open));
      const chev = icon(open ? 'chevron-down' : 'chevron-right', 14);
      chev.classList.add('fp-chev');
      b.append(chev, icon('folder', 16), el('span', 'fp-name', e.name));
      li.append(b);
      if (open) li.append(branch(rel, depth + 1));
    } else {
      const spacer = el('span', 'fp-chev');
      b.append(spacer, icon(kindIcon(e.name), 16), el('span', 'fp-name', e.name), el('span', 'fp-size', fmtSize(e.size)));
      li.append(b);
    }
    if (writable()) {
      const more = iconButton('more', `“${e.name}”的操作`, 'icon-btn fp-item-more');
      more.dataset.itemPath = rel;
      b.append(more);
    }
    ul.append(li);
  }
  if (data.truncated) ul.append(el('li', 'fp-note', '文件太多，只显示前 1000 个'));
  return ul;
}

function displayPath(v) {
  if (v.src.type === 'upload') return v.file?.name || v.src.name || '附件';
  if (v.src.type === 'remote') return `${v.src.label ? `${v.src.label}：` : ''}${v.file?.remote || v.src.path}`;
  const p = v.file?.path || v.src.path || '';
  // A host file inside the panel's root reads better relative to it.
  if (v.src.type === 'host' && st.dir && p.startsWith(`${st.dir}/`)) return p.slice(st.dir.length + 1);
  return p;
}

function renderView() {
  closeFileEditor();
  const v = st.view;
  if (ui.toolsRow) ui.toolsRow.hidden = Boolean(v);
  search?.sync();
  ui.view.hidden = !v;
  ui.view.toggleAttribute('data-browsed', Boolean(v?.browsed));
  ui.panel.classList.toggle('viewing', Boolean(v));
  // With a file open the view has its own back arrow; the panel's button closes, so show a cross.
  ui.back?.replaceChildren(icon(v ? 'x' : 'back', 20), el('span', '', '返回对话'));
  renderTree();
  setToc(false);
  ui.toc.hidden = true;
  if (ui.edit) ui.edit.hidden = true;
  if (ui.quote) ui.quote.hidden = true;
  if (!v) return;
  const shown = displayPath(v);
  ui.path.textContent = `‎${shown}‎`;
  ui.path.title = v.src.type === 'upload' ? `附件：${shown}` : (v.src.type === 'remote' ? shown : (v.file?.path || v.src.path || ''));
  asDownload(ui.download, v.src.raw({ download: 1 }), { name: v.file?.name || v.src.name || String(v.src.path || '').split(/[\/]/).pop(), size: v.file?.size });
  ui.source.hidden = !hasSourceToggle(v.file);
  ui.source.textContent = v.showSource ? '预览' : '源码';
  const canEdit = (v.src.type === 'project' || (v.src.type === 'remote' && remoteWritable(v.src)))
    && v.file && (!v.file.truncated || v.file.canLoadForEdit) && typeof v.file.text === 'string';
  if (ui.edit) ui.edit.hidden = !canEdit;
  if (ui.quote) ui.quote.hidden = !v.file;
  ui.body.replaceChildren();
  ui.body.dataset.kind = v.file?.kind || '';
  if (v.error) { ui.body.append(el('p', 'fp-note', v.error)); return; }
  if (!v.file) { ui.body.append(el('p', 'fp-note', '加载中…')); return; }
  v.handle = renderPreview(ui.body, v.file, v.src, {
    showSource: v.showSource,
    reload: (params) => loadView(v.src, { params: { ...v.params, ...params } }),
    openSource: (src) => loadView(src),
    mdImage: hooks.mdImage,
  });
  buildToc();
}

/* ---------- outline (Markdown and Word headings) ---------- */

function headings() {
  return [...ui.body.querySelectorAll('.fp-md h1, .fp-md h2, .fp-md h3, .fp-md h4, .fp-md h5, .fp-md h6, .doc .doc-h')]
    .filter((h) => !h.closest('table') && h.textContent.trim());
}

function buildToc() {
  const heads = headings();
  ui.toc.hidden = heads.length < 2;
  ui.tocList.replaceChildren();
  if (heads.length < 2) return;
  const top = Math.min(...heads.map((h) => Number(h.tagName[1])));
  const ul = el('ul', 'fp-toc-items');
  heads.forEach((h, i) => {
    const li = el('li');
    const b = el('button', 'fp-toc-item', h.textContent.trim());
    b.type = 'button';
    b.dataset.index = String(i);
    b.style.paddingLeft = `${10 + (Number(h.tagName[1]) - top) * 14}px`;
    li.append(b);
    ul.append(li);
  });
  ui.tocList.append(ul);
}

function setToc(open) {
  ui.tocList.hidden = !open;
  ui.toc.setAttribute('aria-expanded', String(open));
}

function setWide(on) {
  document.body.classList.toggle('fp-wide', on);
  ui.wide.setAttribute('aria-pressed', String(on));
  ui.wide.replaceChildren(icon(on ? 'collapse' : 'expand', 18));
  ui.wide.title = on ? '退出全屏阅读' : '全屏阅读';
  ui.wide.setAttribute('aria-label', ui.wide.title);
}

/* ---------- wiring ---------- */

export function initFiles(h) {
  hooks = h;
  renderRoot();
  setWide(false);
  ui.close.addEventListener('click', () => closeFiles());
  ui.back.addEventListener('click', () => closeFiles());
  ui.refresh.addEventListener('click', () => load({ force: true }));
  ui.wide.addEventListener('click', () => setWide(!document.body.classList.contains('fp-wide')));
  ui.up.addEventListener('click', closeReadFile);
  ui.source.addEventListener('click', async () => {
    if (!st.view || !(await leaveFileEditor())) return;
    st.view.handle?.destroy();
    st.view.showSource = !st.view.showSource;
    renderView();
  });
  ui.tree.addEventListener('click', async (e) => {
    const more = e.target.closest('.fp-item-more');
    if (more) {
      e.stopPropagation();
      const rel = more.dataset.itemPath;
      hooks.openMenu?.(more, [
        { icon: 'quote', label: '引用路径到输入框', run: () => hooks.quoteToChat?.(`\`${rel}\``) },
        { icon: 'pencil', label: '重命名 / 移动', run: () => renameProjectItem(rel) },
        { icon: 'trash', label: '移入回收站', danger: true, run: () => deleteProjectItem(rel) },
      ]);
      return;
    }
    const b = e.target.closest('.fp-item');
    if (!b) return;
    const { path, type } = b.dataset;
    if (type === 'dir') {
      if (st.open.has(path)) {
        st.open.delete(path);
        renderTree();
      } else {
        st.open.add(path);
        renderTree();
        await fetchDir(path);
        renderTree();
      }
      ui.tree.querySelector(`.fp-item[data-path="${CSS.escape(path)}"]`)?.focus();
    } else {
      loadView(treeSource(path), { browsed: true });
    }
  });
  ui.src.addEventListener('change', () => setSource(ui.src.value));
  ui.toc.addEventListener('click', () => setToc(ui.tocList.hidden));
  ui.tocList.addEventListener('click', (e) => {
    const b = e.target.closest('.fp-toc-item');
    if (!b) return;
    const h = headings()[Number(b.dataset.index)];
    setToc(false);
    if (!h) return;
    ui.body.scrollTop += h.getBoundingClientRect().top - ui.body.getBoundingClientRect().top - 8;
    h.tabIndex = -1;
    h.focus({ preventScroll: true });
  });
  // Images (files, Markdown, documents, slides) open in the shared viewer, as in replies.
  ui.body.addEventListener('click', (e) => {
    const link = e.target.closest('a[data-view]');
    if (!link || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    const all = [...ui.body.querySelectorAll('a[data-view]')];
    hooks.openViewer?.(link.href, link.dataset.view, all.map((a) => ({ src: a.href, name: a.dataset.view })), all.indexOf(link));
  });
  ui.edit?.addEventListener('click', async () => {
    const v = st.view;
    // A full reload is about to replace this text (it was just saved, say); a quiet refresh is not.
    if (!v || (v.loading && !v.quiet) || !['project', 'remote'].includes(v.src.type) || typeof v.file?.text !== 'string') return;
    const remote = v.src.type === 'remote' ? { machineId: v.src.machineId, root: v.src.root, label: v.src.label } : null;
    let file = v.file;
    if (file.truncated) {
      if (!file.canLoadForEdit || v.fetchingEdit) return;
      v.fetchingEdit = true;
      hooks.toast('正在载入全文…');
      try {
        ({ file } = await hooks.api(v.src.preview({ edit: 1 })));
      } catch (err) {
        if (st.view === v && err.status !== 401) hooks.toast(err.message);
        return;
      } finally {
        v.fetchingEdit = false;
      }
      if (v.src.id !== st.view?.src.id || isEditingFile()) return;
      if (file.truncated || typeof file.text !== 'string') {
        hooks.toast('未能载入完整文本，请下载后编辑。');
        return;
      }
    }
    editFile({ key: v.src.key, remote, path: v.src.path }, file);
  });
  ui.quote?.addEventListener('click', () => {
    const v = st.view;
    if (!v?.file) return;
    hooks.quoteToChat?.(`参考文件 \`${displayPath(v)}\`：`);
  });
  initFileEditor({
    api: hooks.api, toast: hooks.toast, confirm: hooks.confirm,
    askName: (title, _ph, current, { allowSame = false } = {}) => new Promise((resolve) => {
      if (!hooks.askName) { resolve(window.prompt(title, current || '') || ''); return; }
      let resolved = false;
      hooks.askName(title, current || '', 4096, (val) => { resolved = true; resolve(val); }, { allowSame });
      const dlg = document.getElementById('rename-dialog');
      const prev = dlg?.onclose;
      if (dlg) dlg.onclose = async () => { await prev?.(); if (!resolved) resolve(''); };
    }),
    getState: () => st,
    remoteWritable,
    openFilePath: (p) => loadView(treeSource(p), { browsed: true }),
    openAt: (at, path) => loadView(sourceAt(at, path)),
    reloadTree: () => load({ force: true }),
    reloadCurrentFile: () => (st.view ? loadView(st.view.src) : Promise.resolve()),
    refreshCurrentFile: () => (st.view ? loadView(st.view.src, { quiet: true, keepScroll: true }) : Promise.resolve()),
  });
  search = initFileSearch({ input: $('fp-search'), modeBtn: $('fp-search-mode'), results: $('fp-search-results'), tree: ui.tree }, {
    api: hooks.api, getState: () => st, isOpen: isFilesOpen, openHit: (path, line) => loadView(treeSource(path), { line, browsed: true }),
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !isFilesOpen() || document.querySelector('dialog[open]')) return;
    if (document.body.classList.contains('fp-wide')) setWide(false);
    else if (narrow.matches) closeFiles();
  });
}
