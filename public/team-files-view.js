// The files of a shared project on the members' page: folders, the reader, a plain text editor,
// and uploads in pieces (the server takes big files only that way).
import { el, iconButton } from './dom.js';
import { icon } from './icons.js';
import { fmtSize, renderPreview } from './reader.js';
import { ago, button } from './team-view.js';

const LANES = 4;
const TRIES = 5;
const nameOf = (path) => path.split('/').pop();
const dirOf = (path) => path.split('/').slice(0, -1).join('/');
const query = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

/** hooks: { api, at, base, toast, askForm, openMenu, canEdit, pick, changed } */
export function createTeamFiles(hooks) {
  const { api, at, toast, askForm } = hooks;
  let st;
  const recent = [];
  const uploads = [];
  const reset = () => { st?.handle?.destroy?.(); st = { dir: '', list: null, error: '', file: null, src: null, params: {}, edit: null, handle: null, showSource: false }; recent.length = 0; };
  reset();

  function source(path) {
    const base = hooks.base();
    return {
      type: 'team', path, id: `t:${path}`,
      preview: (o = {}) => `${base}/file?${query({ path, ...o })}`,
      raw: (o = {}) => `${base}/raw?${query({ path, ...o })}`,
      part: (entry) => `${base}/part?${query({ path, entry })}`,
      resolve: (rel) => {
        if (/^([a-z]+:|\/|~)/i.test(rel)) return null;
        const out = dirOf(path) ? dirOf(path).split('/') : [];
        for (const seg of rel.split('/')) { if (seg === '..') out.pop(); else if (seg && seg !== '.') out.push(seg); }
        return source(out.join('/'));
      },
    };
  }

  async function load(dir = st.dir) {
    const mine = st;
    try {
      const list = await api(at(`/tree?${query({ path: dir })}`));
      if (mine === st) Object.assign(st, { dir: list.path, list, error: '' });
    } catch (err) {
      if (mine !== st) return;
      if (err.status === 404 && dir) { await load(''); return; }
      Object.assign(st, { list: { entries: [] }, error: err.message });
    }
    hooks.changed();
  }

  async function open(path, params = {}) {
    const mine = st;
    st.handle?.destroy?.();
    Object.assign(st, { file: { path, name: nameOf(path), loading: true }, src: source(path), params, edit: null, handle: null });
    hooks.changed();
    try {
      const { file } = await api(at(`/file?${query({ path, ...params })}`));
      if (mine !== st || st.file?.path !== path) return;
      st.file = { ...file, path };
    } catch (err) {
      if (mine !== st || st.file?.path !== path) return;
      st.file = { path, name: nameOf(path), error: err.message };
    }
    hooks.changed();
  }

  function leave() {
    st.handle?.destroy?.();
    Object.assign(st, { file: null, src: null, edit: null, handle: null, list: null });
  }
  const close = () => { const dir = dirOf(st.file.path); leave(); load(dir); };

  /* ---------- changing things ---------- */

  const under = (name) => (st.dir ? `${st.dir}/${name}` : name);
  const newFolder = () => askForm({
    title: '新建文件夹', ok: '新建', fields: [{ name: 'name', label: '名称', max: 80, required: true }],
    send: async ({ name }) => { await api(at('/folder'), { method: 'POST', body: { path: under(name) } }); await load(); },
  });
  const newText = () => askForm({
    title: '新建文本文件', ok: '新建', fields: [{ name: 'name', label: '文件名', max: 80, required: true, placeholder: '例如：文案.md' }],
    send: async ({ name }) => {
      const path = under(/\.\w+$/.test(name) ? name : `${name}.md`);
      await api(at('/file'), { method: 'PUT', body: { path, content: '' } });
      await open(path);
      startEdit();
    },
  });
  const renameItem = (path) => askForm({
    title: '重命名', fields: [{ name: 'name', label: '新名称', value: nameOf(path), max: 120, required: true }],
    send: async ({ name }) => {
      const to = dirOf(path) ? `${dirOf(path)}/${name}` : name;
      await api(at('/rename'), { method: 'POST', body: { from: path, to } });
      leave();
      await load(dirOf(path));
    },
  });
  const removeItem = (path) => askForm({
    title: '删除？', text: `「${nameOf(path)}」会移到项目的回收站，项目主人可以找回。`, ok: '删除',
    send: async () => { await api(at(`/file?${query({ path })}`), { method: 'DELETE' }); leave(); await load(dirOf(path)); },
  });

  function startEdit() {
    const text = (st.file.text || '').replace(/\r\n?/g, '\n'); // as the box will give it back
    st.edit = { text, was: text };
    hooks.changed();
  }
  async function saveEdit(go) {
    go.disabled = true;
    const { path, mtimeMs } = st.file;
    try {
      await api(at('/file'), { method: 'PUT', body: { path, content: st.edit.text, mtimeMs } });
      toast('已保存');
      await open(path);
    } catch (err) { go.disabled = false; toast(err.message); }
  }
  function stopEdit() {
    const quit = () => { st.edit = null; hooks.changed(); };
    if (st.edit.text === st.edit.was) { quit(); return; }
    askForm({ title: '放弃修改？', text: '改过的内容还没有保存。', ok: '放弃', send: quit });
  }

  /* ---------- uploads ---------- */

  async function send(u) {
    const place = u.at;
    const begin = (replace) => api(`${place}/uploads`, { method: 'POST', body: { path: u.path, size: u.file.size, replace } });
    let up;
    try {
      up = await begin(false);
    } catch (err) {
      if (err.status !== 409 || !/同名文件$/.test(err.message)) throw err;
      up = await new Promise((resolve, reject) => {
        askForm({
          title: '替换同名文件？', text: `「${u.path}」已经存在。旧版会留在项目的回收站里。`, ok: '替换',
          send: async () => { resolve(await begin(true)); },
        });
        [...document.querySelectorAll('dialog.jt-form')].at(-1).addEventListener('close', () => setTimeout(() => reject(new Error('没有替换')), 0));
      });
    }
    let next = 0;
    let done = 0;
    const lane = async () => {
      while (next < up.chunks && !u.stop.signal.aborted) {
        const i = next;
        next += 1;
        const raw = u.file.slice(i * up.chunk, (i + 1) * up.chunk);
        for (let tries = 1; ; tries += 1) {
          try {
            await api(`${place}/uploads/${up.id}?i=${i}`, { method: 'PUT', raw, signal: u.stop.signal });
            break;
          } catch (err) {
            if (err.name === 'AbortError' || (err.status && err.status < 500) || tries >= TRIES) throw err;
            await new Promise((r) => { setTimeout(r, 600 * 2 ** tries); });
          }
        }
        done += 1;
        u.progress = done / up.chunks;
        u.bar?.style.setProperty('--done', `${Math.round(u.progress * 100)}%`);
        if (u.label) u.label.textContent = `${Math.round(u.progress * 100)}%`;
      }
    };
    try {
      await Promise.all(Array.from({ length: LANES }, lane));
    } catch (err) { u.stop.abort(); throw err; }
    if (u.stop.signal.aborted) throw new Error('已取消');
    await api(`${place}/uploads/${up.id}/finish`, { method: 'POST', body: {} });
  }

  async function upload(list) {
    const dir = st.dir;
    const batch = [...list].map((file) => ({ file, at: at(), path: dir ? `${dir}/${file.name}` : file.name, progress: 0, stop: new AbortController() }));
    uploads.push(...batch);
    hooks.changed();
    for (const u of batch) {
      if (u.stop.signal.aborted) continue;
      try {
        await send(u);
        recent.push(u.path);
        uploads.splice(uploads.indexOf(u), 1);
      } catch (err) {
        if (err.name === 'AbortError' || /^(已取消|没有替换)$/.test(err.message)) uploads.splice(uploads.indexOf(u), 1);
        else u.error = err.message;
      }
      if (u.at === at() && !st.file) await load(); else hooks.changed();
    }
  }
  hooks.pick.addEventListener('change', () => { const list = [...hooks.pick.files]; hooks.pick.value = ''; if (list.length) upload(list); });

  function uploadRows() {
    return uploads.map((u) => {
      const row = el('div', `jt-upload${u.error ? ' failed' : ''}`);
      row.style.setProperty('--done', `${Math.round(u.progress * 100)}%`);
      const label = el('span', 'jt-hint', u.error || `${Math.round(u.progress * 100)}%`);
      Object.assign(u, { bar: row, label });
      const x = iconButton('x', u.error ? `不再显示 ${u.file.name}` : `取消上传 ${u.file.name}`);
      x.addEventListener('click', () => { u.stop.abort(); if (u.error || !u.progress) uploads.splice(uploads.indexOf(u), 1); hooks.changed(); });
      row.append(el('span', 'jt-name', u.file.name), label, x);
      return row;
    });
  }

  /* ---------- drawing ---------- */

  function crumbs() {
    const nav = el('nav', 'jt-crumbs');
    nav.setAttribute('aria-label', '位置');
    const parts = st.dir ? st.dir.split('/') : [];
    nav.append(button('全部文件', 'link-btn', () => load('')));
    parts.forEach((p, i) => { nav.append(icon('chevron-right', 14), button(p, 'link-btn', () => load(parts.slice(0, i + 1).join('/')))); });
    return nav;
  }

  function row(e) {
    const li = el('li', 'jt-file');
    const main = el('button', 'jt-file-main');
    main.type = 'button';
    main.append(icon(e.type === 'dir' ? 'folder' : 'file', 18), el('span', 'jt-name', e.name));
    if (e.locked) { const l = icon('shield', 14); main.append(l, el('span', 'sr-only', '只有项目主人能改')); }
    main.append(el('span', 'jt-hint', e.type === 'dir' ? '' : `${fmtSize(e.size)} · ${ago(e.mtime)}`));
    main.addEventListener('click', () => (e.type === 'dir' ? load(e.path) : open(e.path)));
    li.append(main);
    const items = [
      ...(e.type === 'file' ? [{ icon: 'download', label: '下载', run: () => download(e.path) }] : []),
      ...(hooks.canEdit() && !e.locked ? [
        { icon: 'pencil', label: '重命名', run: () => renameItem(e.path) },
        { icon: 'trash', label: '删除', danger: true, run: () => removeItem(e.path) },
      ] : []),
    ];
    if (items.length) {
      const more = iconButton('more', `“${e.name}”的选项`);
      more.dataset.itemPath = e.path;
      more.setAttribute('aria-haspopup', 'menu');
      more.addEventListener('click', () => hooks.openMenu(more, items));
      li.append(more);
    }
    return li;
  }

  function download(path) {
    const a = el('a');
    a.href = source(path).raw({ download: 1 });
    a.download = nameOf(path);
    a.click();
  }

  function listView(host) {
    if (!st.list) { host.replaceChildren(el('p', 'jt-empty', '加载中…')); load(); return; }
    const bar = el('div', 'jt-file-bar');
    if (hooks.canEdit()) {
      const more = iconButton('plus', '新建');
      more.id = 'jt-new';
      more.setAttribute('aria-haspopup', 'menu');
      more.addEventListener('click', () => hooks.openMenu(more, [
        { icon: 'file-plus', label: '新建文本文件', run: newText }, { icon: 'folder-plus', label: '新建文件夹', run: newFolder },
      ]));
      bar.append(button('上传', 'btn btn-primary btn-sm', () => hooks.pick.click(), 'arrow-up'), more);
    }
    const ul = el('ul', 'jt-list');
    for (const e of st.list.entries) ul.append(row(e));
    host.replaceChildren(...(bar.childNodes.length ? [bar] : []), ...uploadRows(), ...(st.dir ? [crumbs()] : []),
      st.error ? el('p', 'sheet-error', st.error) : ul.childNodes.length ? ul : el('p', 'jt-empty', '这里还没有文件'),
      ...(st.list.truncated ? [el('p', 'jt-hint', '文件太多，只显示前面一部分')] : []));
  }

  function fileView(host) {
    const f = st.file;
    const bar = el('div', 'jt-view-bar');
    const back = iconButton('chevron-left', '返回');
    back.addEventListener('click', () => (st.edit ? stopEdit() : close()));
    bar.append(back, el('span', 'jt-name', f.name));
    if (st.edit) {
      const go = button('保存', 'btn btn-primary btn-sm', () => saveEdit(go));
      go.disabled = !hooks.canEdit();
      bar.append(button('取消', 'btn btn-ghost btn-sm', stopEdit), go);
      const area = el('textarea', 'jt-editor');
      area.value = st.edit.text;
      area.readOnly = !hooks.canEdit();
      area.spellcheck = false;
      area.setAttribute('aria-label', `编辑 ${f.name}`);
      area.addEventListener('input', () => { st.edit.text = area.value; });
      host.replaceChildren(bar, area);
      area.focus();
      return;
    }
    const whole = ['markdown', 'text', 'html'].includes(f.kind) && !f.truncated && !f.tailMode;
    if (hooks.canEdit() && !f.locked && whole) { const b = iconButton('edit', '编辑'); b.addEventListener('click', startEdit); bar.append(b); }
    if (!f.loading && !f.error) { const b = iconButton('download', '下载'); b.addEventListener('click', () => download(f.path)); bar.append(b); }
    const body = el('div', 'jt-reader fp-body');
    body.dataset.kind = f.kind || '';
    if (f.loading || f.error) body.append(el('p', 'jt-empty', f.error || '加载中…'));
    host.replaceChildren(bar, ...(f.locked ? [el('p', 'jt-hint jt-lock', '这个文件只有项目主人能改')] : []), body);
    if (!f.loading && !f.error) {
      st.handle = renderPreview(body, f, st.src, {
        showSource: false,
        reload: (params) => open(f.path, { ...st.params, ...params }),
        openSource: (src) => open(src.path),
        mdImage: (tok, _block, src) => {
          const target = src.resolve(tok.src || '');
          if (!target) return null;
          const img = el('img', 'md-img');
          Object.assign(img, { src: target.raw(), alt: tok.alt || '图片', loading: 'lazy' });
          return img;
        },
      });
    }
  }

  let drawn = '';
  return {
    recent, reset, leave, open,
    busy: () => uploads.some((u) => !u.error) || Boolean(st.edit && st.edit.text !== st.edit.was),
    /** Redrawn on every poll: an open editor or reader stays as it is until something else is to be shown. */
    render(host) {
      const key = st.file ? `${at()}|${st.file.path}|${st.file.loading || ''}|${st.file.mtimeMs || ''}|${st.file.error || ''}|${JSON.stringify(st.params)}|${Boolean(st.edit)}|${hooks.canEdit()}` : '';
      if (key && key === drawn && host.querySelector('.jt-view-bar')) return;
      drawn = key;
      if (st.file) { st.handle?.destroy?.(); st.handle = null; fileView(host); } else listView(host);
    },
  };
}
