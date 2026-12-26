// A JSON text with {{text}} in it, as sent to an agent on another platform (webhook-agents.js). It is
// filled in by value, never by joining strings: the message becomes a JSON string whatever quotes,
// line breaks or braces it holds, and the rest stays as it was typed, numbers digit for digit
// (an id of 19 digits does not fit a JavaScript number).
const SLOT = /\{\{\s*text\s*\}\}/g;
const STRING_OR_SLOT = /"(?:[^"\\]|\\.)*"|\{\{\s*text\s*\}\}/g;

/** The template as it is kept. {{text}} may be typed with or without quotes around it. */
export function cleanTemplate(raw) {
  const text = String(raw ?? '').replace(STRING_OR_SLOT, (t) => (t[0] === '"' ? t : '"{{text}}"')).trim();
  let slots = 0;
  try {
    JSON.parse(text, (_key, value) => {
      if (typeof value === 'string') slots += value.match(SLOT)?.length || 0;
      return value;
    });
  } catch { throw new Error('发送内容不是有效的 JSON：请检查英文引号、逗号和括号'); }
  if (!slots) throw new Error('发送内容里要有一处 {{text}}，发送时换成你写的话');
  return text;
}

export function fillTemplate(template, text) {
  return JSON.stringify(JSON.parse(template, (_key, value, { source }) => {
    if (typeof value === 'string') return value.replace(SLOT, () => text);
    return typeof value === 'number' ? JSON.rawJSON(source) : value;
  }));
}

/**
 * JSON another service sent, undefined when it is none. A number that would lose digits comes as
 * text; `onText` has its way with every text in it.
 */
export function parseExact(text, onText = (s) => s) {
  try {
    return JSON.parse(text, (_key, value, { source }) => (typeof value === 'string' ? onText(value)
      : typeof value === 'number' && String(value) !== source ? source : value));
  } catch { return undefined; }
}
