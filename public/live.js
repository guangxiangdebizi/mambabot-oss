// The page's connection to the server, in one place. Every event stream (the reply, the browser
// panel, the terminal, interface changes) is opened through `openLive`, so a lost connection is
// noticed, shown and repaired the same way for all of them:
//
//   online ──a stream breaks or falls silent──▶ lost ──the server answers again──▶ online
//
// While lost, one check at a time asks the server, with growing pauses; then every stream
// reopens where it was. Waking up (tab shown again, phone unlocked, network back) asks at once.

const SILENT_MS = 40 * 1000; // the server's heartbeat comes every 15 s
const STALE_MS = 20 * 1000; // after waking up, anything older than this is not trusted
const WATCH_MS = 5 * 1000;
const RETRY_MS = 500;
const RETRY_MAX_MS = 15 * 1000;
const SHOW_AFTER_MS = 1500; // shorter interruptions are not worth telling

let hooks = { check: async () => true, onChange: () => {} };
const streams = new Set();
let waiting = []; // resolvers of whenOnline()
let lost = false;
let tries = 0;
let timer = null;
let notice = null;
let checking = false;

/**
 * @param h.check     async () → true when the server answers; false when there is nothing to
 *   reconnect to (logged out); throws while it cannot be reached
 * @param h.onChange  (lost: boolean) → tells the owner
 */
export function initLive(h) {
  hooks = h;
  for (const type of ['online', 'pageshow', 'focus']) window.addEventListener(type, wake);
  window.addEventListener('offline', () => reportLost());
  document.addEventListener('visibilitychange', wake);
  setInterval(() => {
    const now = Date.now();
    for (const s of streams) if (s.es && now - s.seenAt > SILENT_MS) s.drop();
  }, WATCH_MS);
}

/** Something could not reach the server. */
export function reportLost() {
  if (lost) return;
  lost = true;
  tries = 0;
  notice = setTimeout(() => hooks.onChange(true), SHOW_AFTER_MS);
  plan(RETRY_MS);
}

/** Resolves once the server answers (at once while nothing is wrong), or after `ms`. */
export function whenOnline(ms = 0) {
  if (!lost) return Promise.resolve();
  return new Promise((resolve) => {
    const enough = ms ? setTimeout(resolve, ms) : null;
    waiting.push(() => { clearTimeout(enough); resolve(); });
  });
}

/** Failures of the connection rather than of the request: asking again later may work. */
export const isConnectionError = (err) => err?.status === 0 || [502, 503, 504].includes(err?.status);

function plan(ms) {
  clearTimeout(timer);
  timer = setTimeout(ask, ms);
}

async function ask() {
  if (!lost || checking) return;
  checking = true;
  try {
    await hooks.check();
    found();
  } catch {
    tries += 1;
    plan(Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** tries) * (0.75 + Math.random() / 2));
  } finally {
    checking = false;
  }
}

function found() {
  lost = false;
  clearTimeout(notice);
  hooks.onChange(false);
  for (const resolve of waiting.splice(0)) resolve();
  for (const s of streams) if (!s.es) s.reopen();
  // Panels that could not load ask again (files.js, todolist.js).
  window.dispatchEvent?.(new Event('mb:back'));
}

function wake() {
  if (document.visibilityState === 'hidden') return;
  const now = Date.now();
  for (const s of streams) if (s.es && now - s.seenAt > STALE_MS) s.drop();
  if (lost) { tries = 0; plan(0); }
}

class Live {
  constructor(url, handlers) {
    Object.assign(this, { url, handlers, es: null, seenAt: 0, droppedAt: 0, fails: 0, timer: null });
    streams.add(this);
    this.open();
  }

  open() {
    clearTimeout(this.timer);
    if (!streams.has(this) || this.es) return;
    const gapSec = this.droppedAt ? Math.max(1, Math.round((Date.now() - this.droppedAt) / 1000)) : 0;
    const es = new EventSource(this.url(gapSec));
    this.es = es;
    this.seenAt = Date.now();
    const on = (type, fn) => es.addEventListener(type, (e) => {
      if (this.es !== es) return;
      this.seenAt = Date.now();
      fn?.(e);
    });
    on('open', () => { this.fails = 0; this.droppedAt = 0; this.handlers.onOpen?.(); });
    on('ping');
    on('message', this.handlers.onMessage);
    for (const [type, fn] of Object.entries(this.handlers.events || {})) on(type, fn);
    // Reconnecting is done here, from the newest position, never by EventSource itself.
    es.onerror = () => { if (this.es === es) this.drop(); };
  }

  drop() {
    this.es?.close();
    this.es = null;
    this.fails += 1;
    this.droppedAt ||= Date.now();
    if (lost) return;
    reportLost();
  }

  /** The server answers. A stream that keeps failing all the same waits longer each time. */
  reopen() {
    clearTimeout(this.timer);
    if (this.handlers.wanted?.() === false) { this.close(); return; }
    const wait = this.fails > 2 ? Math.min(60000, 1000 * 2 ** (this.fails - 2)) : 0;
    if (wait) this.timer = setTimeout(() => this.open(), wait);
    else this.open();
  }

  close() {
    clearTimeout(this.timer);
    streams.delete(this);
    this.es?.close();
    this.es = null;
  }
}

/**
 * An event stream that stays open until close().
 * @param url  (gapSec) → address, asked again for every attempt; gapSec is how long the stream
 *   has been interrupted (0 the first time)
 * @param handlers.onMessage / handlers.events { name: fn } / handlers.onOpen
 * @param handlers.wanted  () → false when it should not be reopened
 */
export const openLive = (url, handlers) => new Live(url, handlers);
