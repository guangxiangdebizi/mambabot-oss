// V8 can keep a slice as a view of the entire string. A short tool result or search
// snippet may then pin megabytes for as long as the conversation stays open.
// Copy only a shortened result, preserving UTF-16 code units even at a split pair.
export function textSlice(text, start, end) {
  const part = text.slice(start, end);
  return part.length === text.length ? text : structuredClone(part);
}

const TOOL_LIMIT = 16000;
export const clipText = (value, limit = TOOL_LIMIT) => textSlice(String(value ?? ''), 0, limit);

// Output deltas keep coming after the preview is full. Only the final item replaces it.
export function appendToolText(previous, delta) {
  const room = TOOL_LIMIT - previous.length;
  if (room <= 0) return previous.length === TOOL_LIMIT ? previous : clipText(previous);
  return previous + textSlice(String(delta), 0, room);
}
