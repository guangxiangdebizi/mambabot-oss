// 回复语言 (prefs.replyLanguage): the language an AI answers in unless its owner says otherwise. One
// preference for everything that tells an AI how to answer: the prompt of a reply, here and on
// another computer (runtimes.js), a side question (sidequestion.js), a conversation that goes on
// (live-rules.js), and what is written for the owner without being asked (memory-texts.js). The
// rest of the built-in prompt stays Chinese whichever is chosen. Pure text.
import { TRANSLATE_LANGS, langOf } from './translate-meta.js';

export const DEFAULT_LANGUAGE = 'zh-Hans';
/** 跟随我的消息: the language each message is written in. */
export const FOLLOW = 'follow';

export const isReplyLanguage = (value) => value === FOLLOW || Boolean(langOf(value));
/** The saved preference; without one, or with one this version does not know, the default. */
export const replyLanguage = (value) => (isReplyLanguage(value) ? value : DEFAULT_LANGUAGE);
/** [value, 中文名] of everything that can be chosen, the default first. */
export const REPLY_LANGUAGES = [
  [DEFAULT_LANGUAGE, langOf(DEFAULT_LANGUAGE)[1]], [FOLLOW, '跟随我的消息'],
  ...TRANSLATE_LANGS.filter(([code]) => code !== DEFAULT_LANGUAGE).map(([code, name]) => [code, name]),
];

// The instruction in the language it asks for. The prompt around it is Chinese and so are most
// messages, which pulls small models to Chinese. Asked in Chinese, Haiku 5.5 kept to the other
// language in 8 of 27 answers with a sentence that only named it and in 12 of 18 like this, and
// still wrote Chinese all 20 times its owner had asked for that. The rule beside the first message
// as well was kept to 27 times of 27, but 5 times of 6 against the owner's own words too: not done.
const IN_ITSELF = {
  en: 'Reply in English.', 'zh-Hant': '請用繁體中文回覆。', ja: '日本語で回答してください。', ko: '한국어로 답변하세요.', fr: 'Réponds en français.',
  de: 'Antworte auf Deutsch.', es: 'Responde en español.', pt: 'Responda em português.', ru: 'Отвечай на русском языке.',
};

// What a person asked for goes before a setting. The default does not say so and never has: it is
// the prompt everyone had before there was a choice, and it stays as it was, word for word.
const OWNER_FIRST = '所有者在消息、记忆、思维内核或 CLAUDE.md 里明确说了用哪种语言回复时，就用那种。';

/** The instruction itself. `verb` is left out where the sentence before it already says to answer. */
export function languageRule(value, { verb = '回复' } = {}) {
  const language = replyLanguage(value);
  if (language === DEFAULT_LANGUAGE) return `默认使用简体中文${verb}。`;
  if (language === FOLLOW) return `所有者的每条消息用什么语言写，就用什么语言回复（Reply in the language the owner's message is written in）；其中的代码、日志、引文和附件不算。${OWNER_FIRST}`;
  const [, name, english] = langOf(language);
  const [mostly, inEnglish] = language === 'zh-Hant' ? ['简体中文', 'Simplified Chinese'] : ['中文', 'Chinese'];
  return `默认使用${name}回复，不管所有者的消息是什么语言：用${mostly}写消息，不等于要求用${mostly}回复（By default reply in ${english}, whatever language the message is written in, ${inEnglish} too. ${IN_ITSELF[language]}）。${OWNER_FIRST}`;
}

/** The same for a conversation whose instructions still name another language. */
export const languageChange = (value) => `所有者在设置里改了回复语言，这个对话开头关于回复语言的说明作废。从这条消息起：${languageRule(value)}${replyLanguage(value) === DEFAULT_LANGUAGE ? OWNER_FIRST : ''}`;

/** The language as a word in a longer instruction (「用中文简述…」). */
export function languageWord(value) {
  const language = replyLanguage(value);
  return language === DEFAULT_LANGUAGE ? '中文' : language === FOLLOW ? '所有者所用的语言' : langOf(language)[1];
}
