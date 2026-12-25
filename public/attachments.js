import { el, iconButton } from './dom.js';
import { icon } from './icons.js';
import { prepareImage } from './image-prep.js';
import { fmtSize } from './reader.js';
import { newUploadId, uploadFile } from './upload.js';

// The files of the message being written: chosen, pasted or dropped in, and uploaded at once.
// Pictures are made smaller first (image-prep.js); a tap on 已压缩 uploads one as it was instead.

const FAILED = '有附件上传失败，请重试或移除后发送';
const BUSY = '附件还在上传，请稍候';

/** Why the composer cannot be sent as it stands, or ''. Every way of sending it asks here. */
export function attachmentBlock(files) {
  if (files.some((a) => a.status === 'error')) return FAILED;
  return files.some((a) => a.status === 'uploading') ? BUSY : '';
}
/** Is `text` such a reason? It goes once it no longer holds. */
export const isAttachmentBlock = (text) => text === FAILED || text === BUSY;

const MAX_FILES = 8;
const MAX_SIZE = 50 * 1024 * 1024;

/**
 * @param state.attachments  [{ key, file, status: uploading | ready | error, id, name, type, size,
 *   image, url, error, percent, smaller, full }] of the chat that is shown
 * @param kept  (a) → still wanted: here, or parked in another chat's draft while it uploads
 * @param parked  (a) → it has arrived while another chat is shown
 */
export function createAttachments({ state, list, input, api, toast, kept, changed, parked, loggedOut }) {
  let serial = 0;
  let prepared = Promise.resolve(); // one picture at a time: they take a lot of memory

  function add(files) {
    for (const file of files) {
      if (state.attachments.length >= MAX_FILES) { toast(`一次最多 ${MAX_FILES} 个附件`); break; }
      if (file.size > MAX_SIZE) { toast(`${file.name || '文件'} 超过 ${fmtSize(MAX_SIZE)}`); continue; }
      const a = {
        key: ++serial, file, status: 'uploading', name: file.name || `粘贴的图片.${(file.type.split('/')[1] || 'png')}`,
        type: file.type, size: file.size, image: /^image\/(png|jpeg|gif|webp)$/.test(file.type), percent: 0,
        smaller: null, full: false,
      };
      if (a.image) a.url = URL.createObjectURL(file);
      state.attachments.push(a);
      start(a);
    }
    render();
  }

  /** Ends an upload under way; what the server already has of it goes too. */
  function halt(a) {
    a.stop?.abort();
    if (a.uploadId) api(`/api/uploads?id=${a.uploadId}`, { method: 'DELETE' }).catch(() => {});
    a.uploadId = null;
  }

  async function start(a) {
    halt(a);
    const stop = new AbortController();
    Object.assign(a, { stop, status: 'uploading', error: null, percent: 0 });
    const mine = () => a.stop === stop && kept(a);
    try {
      prepared = prepared.then(async () => { if (mine()) a.smaller ??= (await prepareImage(a.file, a.name)) || false; });
      await prepared;
      if (!mine()) return;
      const { file, name } = a.smaller && !a.full ? a.smaller : a;
      a.size = file.size;
      a.uploadId = newUploadId();
      const { id, image } = await uploadFile(file, {
        id: a.uploadId, name, type: file.type, signal: stop.signal, ask: (url) => api(url, { timeoutMs: 15000 }),
        onProgress: (part) => { const p = Math.floor(part * 100); if (p !== a.percent && mine()) { a.percent = p; showProgress(a); } },
      });
      if (!mine()) return;
      Object.assign(a, { status: 'ready', id, image, uploadId: null });
      if (image && !a.url) a.url = URL.createObjectURL(file);
      if (!state.attachments.includes(a)) parked(a);
    } catch (err) {
      if (!mine()) return;
      if (err.status === 401) loggedOut();
      a.status = 'error';
      a.error = err.status === 413 ? '文件过大' : err.message;
    }
    render();
  }

  function remove(key) {
    const i = state.attachments.findIndex((a) => a.key === key);
    if (i < 0) return;
    const [a] = state.attachments.splice(i, 1);
    halt(a);
    if (a.url) URL.revokeObjectURL(a.url);
    render();
    input.focus();
  }

  const statusText = (a) => (a.status === 'error' ? `${a.error} · 点按重试`
    : a.status === 'uploading' ? (a.percent ? `上传中 ${a.percent}%` : '上传中…') : fmtSize(a.size));

  /** The moving number alone, so a chip being pressed is not replaced under the finger. */
  function showProgress(a) {
    const node = list.querySelector(`[data-key="${a.key}"]`);
    if (!node) return;
    const text = node.querySelector('.att-percent');
    if (text) text.textContent = a.image && a.url ? `${a.percent}%` : statusText(a);
    node.querySelector('.att-bar')?.style.setProperty('--part', `${a.percent}%`);
  }

  function chip(a) {
    const picture = a.image && a.url;
    const item = el('div', `att${picture ? ' image' : ''}${a.status === 'error' ? ' error' : ''}`);
    item.dataset.key = a.key;
    item.title = a.error ? `${a.name}：${a.error}` : a.name;
    if (picture) {
      const img = el('img');
      img.src = a.url;
      img.alt = a.name;
      item.append(img);
      if (a.status === 'uploading') item.append(el('span', 'att-progress att-percent', a.percent ? `${a.percent}%` : '上传中'));
    } else {
      const ic = el('span', 'att-icon');
      ic.append(icon('file', 18));
      const meta = el('span', 'att-meta');
      meta.append(el('span', 'att-name', a.name), el('span', 'att-sub att-percent', statusText(a)));
      item.append(ic, meta);
    }
    if (a.status === 'uploading') {
      const bar = el('span', 'att-bar');
      bar.style.setProperty('--part', `${a.percent}%`);
      item.append(bar);
    }
    if (a.status === 'error' && a.file) {
      const again = el('button', picture ? 'att-progress att-retry' : 'att-retry', picture ? '重试' : '');
      again.type = 'button';
      again.setAttribute('aria-label', `重新上传 ${a.name}`);
      again.addEventListener('click', () => { start(a); render(); });
      item.append(again);
    }
    if (a.smaller && a.status !== 'error') {
      const full = el('button', 'att-full', a.full ? '原图' : '已压缩');
      full.type = 'button';
      full.setAttribute('aria-pressed', String(a.full));
      full.title = a.full ? `正在用原图（${fmtSize(a.file.size)}），点按改回压缩图（${fmtSize(a.smaller.file.size)}）`
        : `已压缩：${fmtSize(a.file.size)} → ${fmtSize(a.smaller.file.size)}，点按改传原图`;
      full.setAttribute('aria-label', full.title);
      full.addEventListener('click', () => { a.full = !a.full; start(a); render(); });
      item.append(full);
    }
    const x = iconButton('x', `移除 ${a.name}`, 'att-x');
    x.addEventListener('click', () => remove(a.key));
    item.append(x);
    return item;
  }

  function render() {
    list.hidden = !state.attachments.length;
    list.replaceChildren(...state.attachments.map(chip));
    changed();
  }

  function attachReady(att) {
    if (!att?.id) return;
    if (state.attachments.length >= MAX_FILES) { toast(`一次最多 ${MAX_FILES} 个附件`); return; }
    if (state.attachments.some((x) => x.id === att.id)) return;
    state.attachments.push({
      key: ++serial, file: null, status: 'ready', id: att.id,
      name: att.name || 'screenshot.png', type: att.type || 'image/png',
      size: att.size || 0, image: Boolean(att.image),
      url: att.image ? `/api/uploads/${encodeURIComponent(att.id)}` : null,
      percent: 100, smaller: false, full: true,
    });
    render();
    input?.focus();
  }

  window.addEventListener('mambabot:attach', (e) => attachReady(e.detail));

  return { add, attachReady, render };
}
