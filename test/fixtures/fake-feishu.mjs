// The other side of a webhook, as the help page of 飞书 aily describes it (docs/external-agents.md):
// POST with JSON and a bearer token, answered at once with a task id or, within 30 s, with the
// outputs. What it says to a wrong token is not documented; 401 is a guess.
//   const feishu = await fakeFeishu();
//   const { url, token } = feishu.trigger('sync');
// `transport` is what the app is given instead of DNS and TLS (cfg.agentTransport); a host in
// `unknown` has no address.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';

export const PUBLIC_IP = '93.184.216.34';
export const TASK_ID = '1803656458590212';

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

export const ANSWERS = {
  sync: (_req, res) => json(res, 200, { data: { code: '0', data: { name: '测试name', money: '38888', fengxian: '高' }, message: 'success' }, status_code: '0' }),
  async: (_req, res) => json(res, 200, { data: { code: '0', data: TASK_ID, message: 'success' }, status_code: '0' }),
  echo: ({ body }, res) => json(res, 200, { data: { code: '0', data: { reply: `收到：${body.input}` }, message: 'success' }, status_code: '0' }),
  failure: (_req, res) => json(res, 200, { data: { code: '1254001', data: null, message: '参数 input 不能为空' }, status_code: '0' }),
  receipt: (_req, res) => json(res, 200, { code: 0, msg: 'success', data: {} }),
  html: (_req, res) => { res.writeHead(502, { 'Content-Type': 'text/html' }); res.end('<html><h1>502 Bad Gateway</h1></html>'); },
  slow: () => {}, // takes the request and says nothing
  drop: (_req, res) => { res.socket.destroy(); },
  half: (_req, res) => { res.writeHead(200, { 'Content-Length': 500 }); res.write('{"data":'); setTimeout(() => res.socket.destroy(), 20); },
};

export async function fakeFeishu() {
  const triggers = new Map(); // path -> { token, answer }
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = JSON.parse(text); } catch { /* recorded as text */ }
    const got = { method: req.method, path: req.url, host: req.headers.host, headers: req.headers, text, body };
    requests.push(got);
    const trigger = triggers.get(req.url);
    if (!trigger) return json(res, 404, { code: 404, msg: `trigger ${req.url} not found` });
    if (trigger.token && req.headers.authorization !== `Bearer ${trigger.token}`) {
      return json(res, 401, { code: 401, msg: `invalid token ${req.headers.authorization}` });
    }
    return trigger.answer(got, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const pinned = [];
  const unknown = new Set();
  return {
    requests, pinned, unknown,
    /** `answer`: a name above, a function (req, res), or { status, body, headers }. */
    trigger(answer, { withToken = true } = {}) {
      const path = `/ai/api/v1/skill_runtime/namespaces/spring_test__c/trigger/${randomBytes(8).toString('hex')}`;
      const token = withToken ? `0.${randomBytes(12).toString('hex')}` : '';
      const entry = { token, answer: typeof answer === 'object' ? (_req, res) => json(res, answer.status, answer.body ?? '', answer.headers) : ANSWERS[answer] || answer };
      triggers.set(path, entry);
      return { url: `https://tenant.feishu.cn${path}`, token, entry };
    },
    transport: {
      resolve: async (host) => {
        if (unknown.has(host)) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
        return [{ address: PUBLIC_IP, family: 4 }];
      },
      post: (target, options, onResponse) => {
        options.lookup(target.hostname, {}, (_err, address) => pinned.push(address));
        const { signal, headers, method } = options;
        return http.request({ host: '127.0.0.1', port, path: target.pathname + target.search, method, signal, agent: false, headers: { ...headers, Host: target.host } }, onResponse);
      },
    },
    close: () => { server.closeAllConnections(); return new Promise((done) => server.close(done)); },
  };
}
