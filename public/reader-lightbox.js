// Shared full-screen image viewer / gallery (used by chat replies and the file reader).
// Supports keyboard ←/→, touch swipe, prev/next navigation, and cleanly decouples from app.js.
const $ = (id) => document.getElementById(id);

const gallery = { list: [], index: 0 };

function showViewerImage() {
  const { src, name } = gallery.list[gallery.index];
  $('viewer-img').src = src;
  $('viewer-img').alt = name || '';
  $('viewer-name').textContent = name || '';
  $('viewer-open').href = src;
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
  $('viewer-prev')?.addEventListener('click', () => stepViewer(-1));
  $('viewer-next')?.addEventListener('click', () => stepViewer(1));
  const stage = $('image-viewer');
  if (!stage) return;
  stage.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); stepViewer(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); stepViewer(1); }
  });
  let x0 = null;
  stage.addEventListener('touchstart', (e) => { x0 = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
  stage.addEventListener('touchend', (e) => {
    if (x0 === null || gallery.list.length < 2) return;
    const dx = e.changedTouches[0].clientX - x0;
    x0 = null;
    if (Math.abs(dx) > 50) { stepViewer(dx < 0 ? 1 : -1); e.preventDefault(); }
  });
}
