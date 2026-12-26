// 语音输入 (voice.js, src/hearing.js): its row in Settings › AI 服务与记忆, and the page with the way
// to listen and who writes a recording down. Every change is saved at once.
import { el } from './dom.js';
import { drillRow } from './drilldown.js';
import { callAccounts, modelChoice } from './model-choice.js';
import { segControl } from './settings-sections.js';
import { onPrefs } from './ui-prefs.js';

const WAYS = [
  ['auto', '自动', '先用浏览器自带的识别，边说边出字。它在这台设备上用不了时，改为录音，说完由服务器转成文字。'],
  ['browser', '浏览器识别', '只用浏览器自带的识别，边说边出字。用不了时会说明原因。'],
  ['server', '录音转文字', '每次都录音，说完由服务器转成文字。中英文混说、专业词多时通常更准，但说完要等几秒到十几秒。'],
];
const NOBODY = '服务器上还没有能听录音的服务。登录 Antigravity，或在服务器上配置语音服务（AW_STT_URL）后就能用。';
const KEPT = '录音只用来转成文字，转完就从服务器上删掉。';

const wayOf = (h) => WAYS.find(([way]) => way === h.prefs().voice?.by) || WAYS[0];

export function voiceRow(h, nav) {
  const row = drillRow({ iconName: 'mic', title: '语音输入', subtitle: '由浏览器识别，或录音后转成文字', value: wayOf(h)[1], onClick: () => nav.openSub('voice') });
  row._cleanup = onPrefs(() => { row.querySelector('.dd-value').textContent = wayOf(h)[1]; });
  return row;
}

export function voicePage(section, h) {
  const page = el('div', 'set-stack');
  let stop = () => {};
  page._cleanup = () => stop();
  const load = async () => {
    page.replaceChildren(el('p', 'sheet-muted', '读取中…'));
    try {
      const data = await h.api('/api/voice');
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

/** `service`: the speech service set up on the server; `suggestions`: a model for each account that can listen; `last`: how the latest recording went. */
function fill(page, section, h, { service, suggestions, last }) {
  const accounts = callAccounts(h.runtimes()).filter((r) => suggestions[r.id]);
  let saving = 0;
  let shown = null;

  const how = section('识别方式');
  const about = el('p', 'sheet-muted');
  const ways = el('div');
  how.append(ways, about);
  const who = section('录音由谁转成文字');
  const choice = modelChoice({ accounts, id: 'vo', keepGone: true, suggest: (r) => suggestions[r.id], onChange: (value) => save(value) });
  const fields = el('div', 'set-fields');
  fields.append(...choice.fields);
  const trouble = el('p', 'set-warn');
  trouble.setAttribute('role', 'status');
  const note = el('p', 'sheet-muted');
  who.append(fields, trouble, note);

  function sync() {
    if (saving) return;
    const now = h.prefs().voice || {};
    const [way, , text] = wayOf(h);
    const key = JSON.stringify([way, now.runtime, now.model, now.effort]);
    if (key !== shown) {
      shown = key;
      ways.replaceChildren(segControl(WAYS.map(([v, label]) => [v, label]), way, '识别方式', (by) => save({ by })));
      choice.show(now.runtime ? now : null);
    }
    about.textContent = text;
    const byService = Boolean(service && !now.runtime);
    fields.hidden = byService || (!accounts.length && !now.runtime);
    const rt = choice.account();
    trouble.textContent = byService ? '' : !accounts.length && !now.runtime ? NOBODY
      : choice.missing() ? '所选的账号或模型已经不在了，请重新选择。'
        : !rt?.available ? `${rt?.name || '所选账号'} 现在不可用${rt?.message ? `：${rt.message}` : ''}` : '';
    if (!trouble.textContent && last?.error) trouble.textContent = `最近一次没有转成文字：${last.error}`;
    trouble.hidden = !trouble.textContent;
    note.textContent = byService ? `由服务器上配置的语音服务（${service}）来转。${KEPT}` : fields.hidden ? '' : KEPT;
  }
  async function save(patch) {
    saving += 1;
    try {
      const { prefs } = await h.api('/api/prefs', { method: 'PUT', body: { voice: patch } });
      h.setPrefs(prefs);
      if (!patch.by) last = null; // it was about what was set before
    } catch (err) {
      if (err.status !== 401) h.toast(err.message);
      shown = null; // back to what is saved
    } finally {
      saving -= 1;
      sync();
    }
  }

  sync();
  page.replaceChildren(how, who);
  return onPrefs(sync);
}
