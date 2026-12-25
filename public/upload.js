import { isConnectionError, reportLost, whenOnline } from './live.js';

// Uploads a file through a connection that may break: in pieces, always going on from what the
// server already has (src/uploads.js). Uploading only fails when nothing has arrived for minutes.

// Pieces stay small on a slow connection, as the server ends a request that takes a minute,
// and grow on a fast one, where every piece costs a round trip.
const PIECE = 512 * 1024;
const PIECE_MIN = 128 * 1024;
const PIECE_MAX = 8 * 1024 * 1024;
const PIECE_MS = 8 * 1000;
const STALL_MS = 60 * 1000; // a piece that has not moved for this long is tried again
const GIVE_UP_MS = 5 * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** A random UUID, also on a plain-http page (where crypto.randomUUID is missing). */
export function newUploadId() {
  if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID();
  const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  const hex = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** One piece by XMLHttpRequest, as fetch does not tell how far an upload has got. */
export function sendPiece(url, blob, { headers = {}, signal, onSent = () => {}, stallMs = STALL_MS } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let watch = null;
    const stop = () => { xhr.abort(); fail('已取消', -1); };
    // A file goes up in many pieces under one signal: each takes its listener along when it ends.
    const settle = () => { clearTimeout(watch); signal?.removeEventListener('abort', stop); };
    const fail = (message, status, data = null) => {
      settle();
      reject(Object.assign(new Error(message), { status, data }));
    };
    const moving = () => {
      clearTimeout(watch);
      watch = setTimeout(() => { xhr.abort(); fail('上传没有进展', 0); }, stallMs);
    };
    xhr.open('POST', url);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => { moving(); onSent(e.loaded); };
    xhr.onerror = () => fail('无法连接服务器，请检查网络', 0);
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { /* not ours: a proxy's error page */ }
      if (xhr.status >= 200 && xhr.status < 300 && data) { settle(); resolve(data); }
      else fail(data?.error || `上传失败（${xhr.status}）`, xhr.status, data);
    };
    signal?.addEventListener('abort', stop, { once: true });
    moving();
    xhr.send(blob);
  });
}

/**
 * Uploads `file`; resolves with the attachment the server made of it.
 * @param ask  (url) → GET as JSON, with errors that carry `status` (the page's api())
 * @param onProgress  (0…1)
 */
export async function uploadFile(file, {
  name, type, signal, onProgress = () => {}, ask, send = sendPiece, id = newUploadId(), piece = PIECE, giveUpMs = GIVE_UP_MS,
}) {
  const base = `/api/uploads?id=${id}`;
  const headers = { 'Content-Type': type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) };
  let at = 0;
  let gainedAt = Date.now();
  let tries = 0;
  const arrived = (n) => {
    if (n > at) { gainedAt = Date.now(); tries = 0; }
    at = n;
    onProgress(at / file.size);
  };
  for (;;) {
    try {
      const from = at;
      const started = Date.now();
      const res = await send(`${base}&at=${from}&size=${file.size}`, file.slice(from, from + piece), {
        headers, signal, onSent: (n) => onProgress(Math.min(1, (from + n) / file.size)),
      });
      if (res.attachment) return res.attachment;
      if (res.at <= from) throw Object.assign(new Error('上传没有进展'), { status: 0 });
      arrived(res.at);
      piece = Date.now() - started < PIECE_MS ? Math.min(PIECE_MAX, piece * 2) : Math.max(PIECE_MIN, piece / 2);
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err.status === 409 && Number.isInteger(err.data?.at)) tries += 1;
      else if (!isConnectionError(err)) throw err;
      if (Date.now() - gainedAt > giveUpMs || tries > 100) throw err;
      if (err.status === 409) { arrived(err.data.at); continue; }
      tries += 1;
      piece = Math.max(PIECE_MIN, piece / 2);
      reportLost();
      await sleep(Math.min(8000, 500 * 2 ** Math.min(tries, 5)));
      await whenOnline(Math.max(1, gainedAt + giveUpMs - Date.now()));
      if (signal?.aborted) throw err;
      // What has the server got? Some of the piece that broke off will have arrived.
      const now = await ask(base).catch((e) => { if (!isConnectionError(e)) throw e; return null; });
      if (now?.attachment) return now.attachment;
      if (now) arrived(now.at);
    }
  }
}
