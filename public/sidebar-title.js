// A chat's title in the sidebar. The server titles a scheduled run「定时：任务名」; the prefix
// hides what tells those chats apart, so it is drawn as a small clock instead.
import { icon } from './icons.js';
import { el } from './dom.js';

const SCHEDULED = '定时：';

/** Still the title the server gave a scheduled run. */
export const isRunTitle = (title) => String(title || '').startsWith(SCHEDULED);

export function titleLine(title) {
  const line = el('span', 'conv-title');
  if (!isRunTitle(title)) { line.textContent = title; return line; }
  const mark = el('span', 'conv-sched');
  mark.title = '定时任务';
  mark.append(icon('clock', 13), el('span', 'sr-only', SCHEDULED));
  line.append(mark, title.slice(SCHEDULED.length));
  return line;
}
