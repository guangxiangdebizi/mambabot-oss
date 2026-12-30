// Which of the agent's sessions in BrowserOS waits for the owner. The browser's own server keeps the
// open requests, one per session, and says when they change. That is where they are read: it holds
// however help was asked for (`neo.requestHelp` in a `run` script, or the older request_human_help
// tool), at once and also when the script ended before its answer, and no web page can write there.

const READ_TIMEOUT_MS = 5000;
const RETRY_MS = 2000;
const KINDS = ['login', 'captcha', 'approval', 'other'];
const REASON = '需要你在浏览器中操作';
const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** What is shown of a request, from the browser's server or from the older tool's arguments. */
export const helpOf = (h) => ({
  requestId: h.requestId || null, reason: text(h.reason, 500) || REASON, kind: KINDS.includes(h.kind) ? h.kind : 'other',
  details: text(h.details, 2000), resumeHint: text(h.resumeHint, 500), url: text(h.url, 4000) || null,
  tabId: Number.isSafeInteger(h.browserTabId) ? h.browserTabId : null, since: new Date(Number(h.requestedAt) || Date.now()).toISOString(),
});

/** @returns session id → its open request, or null when this browser's server cannot be asked */
export async function openRequests(server) {
  try {
    const res = await fetch(`${server}/api/v1/sessions?status=live`, { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    const { items } = await res.json();
    if (!res.ok || !Array.isArray(items)) return null;
    return new Map(items.filter((s) => typeof s.live?.helpRequest?.requestId === 'string').map((s) => [String(s.sessionId), helpOf(s.live.helpRequest)]));
  } catch {
    return null;
  }
}

/** Calls `changed` at once and whenever the open requests may have changed, until `signal` aborts. */
export async function followRequests(server, signal, changed) {
  while (!signal.aborted) {
    try {
      const res = await fetch(`${server}/api/v1/help/events`, { headers: { accept: 'text/event-stream' }, signal });
      if (res.ok) for await (const chunk of res.body) { if (Buffer.from(chunk).includes('data:')) changed(); }
      else await res.body?.cancel();
      if (res.status === 404) return; // an older browser: what its tools answer is all there is
    } catch { /* it restarts, or this ends */ }
    await new Promise((r) => { setTimeout(r, RETRY_MS).unref(); });
  }
}

const STATUSES = ['waiting', 'resolved', 'cancelled', 'timed_out'];
const ASKS = /\bneo\s*\.\s*(?:requestHelp|awaitHelp)\s*\(/;
/**
 * The state of a request as `run` returned it, for a browser whose server cannot be asked. A script
 * returns whatever it likes, also what it read on a page, so this takes only what neo itself gives
 * ({ requestId, status, note? } as the returned value, not text), and only from a script that asked.
 */
export function helpInRun(rpc, code) {
  const value = rpc?.result?.isError ? null : rpc?.result?.structuredContent?.value;
  if (!value || typeof value !== 'object' || !ASKS.test(String(code))) return null;
  if (typeof value.requestId !== 'string' || !STATUSES.includes(value.status)) return null;
  if (Object.keys(value).some((k) => !['requestId', 'status', 'note'].includes(k))) return null;
  return { requestId: value.requestId.slice(0, 100), status: value.status };
}

const OLDER_TOOLS = ['request_human_help', 'await_human_help'];
const ONLY_WAITS = /^\s*(?:return\s+)?await\s+neo\.awaitHelp\(\s*(?:'[\w-]*'|"[\w-]*")?\s*\)\s*;?\s*$/;
/** A call that does nothing but ask or wait for the owner: it goes through while they have control. */
export const isHandOff = (name, args) => OLDER_TOOLS.includes(name) || (name === 'run' && ONLY_WAITS.test(String(args?.code)));

/** How this browser lets the agent ask: 'tool', 'script', 'off' (turned off in its settings), or null before its tools are known. */
export function helpWay(tools) {
  if (!Array.isArray(tools)) return null;
  if (tools.some((t) => t.name === OLDER_TOOLS[0])) return 'tool';
  return tools.some((t) => t.name === 'run' && ASKS.test(t.description)) ? 'script' : 'off';
}
