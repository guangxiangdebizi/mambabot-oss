// The owner's agents on other platforms: one of 飞书 aily, an AI coworker of 豆包工作, anything that
// takes work through a webhook (agent-kinds.js). Each is a service of its own, `webhook:<id>`, in every
// list, so a chat and a scheduled task keep theirs whatever is added or changed later.
//
// Whoever has the address and the token can make the agent work, so they are kept like a password:
// in <configDir>/webhook-agents.json (mode 600), outside the data backup and the snapshots. Only `get`
// hands them out, for the call itself (agent-runner.js). Everything else reads `view`.
import { randomBytes, randomUUID } from 'node:crypto';
import { rename } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { agentKind } from './agent-kinds.js';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { cleanTemplate } from './json-template.js';
import { publicHttps } from './public-post.js';
import { AGENT_PROVIDER, runtimeId } from './runtimes.js';

export const AGENTS_FILE = 'webhook-agents.json';
// 飞书 answers in step for at most 30 s (its help page); the rest is for the way there and back.
export const WAIT_SEC = 45;
// setTimeout holds no more than 24 days; a day is past anything a connection stays open for.
const MAX_WAIT_SEC = 86400;

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const labelOf = (a) => [agentKind(a.kind).platform, a.org, a.name].filter(Boolean).join(' · ');

/** One line of a name. 「·」 separates the parts of a service's name. */
function line(value, what) {
  const text = String(value ?? '').replace(/[\s·]+/g, ' ').trim();
  if ([...text].length > 40) throw bad(`${what}最多 40 个字`);
  return text;
}

function cleanLink(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  let url;
  try { url = new URL(text); } catch { throw bad('看结果的链接不是有效的网址'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw bad('看结果的链接要以 https:// 开头');
  return url.href;
}

/** An agent from what the form sent. An empty address or token means the one that is kept already. */
function clean(input, now, others) {
  const kind = agentKind(now?.kind || input.kind);
  if (!kind) throw bad('请选择智能体的类型');
  const has = (key) => input[key] !== undefined;
  const next = {
    kind: kind.id, org: has('org') ? line(input.org, '组织名') : now?.org || '', name: has('name') ? line(input.name, '名称') : now?.name || '',
    link: has('link') ? cleanLink(input.link) : now?.link || '', url: now?.url || '', token: now?.token || '',
  };
  if (!next.name) throw bad('请填写名称');
  if (others.some((o) => labelOf(o) === labelOf(next))) throw bad(`已经有「${labelOf(next)}」了，请换个名称或组织`);
  const url = String(input.url ?? '').trim();
  if (url) { try { next.url = publicHttps(url); } catch (err) { throw bad(err.message); } }
  if (!next.url) throw bad('请填写 Webhook 地址');
  const token = String(input.token ?? '').trim().replace(/^Bearer\s+/i, '');
  if (input.token === null) next.token = '';
  // Otherwise a changed address would be a way to read the token that the page never shows.
  else if (!token && next.token && new URL(next.url).host !== new URL(now.url).host) throw bad('地址换了服务器，请把令牌也重新填一次');
  else if (token && !/^[!-~]{1,4096}$/.test(token)) throw bad('令牌里有不能用的字符，请重新复制');
  else if (token) next.token = token;
  if (!next.token && kind.token === 'required') throw bad('请填写令牌（Bearer Token）');
  try { next.body = cleanTemplate(input.body ?? now?.body ?? kind.body); } catch (err) { throw bad(err.message); }
  next.waitSec = Math.round(Number(input.waitSec || now?.waitSec || WAIT_SEC));
  if (!(next.waitSec >= 1 && next.waitSec <= MAX_WAIT_SEC)) throw bad(`等待时间请填 1 到 ${MAX_WAIT_SEC} 秒`);
  return next;
}

export class WebhookAgents {
  #items = [];
  #tail = Promise.resolve();
  #locked = false;

  constructor(configDir, { log = console } = {}) {
    this.path = join(configDir, AGENTS_FILE);
    this.log = log;
    /** What the file that could not be read is called now, for the owner to be told. */
    this.damaged = null;
  }

  /** A file that cannot be read keeps nobody from the rest of the app: it is set aside, never written over. */
  async load() {
    try {
      const saved = await readJson(this.path, null);
      this.#items = Array.isArray(saved?.agents) ? saved.agents : [];
    } catch (err) {
      const aside = `${this.path}.damaged-${new Date().toISOString().replace(/[:.]/g, '')}`;
      this.#locked = await rename(this.path, aside).then(() => false, () => true);
      this.damaged = basename(this.#locked ? this.path : aside);
      // The name of the error only: its words quote the file, and the file holds secrets.
      this.log.warn(`外部智能体的设置读不出来（${err.name}）：${this.damaged}`);
    }
    return this;
  }

  // An agent of a kind this version does not know (yet) is kept in the file and not offered.
  #known() { return this.#items.filter((a) => agentKind(a.kind)); }

  /** With address and token: for the call only. */
  get(id) { return (id && this.#known().find((a) => a.id === id)) || null; }

  /** What may be shown and kept elsewhere. */
  view(id) {
    const a = this.get(id);
    if (!a) return null;
    const { platform, name: kindName } = agentKind(a.kind);
    return {
      id: a.id, runtime: runtimeId(AGENT_PROVIDER, a.id), kind: a.kind, kindName, platform, org: a.org, name: a.name, label: labelOf(a),
      host: new URL(a.url).host, hasToken: Boolean(a.token), body: a.body, link: a.link, waitSec: a.waitSec, rev: a.rev,
    };
  }

  list() { return this.#known().map((a) => this.view(a.id)); }

  /** As ModelCatalog knows a service. Its one model is the agent itself: a removed one matches no other. */
  service(id) {
    const a = this.get(id);
    return a && {
      models: [{ value: a.id, resolvedModel: a.id, displayName: a.name, description: '', efforts: [] }],
      defaultModel: a.id, availability: { state: 'ready', message: '' }, refresh: async () => {},
    };
  }

  #change(fn) {
    const done = this.#tail.then(async () => {
      if (this.#locked) throw bad(`服务器上的 ${AGENTS_FILE} 读不出来，请先检查这个文件`);
      const items = fn(this.#items);
      await writeJsonAtomic(this.path, { version: 1, agents: items });
      this.#items = items;
    });
    this.#tail = done.catch(() => {});
    return done;
  }

  async add(input) {
    const id = randomUUID();
    await this.#change((items) => [...items, { id, ...clean(input, null, this.#known()), rev: randomBytes(4).toString('hex') }]);
    return this.view(id);
  }

  async update(id, input) {
    if (!this.get(id)) return null;
    await this.#change((items) => items.map((a) => {
      if (a.id !== id) return a;
      const next = clean(input, a, this.#known().filter((o) => o.id !== id));
      // `rev` names what a chat agreed to without being asked again (routes-chat.js): where it goes and in what shape.
      const same = next.url === a.url && next.body === a.body;
      return { ...a, ...next, rev: same ? a.rev : randomBytes(4).toString('hex') };
    }));
    return this.view(id);
  }

  async remove(id) {
    if (!this.get(id)) return false;
    await this.#change((items) => items.filter((a) => a.id !== id));
    return true;
  }
}
