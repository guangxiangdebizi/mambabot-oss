// Draws Mermaid diagrams for md-mermaid.js inside mermaid-frame.html, a hidden frame of this
// app with its own CSP (src/http.js): Mermaid sets inline styles while it measures and lays
// out a diagram, which the app page does not allow. Takes { id, code, dark } messages from the
// page, one at a time, and answers with finished SVG text (or the parse error).
const MERMAID = '/vendor/mermaid/12.4.1/mermaid.esm.min.mjs';
const FONT = 'ui-sans-serif, -apple-system, system-ui, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';

const post = (msg) => parent.postMessage(msg, location.origin);
let mermaid = null;
let n = 0;
let chain = Promise.resolve();

/** Fixed pixel size from the viewBox, so the SVG has a natural size as an image. */
function sized(svg) {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const root = doc.documentElement;
  const vb = String(root.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
  const w = Math.ceil(vb[2] > 0 ? vb[2] : parseFloat(root.style.maxWidth) || 600);
  const h = Math.ceil(vb[3] > 0 ? vb[3] : 400);
  root.setAttribute('width', String(w));
  root.setAttribute('height', String(h));
  root.style.removeProperty('max-width');
  return { svg: new XMLSerializer().serializeToString(root), w, h };
}

async function draw({ id, code, dark }) {
  try {
    mermaid.initialize({
      startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default', fontFamily: FONT, layout: 'dagre',
      htmlLabels: false, flowchart: { htmlLabels: false }, suppressErrorRendering: true, maxTextSize: 100000,
    });
    const { svg } = await mermaid.render(`mmd${++n}`, String(code));
    post({ mermaid: 'result', id, ...sized(svg) });
  } catch (err) {
    post({ mermaid: 'result', id, error: String(err?.message || err).slice(0, 400) });
  } finally {
    document.body.replaceChildren();
  }
}

window.addEventListener('message', (e) => {
  if (e.source !== parent || e.origin !== location.origin || !mermaid) return;
  chain = chain.then(() => draw(e.data || {}));
});

import(MERMAID).then((m) => {
  mermaid = m.default;
  post({ mermaid: 'ready' });
}, (err) => post({ mermaid: 'failed', error: String(err?.message || err) }));
