// The line at the point where a branch moved to another service, account or computer: what the
// new one was given (turns, tool notes, images). One quiet line; tap it for the details.
import { el } from './dom.js';
import { icon } from './icons.js';
import { runtimeInfo } from './model-picker.js';

/** The service's own name, with the account or computer when that is what changed. */
const nameOf = (id, plain) => {
  let rt = null;
  try { rt = runtimeInfo(id); } catch { /* the picker is not up yet */ }
  if (!rt) return plain;
  return rt.short || (rt.account || rt.machine ? rt.name : plain || rt.name);
};
const PLAIN = { claude: 'Claude', codex: 'Codex', gemini: 'Antigravity' };
const plainOf = (id) => PLAIN[String(id || '').split(/[:@]/)[0]] || '';

// Replies are redrawn while they stream: an opened note stays open.
const opened = new Set();

/** `part` is a reply's { type: 'carry' } part (src/handoff.js); `key` names the reply. */
export function carryNote(part, key = '') {
  const to = nameOf(part.to, part.toName || plainOf(part.to) || '另一个服务');
  const what = [`${part.turns || 0} 轮对话`];
  if (part.tools) what.push(`${part.tools} 个工具摘要`);
  if (part.images) what.push(`${part.images} 张图片`);
  const box = el('details', 'carry-note');
  const head = el('summary', 'carry-head');
  head.append(icon('swap', 15), el('span', 'carry-text', `已交接给 ${to}：包含 ${what.join('、')}`));
  const from = nameOf(part.from, plainOf(part.from));
  const lines = [
    from ? `之前由 ${from} 回复。` : '',
    `${to} 收到的是这个分支的文字记录（约 ${Number(part.chars || 0).toLocaleString('zh-CN')} 字）${part.tools ? '，含每轮运行的命令、改动的文件和报错末尾' : ''}${part.images ? `，以及最近 ${part.images} 张图片` : ''}。`,
    part.omitted ? `更早的 ${part.omitted} 条消息超出交接长度，没有带上。` : '',
  ].filter(Boolean);
  box.append(head, el('p', 'carry-more', lines.join('')));
  box.open = opened.has(key);
  box.addEventListener('toggle', () => { if (box.open) opened.add(key); else opened.delete(key); });
  return box;
}
