// PDF reader for the file panel, on the vendored pdf.js (public/vendor/pdfjs). Loaded only
// when a PDF is opened. Pages render when they come near the viewport and are released when
// far away, so long documents stay within a phone's canvas memory. Text stays selectable.
// The bar has the document outline (目录), a page number to type into, full-text search with
// highlighted matches (pdf-find.js) and zoom.
import { el, iconButton } from './dom.js';
import { findInPage, pageText, paintHits } from './pdf-find.js';

const PDFJS = '/vendor/pdfjs/6.5.438/';
const KEEP = 3; // pages kept rendered on each side of the visible ones
const MAX_PIXELS = 12e6; // per canvas; iOS refuses larger ones

let libPromise = null;
function loadLib() {
  libPromise ||= import(`${PDFJS}pdf.min.mjs`).then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = `${PDFJS}pdf.worker.min.mjs`;
    return lib;
  }).catch((err) => {
    libPromise = null;
    throw err;
  });
  return libPromise;
}

const abs = (p) => new URL(p, location.href).href;

/**
 * Renders the PDF at `url` into `box`; `scroller` is the element that scrolls.
 * Returns { destroy() }.
 */
export function renderPdf(box, url, { scroller, name = '' } = {}) {
  let destroyed = false;
  let doc = null;
  let task = null;
  let zoom = 1; // relative to fit-width
  const pages = []; // { n, wrap, canvas, text, base: {w,h}, rendered: scale|null, job, layer, painted }
  const visible = new Set();
  let current = 1;
  let observer = null;
  let resizeObs = null;
  let lastWidth = 0;
  const scrollBox = scroller || document.scrollingElement;

  // ---- bar: 目录 · page · search · zoom
  const head = el('div', 'pdf-head');
  const bar = el('div', 'pdf-bar');
  const tocBtn = el('button', 'btn btn-ghost btn-sm pdf-toc-btn', '目录');
  tocBtn.type = 'button';
  tocBtn.hidden = true;
  tocBtn.setAttribute('aria-expanded', 'false');
  const pageBox = el('span', 'pdf-page');
  const pageInput = el('input', 'pdf-page-input');
  Object.assign(pageInput, { type: 'text', inputMode: 'numeric', enterKeyHint: 'go', autocomplete: 'off', hidden: true });
  pageInput.setAttribute('aria-label', '页码，输入后回车跳转');
  const pageTotal = el('span', 'pdf-page-total', '加载中…');
  pageBox.append(pageInput, pageTotal);
  const findBtn = iconButton('search', '搜索文字', 'icon-btn pdf-find-btn');
  findBtn.hidden = true;
  findBtn.setAttribute('aria-expanded', 'false');
  const zoomOut = el('button', 'icon-btn pdf-zoom', '−');
  const zoomIn = el('button', 'icon-btn pdf-zoom', '+');
  const zoomText = el('button', 'btn btn-ghost btn-sm pdf-zoom-text', '100%');
  zoomOut.type = zoomIn.type = zoomText.type = 'button';
  zoomOut.setAttribute('aria-label', '缩小');
  zoomIn.setAttribute('aria-label', '放大');
  zoomText.title = '适合宽度';
  bar.append(tocBtn, pageBox, findBtn, el('span', 'pdf-spacer'), zoomOut, zoomText, zoomIn);

  const findRow = el('div', 'pdf-find');
  findRow.hidden = true;
  const findInput = el('input', 'pdf-find-input');
  Object.assign(findInput, { type: 'text', placeholder: '搜索 PDF 中的文字', enterKeyHint: 'search', autocomplete: 'off', spellcheck: false });
  findInput.setAttribute('role', 'searchbox');
  findInput.setAttribute('aria-label', '搜索 PDF 中的文字');
  const findCount = el('span', 'pdf-find-count');
  findCount.setAttribute('aria-live', 'polite');
  const findPrev = iconButton('chevron-up', '上一处', 'icon-btn pdf-find-step');
  const findNext = iconButton('chevron-down', '下一处', 'icon-btn pdf-find-step');
  const findClose = iconButton('x', '关闭搜索', 'icon-btn pdf-find-step');
  findRow.append(findInput, findCount, findPrev, findNext, findClose);

  const toc = el('nav', 'pdf-toc');
  toc.hidden = true;
  toc.setAttribute('aria-label', 'PDF 目录');
  head.append(bar, findRow, toc);

  const pagesBox = el('div', 'pdf-pages');
  const status = el('p', 'fp-note pdf-status', '正在打开 PDF…');
  box.append(head, status, pagesBox);

  const width = () => Math.max(200, (scroller?.clientWidth || box.clientWidth) - 24);

  function scaleFor(p) {
    return (width() / p.base.w) * zoom;
  }

  function layout() {
    for (const p of pages) {
      const s = scaleFor(p);
      p.wrap.style.width = `${Math.floor(p.base.w * s)}px`;
      p.wrap.style.height = `${Math.floor(p.base.h * s)}px`;
      if (p.rendered && Math.abs(p.rendered - s) > 0.01) release(p);
    }
    zoomText.textContent = `${Math.round(zoom * 100)}%`;
    renderVisible();
  }

  function release(p) {
    p.job?.cancel();
    p.job = null;
    p.canvas.width = 0;
    p.canvas.height = 0;
    p.canvas.remove();
    p.text.replaceChildren();
    p.rendered = null;
    p.layer = null;
    p.painted = [];
  }

  async function draw(p) {
    if (destroyed || p.rendered || p.job) return;
    const page = await doc.getPage(p.n);
    if (destroyed) return;
    const s = scaleFor(p);
    const viewport = page.getViewport({ scale: s });
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (viewport.width * viewport.height * dpr * dpr > MAX_PIXELS) dpr = Math.max(1, Math.sqrt(MAX_PIXELS / (viewport.width * viewport.height)));
    const canvas = p.canvas;
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    p.wrap.prepend(canvas);
    const job = page.render({ canvasContext: canvas.getContext('2d'), viewport, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null });
    p.job = job;
    try {
      await job.promise;
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException') p.wrap.classList.add('pdf-failed');
      return;
    } finally {
      if (p.job === job) p.job = null;
    }
    if (destroyed) return;
    p.rendered = s;
    // Selectable text over the canvas; search matches are marked in it.
    try {
      const lib = await loadLib();
      const t = await textOf(p.n);
      if (destroyed || p.rendered !== s) return;
      p.text.replaceChildren();
      p.wrap.style.setProperty('--total-scale-factor', String(s));
      const layer = new lib.TextLayer({ textContentSource: t.content, container: p.text, viewport });
      await layer.render();
      if (p.rendered !== s) return;
      p.layer = { divs: layer.textDivs, strs: layer.textContentItemsStr, starts: t.starts };
      paint(p);
    } catch { /* text layer is optional */ }
  }

  function renderVisible() {
    if (!pages.length) return;
    const nums = [...visible].sort((a, b) => a - b);
    const first = nums[0] ?? current;
    const last = nums[nums.length - 1] ?? current;
    for (const p of pages) {
      if (p.n >= first - KEEP && p.n <= last + KEEP) draw(p).catch(() => {});
      else if (p.rendered || p.job) release(p);
    }
    trackPage();
  }

  /** The current page is the one at the reading line, a third of the way down the view. */
  function trackPage() {
    if (!pages.length || !scrollBox) return;
    const room = scrollBox.clientHeight - head.offsetHeight;
    const line = (scrollBox === document.scrollingElement ? 0 : scrollBox.getBoundingClientRect().top) + head.offsetHeight + room / 3;
    const nums = [...visible].sort((a, b) => a - b);
    const atEnd = scrollBox.scrollTop + scrollBox.clientHeight >= scrollBox.scrollHeight - 2;
    current = (atEnd && nums.includes(pages.length) ? pages.length : null)
      ?? nums.find((n) => pages[n - 1].wrap.getBoundingClientRect().bottom > line) ?? nums[nums.length - 1] ?? current;
    if (document.activeElement !== pageInput) pageInput.value = String(current);
  }
  let tracking = 0;
  const onScroll = () => { tracking ||= requestAnimationFrame(() => { tracking = 0; trackPage(); }); };
  (scroller || window).addEventListener('scroll', onScroll, { passive: true });

  /** Scrolls page n to the top, or to `y` CSS pixels into it. */
  function goTo(n, y = 0) {
    const p = pages[Math.min(pages.length, Math.max(1, n)) - 1];
    if (!p || !scrollBox) return;
    const top = scrollBox === document.scrollingElement ? 0 : scrollBox.getBoundingClientRect().top;
    scrollBox.scrollTop += p.wrap.getBoundingClientRect().top - top - head.offsetHeight - 8 + y;
  }

  function setZoom(z) {
    const top = scroller ? scroller.scrollTop / Math.max(1, scroller.scrollHeight) : 0;
    zoom = Math.min(4, Math.max(0.5, z));
    layout();
    if (scroller) scroller.scrollTop = top * scroller.scrollHeight;
  }
  zoomIn.addEventListener('click', () => setZoom(zoom * 1.25));
  zoomOut.addEventListener('click', () => setZoom(zoom / 1.25));
  zoomText.addEventListener('click', () => setZoom(1));

  // ---- page number
  pageInput.addEventListener('focus', () => pageInput.select());
  pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const n = parseInt(pageInput.value, 10);
      if (n >= 1) goTo(Math.min(n, pages.length));
      pageInput.blur();
    }
  });
  pageInput.addEventListener('blur', () => { pageInput.value = String(current); });

  // ---- outline
  let outlineItems = []; // { button, dest, n }

  async function resolveDest(dest) {
    const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
    if (!Array.isArray(explicit)) return null;
    const [ref, mode, ...args] = explicit;
    const index = ref && typeof ref === 'object' ? await doc.getPageIndex(ref) : (Number.isInteger(ref) ? ref : null);
    if (index === null || index < 0 || index >= pages.length) return null;
    const kind = mode?.name;
    const top = kind === 'XYZ' ? args[1] : (kind === 'FitH' || kind === 'FitBH') ? args[0] : kind === 'FitR' ? args[3] : null;
    return { n: index + 1, top: typeof top === 'number' ? top : null };
  }

  async function openDest(item) {
    try {
      const d = item.target || (item.target = await resolveDest(item.dest));
      if (!d) return;
      let y = 0;
      if (d.top !== null) {
        const p = pages[d.n - 1];
        const vp = (await doc.getPage(d.n)).getViewport({ scale: scaleFor(p) });
        y = Math.max(0, vp.convertToViewportPoint(0, d.top)[1] - 8);
      }
      goTo(d.n, y);
    } catch { /* a broken outline entry */ }
  }

  function outlineList(items, depth) {
    const ul = el('ul', 'pdf-toc-items');
    for (const it of items) {
      const li = el('li');
      const b = el('button', 'pdf-toc-item', String(it.title || '').trim() || '（无标题）');
      b.type = 'button';
      b.style.paddingLeft = `${12 + Math.min(depth, 6) * 14}px`;
      if (it.dest) outlineItems.push({ button: b, dest: it.dest, target: null });
      else b.disabled = true;
      li.append(b);
      if (it.items?.length) li.append(outlineList(it.items, depth + 1));
      ul.append(li);
    }
    return ul;
  }

  async function buildOutline() {
    let outline = null;
    try { outline = await doc.getOutline(); } catch { /* no outline */ }
    if (destroyed || !outline?.length) return;
    outlineItems = [];
    toc.replaceChildren(outlineList(outline, 0));
    tocBtn.hidden = false;
    // Page of each entry, for marking where the reader is.
    for (const item of outlineItems) {
      if (destroyed) return;
      item.target ||= await resolveDest(item.dest).catch(() => null);
    }
  }

  function setToc(open) {
    toc.hidden = !open;
    tocBtn.setAttribute('aria-expanded', String(open));
    if (!open) return;
    if (!findRow.hidden) setFind(false);
    let here = null;
    for (const item of outlineItems) {
      item.button.removeAttribute('aria-current');
      if (item.target && item.target.n <= current) here = item;
    }
    if (here) {
      here.button.setAttribute('aria-current', 'true');
      here.button.scrollIntoView({ block: 'nearest' });
    }
  }
  tocBtn.addEventListener('click', () => setToc(toc.hidden));
  toc.addEventListener('click', (e) => {
    const b = e.target.closest('.pdf-toc-item');
    const item = b && outlineItems.find((x) => x.button === b);
    if (!item) return;
    setToc(false);
    openDest(item);
  });
  const onOutside = (e) => {
    if (!toc.hidden && !toc.contains(e.target) && !tocBtn.contains(e.target)) setToc(false);
  };
  document.addEventListener('pointerdown', onOutside);
  // Escape closes what is open here first (not the file panel, which also listens for it).
  head.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!toc.hidden) { setToc(false); tocBtn.focus(); }
    else if (e.target === findInput) { setFind(false); findBtn.focus(); }
    else if (e.target === pageInput) pageInput.blur();
    else return;
    e.stopPropagation();
  });

  // ---- search
  const texts = new Map(); // page -> Promise<{ content, str, starts, folded }>
  function textOf(n) {
    if (!texts.has(n)) {
      texts.set(n, doc.getPage(n).then((page) => page.getTextContent()).then((content) => ({ content, ...pageText(content.items) })));
      texts.get(n).catch(() => texts.delete(n));
    }
    return texts.get(n);
  }

  let hits = []; // { n, start, end }
  let cur = -1;
  let scan = 0;
  let scanning = false;
  let reveal = false;

  function paint(p) {
    if (!p.layer) return;
    const own = [];
    hits.forEach((h, k) => { if (h.n === p.n) own.push({ start: h.start, end: h.end, current: k === cur }); });
    p.painted = paintHits(p.layer, own, p.painted);
    if (reveal && hits[cur]?.n === p.n) {
      reveal = false;
      const mark = p.text.querySelector('.pdf-hit.current');
      if (mark && scrollBox) {
        const top = scrollBox === document.scrollingElement ? 0 : scrollBox.getBoundingClientRect().top;
        const room = scrollBox.clientHeight - head.offsetHeight;
        scrollBox.scrollTop += mark.getBoundingClientRect().top - top - head.offsetHeight - room / 3;
      }
    }
  }

  function showCount() {
    if (!findInput.value.trim()) findCount.textContent = '';
    else if (!hits.length) findCount.textContent = scanning ? '搜索中…' : '无结果';
    else findCount.textContent = `${cur + 1}/${hits.length}${scanning ? '…' : ''}`;
    findPrev.disabled = findNext.disabled = hits.length < 2;
  }

  function select(k) {
    if (!hits.length) return;
    const before = hits[cur]?.n;
    cur = (k + hits.length) % hits.length;
    const h = hits[cur];
    showCount();
    reveal = true;
    if (before && before !== h.n) paint(pages[before - 1]);
    const p = pages[h.n - 1];
    if (p.layer) paint(p);
    else goTo(h.n); // drawn when it scrolls in, then marked and revealed
  }

  async function search(q) {
    const token = ++scan;
    hits = [];
    cur = -1;
    reveal = false;
    for (const p of pages) if (p.painted?.length) paint(p);
    scanning = Boolean(q.trim());
    showCount();
    if (!scanning) return;
    const from = current;
    for (let n = 1; n <= pages.length; n += 1) {
      let t;
      try { t = await textOf(n); } catch { continue; }
      if (token !== scan || destroyed) return;
      const found = findInPage(t.folded, q).map((m) => ({ n, ...m }));
      if (!found.length) continue;
      hits.push(...found);
      // The first match at or after the page being read becomes the current one.
      if (cur < 0 && n >= from) select(hits.length - found.length);
      else { paint(pages[n - 1]); showCount(); }
    }
    scanning = false;
    if (cur < 0 && hits.length) select(0);
    showCount();
  }

  let typing = null;
  findInput.addEventListener('input', () => {
    clearTimeout(typing);
    typing = setTimeout(() => search(findInput.value), 250);
  });
  findInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (typing) { clearTimeout(typing); typing = null; search(findInput.value); return; }
    select(cur + (e.shiftKey ? -1 : 1));
  });
  findPrev.addEventListener('click', () => select(cur - 1));
  findNext.addEventListener('click', () => select(cur + 1));

  function setFind(open) {
    findRow.hidden = !open;
    findBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      setToc(false);
      findInput.focus();
      findInput.select();
    } else {
      clearTimeout(typing);
      typing = null;
      findInput.value = '';
      search('');
    }
  }
  findBtn.addEventListener('click', () => setFind(findRow.hidden));
  findClose.addEventListener('click', () => { setFind(false); findBtn.focus(); });

  function askPassword(updatePassword, retry) {
    status.replaceChildren();
    const form = el('form', 'pdf-password');
    form.append(el('span', '', retry ? '密码不正确，请重试：' : '这个 PDF 有密码保护：'));
    const input = el('input');
    input.type = 'password';
    input.autocomplete = 'off';
    input.setAttribute('aria-label', 'PDF 密码');
    const ok = el('button', 'btn btn-primary btn-sm', '打开');
    ok.type = 'submit';
    form.append(input, ok);
    form.addEventListener('submit', (e) => { e.preventDefault(); status.textContent = '正在打开 PDF…'; updatePassword(input.value); });
    status.append(form);
    input.focus();
  }

  (async () => {
    let lib;
    try {
      lib = await loadLib();
    } catch {
      status.textContent = 'PDF 阅读组件加载失败，请刷新页面重试，或直接下载。';
      pageTotal.textContent = '';
      return;
    }
    if (destroyed) return;
    task = lib.getDocument({
      url,
      cMapUrl: abs(`${PDFJS}cmaps/`),
      cMapPacked: true,
      standardFontDataUrl: abs(`${PDFJS}standard_fonts/`),
      wasmUrl: abs(`${PDFJS}wasm/`),
      iccUrl: abs(`${PDFJS}iccs/`),
      isEvalSupported: false,
      enableXfa: false,
    });
    task.onPassword = (update, reason) => askPassword(update, reason === lib.PasswordResponses.INCORRECT_PASSWORD);
    try {
      doc = await task.promise;
    } catch (err) {
      if (destroyed) return;
      status.textContent = err?.name === 'InvalidPDFException' ? '文件已损坏或不是有效的 PDF。' : `无法打开这个 PDF：${err?.message || err}`;
      pageTotal.textContent = '';
      return;
    }
    if (destroyed) { doc.destroy(); return; }
    status.remove();
    // Page sizes: the first page's for all, corrected as each page is fetched.
    const first = await doc.getPage(1);
    const vp = first.getViewport({ scale: 1 });
    for (let n = 1; n <= doc.numPages; n += 1) {
      const wrap = el('div', 'pdf-page-box');
      wrap.dataset.n = n;
      const text = el('div', 'textLayer');
      wrap.append(text);
      pagesBox.append(wrap);
      pages.push({ n, wrap, canvas: el('canvas'), text, base: { w: vp.width, h: vp.height }, rendered: null, job: null, layer: null, painted: [] });
    }
    pageInput.hidden = false;
    pageInput.value = '1';
    pageInput.style.width = `${Math.max(2, String(doc.numPages).length) + 1.6}ch`;
    pageTotal.textContent = `/ ${doc.numPages}`;
    findBtn.hidden = false;
    // Real sizes in the background (mixed portrait/landscape documents).
    (async () => {
      for (const p of pages.slice(1)) {
        if (destroyed) return;
        const v = (await doc.getPage(p.n)).getViewport({ scale: 1 });
        if (Math.abs(v.width - p.base.w) > 1 || Math.abs(v.height - p.base.h) > 1) { p.base = { w: v.width, h: v.height }; layout(); }
      }
    })().catch(() => {});
    buildOutline().catch(() => {});
    observer = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const n = Number(e.target.dataset.n);
        if (e.isIntersecting) visible.add(n); else visible.delete(n);
      }
      renderVisible();
    }, { root: scroller || null, rootMargin: '200px 0px' });
    for (const p of pages) observer.observe(p.wrap);
    lastWidth = width();
    resizeObs = new ResizeObserver(() => {
      const w = width();
      if (Math.abs(w - lastWidth) < 8) return;
      lastWidth = w;
      clearTimeout(resizeObs.timer);
      resizeObs.timer = setTimeout(layout, 150);
    });
    if (scroller) resizeObs.observe(scroller);
    layout();
    if (name) pageBox.title = name;
  })();

  return {
    destroy() {
      destroyed = true;
      scan += 1;
      clearTimeout(typing);
      document.removeEventListener('pointerdown', onOutside);
      (scroller || window).removeEventListener('scroll', onScroll);
      cancelAnimationFrame(tracking);
      observer?.disconnect();
      resizeObs?.disconnect();
      for (const p of pages) release(p);
      task?.destroy();
    },
  };
}
