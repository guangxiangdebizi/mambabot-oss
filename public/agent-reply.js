// A message that goes to an agent on another platform (src/agent-runner.js), as the chat shows it:
// the question before it leaves, and afterwards what became of it, in no more than what is known.
import { el } from './dom.js';
import { icon } from './icons.js';

/** How one ended: a few words and an icon, for the card in a chat and for the test in Settings. */
export const ENDS = {
  done: ['已返回结果', 'check'],
  submitted: ['已提交', 'check'],
  unknown: ['不确定有没有送到', 'question'],
  stopped: ['已停止等待', 'stop'],
  interrupted: ['没有发出去', 'alert'],
  error: ['没有成功', 'alert'],
};

/** For the composer of a chat whose agent is no longer there. */
export const GONE = '这个对话用的外部智能体已移除，消息不会改发给别的服务。点顶部换一个再继续';

const when = (iso) => new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** @param o  { status, title, meta, note, acts }: the outcome of one message as a card */
export function outcomeCard({ status, title, meta = '', note = '', acts = [] }) {
  const [words, sign] = ENDS[status] || ENDS.error;
  const card = el('div', `agent-card is-${status}`);
  card.setAttribute('role', status === 'submitted' || status === 'done' ? 'status' : 'alert');
  const head = el('p', 'agent-card-head');
  head.append(icon(sign, 17), el('strong', '', title || words));
  card.append(head);
  if (meta) card.append(el('p', 'agent-card-meta', meta));
  if (note) card.append(el('p', 'agent-card-note', note));
  if (acts.length) {
    const row = el('div', 'agent-card-acts');
    row.append(...acts);
    card.append(row);
  }
  return card;
}

/**
 * Where a reply stands that such an agent gives; null when there is nothing to add to its text.
 * @param o.again  sends the message to it once more (the server asks first); null when that cannot be
 * @param o.openAgent  (id) opens its settings
 */
export function agentStatus(msg, { again, openAgent, dots }) {
  const { to, sentAt, taskId, link, note, fix } = msg.delivery;
  if (msg.status === 'running' || msg.status === 'stopping') {
    const p = el('div', `msg-status status-${msg.status}`);
    p.append(dots(), el('span', '', msg.status === 'stopping' ? '正在停止…' : `已交给「${to}」，等它回应`));
    return p;
  }
  if (msg.status === 'done') return null;
  const acts = [];
  if (link && !fix) {
    const a = el('a', 'btn btn-ghost btn-sm', msg.status === 'submitted' ? '去看结果' : '去那边看一眼');
    Object.assign(a, { href: link, target: '_blank', rel: 'noopener noreferrer' });
    acts.push(a);
  }
  const act = (text, run) => {
    const b = el('button', 'btn btn-ghost btn-sm', text);
    b.type = 'button';
    b.addEventListener('click', run);
    acts.push(b);
  };
  if (fix) act('去设置里更新', () => openAgent(msg.account));
  if (again && msg.status !== 'submitted') act('再发一次', again);
  return outcomeCard({
    status: msg.status, title: msg.status === 'submitted' ? `已提交给「${to}」` : '',
    meta: [sentAt && when(sentAt), taskId && `任务编号 ${taskId}`].filter(Boolean).join(' · '),
    note: msg.error || note, acts,
  });
}

/**
 * The server's question before a message leaves for another platform (routes-chat.js `confirmSend`).
 * Resolves to what goes along with the request once more, or null when the owner thought better of it.
 */
export function askAgentSend({ shown, label, host, text, again }) {
  const dlg = el('dialog', 'dialog agent-ask');
  const title = el('h2', 'dialog-title', again ? '再发一次？' : '发给外部智能体？');
  title.id = 'agent-ask-title';
  dlg.setAttribute('aria-labelledby', title.id);
  const to = el('p', 'agent-ask-to');
  to.append(el('strong', '', label), el('span', '', host));
  const content = el('div', 'agent-ask-text', text);
  content.tabIndex = 0;
  content.setAttribute('aria-label', '要发送的内容');
  const form = el('form');
  form.method = 'dialog';
  form.append(title, to, content, el('p', 'agent-ask-note', '只发这段文字，不带之前的对话、附件和记忆。对方收到就会开始执行。'));
  if (again) form.append(el('p', 'agent-ask-note is-warn', '这条之前发过。对方要是已经收下了，再发会让它再做一遍。'));
  const quiet = el('input');
  quiet.type = 'checkbox';
  if (!again) {
    const lab = el('label', 'agent-ask-quiet');
    lab.append(quiet, el('span', '', '这个对话里不再询问'));
    form.append(lab);
  }
  const actions = el('div', 'dialog-actions');
  const no = el('button', 'btn btn-ghost', '取消');
  no.type = 'button';
  const yes = el('button', 'btn btn-primary', again ? '再发一次' : '发送');
  yes.value = 'yes';
  actions.append(no, yes);
  form.append(actions);
  dlg.append(form);
  no.addEventListener('click', () => dlg.close(''));
  document.body.append(dlg);
  dlg.showModal();
  yes.focus();
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      dlg.remove();
      resolve(dlg.returnValue === 'yes' ? { confirmed: shown, ...(quiet.checked ? { dontAskAgain: true } : {}) } : null);
    });
  });
}
