// Requests that can be cancelled and that time out, in one place. Browsers differ in what they
// offer for it: AbortSignal.any and AbortSignal.timeout arrived years apart. Each is looked up on
// its own when it is needed; the native one is used where there is one, and only what is missing
// is made up for here.

const native = (name) => (typeof globalThis.AbortSignal?.[name] === 'function' ? AbortSignal[name].bind(AbortSignal) : null);

function after(ms) {
  const make = native('timeout');
  if (make) return { signal: make(ms), clear() {} }; // the browser lets go of its own timer
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(new DOMException('signal timed out', 'TimeoutError')), ms);
  return { signal: c.signal, clear: () => clearTimeout(timer) };
}

function either(signals) {
  const make = native('any');
  if (make) return { signal: make(signals), clear() {} };
  const c = new AbortController();
  const stops = signals.map((s) => () => c.abort(s.reason));
  const clear = () => signals.forEach((s, i) => s.removeEventListener('abort', stops[i]));
  const already = signals.findIndex((s) => s.aborted);
  if (already >= 0) stops[already]();
  else signals.forEach((s, i) => s.addEventListener('abort', stops[i], { once: true }));
  return { signal: c.signal, clear };
}

/**
 * The signal for one request: ends with the caller's `signal` or after `timeoutMs`, whichever comes
 * first, and carries that one's reason. Call done() once the answer has been read to its end.
 */
export function requestSignal(signal, timeoutMs = 0) {
  const limit = timeoutMs > 0 ? after(timeoutMs) : null;
  const both = limit && signal ? either([signal, limit.signal]) : null;
  const used = both?.signal || limit?.signal || signal || undefined;
  return {
    signal: used,
    /** Was it the time limit? (Browsers without `reason` cannot say who was first: the caller wins.) */
    timedOut: () => Boolean(limit?.signal.aborted)
      && (!signal?.aborted || (limit.signal.reason !== undefined && used.reason === limit.signal.reason)),
    done() { limit?.clear(); both?.clear(); },
  };
}

const cancelled = (signal, fallback) => signal.reason ?? fallback ?? new DOMException('cancelled', 'AbortError');

/** `promise`, or a rejection with the signal's reason as soon as it aborts. Leaves no listener behind. */
export function untilAborted(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(cancelled(signal));
    if (signal.aborted) { promise.catch?.(() => {}); stop(); return; }
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

export class ApiError extends Error {
  constructor(message, status, data) { super(message); this.status = status; this.data = data; }
}

/** What opening a chat cost, for the console: a slow one is told apart from a slow connection. */
function logTiming(path, res) {
  const timing = performance.getEntriesByName(new URL(path, location.href).href).at(-1);
  if (timing) console.debug('conversation-network', {
    queueAndConnectMs: Math.round(timing.requestStart - timing.fetchStart),
    ttfbMs: Math.round(timing.responseStart - timing.requestStart),
    downloadMs: Math.round(timing.responseEnd - timing.responseStart),
    bytes: timing.encodedBodySize, serverTiming: res.headers.get('Server-Timing'),
  });
}

/**
 * The page's request helper: JSON in, JSON out. Its errors carry `status` (0: no answer); a request
 * the caller cancelled rejects with the caller's own reason instead.
 * @param loggedOut  called when the server no longer accepts the session
 */
export function createApi({ loggedOut }) {
  return async function api(path, { method = 'GET', body, raw, headers = {}, signal, timeoutMs = 0 } = {}) {
    if (signal?.aborted) throw cancelled(signal);
    const limit = requestSignal(signal, timeoutMs || (method === 'GET' && path.startsWith('/api/conversations/') ? 30000 : 0));
    const failed = (err, message) => {
      if (limit.timedOut()) return new ApiError('加载超时，请重试', 0);
      if (signal?.aborted) return cancelled(signal, err);
      return err.name === 'AbortError' ? err : new ApiError(message, 0);
    };
    let res;
    let data = null;
    try {
      try {
        res = await fetch(path, {
          method,
          signal: limit.signal,
          credentials: 'same-origin',
          headers: raw ? headers : (body === undefined ? headers : { 'Content-Type': 'application/json', ...headers }),
          body: raw || (body === undefined ? undefined : JSON.stringify(body)),
        });
      } catch (err) {
        throw failed(err, '无法连接服务器，请检查网络');
      }
      // The body can stall or be cancelled as well as the connection: the limit covers both.
      try { data = await res.json(); } catch (err) {
        if (res.ok || limit.signal?.aborted) throw failed(err, '响应未完整接收，请重试');
      }
    } finally {
      limit.done();
    }
    if (res.status === 401 && path !== '/api/login') {
      loggedOut();
      throw new ApiError('登录已失效，请重新登录', 401, data);
    }
    if (!res.ok) throw new ApiError(data?.error || `请求失败（${res.status}）`, res.status, data);
    if (path.includes('view=window')) logTiming(path, res);
    return data;
  };
}
