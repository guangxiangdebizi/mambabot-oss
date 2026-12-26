// The light form of a conversation: what the list, the scheduled runs, the statistics and the
// memory distillation read. Nine tenths of a conversation is what its tools took in and gave
// back, which matters only once it is open. A light conversation answers who wrote what when,
// never what a tool returned, and it can neither be changed nor saved: `store.get(id)` gives
// the whole one.
const LIGHT = Symbol('light conversation');

export const isLight = (conv) => conv?.[LIGHT] === true;

/** What is left of a reply's part. What the owner added while it ran is their own words: kept. */
function lightPart(part) {
  if (part?.type === 'compact') return { type: part.type, state: part.state, trigger: part.trigger };
  if (part?.type === 'followup') return part;
  const { type, name, summary, state } = part || {};
  return {
    type, ...(name === undefined ? {} : { name }), ...(summary === undefined ? {} : { summary }), ...(state === undefined ? {} : { state }),
  };
}

/** A read-only copy of `conv`. It shares what it keeps with the original, so it costs little. */
export function lighten(conv) {
  if (isLight(conv)) return conv;
  const messages = conv.messages.map((m) => (m.role === 'assistant' ? { ...m, parts: (m.parts || []).map(lightPart) } : m));
  return Object.freeze({ ...conv, messages: Object.freeze(messages), [LIGHT]: true });
}
