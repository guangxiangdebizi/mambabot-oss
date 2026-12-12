// Writable Project File Operations, Inline Text/Code Editor, Directory Search/Grep & Drag-Upload.
// Plugs cleanly into public/files.js without bloating it past the 600-line architectural ratchet.
import { icon } from './icons.js';
import { el } from './dom.js';

const $ = (id) => document.getElementById(id);

let h = null; // { api, toast, confirm, askName, quoteToChat, getState, openFilePath, reloadTree, reloadCurrentFile }
let editing = null; // { key, path, mtimeMs, original, dirty }

export function isEditingFile() { return Boolean(editing); }

export function closeFileEditor() {
  editing = null;
  const host = $('fp-editor');
  if (host) { host.hidden = true; host.replaceChildren(); }
  const body = $('fp-body');
  if (body) body.hidden = false;
}

/** Opens the inline text editor for the currently viewed project file. */
export async function openFileEditor({ key, path, text, mtimeMs = null }) {
  const host = $('fp-editor');
  const body = $('fp-body');
  if (!host || !body) return;
  editing = { key, path, mtimeMs, original: text, dirty: false };

  const bar = el('div', 'fe-bar');
  const status = el('span', 'fe-status', '编辑中');
  const acts = el('div', 'fe-acts');
  const cancelBtn = el('button', 'btn btn-ghost btn-sm', '取消');
  cancelBtn.type = 'button';
  const saveBtn = el('button', 'btn btn-primary btn-sm', '保存 (Ctrl+S)');
  saveBtn.type = 'button';
  acts.append(cancelBtn, saveBtn);
  bar.append(status, acts);

  const area = el('textarea', 'fe-textarea');
  area.value = text;
  area.spellcheck = false;
  area.setAttribute('aria-label', `编辑 ${path}`);

  const syncDirty = () => {
    if (!editing) return;
    editing.dirty = area.value !== editing.original;
    status.textContent = editing.dirty ? '有未保存修改 ●' : '已同步';
  };
  area.addEventListener('input', syncDirty);
  area.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); doSave(); return; }
    if (e.key === 'Tab') {
      e.preventDefault();
      const s = area.selectionStart;
      const end = area.selectionEnd;
      area.value = `${area.value.slice(0, s)}  ${area.value.slice(end)}`;
      area.selectionStart = area.selectionEnd = s + 2;
      syncDirty();
    }
  });

  const doSave = async () => {
    if (!editing) return;
    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';
    try {
      const res = await h.api(`/api/projects/${encodeURIComponent(editing.key)}/fs/file`, {
        method: 'PUT',
        body: { path: editing.path, content: area.value, expectedMtimeMs: editing.mtimeMs },
      });
      editing.original = area.value;
      editing.mtimeMs = res.file?.mtimeMs ?? null;
      editing.dirty = false;
      h.toast('文件已保存');
      closeFileEditor();
      await h.reloadCurrentFile?.();
    } catch (err) {
      if (err.status !== 401) h.toast(err.message);
      saveBtn.disabled = false;
      saveBtn.textContent = '保存 (Ctrl+S)';
    }
  };

  saveBtn.addEventListener('click', doSave);
  cancelBtn.addEventListener('click', async () => {
    if (editing?.dirty && !(await h.confirm('放弃未保存的修改？', '当前文件编辑尚未保存，关闭后修改将丢失。', '放弃', true))) return;
    closeFileEditor();
  });

  host.replaceChildren(bar, area);
  body.hidden = true;
  host.hidden = false;
  area.focus();
}

export async function createProjectFile() {
  const st = h.getState();
  if (st.remote) { h.toast('暂仅支持编辑本机项目文件'); return; }
  const rel = await h.askName('新建文件', '例如 src/helper.js 或 notes.md', '');
  if (!rel) return;
  try {
    await h.api(`/api/projects/${encodeURIComponent(st.key)}/fs/file`, {
      method: 'PUT', body: { path: rel.trim(), content: '', createOnly: true },
    });
    h.toast(`已创建 ${rel.trim()}`);
    await h.reloadTree?.();
    h.openFilePath?.(rel.trim());
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  }
}

export async function createProjectFolder() {
  const st = h.getState();
  if (st.remote) { h.toast('暂仅支持本机项目目录操作'); return; }
  const rel = await h.askName('新建文件夹', '例如 docs/drafts', '');
  if (!rel) return;
  try {
    await h.api(`/api/projects/${encodeURIComponent(st.key)}/fs/mkdir`, { method: 'POST', body: { path: rel.trim() } });
    h.toast(`已创建目录 ${rel.trim()}`);
    await h.reloadTree?.();
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  }
}

export async function renameProjectItem(oldPath) {
  const st = h.getState();
  if (st.remote) return;
  const next = await h.askName('重命名 / 移动', '输入新的相对路径', oldPath);
  if (!next || next.trim() === oldPath) return;
  try {
    await h.api(`/api/projects/${encodeURIComponent(st.key)}/fs/move`, {
      method: 'PATCH', body: { from: oldPath, to: next.trim() },
    });
    h.toast('已移动/重命名');
    await h.reloadTree?.();
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  }
}

export async function deleteProjectItem(path) {
  const st = h.getState();
  if (st.remote) return;
  if (!(await h.confirm('移入项目回收站？', `“${path}”会被移入 .mambabot-trash/ 目录，可在需要时恢复。`, '删除', true))) return;
  try {
    await h.api(`/api/projects/${encodeURIComponent(st.key)}/fs?path=${encodeURIComponent(path)}`, { method: 'DELETE' });
    h.toast('已移入 .mambabot-trash');
    await h.reloadTree?.();
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  }
}

export async function uploadFilesToProjectDir(files, dir = '') {
  const st = h.getState();
  if (st.remote) { h.toast('暂仅支持直传到本机项目目录'); return; }
  let ok = 0;
  for (const f of files) {
    try {
      const qs = `dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(f.name)}`;
      await h.api(`/api/projects/${encodeURIComponent(st.key)}/fs/upload?${qs}`, {
        method: 'POST', raw: f, headers: { 'Content-Type': 'application/octet-stream' },
      });
      ok += 1;
    } catch (err) {
      if (err.status !== 401) h.toast(`${f.name} 上传失败：${err.message}`);
    }
  }
  if (ok) {
    h.toast(`已上传 ${ok} 个文件到项目目录`);
    await h.reloadTree?.();
  }
}

/** Wires project tree search (filenames + grep), CRUD toolbar & drag-and-drop upload. */
export function initFileEditor(hooks) {
  h = hooks;
  const searchInp = $('fp-search');
  const modeBtn = $('fp-search-mode');
  const results = $('fp-search-results');
  const tree = $('fp-tree');
  let mode = 'files';
  let timer = null;

  const runSearch = async () => {
    const q = (searchInp?.value || '').trim();
    if (!results || !tree) return;
    if (!q) { results.hidden = true; tree.hidden = false; results.replaceChildren(); return; }
    const st = h.getState();
    if (st.remote) { results.hidden = false; tree.hidden = true; results.replaceChildren(el('p', 'fp-empty', '远程目录暂不支持全盘搜索')); return; }
    try {
      const data = await h.api(`/api/projects/${encodeURIComponent(st.key)}/search?mode=${mode}&q=${encodeURIComponent(q)}&limit=50`);
      results.hidden = false;
      tree.hidden = true;
      if (!data.items?.length) {
        results.replaceChildren(el('p', 'fp-empty', '没有找到匹配项'));
        return;
      }
      const ul = el('ul', 'fp-search-list');
      for (const it of data.items) {
        const li = el('li');
        const b = el('button', 'fp-search-hit');
        b.type = 'button';
        b.append(icon('file', 14), el('span', 'fp-hit-path', it.line ? `${it.path}:${it.line}` : it.path));
        if (it.text) b.append(el('span', 'fp-hit-line', it.text));
        b.addEventListener('click', () => { h.openFilePath?.(it.path); });
        li.append(b);
        ul.append(li);
      }
      results.replaceChildren(ul);
    } catch (err) {
      if (err.status !== 401) results.replaceChildren(el('p', 'fp-empty', err.message));
    }
  };

  searchInp?.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(runSearch, 180); });
  modeBtn?.addEventListener('click', () => {
    mode = mode === 'files' ? 'grep' : 'files';
    modeBtn.textContent = mode === 'files' ? '文件名' : '搜内容';
    modeBtn.setAttribute('aria-pressed', String(mode === 'grep'));
    if (searchInp?.value.trim()) runSearch();
  });

  $('fp-new-file')?.addEventListener('click', createProjectFile);
  $('fp-new-dir')?.addEventListener('click', createProjectFolder);

  // Drag-and-drop direct upload into the file panel tree
  tree?.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); tree.classList.add('fp-drop'); }
  });
  tree?.addEventListener('dragleave', () => tree.classList.remove('fp-drop'));
  tree?.addEventListener('drop', (e) => {
    tree.classList.remove('fp-drop');
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    const targetDir = e.target?.closest?.('.fp-item[data-type="dir"]')?.dataset?.path || '';
    uploadFilesToProjectDir(files, targetDir);
  });
}
