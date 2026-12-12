// Mermaid diagrams for md-rich.js. The page's CSP forbids inline styles, which Mermaid needs
// while it lays a diagram out, so the drawing happens in a hidden same-origin frame
// (mermaid-frame.html, with its own CSP: scripts only from this server, no network). The frame
// hands back finished SVG, shown here as an <img> (inert: no scripts, no links), so a diagram
// can never run code in the page. securityLevel 'strict' on top.
// Drawn diagrams are cached by source and theme: a reply redrawn while it streams reuses them
// at once. A diagram that does not parse keeps its code block.

const FRAME = '/mermaid-frame.html';
const CACHE_MAX = 60;
const JOB_MS = 20000;

let frame = null;
let ready = null;
let seq = 0;
const jobs = new Map(); // id -> resolve(result message)
const done = new Map(); // key -> { url, w, h } | { error }
const inflight = new Map(); // key -> Promise

const isDark = () => {
  const t = document.documentElement.dataset.theme;
  return t === 'dark' || (t !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
};

window.addEventListener('message', (e) => {
  if (!frame || e.source !== frame.contentWindow || e.origin !== location.origin) return;
  const d = e.data || {};
  if (d.mermaid === 'ready') frame.onReady?.();
  else if (d.mermaid === 'failed') frame.onFail?.(new Error(d.error || 'mermaid failed'));
  else if (d.mermaid === 'result' && jobs.has(d.id)) { jobs.get(d.id)(d); jobs.delete(d.id); }
});

function host() {
  ready ||= new Promise((resolve, reject) => {
    const f = document.createElement('iframe');
    f.className = 'mermaid-host';
    f.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    f.setAttribute('aria-hidden', 'true');
    f.tabIndex = -1;
    f.title = 'Mermaid';
    const timer = setTimeout(() => f.onFail(new Error('timeout')), 30000);
    f.onReady = () => { clearTimeout(timer); resolve(f); };
    f.onFail = (err) => {
      clearTimeout(timer);
      f.remove();
      if (frame === f) { frame = null; ready = null; }
      reject(err);
    };
    frame = f;
    f.src = FRAME;
    document.body.append(f);
  });
  return ready;
}

function remember(key, result) {
  done.set(key, result);
  if (done.size > CACHE_MAX) {
    const [oldKey, old] = done.entries().next().value;
    done.delete(oldKey);
    if (old.url) URL.revokeObjectURL(old.url);
  }
  return result;
}

function draw(code, dark) {
  const key = `${dark ? 'd' : 'l'}|${code}`;
  if (done.has(key)) return { key, now: done.get(key) };
  if (!inflight.has(key)) {
    const job = host().then((f) => new Promise((resolve) => {
      const id = ++seq;
      jobs.set(id, resolve);
      setTimeout(() => { if (jobs.delete(id)) resolve({ error: '绘制超时' }); }, JOB_MS);
      f.contentWindow.postMessage({ id, code, dark }, location.origin);
    })).then((d) => remember(key, d.error
      ? { error: d.error }
      : { url: URL.createObjectURL(new Blob([d.svg], { type: 'image/svg+xml' })), w: d.w, h: d.h }),
    () => ({ error: '图表组件加载失败' })) // not cached: the next diagram tries again
      .finally(() => inflight.delete(key));
    inflight.set(key, job);
  }
  return { key, later: inflight.get(key) };
}

function setTabs(wrap) {
  for (const t of wrap.querySelectorAll('.mermaid-tab')) t.setAttribute('aria-pressed', String(t.dataset.view === wrap.dataset.show));
}

function show(wrap, r) {
  const seg = wrap.querySelector('.mermaid-seg');
  wrap.querySelector('.mermaid-note')?.remove();
  if (r.error) {
    wrap.dataset.state = 'error';
    wrap.dataset.show = 'source';
    if (seg) seg.hidden = true;
    const note = document.createElement('span');
    note.className = 'mermaid-note';
    note.textContent = '无法绘图，显示源码';
    note.title = r.error;
    seg?.before(note);
    return;
  }
  const a = document.createElement('a');
  a.href = r.url;
  a.target = '_blank';
  a.rel = 'noopener';
  a.dataset.view = '图表.svg';
  a.className = 'mermaid-zoom';
  a.title = '点按放大';
  const img = document.createElement('img');
  img.src = r.url;
  img.alt = 'Mermaid 图表';
  if (r.w && r.h) { img.width = r.w; img.height = r.h; }
  a.append(img);
  wrap.querySelector('.mermaid-fig').replaceChildren(a);
  wrap.dataset.state = 'diagram';
  if (seg) seg.hidden = false;
  wrap.dataset.show = wrap.dataset.chosen || 'diagram';
  setTabs(wrap);
}

/** Draws each div.md-mermaid (built by markdown.js); cached ones before this returns. */
export function renderDiagrams(wraps) {
  const dark = isDark();
  for (const wrap of wraps) {
    const code = wrap.querySelector('pre code')?.textContent || '';
    const job = draw(code, dark);
    wrap.mermaidKey = job.key;
    if (job.now) { show(wrap, job.now); continue; }
    if (!wrap.dataset.state) wrap.dataset.state = 'drawing';
    job.later.then((r) => { if (wrap.mermaidKey === job.key) show(wrap, r); });
  }
}

// 图 / 源码.
document.addEventListener('click', (e) => {
  const b = e.target instanceof Element ? e.target.closest('button[data-action="mermaid-view"]') : null;
  const wrap = b?.closest('.md-mermaid');
  if (!wrap) return;
  wrap.dataset.show = b.dataset.view;
  wrap.dataset.chosen = b.dataset.view;
  setTabs(wrap);
});

// Light and dark themes are separate drawings: redraw what is on screen when the theme changes.
const redrawAll = () => renderDiagrams([...document.querySelectorAll('.md-mermaid[data-state]')]);
new MutationObserver(redrawAll).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', redrawAll);
