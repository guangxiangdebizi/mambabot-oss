// Settings › AI 服务与记忆 › 常用 Prompt 模板: add, change and delete the owner's templates.
import { el } from './dom.js';
import { icon } from './icons.js';
import { PLACEHOLDERS } from './snippet-fill.js';
import { setSnippetList } from './snippets.js';

function iconBtn(name, label, onClick) {
  const b = el('button', 'icon-btn snip-op');
  b.type = 'button';
  b.setAttribute('aria-label', label);
  b.title = label;
  b.append(icon(name, 17));
  b.addEventListener('click', onClick);
  return b;
}

function textBtn(text, cls, onClick) {
  const b = el('button', cls, text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

/** The form for a new template (`s` null) or for changing `s`; `done(list)` after saving. */
function snippetForm(h, s, done, cancel) {
  const form = el('div', 'snip-form');
  const uid = `snip-${s?.id || 'new'}`;
  const nameLabel = el('label', 'field-label', '名字');
  nameLabel.htmlFor = `${uid}-name`;
  const name = el('input', 'snip-name');
  name.id = `${uid}-name`;
  name.maxLength = 40;
  name.placeholder = '例如：周报';
  name.value = s?.name || '';
  const textLabel = el('label', 'field-label', '内容');
  textLabel.htmlFor = `${uid}-text`;
  const text = el('textarea', 'snip-text');
  text.id = `${uid}-text`;
  text.rows = 5;
  text.maxLength = 8000;
  text.placeholder = '例如：把下面这段整理成周报：\n{{selection}}';
  text.value = s?.text || '';
  const tokens = el('div', 'snip-tokens');
  tokens.append(el('span', 'snip-tokens-label', '插入：'));
  for (const p of PLACEHOLDERS) {
    tokens.append(textBtn(p.label, 'snip-token', () => {
      const a = text.selectionStart ?? text.value.length;
      const b = text.selectionEnd ?? a;
      const tok = `{{${p.key}}}`;
      text.value = `${text.value.slice(0, a)}${tok}${text.value.slice(b)}`;
      text.focus();
      text.setSelectionRange(a + tok.length, a + tok.length);
    }));
  }
  const error = el('p', 'form-error snip-error');
  error.hidden = true;
  const save = textBtn('保存', 'btn btn-primary btn-sm', async () => {
    save.disabled = true;
    error.hidden = true;
    try {
      const body = { name: name.value, text: text.value };
      const r = s ? await h.api(`/api/snippets/${s.id}`, { method: 'PUT', body }) : await h.api('/api/snippets', { method: 'POST', body });
      done(r.snippets);
    } catch (err) {
      if (err.status !== 401) { error.textContent = err.message; error.hidden = false; }
      save.disabled = false;
    }
  });
  const actions = el('div', 'snip-actions');
  actions.append(textBtn('取消', 'btn btn-ghost btn-sm', cancel), save);
  form.append(nameLabel, name, textLabel, text, tokens, error, actions);
  // Next frame (once it is on the page), unless the owner already went into one of its fields.
  requestAnimationFrame(() => { if (!form.contains(document.activeElement)) (s ? text : name).focus(); });
  return form;
}

export function snippetsSection(section, h) {
  const sec = section('常用 Prompt 模板');
  sec.append(el('p', 'sheet-muted', '在输入框输入 /p 加名字，或按 Ctrl/⌘ + K 搜索，就能插入。也可以在对话里让 AI「把这段存成模板」。'));
  const body = el('div', 'snip-body');
  body.append(el('p', 'sheet-muted', '正在读取…'));
  sec.append(body);
  let items = [];
  let editing = null; // null, 'new' or a template id

  const render = () => {
    const list = el('div', 'snip-list');
    if (editing === 'new') list.append(snippetForm(h, null, saved, closeForm));
    for (const s of items) {
      if (editing === s.id) { list.append(snippetForm(h, s, saved, closeForm)); continue; }
      const row = el('div', 'snip-row');
      const main = el('div', 'snip-main');
      main.append(el('strong', 'snip-title', s.name), el('span', 'snip-preview', s.text.replace(/\s+/g, ' ').slice(0, 120)));
      const ops = el('div', 'snip-ops');
      ops.append(
        iconBtn('pencil', `编辑「${s.name}」`, () => { editing = s.id; render(); }),
        iconBtn('trash', `删除「${s.name}」`, async () => {
          if (h.confirmLogout && !(await h.confirmLogout('删除这个模板？', `「${s.name}」删除后不能恢复。`, '删除', true))) return;
          try { saved((await h.api(`/api/snippets/${s.id}`, { method: 'DELETE' })).snippets, '已删除'); } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
        }),
      );
      row.append(main, ops);
      list.append(row);
    }
    if (!items.length && editing !== 'new') list.append(el('p', 'sheet-muted snip-empty', '还没有模板。'));
    const add = textBtn('新建模板', 'btn btn-ghost btn-sm snip-add', () => { editing = 'new'; render(); });
    add.prepend(icon('plus', 16));
    add.hidden = editing !== null;
    body.replaceChildren(list, add);
  };
  function closeForm() { editing = null; render(); }
  function saved(next, note = '已保存') {
    items = next;
    setSnippetList(next);
    editing = null;
    render();
    h.toast?.(note);
  }

  h.api('/api/snippets').then((r) => { items = r.snippets || []; setSnippetList(items); render(); })
    .catch((err) => { if (err.status !== 401) body.replaceChildren(el('p', 'sheet-error', err.message)); });
  return sec;
}
