// One piece of work handed to an agent on another platform, and what can be said of it afterwards.
// Never more than is known: a request that left and got no answer may have arrived or not, and one
// that was taken is not done. Nothing here sends twice.
import { agentKind, wordsOf } from './agent-kinds.js';
import { fillTemplate, parseExact } from './json-template.js';
import { publicPost } from './public-post.js';

// An answer is text for one chat message, and it is held in memory while it is read: 1 MB is some
// 300,000 Chinese characters. More than that is a file or a stream without an end; whoever has an
// agent that writes more sets AW_AGENT_ANSWER_MB.
export const MAX_ANSWER_BYTES = 1024 * 1024;
// The start of an error says what it is about; what follows is often a whole page.
const SAID_CHARS = 300;

// By HTTP status, the first that fits; `fix` when the owner's own settings are what has to change.
const ERRORS = [
  { of: (s) => s === 401 || s === 403, fix: true, say: (s, { setup }) => `授权已失效（${s}）：对方不接受现在的地址或令牌。到${setup}重新复制，在设置里更新后再发。` },
  { of: (s) => s === 429, say: (s) => `对方说请求太多，或额度用完了（${s}）。过一会儿再发，或到对方后台看看额度。` },
  { of: (s) => s === 404 || s === 410, fix: true, say: (s, { setup }) => `这个地址已经失效（${s}）。到${setup}重新复制，在设置里更新后再发。` },
  { of: (s) => s >= 300 && s < 400, fix: true, say: (s, { setup }) => `对方要求改用别的地址（${s}），没有跟过去。到${setup}重新复制，在设置里更新后再发。` },
  { of: (s) => s >= 500, say: (s, { results }) => `对方出错了（${s}），不确定有没有执行。再发之前，先到${results}看一眼。` },
  { of: () => true, fix: true, say: (s) => `对方不接受这次的内容（${s}）。检查设置里的发送内容，字段名要和对方定义的一样。` },
];

const clip = (text) => ([...text].length > SAID_CHARS ? `${[...text].slice(0, SAID_CHARS).join('')}…` : text);

/** Takes the address and the token out of what the other side says: neither may end up in a chat. */
export function scrubber({ url, token }) {
  const { href, pathname, search } = new URL(url);
  const steps = pathname.split('/').filter(Boolean);
  const plain = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  // The last step of the path and what is in the query are the secret of most webhooks; of the
  // others, those that are no ordinary words.
  const secrets = [token, href, pathname + search, pathname, steps.at(-1), ...search.slice(1).split('&').map((s) => s.slice(s.indexOf('=') + 1)),
    ...steps.filter((s) => s.length >= 8 && !/^[a-z_-]+$/.test(s))].flatMap((s) => (s ? [s, plain(s)] : []));
  const found = [...new Set(secrets)].filter((s) => s.length > 3).sort((a, b) => b.length - a.length);
  return (text) => found.reduce((out, s) => out.replaceAll(s, '•••'), text);
}

/** What an answer means: { status, note, text, taskId, fix }, `note` in words for the owner. */
export function readAnswer(target, { status, body, cut = false }) {
  const kind = agentKind(target.kind);
  const scrub = scrubber(target);
  const text = scrub(body);
  const json = parseExact(body, scrub);
  if (status < 200 || status >= 300) {
    const said = clip(json === undefined ? (/^\s*</.test(text) ? '' : text.trim()) : wordsOf(json));
    const { fix, say } = ERRORS.find((e) => e.of(status));
    return { status: 'error', note: `${say(status, kind)}${said ? `对方说：${said}` : ''}`, ...(fix ? { fix } : {}) };
  }
  const out = cut ? { status: 'submitted' } : kind.read({ json, text });
  if (out.status === 'done') return { status: 'done', text: scrub(out.text) };
  if (out.status === 'error') {
    return { status: 'error', fix: true, note: `对方返回失败${out.said ? `：${clip(out.said)}` : ''}${out.code ? `（代码 ${out.code}）` : ''}` };
  }
  return {
    status: 'submitted', note: `对方已收下。有没有做完、结果是什么，要到${kind.results}看。${cut ? '返回的内容太长，没有显示。' : ''}`,
    ...(out.taskId ? { taskId: out.taskId } : {}), ...(out.text ? { text: scrub(out.text) } : {}),
  };
}

/** Why a request never left, by what the connection said. */
function unsent(err, seconds) {
  const code = err.code || '';
  const why = code === 'NOT_PUBLIC' ? '这个地址指向内网或本机，只能发到公网地址'
    : seconds ? `等了 ${seconds} 秒还没连上对方`
      : code === 'ENOTFOUND' || code === 'EAI_AGAIN' ? '找不到这个地址的服务器'
        : /CERT|SSL|TLS|SIGNED|VERIFY/.test(code) ? '对方的安全证书没有通过检查' : '连不上对方';
  return `没有发出去：${why}。`;
}

const look = (target) => `先到${agentKind(target.kind).results}看一眼，没有收到再重新发送。`;
/** What is said of a request that left when the server went away before the answer. */
export const lostToRestart = (target) => `发出后服务重启了，没有等到回应，不确定对方有没有收到。${look(target)}`;
export const UNSENT_BY_RESTART = '服务重启了，这条没有发出去。';

async function readAll(res, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > maxBytes) { res.destroy(); return { body: '', cut: true }; }
    chunks.push(chunk);
  }
  return { body: Buffer.concat(chunks).toString('utf8') };
}

/**
 * Sends `text` to `target` and waits as long as the target says. Resolves to what became of it, also
 * when it failed; status 'stopped' when `stop` went off, 'unknown' when it may have arrived, and
 * `unsent` when it cannot have. `stop.reason` 'restart' means this server is going away, not that the
 * owner stopped it.
 */
export async function callAgent(target, text, { stop = null, maxBytes = MAX_ANSWER_BYTES, transport = {} } = {}) {
  const ctl = new AbortController();
  let late = false;
  const timer = setTimeout(() => { late = true; ctl.abort(); }, target.waitSec * 1000);
  const onStop = () => ctl.abort();
  if (stop?.aborted) onStop(); else stop?.addEventListener('abort', onStop, { once: true });
  let sent = false;
  try {
    const res = await publicPost({
      ...transport, url: target.url, signal: ctl.signal, body: fillTemplate(target.body, text),
      headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}) },
    });
    sent = true;
    return readAnswer(target, { status: res.statusCode, ...await readAll(res, maxBytes) });
  } catch (err) {
    sent ||= Boolean(err.sent);
    const restart = stop?.reason === 'restart';
    if (stop?.aborted && !restart) return sent ? { status: 'stopped', note: '对方可能已经收到，那边的执行这里停不了。' } : { status: 'stopped', note: '这条没有发出去。', unsent: true };
    if (!sent) return { status: restart ? 'interrupted' : 'error', note: restart ? UNSENT_BY_RESTART : unsent(err, late ? target.waitSec : 0), unsent: true };
    if (restart) return { status: 'unknown', note: lostToRestart(target) };
    return { status: 'unknown', note: `${late ? `等了 ${target.waitSec} 秒没有等到回应` : '连接断了，没有等到回应'}，不确定对方有没有收到。${look(target)}` };
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener('abort', onStop);
  }
}
