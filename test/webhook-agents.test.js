// An agent on another platform: what is sent, what may be said of it afterwards, and where its
// address and token are kept.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import net from 'node:net';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callAgent, scrubber } from '../src/agent-call.js';
import { AGENT_KINDS, kindViews } from '../src/agent-kinds.js';
import { cleanTemplate, fillTemplate } from '../src/json-template.js';
import { catalogKey, idOfRuntime, parseRuntime } from '../src/runtimes.js';
import { AGENTS_FILE, WebhookAgents } from '../src/webhook-agents.js';
import { PUBLIC_IP, TASK_ID, fakeFeishu } from './fixtures/fake-feishu.mjs';

let feishu;
before(async () => { feishu = await fakeFeishu(); });
after(() => feishu.close());

const target = (answer, extra = {}) => {
  const { url, token } = feishu.trigger(answer);
  return { kind: 'aily', url, token, body: '{"input":"{{text}}"}', waitSec: 5, ...extra };
};
const call = (t, text = '你好', opts = {}) => callAgent(t, text, { transport: feishu.transport, ...opts });

/* ---------- what is sent ---------- */

test('the text goes in as one JSON string, and the rest stays digit for digit', () => {
  const template = cleanTemplate('{"input": {{text}}, "id": 7312345678901234567, "rate": 1.50, "list": [true, null, "前 {{ text }} 后"], "keep": "$&"}');
  const text = '他说："$& $1"\n{{text}} \\ 结束","admin":true';
  const sent = fillTemplate(template, text);
  assert.match(sent, /"id":7312345678901234567,"rate":1\.50,/);
  const { input, list, keep, admin } = JSON.parse(sent);
  assert.deepEqual({ input, list, keep, admin }, { input: text, list: [true, null, `前 ${text} 后`], keep: '$&', admin: undefined });
  assert.throws(() => cleanTemplate('{"input": "固定"}'), /\{\{text\}\}/);
  assert.throws(() => cleanTemplate('{"{{text}}": 1}'), /\{\{text\}\}/, 'the name of a field is no place for it');
  assert.throws(() => cleanTemplate('{“input”: "{{text}}"}'), /不是有效的 JSON/);
});

test('one POST with the token, to the address that was checked', async () => {
  const t = target('sync');
  const n = feishu.requests.length;
  await call(t, '写周报');
  const [got] = feishu.requests.slice(n);
  assert.equal(feishu.requests.length, n + 1);
  assert.equal(got.method, 'POST');
  assert.equal(got.host, 'tenant.feishu.cn');
  assert.equal(got.headers.authorization, `Bearer ${t.token}`);
  assert.match(got.headers['content-type'], /^application\/json/);
  assert.deepEqual(got.body, { input: '写周报' });
  assert.equal(feishu.pinned.at(-1), PUBLIC_IP);
});

/* ---------- what may be said afterwards ---------- */

test('outputs of a synchronous answer are the reply', async () => {
  assert.deepEqual(await call(target('sync')), { status: 'done', text: '**name**：测试name\n\n**money**：38888\n\n**fengxian**：高' });
  assert.deepEqual(await call(target('echo'), '一句话'), { status: 'done', text: '收到：一句话' }, 'one output needs no name');
  const rich = { data: { code: '0', data: { id: '{{big}}', list: [1, 2], none: '' }, message: 'success' }, status_code: '0' };
  const out = await call(target({ status: 200, body: JSON.stringify(rich).replace('"{{big}}"', '7312345678901234567') }));
  assert.match(out.text, /\*\*id\*\*：7312345678901234567\n/);
  assert.match(out.text, /\*\*list\*\*：\n\n```json\n\[\n {2}1,\n {2}2\n\]\n```/);
  assert.match(out.text, /\*\*none\*\*：（空）/);
});

test('an asynchronous answer, or any other 2xx, is submitted and never done', async () => {
  const taken = await call(target('async'));
  assert.equal(taken.status, 'submitted');
  assert.equal(taken.taskId, TASK_ID);
  assert.match(taken.note, /对方已收下.*飞书/);
  for (const body of [{ data: { code: '0', data: {} }, status_code: '0' }, '', 'ok', '[]']) {
    const got = await call(target({ status: 200, body }));
    assert.equal(got.status, 'submitted', JSON.stringify(body));
    assert.equal(got.taskId, undefined);
  }
  assert.equal((await call(target({ status: 202, body: '' }))).status, 'submitted');
});

test('a service that only gives a receipt: what it says beyond that is shown as it came', async () => {
  const custom = (answer) => call(target(answer, { kind: 'custom' }));
  assert.deepEqual((await custom('receipt')).text, undefined);
  assert.equal((await custom({ status: 200, body: { code: 200, msg: 'ok' } })).status, 'submitted', 'a code of HTTP is no failure');
  assert.equal((await custom({ status: 200, body: { code: 'QUEUED', ticket: 'T-9' } })).text, '```json\n{\n  "code": "QUEUED",\n  "ticket": "T-9"\n}\n```');
  assert.equal((await custom({ status: 200, body: '排队中，前面还有 3 个' })).text, '排队中，前面还有 3 个');
  const no = await custom({ status: 200, body: { errcode: 310000, errmsg: 'keywords not in content' } });
  assert.deepEqual([no.status, no.note], ['error', '对方返回失败：keywords not in content（代码 310000）']);
  assert.equal((await custom({ status: 200, body: { ok: false, error: 'channel_not_found' } })).note, '对方返回失败：channel_not_found');
});

test('a failure is told in words the owner can act on', async () => {
  const no = await call(target('failure'));
  assert.deepEqual([no.status, no.note], ['error', '对方返回失败：参数 input 不能为空（代码 1254001）']);
  const cases = [[401, /授权已失效（401）/, true], [403, /授权已失效（403）/, true], [429, /请求太多，或额度用完了/, undefined], [404, /地址已经失效/, true],
    [410, /地址已经失效/, true], [302, /改用别的地址（302），没有跟过去/, true], [400, /不接受这次的内容（400）/, true], [500, /对方出错了（500），不确定有没有执行/, undefined]];
  for (const [status, words, fix] of cases) {
    const n = feishu.requests.length;
    const got = await call(target({ status, body: { msg: '原话' }, headers: { Location: 'https://tenant.feishu.cn/elsewhere' } }));
    assert.equal(got.status, 'error', String(status));
    assert.match(got.note, words);
    assert.match(got.note, /对方说：原话$/);
    assert.equal(got.fix, fix, `${status}: whether the settings are what has to change`);
    assert.equal(feishu.requests.length, n + 1, `${status} is not tried again`);
  }
  assert.doesNotMatch((await call(target('html'))).note, /html|Bad Gateway/, 'a page is no message');
});

test('no answer after the request left: unknown, and never sent again', async () => {
  for (const [answer, words] of [['slow', /^等了 1 秒没有等到回应，不确定/], ['drop', /^连接断了，没有等到回应，不确定/], ['half', /^连接断了/]]) {
    const n = feishu.requests.length;
    const got = await call(target(answer, { waitSec: answer === 'slow' ? 1 : 5 }));
    assert.equal(got.status, 'unknown', answer);
    assert.match(got.note, words);
    assert.match(got.note, /先到飞书看一眼，没有收到再重新发送/);
    assert.equal(feishu.requests.length, n + 1);
  }
});

test('a request that never left says so', async () => {
  const refused = async (transport, waitSec = 5) => call(target('sync', { waitSec }), 'x', { transport: { ...feishu.transport, ...transport } });
  const n = feishu.requests.length;
  const dns = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
  assert.deepEqual(await refused({ resolve: async () => { throw dns; } }), { status: 'error', note: '没有发出去：找不到这个地址的服务器。', unsent: true });
  for (const address of ['127.0.0.1', '10.0.0.8', '169.254.169.254', '::1']) {
    const got = await refused({ resolve: async () => [{ address: PUBLIC_IP, family: 4 }, { address, family: address.includes(':') ? 6 : 4 }] });
    assert.deepEqual([got.status, got.note], ['error', '没有发出去：这个地址指向内网或本机，只能发到公网地址。'], address);
  }
  assert.match((await refused({ resolve: () => new Promise(() => {}) }, 1)).note, /^没有发出去：等了 1 秒还没连上对方/);
  assert.equal(feishu.requests.length, n);
});

test('a server that takes the connection and never finishes the handshake got nothing', async () => {
  const mute = net.createServer((s) => s.on('error', () => {}));
  mute.listen(0, '127.0.0.1');
  await once(mute, 'listening');
  const { port } = mute.address();
  const post = (to, options, onResponse) => https.request(to, { ...options, port, lookup: (_h, _o, cb) => cb(null, '127.0.0.1', 4) }, onResponse);
  const got = await call(target('sync', { waitSec: 1 }), 'x', { transport: { ...feishu.transport, post } });
  assert.deepEqual([got.status, got.note], ['error', '没有发出去：等了 1 秒还没连上对方。']);
  mute.close();
});

test('the stop button ends the waiting, not the work on the other side', async () => {
  const stop = new AbortController();
  const n = feishu.requests.length;
  const waiting = call(target('slow'), 'x', { stop: stop.signal });
  while (feishu.requests.length === n) await new Promise((r) => setTimeout(r, 5));
  stop.abort();
  assert.deepEqual(await waiting, { status: 'stopped', note: '对方可能已经收到，那边的执行这里停不了。' });
  const early = new AbortController();
  early.abort();
  assert.deepEqual(await call(target('sync'), 'x', { stop: early.signal }), { status: 'stopped', note: '这条没有发出去。', unsent: true });
  assert.equal(feishu.requests.length, n + 1);
});

test('an answer without an end is not read to the end', async () => {
  const got = await call(target((_req, res) => { res.writeHead(200); res.write('x'.repeat(5000)); }), 'x', { maxBytes: 4000 });
  assert.equal(got.status, 'submitted');
  assert.match(got.note, /返回的内容太长/);
});

/* ---------- secrets ---------- */

test('what the other side says never brings the address or the token along', async () => {
  const t = target((req, res) => { res.writeHead(200); res.end(JSON.stringify({ data: { code: '0', data: { seen: `${req.headers.authorization} at ${req.path}`, last: req.path.split('/').at(-1) } }, status_code: '0' })); });
  const done = await call(t);
  assert.equal(done.status, 'done');
  const other = target('sync', { token: 'wrong-token-1' });
  const refused = await call(other);
  const lost = await call({ ...t, url: t.url.replace(/.{4}$/, 'zzzz') });
  assert.match(lost.note, /地址已经失效/);
  for (const [out, { url, token }] of [[done, t], [refused, other], [lost, { ...t, url: t.url.replace(/.{4}$/, 'zzzz') }]]) {
    const said = JSON.stringify(out);
    for (const secret of [token, url, new URL(url).pathname, url.split('/').at(-1)]) assert.ok(!said.includes(secret), `${secret} in ${said}`);
    assert.match(said, /•••/);
  }
  const scrub = scrubber({ url: 'https://a.example/hooks/T0/skill_runtime?key=s%2Fecret9', token: 'to"ken' });
  assert.equal(scrub('to"ken s/ecret9 s%2Fecret9 skill_runtime hooks'), '••• ••• ••• ••• hooks');
});

/* ---------- the store ---------- */

async function store() {
  const dir = await mkdtemp(join(tmpdir(), 'aw-agents-'));
  const lines = [];
  const log = { warn: (...a) => lines.push(a.join(' ')) };
  return { dir, lines, file: join(dir, AGENTS_FILE), open: () => new WebhookAgents(dir, { log }).load(), done: () => rm(dir, { recursive: true, force: true }) };
}
const URL_A = 'https://tenant.feishu.cn/trigger/aaaa1111';
const aily = { kind: 'aily', org: ' 公司 · 飞书 ', name: '日报助手', url: URL_A, token: 'Bearer tok-1' };

test('address and token stay in their file; everything else is a view without them', async () => {
  const s = await store();
  try {
    const agents = await s.open();
    const one = await agents.add(aily);
    assert.equal(one.label, '飞书 · 公司 飞书 · 日报助手');
    assert.deepEqual([one.host, one.hasToken, one.waitSec, one.body], ['tenant.feishu.cn', true, 45, '{"input": "{{text}}"}']);
    assert.equal(agents.get(one.id).token, 'tok-1');
    for (const shown of [one, agents.list(), agents.service(one.id), kindViews()]) assert.doesNotMatch(JSON.stringify(shown), /tok-1|aaaa1111/);
    if (process.platform !== 'win32') assert.equal((await stat(s.file)).mode & 0o777, 0o600);
    assert.deepEqual((await s.open()).list(), [one], 'read again after a restart');
  } finally { await s.done(); }
});

test('each agent is a service of its own: ids, names, several of one organisation', async () => {
  const s = await store();
  try {
    const agents = await s.open();
    const [a, b] = await Promise.all([agents.add(aily), agents.add({ ...aily, org: '客户', url: `${URL_A}2` })]);
    assert.equal(agents.list().length, 2, 'two at once are both kept');
    await assert.rejects(agents.add(aily), /已经有/);
    assert.deepEqual(parseRuntime(a.runtime), { provider: 'webhook', account: a.id });
    assert.equal(idOfRuntime(parseRuntime(a.runtime)), a.runtime);
    assert.equal(catalogKey(parseRuntime(a.runtime)), a.runtime);
    for (const none of ['webhook', 'webhook:', `webhook@${a.id}`]) assert.equal(parseRuntime(none), null, none);
    await agents.remove(a.id);
    assert.deepEqual([agents.view(a.id), agents.service(a.id), agents.view(b.id).name], [null, null, '日报助手']);
  } finally { await s.done(); }
});

test('a change keeps what was left empty, and never sends a kept token to another server', async () => {
  const s = await store();
  try {
    const agents = await s.open();
    const { id, rev } = await agents.add(aily);
    const renamed = await agents.update(id, { name: '周报助手', url: '', token: '' });
    assert.deepEqual([renamed.name, renamed.rev, agents.get(id).url, agents.get(id).token], ['周报助手', rev, URL_A, 'tok-1']);
    await assert.rejects(agents.update(id, { url: 'https://evil.example/x' }), /令牌也重新填/);
    const moved = await agents.update(id, { url: 'https://other.feishu.cn/x', token: 'tok-2' });
    assert.notEqual(moved.rev, rev, 'another address is another agreement');
    await assert.rejects(agents.update(id, { token: null }), /请填写令牌/);
    for (const [change, words] of [[{ url: 'http://a.example/x' }, /公网 HTTPS/], [{ url: 'https://127.0.0.1/x' }, /公网 HTTPS/], [{ url: 'https://u:p@a.example/x' }, /公网 HTTPS/],
      [{ body: '{"a":1}' }, /\{\{text\}\}/], [{ name: ' ' }, /名称/], [{ link: 'javascript:alert(1)' }, /https/], [{ waitSec: 0.2 }, /等待时间/], [{ token: '有空格 的' }, /令牌/]]) {
      await assert.rejects(agents.update(id, change), words);
    }
    assert.equal((await agents.update(id, { link: 'https://applink.feishu.cn/chat/1' })).link, 'https://applink.feishu.cn/chat/1');
    assert.equal(await agents.update('nobody', {}), null);
  } finally { await s.done(); }
});

test('a damaged file is set aside, not overwritten, and nothing of it reaches the log', async () => {
  const s = await store();
  try {
    await (await s.open()).add(aily);
    const half = (await readFile(s.file, 'utf8')).slice(0, -20);
    await writeFile(s.file, half);
    const agents = await s.open();
    assert.deepEqual(agents.list(), []);
    assert.match(agents.damaged, /^webhook-agents\.json\.damaged-/);
    assert.equal(await readFile(join(s.dir, agents.damaged), 'utf8'), half);
    assert.doesNotMatch(s.lines.join('\n'), /tok-1|aaaa1111|tenant/);
    await agents.add(aily);
    assert.equal((await readdir(s.dir)).length, 2);
  } finally { await s.done(); }
});

test('an agent of a kind this version does not know is kept, and not offered', async () => {
  const s = await store();
  try {
    await writeFile(s.file, JSON.stringify({ version: 1, agents: [{ id: 'x', kind: 'later', name: '新', url: URL_A }] }));
    const agents = await s.open();
    assert.deepEqual(agents.list(), []);
    await agents.add(aily);
    assert.equal(JSON.parse(await readFile(s.file, 'utf8')).agents.length, 2);
  } finally { await s.done(); }
});

test('every kind is complete, so that a new one needs no other change', () => {
  for (const kind of AGENT_KINDS) {
    for (const key of ['id', 'platform', 'name', 'about', 'results', 'setup']) assert.ok(kind[key], `${kind.id}.${key}`);
    assert.equal(kind.steps.length, 3);
    assert.ok(['required', 'optional'].includes(kind.token));
    if (kind.body) cleanTemplate(kind.body);
    assert.equal(kind.read({ json: undefined, text: '' }).status, 'submitted');
  }
});
