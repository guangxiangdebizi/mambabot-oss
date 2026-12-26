// A change the page shows before the server has taken it. If that fails, what was there comes back,
// but only where the change still stands: not over a newer one, and never in another object than the
// one it was made in, whatever the page shows by then.

const pending = new WeakMap(); // owner -> Map(field -> { base, shown, queue })

/** Sets `owner[field]`; the answer decides with `taken` or `undo`. */
export function writeAhead(owner, field, value) {
  const fields = pending.get(owner) || pending.set(owner, new Map()).get(owner);
  let state = fields.get(field);
  // `base` is what the server has. Anything there that was not put there by a change under way came from it.
  if (!state || owner[field] !== state.shown) state = { base: owner[field], queue: [] };
  fields.set(field, state);
  const mine = { value };
  state.queue.push(mine);
  const show = () => { owner[field] = state.shown = state.queue.length ? state.queue.at(-1).value : state.base; };
  show();
  /** Takes this change off the queue; false when it is settled already, or something else stands there. */
  const settle = (upTo) => {
    const at = state.queue.indexOf(mine);
    if (at < 0) return false;
    state.queue.splice(upTo ? 0 : at, upTo ? at + 1 : 1);
    if (!state.queue.length && fields.get(field) === state) fields.delete(field);
    return fields.get(field) === state || !fields.has(field) ? owner[field] === state.shown : false;
  };
  return {
    /** The server has it, and with it nothing older; `now` is what it made of it. */
    taken(now = value) {
      if (state.queue.includes(mine)) state.base = now;
      if (settle(true)) show();
    },
    /** The server does not have it. True when this was what the page showed. */
    undo() {
      const newest = state.queue.at(-1) === mine;
      if (!settle(false)) return false;
      show();
      return newest;
    },
  };
}
