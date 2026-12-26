// 回复语言 (src/reply-language.js): the choice in Settings › AI 服务与记忆.
import { el } from './dom.js';
import { option } from './model-choice.js';
import { REPLY_LANGUAGES } from './translate-view.js';
import { onPrefs } from './ui-prefs.js';

export function replyLanguageSection(section, h) {
  const sec = section('回复语言');
  const sel = el('select', 'set-select');
  sel.id = 'reply-language';
  sel.setAttribute('aria-label', '回复语言');
  sel.append(...REPLY_LANGUAGES.map(([value, name]) => option(value, name)));
  const note = el('p', 'sheet-muted');
  let saving = 0;
  const sync = () => {
    if (saving) return;
    const { replyLanguage, translate } = h.prefs();
    sel.value = replyLanguage || REPLY_LANGUAGES[0][0];
    note.textContent = [
      sel.value === 'follow' ? '每条消息用什么语言写，就用什么语言回复。' : '所有 AI 默认用这种语言回复。',
      sel.value === 'follow' && translate?.runtime ? '开着「发送前翻译」的对话按译文的语言。' : '',
      '进行中的对话从下一条消息起生效。你在消息、记忆或规则里另有要求时，按你的要求。',
    ].join('');
  };
  sel.addEventListener('change', async () => {
    const name = sel.selectedOptions[0].textContent;
    saving += 1;
    try {
      const { prefs } = await h.api('/api/prefs', { method: 'PUT', body: { replyLanguage: sel.value } });
      h.setPrefs(prefs);
      h.toast(`回复语言：${name}`);
    } catch (err) {
      if (err.status !== 401) h.toast(err.message);
    } finally {
      saving -= 1;
      sync(); // after a failure: back to what is saved
    }
  });
  sync();
  sec.append(sel, note);
  sec._cleanup = onPrefs(sync);
  return sec;
}
