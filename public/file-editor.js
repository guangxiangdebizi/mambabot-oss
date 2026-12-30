// Writable Project File Operations, Inline Text/Code Editor & Drag-Upload.
// Plugs into public/files.js.
// The same operations work on a folder of a remote machine once the owner allows writing there.
import { el } from './dom.js';
import { dropEdit, keepEdit, keptEdit, newSlot } from './edit-keep.js';

const $ = (id) => document.getElementById(id);

let h = null; // { api, toast, confirm, askName, quoteToChat, getState, remoteWritable, openFilePath, openAt, reloadTree, reloadCurrentFile }
let editing = null; // { fs, key, remote, path, mtimeMs, size, format, original, dirty, text() }

const KEEP_MS = 400; // typing is kept for after a reload once it pauses this long
const ENCODING = { 'utf-8': 'UTF-8', 'utf-16le': 'UTF-16', 'utf-16be': 'UTF-16 BE', gb18030: 'GBK' };
/** What a textarea makes of a text. */
const plain = (text) => text.replace(/\r\n?/g, '\n');

const READ_ONLY = '这个目录是只读的。在「设置 › 远程机器」里打开「允许写入」后可以修改。';
const qs = (o) => {
  const s = Object.entries(o).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  return s ? `?${s}` : '';
};

/** File operation URLs and bodies for a project's folder (`key`) or a remote machine's (`remote`). */
function fsOf({ key, remote = null }) {
  const base = remote ? `/api/machines/${encodeURIComponent(remote.machineId)}/fs` : `/api/projects/${encodeURIComponent(key)}/fs`;
  const extra = remote ? { root: remote.root } : {};
  return { url: (sub = '', o = {}) => `${base}${sub ? `/${sub}` : ''}${qs({ ...o, ...extra })}`, body: (b) => ({ ...b, ...extra }) };
}

/** The panel's current folder, when files can be changed there. */
function currentFs() {
  const st = h.getState();
  if (st.remote && !h.remoteWritable?.(st.remote)) return null;
  return fsOf({ key: st.key, remote: st.remote });
}

/** How the file is written, said only where that is out of the ordinary. */
function formatLabel(f) {
  if (!f || (f.encoding === 'utf-8' && !f.bom && f.end === 'LF')) return '';
  const encoding = `${ENCODING[f.encoding] || f.encoding}${f.bom && f.encoding === 'utf-8' ? ' BOM' : ''}`;
  return [encoding, f.end === 'mixed' ? '混合换行' : f.end === 'LF' ? '' : f.end].filter(Boolean).join(' · ');
}

const copyName = (path) => path.replace(/(\.[^./]+)?$/, '-副本$1');

export function isEditingFile() { return Boolean(editing); }

/** The text as it stands, kept in this browser until it is saved or given up. */
function keepNow() {
  clearTimeout(editing?.timer);
  if (!editing?.dirty) return;
  const { key, remote, path, mtimeMs, size, format, revision } = editing;
  const ok = keepEdit({ slot: editing.slot, key, remote, path, mtimeMs, size, format, revision, text: editing.text() });
  editing.warning.hidden = ok;
  if (ok && editing.restored) {
    dropEdit(editing.restored);
    editing.restored = null;
  }
}

// Only while there is something to lose: a page with this listener is loaded afresh on every Back.
function askBeforeUnload(e) {
  if (!editing?.dirty) return;
  keepNow();
  e.preventDefault();
  e.returnValue = true;
}

function setDirty(session, dirty) {
  session.dirty = dirty;
  if (session !== editing) return;
  globalThis[dirty ? 'addEventListener' : 'removeEventListener']?.('beforeunload', askBeforeUnload);
  clearTimeout(session.timer);
  if (!dirty) session.warning.hidden = true;
  if (dirty) session.timer = setTimeout(keepNow, KEEP_MS);
  else {
    dropEdit(session);
    if (session.restored) dropEdit(session.restored);
    session.restored = null;
  }
}

/** Before anything that takes the editor away: true when nothing is lost, or the owner agrees to it. */
export async function leaveFileEditor() {
  if (!editing?.dirty) return true;
  const mine = editing;
  const ok = await h.confirm('放弃未保存的修改？', `“${mine.path}”的编辑尚未保存，离开后修改将丢失。`, '放弃', true);
  if (ok) setDirty(mine, false);
  return ok || editing !== mine;
}

export function closeFileEditor() {
  if (editing) {
    keepNow(); // nothing to keep once it was saved or given up
    globalThis.removeEventListener?.('beforeunload', askBeforeUnload);
  }
  editing = null;
  const host = $('fp-editor');
  if (host) { host.hidden = true; host.replaceChildren(); }
  const body = $('fp-body');
  if (body) body.hidden = false;
}

/** 取消, or Back: asks first when something would be lost. */
export async function cancelFileEditor() {
  if (!(await leaveFileEditor())) return;
  closeFileEditor();
  h.refreshCurrentFile?.(); // it was left alone while being edited
}

/**
 * Opens the inline text editor for the file being viewed (`remote`: on a remote machine). `text` is
 * null when the file cannot be read now and only an edit kept from before is there to go on with.
 */
export async function openFileEditor({ key, remote = null, path, text, revision = null, mtimeMs = null, size = null, format = null }) {
  const host = $('fp-editor');
  const body = $('fp-body');
  if (!host || !body) return;
  // 编辑 stays in reach above an open editor: tapping it again must not reload the text from disk.
  if (editing) { host.querySelector('textarea')?.focus(); return; }
  const now = { revision, mtimeMs, size, format, original: text === null ? null : plain(text) };
  const session = { fs: fsOf({ key, remote }), key, remote, path, ...now, dirty: false, text: () => area.value };
  const kept = keptEdit(session);
  session.slot = newSlot();
  if (!kept && text === null) return;
  editing = session;

  const bar = el('div', 'fe-bar');
  const about = el('div', 'fe-about');
  const status = el('span', 'fe-status', '编辑中');
  about.append(status);
  const label = formatLabel(format);
  if (label) {
    const tag = el('span', 'fe-format', label);
    tag.title = '保存时保持原来的编码和换行';
    about.append(tag);
  }
  const acts = el('div', 'fe-acts');
  const cancelBtn = el('button', 'btn btn-ghost btn-sm', '取消');
  cancelBtn.type = 'button';
  const saveBtn = el('button', 'btn btn-primary btn-sm', '保存');
  saveBtn.type = 'button';
  saveBtn.title = 'Ctrl+S';
  acts.append(cancelBtn, saveBtn);
  bar.append(about, acts);

  // One line about the file with the one thing to do about it.
  const note = el('div', 'fe-note');
  note.setAttribute('role', 'status');
  const say = (words, action = '', run = null) => {
    note.hidden = !words;
    note.replaceChildren(...(words ? [el('span', '', words)] : []));
    if (!run) return;
    const go = el('button', 'btn btn-ghost btn-sm', action);
    go.type = 'button';
    go.addEventListener('click', run);
    note.append(go);
  };
  say('');

  const area = el('textarea', 'fe-textarea');
  area.value = now.original ?? '';
  area.spellcheck = false;
  area.setAttribute('aria-label', `编辑 ${path}`);

  const syncDirty = () => {
    setDirty(session, area.value !== session.original);
    status.classList.remove('fe-conflict');
    status.textContent = session.dirty ? '有未保存修改 ●' : '已同步';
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

  // The file on disk is another one by now: this text goes to a new place, and nothing that is there is touched.
  let copying = false;
  const saveCopy = async (gone) => {
    if (copying || session !== editing) return;
    copying = true;
    try {
      const to = (await h.askName('另存副本', '', gone ? session.path : copyName(session.path), { allowSame: true }))?.trim();
      if (!to || session !== editing) return;
      const submitted = area.value;
      await h.api(session.fs.url('file'), { method: 'PUT', body: session.fs.body({ path: to, content: submitted, createOnly: true, format: session.format }) });
      if (session !== editing) return;
      if (area.value !== submitted) { say(`副本已存到 ${to}，之后的改动还没保存。`, '另存副本', () => saveCopy(false)); return; }
      setDirty(session, false);
      closeFileEditor();
      h.toast(`已存到 ${to}${gone ? '' : '，原来的文件没有动'}`);
      await h.openAt?.({ key, remote }, to); // first, as the file shown until now may be gone
      await h.reloadTree?.();
    } catch (err) {
      if (err.status !== 401) h.toast(err.message);
    } finally {
      copying = false;
    }
  };

  // An answer counts for the text that was sent and for this editor only: typing goes on while a
  // save is under way, and by the time it is answered another file may be open.
  const doSave = async () => {
    if (session !== editing || saveBtn.disabled) return; // one save at a time, whatever asked for it
    const submitted = area.value;
    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';
    try {
      const res = await h.api(session.fs.url('file'), {
        method: 'PUT',
        body: session.fs.body({ path: session.path, content: submitted, expectedRevision: session.revision, expectedMtimeMs: session.mtimeMs, expectedSize: session.size }),
      });
      if (session !== editing) {
        // Left before the answer: the page may still show what the file held before this save.
        if (!editing) h.refreshCurrentFile?.();
        return;
      }
      // The next save is checked against the file as this one left it.
      session.original = submitted;
      session.revision = res.file?.revision ?? null;
      session.mtimeMs = res.file?.mtimeMs ?? null;
      session.size = res.file?.size ?? null;
      say('');
      syncDirty();
      if (session.dirty) {
        status.textContent = '刚才的已保存，新改动还没保存';
        h.toast('刚才的已保存，新改动还没保存');
        return;
      }
      h.toast('文件已保存');
      closeFileEditor();
      await h.reloadCurrentFile?.();
    } catch (err) {
      if (session !== editing) return;
      if (err.status === 409) {
        // Changed or moved since it was opened: the text stays here, nothing is overwritten or brought back.
        const gone = Boolean(err.data?.gone);
        status.textContent = gone ? '原文件已不在，未保存' : '文件已在别处修改，未保存';
        status.classList.add('fe-conflict');
        say(gone ? '原文件被移动、改名或删除了，没有重新创建。你的修改还在下面。' : '原文件已被 AI 或别的程序改过，没有覆盖它。你的修改还在下面。', '另存副本', () => saveCopy(gone));
        return;
      }
      if (err.status !== 401) h.toast(err.message);
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = '保存';
    }
  };

  saveBtn.addEventListener('click', doSave);
  cancelBtn.addEventListener('click', cancelFileEditor);

  const warning = el('div', 'fe-note', '浏览器未能备份这次修改。请先保存文件或复制文字，再离开。');
  warning.setAttribute('role', 'alert');
  warning.hidden = true;
  session.warning = warning;
  host.replaceChildren(bar, note, warning, area);
  body.hidden = true;
  host.hidden = false;
  if (kept && kept.text !== session.original) {
    // Checked against the file it was made from: whatever has happened to that since is not overwritten.
    Object.assign(session, { revision: kept.revision ?? null, mtimeMs: kept.mtimeMs, size: kept.size, format: format || kept.format });
    session.restored = kept;
    area.value = kept.text;
    syncDirty();
    say(`找回了 ${new Date(kept.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })} 没保存的修改。`,
      ...(now.original === null ? [] : ['不要了', () => {
        Object.assign(session, now);
        area.value = now.original;
        syncDirty();
        say('');
      }]));
  } else if (kept) dropEdit(kept);
  area.focus();
}

export async function createProjectFile() {
  const fs = currentFs();
  if (!fs) { h.toast(READ_ONLY); return; }
  const rel = await h.askName('新建文件', '例如 src/helper.js 或 notes.md', '');
  if (!rel) return;
  try {
    await h.api(fs.url('file'), {
      method: 'PUT', body: fs.body({ path: rel.trim(), content: '', createOnly: true }),
    });
    h.toast(`已创建 ${rel.trim()}`);
    await h.reloadTree?.();
    h.openFilePath?.(rel.trim());
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  }
}

export async function createProjectFolder() {
  const fs = currentFs();
  if (!fs) { h.toast(READ_ONLY); return; }
  const rel = await h.askName('新建文件夹', '例如 docs/drafts', '');
  if (!rel) return;
  try {
    await h.api(fs.url('mkdir'), { method: 'POST', body: fs.body({ path: rel.trim() }) });
    h.toast(`已创建目录 ${rel.trim()}`);
    await h.reloadTree?.();
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  }
}

export async function renameProjectItem(oldPath) {
  const fs = currentFs();
  if (!fs) return;
  const next = await h.askName('重命名 / 移动', '输入新的相对路径', oldPath);
  if (!next || next.trim() === oldPath) return;
  try {
    await h.api(fs.url('move'), {
      method: 'PATCH', body: fs.body({ from: oldPath, to: next.trim() }),
    });
    h.toast('已移动/重命名');
    await h.reloadTree?.();
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  }
}

export async function deleteProjectItem(path) {
  const fs = currentFs();
  if (!fs) return;
  if (!(await h.confirm('移入回收站？', `“${path}”会被移入这个目录下的 .mambabot-trash/，可在需要时恢复。`, '删除', true))) return;
  try {
    await h.api(fs.url('', { path }), { method: 'DELETE' });
    h.toast('已移入 .mambabot-trash');
    await h.reloadTree?.();
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  }
}

export async function uploadFilesToProjectDir(files, dir = '') {
  const fs = currentFs();
  if (!fs) { h.toast(READ_ONLY); return; }
  let ok = 0;
  for (const f of files) {
    try {
      await h.api(fs.url('upload', { dir, name: f.name }), {
        method: 'POST', raw: f, headers: { 'Content-Type': 'application/octet-stream' },
      });
      ok += 1;
    } catch (err) {
      if (err.status !== 401) h.toast(`${f.name} 上传失败：${err.message}`);
    }
  }
  if (ok) {
    h.toast(`已上传 ${ok} 个文件`);
    await h.reloadTree?.();
  }
}

/** Wires the CRUD toolbar & drag-and-drop upload. */
export function initFileEditor(hooks) {
  h = hooks;
  const tree = $('fp-tree');
  // A phone may end a page in the background at any moment, and says so only by hiding it.
  document.addEventListener?.('visibilitychange', () => { if (document.visibilityState === 'hidden') keepNow(); });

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
