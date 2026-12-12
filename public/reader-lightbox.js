// Shared full-screen image viewer / gallery (used by chat replies and the file reader).
// Supports zoom (+/-/wheel/double-click), 90° rotation, direct download, keyboard ←/→,
// touch swipe, and initializes the delegated HTML/SVG artifact sandbox handler.
import { installArtifactSandboxHandler } from './artifact-sandbox.js';

const $ = (id) => document.getElementById(id);

const gallery = { list: [], index: 0, zoom: 1, rot: 0 };

function applyTransform() {
  const img = $('viewer-img');
  if (!img) return;
  img.style.transform = `scale(${gallery.zoom}) rotate(${gallery.rot}deg)`;
  const zLbl = $('viewer-zoom-pct');
  if (zLbl) zLbl.textContent = `${Math.round(gallery.zoom * 100)}%`;
}

function resetTransform() {
  gallery.zoom = 1;
  gallery.rot = 0;
  applyTransform();
}

function setZoom(next) {
  gallery.zoom = Math.max(0.25, Math.min(5, Math.round(next * 100) / 100));
  applyTransform();
}

function showViewerImage() {
  const { src, name } = gallery.list[gallery.index];
  resetTransform();
  $('viewer-img').src = src;
  $('viewer-img').alt = name || '';
  $('viewer-name').textContent = name || '';
  $('viewer-open').href = src;
  const dl = $('viewer-dl');
  if (dl) {
    // A drawn diagram is a blob: URL, downloaded as it is.
    dl.href = /^(blob|data):/.test(src) ? src : (src.includes('?') ? `${src}&download=1` : `${src}?download=1`);
    dl.download = name || 'image';
  }
  const many = gallery.list.length > 1;
  $('viewer-prev').hidden = !many;
  $('viewer-next').hidden = !many;
  $('viewer-count').hidden = !many;
  $('viewer-count').textContent = `${gallery.index + 1} / ${gallery.list.length}`;
}

export function stepViewer(d) {
  if (gallery.list.length < 2) return;
  gallery.index = (gallery.index + d + gallery.list.length) % gallery.list.length;
  showViewerImage();
}

export function openViewer(src, name, list = null, index = 0) {
  gallery.list = list && list.length > 1 ? list : [{ src, name }];
  gallery.index = list && list.length > 1 ? Math.max(0, index) : 0;
  showViewerImage();
  const dlg = $('image-viewer');
  if (!dlg.open) dlg.showModal();
}

/** Every zoomable image in a container, for the viewer's previous/next navigation. */
export function galleryOf(root, link) {
  const all = [...root.querySelectorAll('a[data-view]')].filter((a) => a.querySelector('img'));
  return { list: all.map((a) => ({ src: a.href, name: a.dataset.view })), index: Math.max(0, all.indexOf(link)) };
}

export function initImageViewer() {
  installArtifactSandboxHandler();
  $('viewer-prev')?.addEventListener('click', () => stepViewer(-1));
  $('viewer-next')?.addEventListener('click', () => stepViewer(1));
  $('viewer-zoom-in')?.addEventListener('click', () => setZoom(gallery.zoom + 0.25));
  $('viewer-zoom-out')?.addEventListener('click', () => setZoom(gallery.zoom - 0.25));
  $('viewer-zoom-pct')?.addEventListener('click', resetTransform);
  $('viewer-rotate')?.addEventListener('click', () => { gallery.rot = (gallery.rot + 90) % 360; applyTransform(); });
  $('viewer-img')?.addEventListener('dblclick', (e) => { e.stopPropagation(); setZoom(gallery.zoom === 1 ? 2 : 1); });

  const stage = $('image-viewer');
  if (!stage) return;
  stage.addEventListener('wheel', (e) => {
    if (!e.target.closest('.viewer-stage')) return;
    e.preventDefault();
    setZoom(gallery.zoom + (e.deltaY < 0 ? 0.2 : -0.2));
  }, { passive: false });
  stage.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); stepViewer(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); stepViewer(1); }
    else if (e.key === '+' || e.key === '=') { e.preventDefault(); setZoom(gallery.zoom + 0.25); }
    else if (e.key === '-') { e.preventDefault(); setZoom(gallery.zoom - 0.25); }
    else if (e.key === '0') { e.preventDefault(); resetTransform(); }
    else if (e.key.toLowerCase() === 'r') { e.preventDefault(); gallery.rot = (gallery.rot + 90) % 360; applyTransform(); }
  });
  let x0 = null;
  stage.addEventListener('touchstart', (e) => { x0 = e.touches.length === 1 && gallery.zoom === 1 ? e.touches[0].clientX : null; }, { passive: true });
  stage.addEventListener('touchend', (e) => {
    if (x0 === null || gallery.list.length < 2) return;
    const dx = e.changedTouches[0].clientX - x0;
    x0 = null;
    if (Math.abs(dx) > 50) { stepViewer(dx < 0 ? 1 : -1); e.preventDefault(); }
  });
}
