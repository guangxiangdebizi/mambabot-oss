// 协作设置: what one space shares, chosen by its owner. Per space: which chats members see, whether
// attachments come with them, what members' own AIs may do, and what the owner is told. Per member:
// exceptions to that. Nothing is shared until something is chosen here.
import { el } from './dom.js';
import { button } from './team-view.js';
import { sheet } from './workspace-access.js';

function field(label, options, value, hint = '') {
  const box = el('label', 'jt-option', label);
  const select = el('select');
  select.setAttribute('aria-label', label);
  for (const [key, text] of Object.entries(options)) select.append(new Option(text, key));
  select.value = value;
  box.append(select);
  if (hint) box.append(el('span', 'jt-hint', hint));
  return { box, select };
}

function tick(label, checked) {
  const box = el('label', 'jt-about-pref');
  const input = el('input');
  input.type = 'checkbox';
  input.checked = checked;
  box.append(input, el('span', '', label));
  return { box, input };
}

const aiModes = { off: '不允许接入', read: '只能看', edit: '能看也能改（不超过本人的权限）' };
export const chatRight = { inherit: '跟随空间', text: '只看文字', media: '文字和附件', snapshots: '只看固定快照', none: '看不到对话' };

export function memberFields(m) {
  const box = el('div', 'jt-prefs');
  const chats = field('能看哪些对话内容', chatRight, m.chats || 'inherit');
  const ai = field('成员自己的 AI', { inherit: '跟随空间', ...aiModes }, m.aiMode || 'inherit');
  box.append(chats.box, ai.box, el('p', 'jt-hint', '这里选了别的，就以这里为准。「文字和附件」要先在空间里开放对话。成员的 AI 用成员自己的账号，不能代替他管理。'));
  return { box, value: () => ({ chats: chats.select.value, aiMode: ai.select.value }) };
}

export function editMemberAccess(m, send, toast) {
  const { body, dlg } = sheet(`${m.name} · 对话和 AI`);
  const access = memberFields(m);
  const save = button('保存权限', 'btn btn-primary', async () => {
    save.disabled = true;
    try {
      const edits = Object.fromEntries(Object.entries(access.value()).filter(([key, value]) => m[key] !== value));
      if (Object.keys(edits).length) await send('PATCH', `/members/${m.id}`, edits);
      dlg.close();
      toast('成员权限已保存');
    } catch (err) { toast(err.message); save.disabled = false; }
  });
  body.append(access.box, save);
}

/** Which of `choices` the settings in hand would show, as team-chats.js decides it for the saved ones. */
export function shownChats(choices, { mode, include, exclude }) {
  const byId = new Map(choices.map((c) => [c.id, c]));
  const hiddenOrigin = (c, seen = new Set()) => {
    if (!c?.from || seen.has(c.from)) return false;
    seen.add(c.from);
    return exclude.has(c.from) || hiddenOrigin(byId.get(c.from), seen);
  };
  if (mode === 'manual') return [];
  return choices.filter((c) => !c.archived && !exclude.has(c.id) && (include.has(c.id) || (mode === 'all' && !c.away && !hiddenOrigin(c))));
}

/**
 * The form is kept while tasks and messages arrive; the revision it was made from keeps another tab
 * from being overwritten. `hooks`: { send, confirm, toast, choices() }.
 */
export function sharingPanel(state, hooks) {
  const policy = state.data.sharing;
  if (state.form && (state.form.dirty || state.form.revision === policy.revision)) return state.form.box;
  const box = el('div', 'jt-prefs');
  const draft = state.form = { box, revision: policy.revision, dirty: false };
  const include = new Set(policy.include);
  const exclude = new Set(policy.exclude);
  // Whoever was invited before chats could be shared sees none of them until the owner says so here.
  const waiting = state.data.members.filter((m) => m.chats === 'snapshots');
  const mode = field('这个空间里的对话对成员可见', {
    manual: '不可见（只能看你在「讨论」里分享的固定文字）', all: '可见：这个项目的全部对话，包括以后新增的', selected: '可见：只有下面指定的对话',
  }, policy.mode);
  const summary = el('p', 'jt-hint');
  summary.setAttribute('aria-live', 'polite');
  const files = tick('对话里的附件也可以下载（原件，不打码）', policy.files);
  const welcome = tick(`以前邀请的成员也能看：${waiting.map((m) => m.name).join('、')}`, false);
  const details = el('details', 'jt-extra');
  const search = el('input');
  search.type = 'search';
  search.placeholder = '按标题查找';
  search.setAttribute('aria-label', '查找对话');
  const list = el('div', 'jt-rules');
  const label = el('summary', '', '指定对话，或设为私密');
  details.append(label, el('p', 'jt-hint', '私密的对话成员怎么都看不到，从它分叉出来的也一样；移到别的项目后仍然私密。已归档的对话不给成员看。'), search, list);
  const ai = field('成员自己的 AI 默认能做什么', { standard: '从对方的 MambaBot 接入只能看，直接接入跟随本人', ...aiModes }, policy.ai);
  const notify = tick('成员加入、交付任务、提 Issue 时通知我', policy.notify);
  const error = el('p', 'sheet-error');
  error.setAttribute('role', 'alert');
  let choices = null;
  const current = () => ({ mode: mode.select.value, include, exclude });
  /** Members who see the chats once this is saved. */
  const readers = () => state.data.members.filter((m) => !(m.accessUntil && m.accessUntil <= Date.now())
    && (['inherit', 'text', 'media'].includes(m.chats) || (m.chats === 'snapshots' && welcome.input.checked)));

  function update() {
    const value = mode.select.value;
    const names = readers().map((m) => m.name);
    summary.textContent = value === 'manual' ? '成员看不到这个项目的对话。'
      : `${choices ? `现在有 ${shownChats(choices, current()).length} 个对话可见。` : ''}${names.length ? `${names.join('、')} 能搜索和阅读` : '还没有成员能看，邀请后生效'}，新回复自动出现，只读；密钥、口令等会打码，但请先确认没有不想给人看的内容。`;
    label.textContent = `指定对话，或设为私密${include.size || exclude.size ? `（指定 ${include.size}，私密 ${exclude.size}）` : ''}`;
    files.box.hidden = value === 'manual';
    welcome.box.hidden = value === 'manual' || !waiting.length;
    save.disabled = !draft.dirty || !choices;
  }
  function draw() {
    const filter = search.value.trim().toLocaleLowerCase();
    const rows = [];
    for (const c of choices || []) {
      if (!c.title.toLocaleLowerCase().includes(filter)) continue;
      const row = field(c.title + (c.archived ? ' · 已归档' : ''), { inherit: c.away ? '跟随空间（来自别处，不可见）' : '跟随空间', include: '指定可见', exclude: '私密' },
        exclude.has(c.id) ? 'exclude' : include.has(c.id) ? 'include' : 'inherit');
      row.select.onchange = () => {
        include.delete(c.id);
        exclude.delete(c.id);
        if (row.select.value === 'include') {
          include.add(c.id);
          if (mode.select.value === 'manual') mode.select.value = 'selected';
        }
        if (row.select.value === 'exclude') exclude.add(c.id);
      };
      rows.push(row.box);
    }
    list.replaceChildren(...(rows.length ? rows : [el('p', 'jt-hint', filter ? '没有匹配的对话' : '还没有对话')]));
  }
  search.oninput = draw;
  box.addEventListener('change', (e) => {
    if (e.target === search) return;
    draft.dirty = true;
    if (e.target === mode.select && mode.select.value === 'selected') details.open = true;
    update();
  });
  const save = button('保存协作设置', 'btn btn-primary', async () => {
    const next = {
      mode: mode.select.value, include: [...include], exclude: [...exclude], files: files.input.checked, ai: ai.select.value, notify: notify.input.checked, revision: policy.revision,
      ...(welcome.input.checked && mode.select.value !== 'manual' ? { welcome: waiting.map((m) => m.id) } : {}),
    };
    const more = next.mode !== 'manual' && (policy.mode === 'manual' || next.mode !== policy.mode || next.welcome || (next.files && !policy.files));
    if (more && !(await hooks.confirm('让成员看这些对话？', `${summary.textContent}${next.files ? '附件按原件提供。' : ''}对方保存过的内容无法收回。`, '开放'))) return;
    save.disabled = true;
    box.inert = true;
    try {
      await hooks.send('PUT', '/sharing', next);
      state.form = null; // drawn anew from what is saved now
      hooks.toast('协作设置已保存');
      hooks.redraw();
    } catch (err) { error.textContent = err.message; save.disabled = false; } finally { box.inert = false; }
  });
  box.append(mode.box, summary, welcome.box, files.box, details, ai.box, notify.box,
    el('p', 'jt-hint', '只影响这个空间。单个成员的例外在「成员」里调整。'), error, save);
  update();
  hooks.choices().then((data) => { choices = data.choices; draw(); update(); }).catch((err) => { error.textContent = err.message; });
  return box;
}
