// A page left open across a release keeps running the old code, so it cannot show what the release
// added (a new popup, for one). The server says which build it serves on every (re)connect of
// /api/events; a page that booted from another one offers a reload, and reloads by itself when the
// owner comes back after being away and has nothing half-done on the screen.
import { isSending } from './outbox.js';

const AWAY_MS = 60 * 1000; // shorter absences are a file picker or a glance at another app
const WOKE_MS = 15 * 1000; // the reconnect that follows waking up counts as coming back
const DONE_KEY = 'mb.reloadedFor';

let stale = '';
let hiddenAt = 0;
let cameBackAt = 0;
let watching = false;

const page = () => (typeof document === 'undefined' ? null : document);
const mine = () => page()?.querySelector('meta[name="mb-build"]')?.content || '';

/** Unsent words, attachments or an open overlay: reloading now would get in the owner's way. */
function busy() {
  const doc = page();
  if (isSending()) return true;
  if (doc.querySelector('dialog[open], [role="dialog"]:not([hidden]), body.tk-open')) return true;
  if (doc.getElementById('attach-list')?.childElementCount) return true;
  return [...doc.querySelectorAll('textarea, input[type="text"], input:not([type])')].some((f) => f.value.trim() && f.offsetParent !== null);
}

/** Once per build: a reload that still gets the old page (a cached copy) must not loop. */
function reloadByItself() {
  try {
    if (sessionStorage.getItem(DONE_KEY) === stale) return;
    sessionStorage.setItem(DONE_KEY, stale);
  } catch { return; }
  location.reload();
}

const justBack = () => Date.now() - cameBackAt < WOKE_MS;

function onVisibility() {
  if (page().visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
  if (!hiddenAt || Date.now() - hiddenAt < AWAY_MS) return;
  cameBackAt = Date.now();
  if (stale && !busy()) reloadByItself();
}

function chip() {
  const doc = page();
  let node = doc.getElementById('upd-chip');
  if (!stale) { node?.remove(); return; }
  if (node) return;
  node = doc.createElement('button');
  node.type = 'button';
  node.id = 'upd-chip';
  node.className = 'upd-chip';
  node.textContent = 'MambaBot 已更新 · 点此刷新';
  node.addEventListener('click', () => location.reload());
  doc.body.append(node);
}

export function watchBuild() {
  if (watching || !page()) return;
  watching = true;
  page().addEventListener('visibilitychange', onVisibility);
}

/** The server's build id, from /api/events. */
export function onBuild(id) {
  const booted = mine();
  if (!booted || !id) return;
  stale = id === booted ? '' : id;
  chip();
  if (stale && justBack() && !busy()) reloadByItself();
}
