// AI 自动生成会话标题 (src/chat-titles.js): its row in Settings › AI 服务与记忆, and the page with the
// switch and the account and model that make the titles. Every change is saved at once.
import { el } from './dom.js';
import { drillRow } from './drilldown.js';
import { callAccounts, modelChoice } from './model-choice.js';
import { toggleRow } from './settings-sections.js';
import { onPrefs } from './ui-prefs.js';

const NAME = 'AI 自动生成会话标题';
const ABOUT = '新对话发出第一条消息后，在后台用一个小模型给它起短标题。每个对话一次，多用少量 token；回复不用等它。';
const LIMITS = '只把第一条消息（很长时取开头和结尾）和附件的名字交给这个模型。你自己起的标题、定时任务和已有的对话不会改；没有生成出来时，标题保持原样。';

export function autoTitleRow(h, nav) {
  const reading = () => (h.prefs().autoTitle?.enabled ? '已开启' : '已关闭');
  const row = drillRow({ iconName: 'pencil', title: NAME, subtitle: '按第一条消息起个短标题', value: reading(), onClick: () => nav.openSub('auto-title') });
  row._cleanup = onPrefs(() => { row.querySelector('.dd-value').textContent = reading(); });
  return row;
}

export function autoTitlePage(section, h) {
  const page = el('div', 'set-stack');
  let stop = () => {};
  page._cleanup = () => stop();
  const load = async () => {
    page.replaceChildren(el('p', 'sheet-muted', '读取中…'));
    try {
      const data = await h.api('/api/chat-titles');
      if (page.isConnected) stop = fill(page, section, h, data);
    } catch (err) {
      if (err.status === 401) return;
      const again = el('button', 'btn btn-ghost', '重试');
      again.type = 'button';
      again.addEventListener('click', load);
      page.replaceChildren(el('p', 'set-warn', err.message), again);
    }
  };
  load();
  return page;
}

/** `suggestions`: the small model of each account; `last`: how the latest title went. Returns the way to stop. */
function fill(page, section, h, { suggestions, last }) {
  const accounts = callAccounts(h.runtimes());
  const usable = accounts.some((r) => r.available && suggestions[r.id]);
  const nobody = accounts.length ? `现在没有可用的账号${accounts[0].message ? `：${accounts[0].message}` : ''}` : '没有可用的账号：需要服务器上登录的 Claude、Codex 或 Antigravity';
  let saving = 0;
  let shown = null;

  const choice = modelChoice({ accounts, id: 'at', keepGone: true, suggest: (r) => suggestions[r.id], onChange: (value) => save(value) });
  const row = toggleRow(NAME, ABOUT, false, (on) => save(on ? { enabled: true, ...choice.value() } : { enabled: false }));
  const input = row.querySelector('input');
  const list = el('div', 'ui-toggle-list');
  list.append(row);
  const trouble = el('p', 'set-warn');
  trouble.setAttribute('role', 'status');
  const which = section('用哪个账号和模型');
  const fields = el('div', 'set-fields');
  fields.append(...choice.fields);
  which.append(fields, el('p', 'sheet-muted', LIMITS));

  function sync() {
    if (saving) return;
    const now = h.prefs().autoTitle || {};
    const key = JSON.stringify([now.runtime, now.model, now.effort]);
    if (key !== shown) { shown = key; choice.show(now.runtime ? now : null, h.defaultRuntime()); }
    which.hidden = !accounts.length && !now.runtime;
    input.checked = now.enabled === true;
    input.disabled = !now.enabled && !usable; // what is on can always be switched off
    row.classList.toggle('disabled', input.disabled);
    const rt = choice.account();
    trouble.textContent = input.disabled ? nobody : !now.enabled ? ''
      : choice.missing() ? '所选的账号或模型已经不在了，请重新选择。在那之前新对话沿用原来的标题。'
        : !rt?.available ? `${rt?.name || '所选账号'} 现在不可用${rt?.message ? `：${rt.message}` : ''}。在那之前新对话沿用原来的标题。`
          : last?.error ? `最近一次没有生成出来：${last.error}` : '';
    trouble.hidden = !trouble.textContent;
  }
  async function save(patch) {
    saving += 1;
    try {
      const { prefs } = await h.api('/api/prefs', { method: 'PUT', body: { autoTitle: patch } });
      h.setPrefs(prefs);
      last = null; // it was about what was set before
    } catch (err) {
      if (err.status !== 401) h.toast(err.message);
      shown = null; // back to what is saved
    } finally {
      saving -= 1;
      sync();
    }
  }

  sync();
  page.replaceChildren(list, trouble, which);
  return onPrefs(sync);
}
