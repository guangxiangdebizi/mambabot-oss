import { el, iconButton } from './dom.js';
import { reportLost, whenOnline } from './live.js';
import { fmtSize } from './reader.js';

// Downloads through a connection that may break: the page fetches the file itself, shows how
// far it is, and after a break goes on from the last byte it has. Larger files are left to the
// browser, which can also continue them (the server names each version of a file, see sendFile).

const IN_PAGE_MAX = 64 * 1024 * 1024; // held in memory until complete
const STALL_MS = 20 * 1000;
const GIVE_UP_MS = 3 * 60 * 1000;
const SHOWN_MS = 4000; // a finished one leaves by itself

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Reads the body of `res` chunk by chunk; fails when nothing comes for `stallMs`. */
async function readAll(res, onChunk, { signal, stallMs }) {
  const reader = res.body.getReader();
  const stop = () => reader.cancel().catch(() => {});
  signal?.addEventListener('abort', stop, { once: true });
  try {
    for (;;) {
      let timer;
      const stalled = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('下载没有进展')), stallMs); });
      const { done, value } = await Promise.race([reader.read(), stalled]).finally(() => clearTimeout(timer));
      if (signal?.aborted) throw new Error('已取消');
      if (done) return;
      onChunk(value);
    }
  } finally {
    signal?.removeEventListener('abort', stop);
    stop();
  }
}

/**
 * Fetches `url` whatever the connection does; resolves with a Blob.
 * @param onProgress  ({ got, total }) bytes; total is null while unknown
 */
export async function fetchFile(url, {
  signal, onProgress = () => {}, get = fetch, stallMs = STALL_MS, giveUpMs = GIVE_UP_MS,
} = {}) {
  let chunks = [];
  let got = 0;
  let total = null;
  let tag = null;
  let gainedAt = Date.now();
  let tries = 0;
  for (;;) {
    try {
      const headers = got ? { Range: `bytes=${got}-`, ...(tag ? { 'If-Range': tag } : {}) } : {};
      const res = await get(url, { headers, signal, credentials: 'same-origin', cache: 'no-store' });
      // 416: everything had already arrived when the connection broke.
      if (res.status === 416 && got && got === total) return new Blob(chunks);
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw Object.assign(new Error(body?.error || `下载失败（${res.status}）`), { status: res.status });
      }
      if (res.status !== 206) { chunks = []; got = 0; }
      tag = res.headers.get('ETag');
      const length = Number(res.headers.get('Content-Length'));
      total = length ? got + length : null;
      onProgress({ got, total });
      await readAll(res, (chunk) => {
        chunks.push(chunk);
        got += chunk.length;
        gainedAt = Date.now();
        tries = 0;
        onProgress({ got, total });
      }, { signal, stallMs });
      if (total === null || got >= total) return new Blob(chunks);
      throw new Error('连接断开');
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err.status && ![502, 503, 504].includes(err.status)) throw err;
      if (Date.now() - gainedAt > giveUpMs) throw err;
      reportLost();
      await sleep(Math.min(8000, 500 * 2 ** Math.min(tries, 5)));
      tries += 1;
      await whenOnline(Math.max(1, gainedAt + giveUpMs - Date.now()));
    }
  }
}

/** Seconds as the owner would say them. */
export function etaText(seconds) {
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 60) return `还要 ${Math.max(1, Math.round(seconds))} 秒`;
  return seconds < 3600 ? `还要 ${Math.round(seconds / 60)} 分钟` : `还要 ${(seconds / 3600).toFixed(1)} 小时`;
}

/** Bytes per second over the last few seconds, not since the start: it is what decides the rest. */
export class Speed {
  constructor(windowMs = 8000) { this.windowMs = windowMs; this.seen = []; }

  note(bytes, now = Date.now()) {
    this.seen.push({ bytes, now });
    while (this.seen.length > 2 && now - this.seen[0].now > this.windowMs) this.seen.shift();
  }

  get() {
    const [first, last] = [this.seen[0], this.seen.at(-1)];
    return last && last.now > first.now ? ((last.bytes - first.bytes) * 1000) / (last.now - first.now) : 0;
  }
}

let tray = null;

function save(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = el('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
}

function download(url, name) {
  if (!tray) {
    tray = el('div', 'downloads');
    tray.setAttribute('role', 'status');
    document.body.append(tray);
  }
  const row = el('div', 'download');
  const label = el('span', 'download-text');
  const bar = el('span', 'download-bar');
  const again = el('button', 'link-btn', '重试');
  again.type = 'button';
  const x = iconButton('x', `取消下载 ${name}`, 'icon-btn download-x');
  row.append(el('span', 'download-name', name), label, again, x, bar);
  tray.append(row);
  let stop;

  async function run() {
    stop = new AbortController();
    const speed = new Speed();
    let shown = 0;
    again.hidden = true;
    row.classList.remove('error');
    label.textContent = '正在连接…';
    try {
      const blob = await fetchFile(url, {
        signal: stop.signal,
        onProgress({ got, total }) {
          const now = Date.now();
          speed.note(got, now);
          if (now - shown < 250 && got !== total) return;
          shown = now;
          const rate = speed.get();
          label.textContent = [total ? `${fmtSize(got)} / ${fmtSize(total)}` : fmtSize(got), rate && total ? etaText((total - got) / rate) : '']
            .filter(Boolean).join(' · ');
          bar.style.setProperty('--part', total ? `${(got / total) * 100}%` : '0%');
        },
      });
      save(blob, name);
      label.textContent = `已下载 ${fmtSize(blob.size)}`;
      bar.style.setProperty('--part', '100%');
      setTimeout(() => row.remove(), SHOWN_MS);
    } catch (err) {
      if (stop.signal.aborted) return;
      row.classList.add('error');
      label.textContent = err.message;
      again.hidden = false;
    }
  }
  again.addEventListener('click', run);
  x.addEventListener('click', () => { stop.abort(); row.remove(); });
  run();
}

/** Makes `a` download in the page; `size` (bytes, if known) decides who does it. */
export function asDownload(a, url, { name, size = null }) {
  a.href = url;
  a.dataset.download = name || '';
  if (Number.isFinite(size)) a.dataset.size = size;
  else delete a.dataset.size;
}

export function initDownloads() {
  document.addEventListener('click', (e) => {
    const a = e.target.closest?.('a[data-download]');
    if (!a || e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (!a.dataset.download || Number(a.dataset.size) > IN_PAGE_MAX) return;
    e.preventDefault();
    download(a.href, a.dataset.download);
  });
}
