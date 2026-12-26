// Agents on other platforms that take one piece of work through a webhook, one entry per kind: what
// the owner is asked for, what is sent unless they change it, and what an answer means. The page, the
// runner and the scheduler know a kind only by its entry, so a new one is one entry here.
//
// What is said of 飞书 comes from the help pages in `docs` (read 2026-12-26). They describe a full
// answer for aily only; nothing here goes further than they do.

/**
 * How a reply can end when nobody here knows whether the work was done: the other side took it, or
 * may not even have it. Neither a success nor a failure, wherever those are counted or acted upon.
 */
export const OPEN_ENDS = ['submitted', 'unknown'];

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/* ---------- what an answer says ---------- */

const CODES = ['status_code', 'code', 'errcode'];
const WORDS = ['message', 'msg', 'errmsg', 'error', 'detail'];
const FINE = /^(ok|success|succeeded|accepted)$/i;

/** The other side's own words about what went wrong, or ''. */
export function wordsOf(json) {
  for (const o of [json?.data, json?.error, json]) {
    for (const key of WORDS) {
      const said = isObject(o) && typeof o[key] === 'string' ? o[key].trim() : '';
      if (said && !FINE.test(said)) return said;
    }
  }
  return '';
}

/** `{ status: 'error' }` when one of `parts` of an answer holds a code that is not `fine`, else null. */
function refusal(json, parts, fine) {
  for (const part of parts.filter(isObject)) {
    const key = CODES.find((k) => part[k] != null && part[k] !== '' && !fine(String(part[k])));
    if (key || part.success === false || part.ok === false) {
      return { status: 'error', said: wordsOf(json), code: key ? String(part[key]) : '' };
    }
  }
  return null;
}

const shown = (v) => (typeof v === 'string' ? v.trim() : isObject(v) || Array.isArray(v)
  ? `\`\`\`json\n${JSON.stringify(v, null, 2)}\n\`\`\`` : v == null ? '' : String(v));

/** The outputs of a finished run: one by itself, several each under its name. */
function outputsText(outputs) {
  const all = Object.entries(outputs).map(([name, value]) => [name, shown(value)]);
  if (all.length === 1 && all[0][1]) return all[0][1];
  return all.map(([name, value]) => `**${name}**：${value.includes('\n') ? '\n\n' : ''}${value || '（空）'}`).join('\n\n');
}

/**
 * aily: `data.data` is what the end node put out when the trigger answers in step (同步响应), and the
 * id of the task as a string when it answers at once (异步响应).
 */
function readAily({ json }) {
  if (!isObject(json)) return { status: 'submitted' };
  const no = refusal(json, [json.data, json], (code) => code === '0');
  if (no) return no;
  const out = isObject(json.data) ? json.data.data : null;
  if (isObject(out) && Object.keys(out).length) return { status: 'done', text: outputsText(out) };
  return typeof out === 'string' && out ? { status: 'submitted', taskId: out } : { status: 'submitted' };
}

/**
 * A service that says no more than that it took the request. Its codes are its own: 0 and those of
 * HTTP count as fine, words are not judged. What it says beyond a receipt is shown as it came.
 */
function readReceipt({ json, text }) {
  if (json === undefined) {
    const said = text.trim();
    return { status: 'submitted', ...(said && !FINE.test(said) && !said.startsWith('<') ? { text: said } : {}) };
  }
  if (!isObject(json)) return { status: 'submitted', ...(shown(json) ? { text: shown(json) } : {}) };
  const no = refusal(json, [json], (code) => /^(0+|2\d\d)$/.test(code) || !/^-?\d+$/.test(code));
  if (no) return no;
  return { status: 'submitted', ...(Object.entries(json).some(tellsMore) ? { text: shown(json) } : {}) };
}

/** Whether a field of an answer is more than "taken": not a code, a word like success, or nothing. */
function tellsMore([key, value]) {
  if ([...CODES, 'success', 'ok'].includes(key) || value == null || value === '') return false;
  return typeof value === 'object' ? Object.keys(value).length > 0 : !FINE.test(String(value).trim());
}

/* ---------- the kinds ---------- */

/**
 * `platform` begins the name in every list; `results` is the place to see what became of a piece of
 * work and `setup` the one that shows address and token, both as in 「到…看」; `token` is 'required' or
 * 'optional'. For an answer with a 2xx `read({ json, text })` gives { status: 'done', text },
 * { status: 'submitted', taskId, text } or { status: 'error', said, code }.
 */
export const AGENT_KINDS = [
  {
    id: 'aily', platform: '飞书', name: '飞书 aily 智能体', results: '飞书', setup: '触发器的设置页',
    about: '用自定义触发器启动，能直接拿到结果',
    docs: 'https://aily.feishu.cn/hc/1u7kleqg/x7vl16zz',
    steps: [
      '在 aily 里给智能体加一个「自定义触发器（webhook）」，把它的 Webhook 地址和 Bearer Token 填到下面。',
      '在触发器的「输出设置」里定义一个接收文字的参数。下面的发送内容按 input 写，参数叫别的名字就改成一样的。',
      '「响应方式」选同步响应，结果会直接显示在对话里，飞书最多等 30 秒；选异步响应，这里只显示已提交，结果在飞书看。',
    ],
    token: 'required', body: '{"input": "{{text}}"}', read: readAily,
  },
  {
    id: 'coworker', platform: '飞书', name: '豆包工作 AI 同事', results: '飞书里收结果的会话', setup: '自动任务的编辑页',
    about: '触发它的一个自动任务，结果发到飞书会话',
    docs: 'https://www.feishu.cn/hc/zh-CN/articles/686845548469',
    steps: [
      '在 AI 同事的「管理后台 › 自动任务」里新建任务，选 Webhook，设好发送对象和提示词，点创建。',
      '打开这个任务的「编辑任务」页，复制 Webhook 地址填到下面。',
      '把同一页的请求体示例粘贴到「发送内容」，再点选哪一项换成你写的话。',
    ],
    token: 'optional', body: '', read: readReceipt,
  },
  {
    id: 'custom', platform: 'Webhook', name: '其他 Webhook 服务', results: '对方那边', setup: '对方后台',
    about: '任何能用 HTTPS 地址触发的服务',
    docs: '',
    steps: [
      '在对方服务里找到触发用的 Webhook 地址，填到下面。',
      '对方要求令牌就填上，发送时放在请求头 Authorization: Bearer 里。',
      '按对方的说明写好发送内容，再点选哪一项换成你写的话。',
    ],
    token: 'optional', body: '{"text": "{{text}}"}', read: readReceipt,
  },
];

export const agentKind = (id) => AGENT_KINDS.find((k) => k.id === id) || null;

/** What the settings page is told about the kinds. */
export const kindViews = () => AGENT_KINDS.map(({ read, ...rest }) => rest);
