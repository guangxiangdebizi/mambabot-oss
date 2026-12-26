// A unified diff drawn line by line, in colours. A long one comes in steps: a phone takes its time
// with thousands of rows, and what is not drawn yet is said and one tap away.
import { el } from './dom.js';

const STEP = 500; // rows drawn at once

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/** What a line of the diff's own notation means, for somebody who has never seen one. */
function inWords(line) {
  const [, , to, count] = HUNK.exec(line) || [];
  if (to !== undefined) return count === '0' ? `第 ${to} 行之后` : `第 ${to} 行起`;
  return line.startsWith('\\') ? '（文件末尾没有换行）' : null;
}

/** @param plain  only the changed passages of one file, for reading; else what git printed, as it is */
export function diffText(text, { plain = false } = {}) {
  const pre = el('pre', 'diff-body git-diff-pre');
  if (!text) {
    pre.append(el('div', 'diff-line diff-meta', '（无文本差异）'));
    return pre;
  }
  const lines = String(text).replace(/\n$/, '').split('\n');
  const rowOf = (line) => {
    const words = plain ? inWords(line) : null;
    const kind = words || line.startsWith('@@') || line.startsWith('diff ') ? 'meta'
      : line.startsWith('+') && (plain || !line.startsWith('+++')) ? 'add'
        : line.startsWith('-') && (plain || !line.startsWith('---')) ? 'del' : 'ctx';
    return el('div', `diff-line diff-${kind}`, words || line);
  };
  let shown = 0;
  const more = el('button', 'diff-more');
  more.type = 'button';
  const step = () => {
    more.before(...lines.slice(shown, shown + STEP).map(rowOf));
    shown = Math.min(lines.length, shown + STEP);
    if (shown === lines.length) more.remove();
    else more.textContent = `继续显示（还有 ${lines.length - shown} 行）`;
  };
  pre.append(more);
  more.addEventListener('click', step);
  step();
  return pre;
}
