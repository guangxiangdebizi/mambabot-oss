// Math and diagrams in rendered Markdown (replies, Markdown files, /btw answers, share pages).
// Loaded by markdown.js only when a text has math or a complete ```mermaid block.
// KaTeX (public/vendor/katex) is fetched once, on the first formula; until it is there, and
// for formulas it cannot parse, the source text stays as written. Drawn formulas are cached by
// source, so a streaming reply that is rebuilt every few hundred milliseconds reuses them.
// Diagrams go to md-mermaid.js, loaded on the first one.

const KATEX = '/vendor/katex/0.19.1/';
const OPTIONS = { throwOnError: true, trust: false, strict: 'ignore', output: 'htmlAndMathml', maxSize: 30, maxExpand: 500 };
const CACHE_MAX = 400;

let katex = null;
let loading = null;
const waiting = new Set(); // math nodes built before KaTeX arrived (attached or not)
const drawn = new Map(); // `${display}|${tex}` -> rendered span | { error }

function addAsset(tag, attrs) {
  return new Promise((resolve, reject) => {
    const node = document.createElement(tag);
    Object.assign(node, attrs);
    node.onload = resolve;
    node.onerror = () => { node.remove(); reject(new Error(`load failed: ${attrs.src || attrs.href}`)); };
    document.head.append(node);
  });
}

function loadKatex() {
  loading ||= Promise.all([
    addAsset('link', { rel: 'stylesheet', href: `${KATEX}katex.min.css` }),
    addAsset('script', { src: `${KATEX}katex.min.js` }),
  ]).then(() => {
    if (!window.katex?.render) throw new Error('KaTeX missing');
    katex = window.katex;
  }).catch((err) => {
    loading = null; // try again with the next formula
    waiting.clear();
    throw err;
  });
  return loading;
}

function draw(node) {
  const display = node.dataset.display === '1';
  const tex = node.dataset.tex || '';
  const key = `${display ? 'd' : 'i'}|${tex}`;
  let hit = drawn.get(key);
  if (hit) {
    drawn.delete(key); // most recently used last
  } else {
    const box = document.createElement('span');
    try {
      katex.render(tex, box, { ...OPTIONS, displayMode: display });
      hit = box;
    } catch (err) {
      hit = { error: String(err?.message || err).replace(/^KaTeX parse error:\s*/, '') };
    }
  }
  drawn.set(key, hit);
  if (drawn.size > CACHE_MAX) drawn.delete(drawn.keys().next().value);
  if (hit.error) {
    node.classList.add('md-math-bad');
    node.title = `公式无法显示：${hit.error}`;
    return;
  }
  node.replaceChildren(...hit.cloneNode(true).childNodes);
  node.classList.add('md-math-ok');
}

function renderMath(nodes) {
  if (katex) { nodes.forEach(draw); return; }
  nodes.forEach((n) => waiting.add(n));
  loadKatex().then(() => {
    const list = [...waiting];
    waiting.clear();
    list.forEach(draw);
  }).catch(() => {});
}

// Copying text with drawn formulas gives their source, as written, instead of KaTeX's
// MathML and HTML text run together.
let copyInstalled = false;
function installCopy() {
  if (copyInstalled) return;
  copyInstalled = true;
  document.addEventListener('copy', (e) => {
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount || !e.clipboardData) return;
    const frag = sel.getRangeAt(0).cloneContents();
    const maths = frag.querySelectorAll('.md-math-ok');
    if (!maths.length) return;
    for (const m of maths) m.replaceWith(m.dataset.display === '1' ? `$$${m.dataset.tex}$$` : `$${m.dataset.tex}$`);
    const box = document.createElement('div');
    box.className = 'md-copy-box';
    box.append(frag);
    document.body.append(box);
    const text = box.innerText;
    box.remove();
    e.clipboardData.setData('text/plain', text);
    e.preventDefault();
  });
}

let mermaidModule = null;
function renderDiagrams(blocks) {
  if (mermaidModule) { mermaidModule.renderDiagrams(blocks); return; }
  import('./md-mermaid.js').then((m) => { mermaidModule = m; m.renderDiagrams(blocks); }).catch(() => {});
}

/** found: { math: [span.md-math], diagrams: [div.md-mermaid] } from one renderMarkdown call. */
export function enhance(found) {
  if (found.math.length) { installCopy(); renderMath(found.math); }
  if (found.diagrams.length) renderDiagrams(found.diagrams);
}
