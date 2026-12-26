// Addresses of places in the page that are no conversation: `#~usage/<runtime id>` opens 额度与用量 on
// that service. Notifications lead there (src/notify.js); a conversation's id never starts with `~`.
const PLACE = /^#?~(\w+)\/(.*)$/;
const OPENERS = {};

/** @param openers  page name -> (what follows it in the address) */
export function initPlaces(openers) { Object.assign(OPENERS, openers); }

/** Opens the place `address` names; false when it names none. */
export function openPlace(address) {
  const [, page, rest] = PLACE.exec(address || '') || [];
  if (!OPENERS[page]) return false;
  let what = null;
  try { what = decodeURIComponent(rest) || null; } catch { /* the page itself will do */ }
  OPENERS[page](what);
  return true;
}
