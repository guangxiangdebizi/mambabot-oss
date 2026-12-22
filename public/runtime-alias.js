// The owner's own short name for an AI service, account or workspace (「主力」「写代码」), edited in
// place in the model menu. Only what MambaBot shows changes; chats and tasks stay bound by id.
import { icon } from './icons.js';
import { el } from './dom.js';

export const ALIAS_MAX = 24;
let editing = null; // runtime id whose name is being edited

export const isEditingAlias = () => Boolean(editing);
export const stopEditingAlias = () => { editing = null; };

/** A row of the service list: the choice itself and, beside it, the way to rename it. */
export function aliasRow(rt, choice, { api, reload, toast, rerender }) {
  const row = el('div', 'model-opt-row');
  const edit = el('button', 'model-opt-edit');
  edit.type = 'button';
  edit.dataset.aliasEdit = rt.id;
  edit.title = '修改备注名';
  edit.setAttribute('aria-label', `修改备注名：${rt.name}`);
  edit.append(icon('edit', 16));
  edit.addEventListener('click', (e) => {
    e.stopPropagation();
    editing = rt.id;
    row.replaceChildren(form());
    const input = row.querySelector('input');
    input.focus();
    input.select();
  });
  row.append(choice, edit);

  const close = () => {
    editing = null;
    rerender();
    document.querySelector(`[data-alias-edit="${CSS.escape(rt.id)}"]`)?.focus({ preventScroll: true });
  };
  function form() {
    const f = el('form', 'model-alias-form');
    const input = el('input');
    input.type = 'text';
    input.maxLength = ALIAS_MAX;
    input.value = rt.alias || '';
    input.placeholder = '备注名，留空恢复默认';
    input.setAttribute('aria-label', `${rt.baseName || rt.name} 的备注名`);
    const save = el('button', 'btn btn-primary btn-sm', '保存');
    save.type = 'submit';
    const cancel = el('button', 'btn btn-ghost btn-sm', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', (e) => { e.stopPropagation(); close(); });
    const original = el('p', 'model-alias-original', [rt.baseName || rt.name, rt.detail].filter(Boolean).join(' · '));
    f.append(input, save, cancel, original);
    f.addEventListener('click', (e) => e.stopPropagation());
    f.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const alias = input.value.trim();
      if (alias === (rt.alias || '')) { close(); return; }
      save.disabled = true;
      try {
        await api('/api/prefs', { method: 'PUT', body: { runtimeAlias: { runtime: rt.id, alias } } });
        editing = null;
        await reload();
        close();
        toast(alias ? `已改名为「${alias}」` : '已恢复默认名称');
      } catch (err) {
        save.disabled = false;
        if (err.status !== 401) toast(`没有保存：${err.message}`);
      }
    });
    return f;
  }
  return row;
}
