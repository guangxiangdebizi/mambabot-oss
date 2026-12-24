// What a translated message carries (发送前翻译, translate.js). A message's `parts` text is what
// the AI was actually sent, so history, regenerate and handoff need nothing special; the owner's
// own words are kept beside it as `translation.original`, and everything a person reads uses those.
// Pure data, no imports.

/** [code, 中文名, English name]. The first one is the default target. */
export const TRANSLATE_LANGS = [
  ['en', '英语', 'English'],
  ['zh-Hans', '简体中文', 'Simplified Chinese'],
  ['zh-Hant', '繁体中文', 'Traditional Chinese'],
  ['ja', '日语', 'Japanese'],
  ['ko', '韩语', 'Korean'],
  ['fr', '法语', 'French'],
  ['de', '德语', 'German'],
  ['es', '西班牙语', 'Spanish'],
  ['pt', '葡萄牙语', 'Portuguese'],
  ['ru', '俄语', 'Russian'],
];

export const langOf = (code) => TRANSLATE_LANGS.find(([c]) => c === code) || null;

const short = (v) => (typeof v === 'string' && v && v.length <= 200 ? v : null);

/** `body.translation` as the page sends it, checked; null when the message was not translated. */
export function readTranslation(body, text, maxLength) {
  const t = body?.translation;
  if (!t || typeof t !== 'object' || !text) return null;
  const original = typeof t.original === 'string' ? t.original.trim() : '';
  if (!original || original.length > maxLength || !langOf(t.lang)) return null;
  const extra = Object.fromEntries(['runtime', 'model', 'effort'].map((k) => [k, short(t[k])]).filter(([, v]) => v));
  return { original, lang: t.lang, ...extra };
}

/** `message` as its author wrote it: a translated user message or follow-up shows the original. */
export function ownParts(message) {
  const parts = message?.parts || [];
  if (!message?.translation && !parts.some((p) => p.translation)) return parts;
  return parts.map((p) => {
    const original = p.type === 'text' ? message.translation?.original : p.type === 'followup' ? p.translation?.original : null;
    return original ? { ...p, text: original } : p;
  });
}
