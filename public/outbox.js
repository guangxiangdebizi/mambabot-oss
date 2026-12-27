import { isConnectionError, reportLost, whenOnline } from './live.js';
import { untilAborted } from './request.js';
import { localRecords } from './local-records.js';

// Sends a message through a connection that may break: it is tried again until the server has
// answered, always under the same id, so the server takes it exactly once (src/idempotency.js).
// What was written in the composer is also kept in this browser until then: a page that is
// reloaded or thrown away in the middle of a send (an update, a phone short of memory) finishes
// it when it is next opened, or puts the text back where it was written.

const GIVE_UP_MS = 2 * 60 * 1000;
const TRY_MS = 60 * 1000; // one attempt; starting a reply on another computer can take a while
const REMEMBER_MS = 10 * 60 * 1000;
const FINISH_MS = 60 * 60 * 1000; // older than this, the owner decides whether it is still to be sent
const ORPHAN_MS = 5 * 60 * 1000; // without locks: surely no other tab is still at it
const STORE_KEY = 'aw.outbox';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const newId = () => globalThis.crypto?.randomUUID?.()
  || `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;

let underWay = 0;
/** Whether a message is on its way right now (update.js does not reload the page then). */
export const isSending = () => underWay > 0;

/** The sends that have no answer yet, by id, shared by the tabs of this browser. */
const kept = localRecords(STORE_KEY);

/** Runs `work` while other tabs can see that this one is at it; null when another one is. */
function whileMine(id, work) {
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request(`${STORE_KEY}.${id}`, { ifAvailable: true }, (lock) => (lock ? work() : null)) : work();
}

/**
 * @param api  (path, options) → the page's request helper; its errors carry `status` and `data`
 * @param ask  (question) → more for the body, or null: puts to the owner what the server wants
 *   confirmed before it takes a message (`confirmSend`, routes-chat.js)
 */
export function createOutbox(api, { giveUpMs = GIVE_UP_MS, ask = null } = {}) {
  // Given up on, and possibly received all the same: the owner's own retry keeps the id.
  let unsure = null; // { key, clientId, at }

  async function attempt(path, body, clientId, key, signal, mayAsk) {
    let spent = 0;
    for (let n = 0; ; n += 1) {
      const began = Date.now();
      try {
        const res = await api(path, { method: 'POST', body: { ...body, clientId }, timeoutMs: TRY_MS, signal });
        if (unsure?.clientId === clientId) unsure = null;
        return res;
      } catch (err) {
        if (err.data?.confirmSend && mayAsk) {
          const more = await ask(err.data.confirmSend);
          if (!more) throw Object.assign(err, { declined: true });
          body = { ...body, ...more };
          continue;
        }
        if (!isConnectionError(err)) throw err;
        unsure = { key, clientId, at: Date.now() };
        reportLost();
        if (spent >= giveUpMs) throw err;
        // A send that was cancelled does not sit out the pause first.
        await untilAborted(sleep(Math.min(8000, 500 * 2 ** n)), signal);
        await untilAborted(whenOnline(Math.max(1, giveUpMs - spent)), signal);
        // A device that slept meanwhile did not try: at most one attempt and one pause count.
        spent += Math.min(Date.now() - began, TRY_MS);
      }
    }
  }

  /**
   * @param o.draft  { key, text, files } what was in the composer, to keep until there is an answer
   */
  async function deliver(path, body, { signal, draft = null } = {}) {
    const key = JSON.stringify([path, body]);
    const known = unsure?.key === key && Date.now() - unsure.at < REMEMBER_MS ? unsure.clientId : null;
    const clientId = known || newId();
    if (draft) kept.set(clientId, { path, body, draft, at: Date.now() });
    underWay += 1;
    try {
      return await whileMine(clientId, async () => {
        try { return await attempt(path, body, clientId, key, signal, ask); }
        finally { if (draft) kept.set(clientId, null); }
      });
    } finally {
      underWay -= 1;
    }
  }

  let generation = 0;
  let wake;
  function pause() { generation += 1; clearTimeout(wake); }

  // Check and settle inside the lock. A stale snapshot is never written back.
  async function recover(id, hooks) {
    const entry = kept.get(id);
    if (!entry) return;
    const { path, body, draft, at } = entry;
    // Old clients did not identify which reply a follow-up was meant for.
    const receiptOnly = Date.now() - at > FINISH_MS || (path.endsWith('/followups') && !body.replyId);
    let answer, why = '';
    underWay += 1;
    try {
      if (receiptOnly) {
        answer = await api(`/api/conversations/sent?clientId=${encodeURIComponent(id)}`);
      } else {
        answer = await attempt(path, body, id, JSON.stringify([path, body]), undefined, false);
      }
    } catch (err) {
      if (err.status === 401 || (receiptOnly && isConnectionError(err))) return;
      why = err.message;
    } finally { underWay -= 1; }
    if (!kept.get(id)) return; // another tab on a browser without locks
    if (receiptOnly && answer?.conversationId) hooks.arrived?.(draft, answer.conversationId);
    else if (!receiptOnly && answer) hooks.sent(path, answer, draft);
    else hooks.back(draft, why);
    kept.set(id, null);
  }

  /** Finish interrupted sends at login. Without locks, wake once when the grace period ends. */
  async function resume(hooks) {
    pause();
    const current = generation;
    let earliest = Infinity;
    const entries = Object.entries(kept.all()).sort((a, b) => a[1]?.at - b[1]?.at);
    for (const [id, item] of entries) {
      if (current !== generation) return;
      if (!item?.draft?.key || !item.body || typeof item.path !== 'string' || !Number.isFinite(item.at)) continue;
      const due = item.at + ORPHAN_MS;
      if (!globalThis.navigator?.locks && due > Date.now()) {
        earliest = Math.min(earliest, due);
        continue;
      }
      await whileMine(id, () => current === generation && recover(id, hooks));
    }
    if (current === generation && earliest !== Infinity) {
      wake = setTimeout(() => resume(hooks), Math.max(0, earliest - Date.now()));
    }
  }

  return Object.assign(deliver, { resume, pause });
}
