// When the usage limit that stopped a reply resets, from what the service reports about its own
// plan. Each service's reader (account.js, codex-resets.js, gemini-protocol.js) describes a window
// the same way: `percent` used, `resetsAt`, `windowMins` (its length) and, where it counts some
// models only, `models` (their names).
const DAY_MINS = 24 * 60;

const countsFor = (limit, model) => !limit.models || !model || model === 'default'
  || limit.models.some((name) => name.toLowerCase().split(/\s+/).every((word) => model.toLowerCase().includes(word)));

/** The windows with nothing left for `model`; one that names no model counts for each. */
export const usedUp = (usage, model) => (usage?.limits || []).filter((l) => (l.exhausted ?? l.percent >= 100) && countsFor(l, model));

/**
 * When everything that stops `model` has reset. Null when nothing says so (no window is used up,
 * or one tells neither its length nor its reset) and when it is a matter of days: a window longer
 * than one is no wait for a scheduled task.
 */
export function limitReset(usage, model) {
  const times = usedUp(usage, model).map((l) => (l.windowMins <= DAY_MINS ? Date.parse(l.resetsAt || '') : NaN));
  if (!times.length || !times.every(Number.isFinite)) return null;
  return new Date(Math.round(Math.max(...times) / 60_000) * 60_000); // told as a clock time: to the minute
}
