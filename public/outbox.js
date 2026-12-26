import { isConnectionError, reportLost, whenOnline } from './live.js';
import { untilAborted } from './request.js';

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
const kept = {
  all() { try { return JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {}; } catch { return {}; } },
  change(fn) {
    const all = kept.all();
    fn(all);
    try { if (Object.keys(all).length) localStorage.setItem(STORE_KEY, JSON.stringify(all)); else localStorage.removeItem(STORE_KEY); } catch { /* storage unavailable */ }
  },
};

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
   * @param o.clientId  of a send that is being finished
   */
  async function deliver(path, body, { signal, draft = null, clientId: given = null } = {}) {
    const key = JSON.stringify([path, body]);
    const known = unsure?.key === key && Date.now() - unsure.at < REMEMBER_MS ? unsure.clientId : null;
    const clientId = given || known || newId();
    if (draft) kept.change((all) => { all[clientId] = { path, body, draft, at: all[clientId]?.at || Date.now() }; });
    underWay += 1;
    let settled = true;
    try {
      // One an earlier page was sending is not asked about out of the blue: its text goes back.
      const res = await whileMine(clientId, () => attempt(path, body, clientId, key, signal, ask && !given));
      settled = res !== null; // another tab is at it, and keeps the record
      return res;
    } finally {
      underWay -= 1;
      // Answered, or handed back to whoever sent it. (A page that goes away gets here in neither case.)
      if (draft && settled) kept.change((all) => { delete all[clientId]; });
    }
  }

  /** Whether the server has a message with this id. */
  const arrived = async (clientId) => Boolean((await api(`/api/conversations/sent?clientId=${encodeURIComponent(clientId)}`)).conversationId);

  /**
   * Finishes what an earlier page was sending.
   * @param h.sent  (path, answer) once one has arrived
   * @param h.back  (draft, why) when it is not going to: its text belongs in its draft again
   */
  async function resume({ sent, back }) {
    for (const [clientId, { path, body, draft, at }] of Object.entries(kept.all())) {
      const age = Date.now() - at;
      if (!globalThis.navigator?.locks && age < ORPHAN_MS) continue;
      try {
        if (age > FINISH_MS) {
          const mine = await whileMine(clientId, async () => ({ there: await arrived(clientId) }));
          if (!mine) continue;
          kept.change((all) => { delete all[clientId]; });
          if (!mine.there) back(draft, '');
          continue;
        }
        const answer = await deliver(path, body, { draft, clientId });
        if (answer) sent(path, answer); // null: another tab has it
      } catch (err) {
        if (isConnectionError(err) && age > FINISH_MS) continue; // asked again next time
        kept.change((all) => { delete all[clientId]; });
        back(draft, err.message);
      }
    }
  }

  return Object.assign(deliver, { resume });
}
