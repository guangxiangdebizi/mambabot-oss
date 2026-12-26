// How a translated message reads (发送前翻译): the owner's own words, with what was actually sent
// one tap away. The language lists match src/translate-meta.js and src/reply-language.js.
import { el } from './dom.js';

export const TRANSLATE_LANGS = [
  ['en', '英语'], ['zh-Hans', '简体中文'], ['zh-Hant', '繁体中文'], ['ja', '日语'], ['ko', '韩语'],
  ['fr', '法语'], ['de', '德语'], ['es', '西班牙语'], ['pt', '葡萄牙语'], ['ru', '俄语'],
];
/** [value, 名称] of what 回复语言 can be (reply-language.js), the default first. */
export const REPLY_LANGUAGES = [['zh-Hans', '简体中文'], ['follow', '跟随我的消息'], ...TRANSLATE_LANGS.filter(([code]) => code !== 'zh-Hans')];
export const langName = (code) => TRANSLATE_LANGS.find(([c]) => c === code)?.[1] || code;

/** The words of a message or follow-up as written; `sent` when it was not translated. */
export const ownText = (holder, sent) => holder?.translation?.original ?? sent;

const openNotes = new Set(); // messages are redrawn: what was opened stays open

export function sentNote(holder, sent) {
  const box = el('details', 'tr-sent');
  const key = `${holder.id}`;
  box.open = openNotes.has(key);
  box.addEventListener('toggle', () => { if (box.open) openNotes.add(key); else openNotes.delete(key); });
  const head = el('summary', 'tr-sent-head', `已译为${langName(holder.translation.lang)} · 查看发出的内容`);
  head.dataset.focusKey = `${key}-translated`;
  box.append(head, el('div', 'tr-sent-text', sent));
  return box;
}
