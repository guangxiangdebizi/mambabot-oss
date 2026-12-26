// Settings › AI 服务与记忆 › 外部智能体: agents on other platforms (src/webhook-agents.js) are added,
// tried, changed and removed here. What a kind asks for comes from the server with the kind; its
// address and token go there and never come back.
import { ENDS, outcomeCard } from './agent-reply.js';
import { el } from './dom.js';
import { drillGroup, drillRow } from './drilldown.js';
import { icon } from './icons.js';
import { TEXT_SLOT, quoteSlots, stringsIn, swapStrings } from './json-slots.js';

const API = '/api/webhook-agents';
const POLL_MS = 1200; // how often a test under way is looked at
const TEST_TEXT = 'MambaBot 发的测试，收到请忽略';

let wanted = null; // the agent whose page is to be opened next

/** Opens the page in Settings, at one agent or at the list. */
export function openAgents(id = null) {
  wanted = id;
  document.dispatchEvent(new CustomEvent('mb-open-settings', { detail: 'agents' }));
}

/** A row of the service list in the model menu: the agent and, beside it, the way to its settings. */
export function agentRow(rt, choice, leave) {
  const row = el('div', 'model-opt-row');
  const edit = el('button', 'model-opt-edit');
  edit.type = 'button';
  edit.title = '修改';
  edit.setAttribute('aria-label', `修改外部智能体：${rt.name}`);
  edit.append(icon('edit', 16));
  edit.addEventListener('click', (e) => { e.stopPropagation(); leave(); openAgents(rt.account); });
  row.append(choice, edit);
  return row;
}

/** The row in Settings › AI 服务与记忆. */
export function agentsSettingsRow(h, nav) {
  const names = (h.runtimes?.() || []).filter((r) => r.agent).map((r) => r.short);
  return drillGroup('', [drillRow({
    iconName: 'arrow-up-right',
    title: '外部智能体',
    subtitle: names.join('、') || '把消息交给飞书 aily、豆包工作 AI 同事等平台上的智能体',
    value: names.length ? `${names.length} 个` : '',
    onClick: () => nav.openSub('agents'),
  })]);
}

function button(text, cls, onClick) {
  const b = el('button', `btn ${cls}`, text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

let serial = 0;
function field(label, control, hint = '') {
  const wrap = el('div', 'field');
  const lab = el('label', 'field-label', label);
  control.id ||= `agent-f${serial += 1}`;
  lab.htmlFor = control.id;
  wrap.append(lab, control);
  if (hint) {
    const note = el('p', 'sheet-muted', hint);
    note.id = `${control.id}-hint`;
    control.setAttribute('aria-describedby', note.id);
    wrap.append(note);
  }
  return wrap;
}

function input(value = '', attrs = {}) {
  const n = el('input');
  n.value = value;
  n.autocomplete = 'off';
  n.spellcheck = false;
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}

/** Which value of the JSON gives way to the message: picked by a tap instead of typing {{text}}. */
function slotPicker(area) {
  const box = el('div', 'agent-slots');
  const typed = new Map(); // name → what stood there before the message took its place
  const show = () => {
    const found = stringsIn(quoteSlots(area.value)) || [];
    for (const s of found) if (!s.slot) typed.set(s.name, s.literal);
    if (found.every((s) => s.slot)) { box.replaceChildren(); return; } // nothing to choose from
    const chips = found.map((s) => {
      const b = el('button', 'agent-slot');
      b.type = 'button';
      b.setAttribute('aria-pressed', String(s.slot));
      b.append(el('strong', '', s.name || '全部内容'), el('span', '', s.slot ? '你写的话' : JSON.parse(s.literal) || '空'));
      b.addEventListener('click', () => {
        const others = found.filter((o) => o.slot && o.name !== s.name).map((o) => [o.name, typed.get(o.name) || '""']);
        area.value = swapStrings(quoteSlots(area.value), Object.fromEntries([...others, [s.name, TEXT_SLOT]]));
        show();
        box.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
      });
      return b;
    });
    const row = el('div', 'agent-slot-row');
    row.append(...chips);
    box.replaceChildren(el('p', 'sheet-muted', '点一下，选哪一项换成你写的话：'), row);
  };
  area.addEventListener('input', show);
  show();
  return box;
}

/** The form for a new agent of `kind`, or for changing `agent`; `done(agent)` once it is saved. */
function agentForm(h, kind, agent, done) {
  const form = el('form', 'mc-form agent-form');
  form.noValidate = true;
  const steps = el('ol', 'agent-steps');
  steps.append(...kind.steps.map((s) => el('li', '', s)));
  if (kind.docs) {
    const a = el('a', 'link-btn agent-docs', '看飞书的说明');
    Object.assign(a, { href: kind.docs, target: '_blank', rel: 'noopener noreferrer' });
    steps.append(a);
  }
  const org = input(agent?.org, { maxlength: 40, placeholder: '例如：公司飞书' });
  const name = input(agent?.name, { maxlength: 40, placeholder: '例如：日报助手' });
  const secret = { autocapitalize: 'none', autocorrect: 'off' };
  const url = input('', { ...secret, inputmode: 'url', placeholder: agent ? `已保存（${agent.host}），不改就留空` : 'https://…' });
  const token = input('', { ...secret, placeholder: agent?.hasToken ? '已保存，不改就留空' : '' });
  let dropToken = false;
  const body = el('textarea');
  Object.assign(body, { rows: 4, spellcheck: false, value: agent?.body ?? kind.body, placeholder: '把请求体示例粘贴到这里' });
  for (const [k, v] of Object.entries(secret)) body.setAttribute(k, v);
  const link = input(agent?.link, { ...secret, inputmode: 'url', placeholder: 'https://…' });
  const wait = input(agent?.waitSec ?? '', { inputmode: 'numeric', placeholder: '45' });

  const tokenField = field(kind.token === 'required' ? 'Bearer Token' : '令牌（选填）', token);
  if (agent?.hasToken && kind.token !== 'required') {
    const drop = button('不再使用令牌', 'btn-ghost btn-sm', () => {
      dropToken = true;
      token.placeholder = '保存后删除';
      drop.remove();
    });
    drop.classList.add('agent-drop');
    tokenField.append(drop);
  }
  const bodyField = field('发送内容', body, '{{text}} 发送时换成你写的话，其余原样发出。');
  bodyField.append(slotPicker(body));
  const more = el('details', 'agent-more');
  more.open = Boolean(agent?.link);
  const head = el('summary', '', '更多');
  head.append(icon('chevron-down', 16));
  const rest = el('div', 'agent-more-fields');
  rest.append(field('看结果的链接（选填）', link, '比如收结果的飞书会话。每次发出后可以从对话里点过去。'),
    field('最多等多久（秒）', wait, '同步响应的结果飞书最多 30 秒返回，另留出往返的时间。'));
  more.append(head, rest);

  const error = el('p', 'form-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const save = el('button', 'btn btn-primary', agent ? '保存' : '添加');
  save.type = 'submit';
  form.append(...(agent ? [] : [steps]), field('组织（选填）', org, agent ? '' : '有几个组织时，靠它分清楚。'), field('名称', name),
    field('Webhook 地址', url), tokenField, bodyField, more, error, save);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    save.disabled = true;
    error.hidden = true;
    const sent = {
      kind: kind.id, org: org.value, name: name.value, url: url.value, token: dropToken && !token.value ? null : token.value,
      body: body.value, link: link.value, ...(wait.value.trim() ? { waitSec: Number(wait.value) } : {}),
    };
    try {
      const data = await h.api(agent ? `${API}/${agent.id}` : API, { method: agent ? 'PATCH' : 'POST', body: sent });
      h.toast?.(agent ? '已保存' : '已添加，在对话顶部选它就能用');
      h.reloadModels?.();
      done(agent ? data.agents.find((a) => a.id === agent.id) : data.agent);
    } catch (err) {
      save.disabled = false;
      if (err.status === 401) return;
      error.textContent = err.message;
      error.hidden = false;
      error.scrollIntoView({ block: 'nearest' });
    }
  });
  return form;
}

/** Sends one message for real and says what became of it, as a chat would. */
function testBox(h, agent) {
  const box = el('section', 'mc-form agent-test');
  const text = input(TEST_TEXT);
  const out = el('div', 'agent-test-out');
  let timer = null;
  const show = (test) => {
    clearTimeout(timer);
    go.disabled = Boolean(test?.running);
    if (!test) { out.replaceChildren(); return; }
    if (test.running) {
      out.replaceChildren(el('p', 'sheet-muted', '已交给对方，等它回应…'));
      timer = setTimeout(look, POLL_MS);
      return;
    }
    const at = new Date(test.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    const card = outcomeCard({ status: test.status, title: ENDS[test.status]?.[0], meta: [at, test.taskId && `任务编号 ${test.taskId}`].filter(Boolean).join(' · '), note: test.note });
    if (test.text) card.append(el('div', 'agent-test-text', test.text));
    out.replaceChildren(card);
  };
  const look = async () => {
    if (!box.isConnected) return;
    try { show((await h.api(API)).agents.find((a) => a.id === agent.id)?.test); } catch { timer = setTimeout(look, POLL_MS * 4); }
  };
  const go = button('发送一条测试', 'btn-ghost', async () => {
    go.disabled = true;
    try { show((await h.api(`${API}/${agent.id}/test`, { method: 'POST', body: { text: text.value } })).agents.find((a) => a.id === agent.id)?.test); }
    catch (err) { go.disabled = false; if (err.status !== 401) h.toast?.(err.message); }
  });
  box.append(el('h4', 'dd-group-title', '测试'), field('测试内容', text, '会真的触发一次智能体，和平时发消息一样。'), go, out);
  show(agent.test);
  box._cleanup = () => clearTimeout(timer);
  return box;
}

const usedBy = ({ chats = 0, tasks = [] } = {}) => [chats && ` ${chats} 个对话`, tasks.length && `定时任务${tasks.map((t) => `「${t}」`).join('')}`].filter(Boolean).join('和');

/** The page of one agent: what is kept, a test, and the way out. */
function agentFrame(h, nav, kind, agent) {
  const render = () => {
    const page = el('div', 'agent-page');
    const test = testBox(h, agent);
    const remove = button('移除这个智能体', 'btn-ghost danger-text', async () => {
      const uses = usedBy(agent.uses);
      const text = uses ? `「${agent.label}」还有${uses}在用。移除后不会自动换成别的服务：对话里会提示已移除，定时任务会执行失败，直到你重新选。`
        : `「${agent.label}」保存在服务器上的地址和令牌会一起删除。`;
      if (!(await h.confirmAction('移除这个智能体？', text, '移除', true))) return;
      try {
        await h.api(`${API}/${agent.id}`, { method: 'DELETE' });
        h.toast?.('已移除');
        h.reloadModels?.();
        nav.back();
      } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
    });
    page.append(
      el('p', 'sheet-muted', `${agent.kindName}。发送时只带这一条消息的文字。`),
      agentForm(h, kind, agent, (saved) => { agent = saved; page.replaceWith(render()); }), test, remove,
    );
    page._cleanup = test._cleanup;
    return page;
  };
  return { id: `agent:${agent.id}`, title: agent.name, backLabel: '外部智能体', render };
}

const newFrame = (h, nav, kind) => ({
  id: `agent-new:${kind.id}`, title: kind.name, backLabel: '外部智能体',
  render: () => agentForm(h, kind, null, (agent) => { wanted = agent.id; nav.back(); }),
});

/** The list, and what can be added. */
export function agentsPage(h, nav) {
  const sec = el('section', 'agent-page agent-list');
  sec.append(el('p', 'sheet-muted', '像选 AI 服务一样选它们，每次发一条消息的文字过去。对方直接返回的结果会显示在对话里，没有返回的到对方那边看。'));
  const body = el('div', 'dd-view');
  body.append(el('p', 'sheet-muted', '正在读取…'));
  sec.append(body);
  h.api(API).then(({ agents, kinds, damaged }) => {
    if (!sec.isConnected) return;
    const open = (a) => nav.pushDetail(agentFrame(h, nav, kinds.find((k) => k.id === a.kind), a));
    body.replaceChildren(
      ...(damaged ? [el('p', 'sheet-error', `之前添加的智能体读不出来，原文件留在服务器的配置目录里（${damaged}）。请重新添加。`)] : []),
      ...(agents.length ? [drillGroup('已添加', agents.map((a) => drillRow({
        title: a.name, subtitle: [a.platform, a.org, a.host].filter(Boolean).join(' · '), onClick: () => open(a),
      })))] : []),
      drillGroup('添加外部智能体', kinds.map((k) => drillRow({ iconName: 'plus', title: k.name, subtitle: k.about, onClick: () => nav.pushDetail(newFrame(h, nav, k)) }))),
    );
    const next = wanted && agents.find((a) => a.id === wanted);
    wanted = null;
    if (next) open(next);
  }).catch((err) => { if (err.status !== 401 && sec.isConnected) body.replaceChildren(el('p', 'sheet-error', err.message)); });
  return sec;
}
