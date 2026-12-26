// What MambaBot writes into the shared memory on its own: the two cards it distils from recent chats
// (memory-distill.js) and the line that closes MEMORY.md (memory-store.js). They follow 回复语言
// (reply-language.js): Chinese for both kinds of Chinese and for 跟随我的消息, as there is no message
// to follow here, and English for every other language.
import { FOLLOW, replyLanguage } from './reply-language.js';

const ZH = {
  questionsTitle: '近期用户提问与偏好蒸馏',
  window: (from, to, chats, turns) => `> 自动蒸馏窗口：${from} ~ ${to} · 扫描 ${chats} 个对话 / ${turns} 条提问`,
  preferences: '### 近期明确提到的偏好与要求',
  preference: (text, chat) => `- ${text}（来源：${chat}）`,
  questions: '### 近期关注与高频提问摘要',
  question: (service, chat, text) => `- **[${service}] ${chat}**：${text}`,
  noQuestions: '- 当前窗口内暂无新的实质提问。',
  pulseTitle: '跨模型工作脉络与项目摘要',
  updated: (at, chats) => `> 更新时间：${at} UTC · 活跃对话 ${chats} 个`,
  services: (list) => `- **跨模型/厂商使用分布**：${list.join('、') || '暂无'}`,
  projects: (list) => `- **近期活跃项目**：${list.map(({ name, count }) => `${name}（${count}）`).join('、')}`,
  hint: '- **协作提示**：多端或切换 AI 厂商时可先查阅 `distilled-user-questions` 与相关项目卡片，保持上下文连贯。',
  untitled: '未命名对话',
  code: '[代码片段]',
  older: (n) => `- 另有 ${n} 篇较早的记忆没有列出：用 memory_search 查，或在这个目录里搜索`,
};

const EN = {
  questionsTitle: 'Recent questions and preferences (distilled)',
  window: (from, to, chats, turns) => `> Distilled from ${from} to ${to} · ${chats} chats, ${turns} messages`,
  preferences: '### Preferences and requests stated recently',
  preference: (text, chat) => `- ${text} (from: ${chat})`,
  questions: '### Recent topics and questions',
  question: (service, chat, text) => `- **[${service}] ${chat}**: ${text}`,
  noQuestions: '- No new questions in this period.',
  pulseTitle: 'Work across AI services and projects (distilled)',
  updated: (at, chats) => `> Updated ${at} UTC · ${chats} active chats`,
  services: (list) => `- **AI services used**: ${list.join(', ') || 'none'}`,
  projects: (list) => `- **Active projects**: ${list.map(({ name, count }) => `${name} (${count})`).join(', ')}`,
  hint: '- **Hint**: on another device or AI service, read `distilled-user-questions` and the project cards first to pick up the context.',
  untitled: 'Untitled chat',
  code: '[code]',
  older: (n) => `- ${n} older notes are not listed: use memory_search, or search in this directory`,
};

export const memoryTexts = (language) => (['zh-Hans', 'zh-Hant', FOLLOW].includes(replyLanguage(language)) ? ZH : EN);

/** Whether a card still has the title it was given, in whichever language: another one is the owner's. */
export const isOwnTitle = (key, title) => [ZH, EN].some((t) => t[key] === title);
