import { isConnectionError, reportLost, whenOnline } from './live.js';
import { untilAborted } from './request.js';

// Sends a message through a connection that may break: it is tried again until the server has
// answered, always under the same id, so the server takes it exactly once (src/idempotency.js).

const GIVE_UP_MS = 2 * 60 * 1000;
const TRY_MS = 60 * 1000; // one attempt; starting a reply on another computer can take a while
const REMEMBER_MS = 10 * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const newId = () => globalThis.crypto?.randomUUID?.()
  || `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;

/** @param api  (path, options) → the page's request helper; its errors carry `status` */
export function createOutbox(api, { giveUpMs = GIVE_UP_MS } = {}) {
  // Given up on, and possibly received all the same: the owner's own retry keeps the id.
  let unsure = null; // { key, clientId, at }

  return async function deliver(path, body, { signal } = {}) {
    const key = JSON.stringify([path, body]);
    const known = unsure?.key === key && Date.now() - unsure.at < REMEMBER_MS ? unsure.clientId : null;
    const clientId = known || newId();
    const until = Date.now() + giveUpMs;
    for (let n = 0; ; n += 1) {
      try {
        const res = await api(path, { method: 'POST', body: { ...body, clientId }, timeoutMs: TRY_MS, signal });
        if (unsure?.clientId === clientId) unsure = null;
        return res;
      } catch (err) {
        if (!isConnectionError(err)) throw err;
        unsure = { key, clientId, at: Date.now() };
        if (Date.now() > until) throw err;
        reportLost();
        // A send that was cancelled does not sit out the pause first.
        await untilAborted(sleep(Math.min(8000, 500 * 2 ** n)), signal);
        await untilAborted(whenOnline(Math.max(1, until - Date.now())), signal);
      }
    }
  };
}
