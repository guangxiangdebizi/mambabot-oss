// Offline reading. The last 20 conversations opened on this device are kept in IndexedDB (without
// credentials or the live run handle) so that with no connection they can still be opened, read
// and their code copied. live.js stays the one place that notices "lost" and "back"; this only
// supplies what to show meanwhile:
// - a conversation that cannot be loaded is shown from here, and reloaded once the server answers;
// - a page opened with no connection at all shows the cached conversations, read-only, until the
//   server answers (app.js then reloads the page).
// Signing out (or a session the server no longer accepts) empties the cache.

const DB_NAME = 'mambabot-offline';
const STORE = 'conversations';
const KEEP = 20;
const SLIM_BYTES = 2 * 1024 * 1024;
const OFFLINE_TEXT = '离线中：只能查看这台设备上最近打开过的对话，联网后自动刷新。';

const SECRET_KEY = /^(?:token|access_?token|refresh_?token|id_?token|session_?token|secret|client_?secret|password|passwd|authorization|cookie|api_?key|private_?key)$/i;
const URL_KEY = /(?:url|href|src|link)$/i;
const SECRET_QS = /([?&](?:token|access_token|auth|key|sig|signature|secret)=)[^&#]*/gi;

let dbPromise = null;
let offlineView = false;
let current = null; // () → the open conversation; saved again when the page is hidden

function openDb() {
  dbPromise ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

/** Runs `fn(store)` in one transaction; resolves with the result of the request it returns. */
async function inStore(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function strip(value, key = '') {
  if (Array.isArray(value)) return value.map((v) => strip(v));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (!SECRET_KEY.test(k)) out[k] = strip(v, k);
    return out;
  }
  if (typeof value === 'string' && URL_KEY.test(key)) return value.replace(SECRET_QS, '$1');
  return value;
}

/** A copy fit to keep: plain data, no credentials, no live run, tool output dropped when large. */
export function snapshot(conv) {
  const text = JSON.stringify(conv);
  const { run, offline, ...rest } = JSON.parse(text);
  if (text.length > SLIM_BYTES) {
    for (const m of rest.messages || []) {
      for (const p of m.parts || []) {
        if (p.type === 'tool' && (p.detail || p.output)) { delete p.detail; delete p.output; p.deferredDetail = true; }
      }
    }
  }
  return strip(rest);
}

async function save(conv) {
  if (!conv?.id || conv.offline || !Array.isArray(conv.messages)) return;
  const rec = {
    id: conv.id,
    savedAt: Date.now(),
    summary: { id: conv.id, title: conv.title || '', updatedAt: conv.updatedAt || conv.createdAt || new Date().toISOString() },
    conv: snapshot(conv),
  };
  await inStore('readwrite', (st) => {
    st.put(rec);
    const all = st.getAll();
    all.onsuccess = () => {
      for (const old of all.result.sort((a, b) => b.savedAt - a.savedAt).slice(KEEP)) st.delete(old.id);
    };
    return all;
  });
}

/** After a conversation loaded: keep it, and keep its newest state whenever the page is hidden. */
export function rememberConversation(get) {
  current = get;
  save(get()).catch(() => {});
}

/** Shows the cached copy of `id` (if any) through `apply(conv)`; the copy is marked `offline`. */
export function showCached(id, apply) {
  return inStore('readonly', (st) => st.get(id))
    .then((rec) => { if (rec) apply({ ...rec.conv, offline: true }); })
    .catch(() => {});
}

/** The page could not reach the server at start: show what is cached, read-only. */
export async function openOffline({ ui, state, renderList, openConversation, showBanner }) {
  let recs = [];
  try { recs = (await inStore('readonly', (st) => st.getAll())) || []; } catch { return false; }
  if (!recs.length || !ui.loginView.hidden) return false;
  offlineView = true;
  ui.boot.hidden = true;
  ui.app.hidden = false;
  document.body.classList.add('offline-view'); // offline.css: no composer, no actions that need the server
  state.conversations = recs.map((r) => r.summary).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  renderList();
  showBanner(OFFLINE_TEXT);
  const want = location.hash.slice(1);
  const latest = recs.sort((a, b) => b.savedAt - a.savedAt)[0].id;
  openConversation(recs.some((r) => r.id === want) ? want : latest);
  return true;
}

/** The connection banner's text while the offline view is up ('' otherwise). */
export const offlineText = () => (offlineView ? OFFLINE_TEXT : '');

function saveCurrent() {
  if (document.visibilityState === 'hidden' && current) save(current()).catch(() => {});
}

function clearAll() {
  current = null;
  inStore('readwrite', (st) => st.clear()).catch(() => {});
}

/** Lets the service worker keep every file this page loaded, so the next start works offline. */
function warmShell() {
  navigator.serviceWorker.ready.then((reg) => {
    const urls = ['/', ...performance.getEntriesByType('resource').map((e) => e.name)];
    reg.active?.postMessage({ type: 'mambabot:warm', urls });
  }).catch(() => {});
}

if (typeof window !== 'undefined' && 'indexedDB' in window) {
  document.addEventListener('visibilitychange', saveCurrent);
  const login = document.getElementById('login-view');
  if (login) {
    new MutationObserver(() => { if (!login.hidden) clearAll(); }).observe(login, { attributes: true, attributeFilter: ['hidden'] });
  }
  if ('serviceWorker' in navigator) {
    const later = () => setTimeout(warmShell, 3000);
    if (document.readyState === 'complete') later();
    else window.addEventListener('load', later, { once: true });
  }
}
