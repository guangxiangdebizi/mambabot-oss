// The owner's agents on other platforms (webhook-agents.js), as Settings adds and changes them:
//   GET    /api/webhook-agents            what there is and what uses it, and what each kind asks for
//   POST   /api/webhook-agents            { kind, org, name, url, token, body, link, waitSec }
//   PATCH  /api/webhook-agents/<id>       the same; an empty address or token stays, `token: null` removes it
//   DELETE /api/webhook-agents/<id>
//   POST   /api/webhook-agents/<id>/test  { text }: really sent; what became of it is in the next GET
// Address and token go in here and never come out.
import { callAgent } from './agent-call.js';
import { kindViews } from './agent-kinds.js';
import { HttpError, readBody, sendJson } from './http.js';
import { AGENT_PROVIDER, runtimeId } from './runtimes.js';
import { ID_RE } from './store.js';

export const AGENTS_PATH = /^\/api\/webhook-agents(?:\/([^/]+)(?:\/(test))?)?$/;

export function createWebhookAgentRoutes({ agents, store, scheduler, events, log, call = {} }) {
  const tests = new Map(); // agent id -> { at, running } or { at, status, note, text, taskId }, gone at a restart
  const halt = new AbortController();

  /** What would be left without its service: chats that go on with it, and tasks that run on it. */
  function usesOf(id) {
    const on = (s) => s?.provider === AGENT_PROVIDER && s.account === id;
    return {
      chats: store.list().filter((c) => on(c.settings) && !c.archived).length,
      tasks: scheduler.tasks.filter((t) => on(t) || t.fallback?.runtime === runtimeId(AGENT_PROVIDER, id)).map((t) => t.name),
    };
  }

  const view = () => ({
    agents: agents.list().map((a) => ({ ...a, uses: usesOf(a.id), test: tests.get(a.id) || null })),
    kinds: kindViews(), damaged: agents.damaged,
  });

  /** One that says what is wrong with the form says it to the owner. */
  const checked = async (work) => {
    try { return await work; } catch (err) { throw err.status ? new HttpError(err.status, err.message) : err; }
  };

  function test(id, text) {
    if (tests.get(id)?.running) throw new HttpError(409, '上一条测试还在等回应');
    const at = new Date().toISOString();
    tests.set(id, { at, running: true });
    callAgent(agents.get(id), text, { stop: halt.signal, ...call }).then((out) => {
      if (tests.has(id)) tests.set(id, { at, ...out });
      log.info(`外部智能体测试 agent=${id} ${out.status}`);
    });
  }

  async function api(req, res, path, method) {
    const [, id, action] = AGENTS_PATH.exec(path);
    if (!id) {
      if (method === 'GET') return sendJson(res, 200, view());
      if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
      const agent = await checked(agents.add(await readBody(req)));
      log.info(`已添加外部智能体 ${agent.label}`);
      events.emit('models', { agents: true });
      return sendJson(res, 201, { agent, ...view() });
    }
    if (!ID_RE.test(id) || !agents.view(id)) throw new HttpError(404, '这个外部智能体已移除');
    if (action) {
      if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
      const { text } = await readBody(req);
      if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, '请填写要发送的内容');
      test(id, text.trim());
      return sendJson(res, 202, view());
    }
    if (method === 'PATCH') await checked(agents.update(id, await readBody(req)));
    else if (method === 'DELETE') {
      const { label } = agents.view(id);
      await checked(agents.remove(id));
      log.info(`已移除外部智能体 ${label}`);
    } else throw new HttpError(405, '不支持的请求方法');
    tests.delete(id); // of the address before the change
    events.emit('models', { agents: true });
    return sendJson(res, 200, view());
  }

  return { api, stop: () => halt.abort('restart') };
}
