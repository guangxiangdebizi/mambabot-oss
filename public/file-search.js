// The file panel's search: file names or contents of the folder the panel shows. Results belong
// to that folder and to the words typed last; an answer to anything older is dropped.
import { icon } from './icons.js';
import { el } from './dom.js';
import { LatestRequest } from './conversation-load.js';

const TYPING_MS = 180;

/**
 * @param nodes  { input, modeBtn, results, tree }
 * @param h      { api, getState: () → the panel's { key, remote, view }, isOpen, openHit(path, line) }
 * @returns { reset, sync }  reset: the panel shows another folder; sync: it was opened, or a file
 *                           was opened or closed in it
 */
export function initFileSearch({ input, modeBtn, results, tree }, h) {
  const reads = new LatestRequest();
  let mode = 'files';
  let timer = null;
  let due = false; // a search waits until someone looks at the panel
  let from = null; // where a file was opened from: { top, button }

  const words = () => input.value.trim();
  const note = (text) => results.replaceChildren(el('p', 'fp-note', text));

  /** Tree, results or neither (a file is open), and the results where they were left. */
  function sync() {
    const reading = Boolean(h.getState().view);
    if (reading && !results.hidden) from = { top: results.scrollTop, button: from?.button };
    results.hidden = reading || !words();
    tree.hidden = reading || Boolean(words());
    if (due && h.isOpen()) run();
    if (results.hidden || !from) return;
    results.scrollTop = from.top;
    from.button?.focus({ preventScroll: true });
    from = null;
  }

  function hit(it) {
    const b = el('button', 'fp-search-hit');
    b.type = 'button';
    b.append(icon('file', 14), el('span', 'fp-hit-path', it.line ? `${it.path}:${it.line}` : it.path));
    if (it.text) b.append(el('span', 'fp-hit-line', it.text));
    b.addEventListener('click', () => {
      from = { top: results.scrollTop, button: b };
      h.openHit(it.path, it.line);
    });
    const li = el('li');
    li.append(b);
    return li;
  }

  async function run() {
    due = false;
    const { key, remote } = h.getState();
    if (remote) { reads.cancel(); note('远程目录暂不支持全盘搜索'); return; }
    const request = reads.begin();
    if (!results.firstChild) note('搜索中…');
    try {
      const url = `/api/projects/${encodeURIComponent(key)}/search?mode=${mode}&q=${encodeURIComponent(words())}&limit=50`;
      const { items = [] } = await h.api(url, { signal: request.signal });
      if (!request.current()) return;
      from = null;
      results.scrollTop = 0;
      if (!items.length) { note('没有找到匹配项'); return; }
      const ul = el('ul', 'fp-search-list');
      ul.append(...items.map(hit));
      results.replaceChildren(ul);
    } catch (err) {
      if (request.current() && err.status !== 401) note(err.message);
    }
  }

  /** What is under way is for other words or another folder. `keep`: its results may stay until the new ones. */
  function search({ delay = 0, keep = false } = {}) {
    clearTimeout(timer);
    reads.cancel();
    due = false;
    if (!keep || !words()) { results.replaceChildren(); from = null; }
    if (words()) {
      if (delay) timer = setTimeout(run, delay);
      else due = true;
    }
    sync();
  }

  input.addEventListener('input', () => search({ delay: TYPING_MS, keep: true }));
  modeBtn.addEventListener('click', () => {
    mode = mode === 'files' ? 'grep' : 'files';
    modeBtn.textContent = mode === 'files' ? '文件名' : '搜内容';
    modeBtn.setAttribute('aria-pressed', String(mode === 'grep'));
    search();
  });

  return { reset: () => search(), sync };
}
