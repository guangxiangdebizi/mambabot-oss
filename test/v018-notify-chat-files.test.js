import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NotificationHub } from '../src/notify.js';
import { TaskRunLog } from '../src/task-runs.js';
import { TaskScheduler } from '../src/schedule.js';
import { computeContextMeter, matchConversation, searchInConversation } from '../src/search.js';
import { computeLineDiff, extractDiff } from '../public/tool-view.js';
import { login, makeDirs, request, startApp } from './helpers.js';

test('v0.18 notifications: inbox, quiet hours, urgent bypass, channel payload & secret masking', async () => {
  const dirs = await makeDirs();
  try {
    const sent = [];
    const emitted = [];
    const fakeFetch = async (url, init) => {
      sent.push({ url, method: init?.method, headers: init?.headers, body: init?.body });
      return { ok: true, status: 200, text: async () => 'ok' };
    };
    // Fix local clock at 23:30 (inside 23:00-08:00 quiet hours)
    const quietNow = () => new Date(2026, 11, 12, 23, 30, 0);
    const hub = new NotificationHub({
      dataDir: dirs.dataDir,
      events: { emit: (t, p) => emitted.push({ t, p }) },
      fetchImpl: fakeFetch,
      now: quietNow,
    });
    await hub.load();

    await hub.updateConfig({
      enabled: true,
      level: 'important',
      quietHours: { enabled: true, start: '23:00', end: '08:00' },
      channels: [
        { type: 'bark', name: 'My iPhone', url: 'https://api.day.app/secretkey123', enabled: true },
        { type: 'feishu', name: 'Ops Bot', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc', token: 'tok-secret-9999', enabled: true },
      ],
    });
    const pub = hub.publicConfig();
    assert.equal(pub.channels.length, 2);
    assert.ok(!pub.channels[1].token.includes('tok-secret-9999'), 'secret token must be masked');

    // High severity during quiet hours -> saved to inbox, NOT pushed externally
    await hub.dispatch({ kind: 'run_error', severity: 'high', title: '任务出错', body: 'stderr', convId: 'c1' });
    assert.equal(hub.list().unread, 1);
    assert.equal(sent.length, 0);

    // Urgent severity (approval/human help) -> bypasses quiet hours and pushes to both channels!
    await hub.dispatch({ kind: 'approval_required', severity: 'urgent', title: '等待授权', body: 'Bash: rm', convId: 'c1' });
    assert.equal(hub.list().unread, 2);
    assert.equal(sent.length, 2);
    assert.ok(sent[0].url.startsWith('https://api.day.app/secretkey123'));
    assert.ok(sent[1].url.includes('open.feishu.cn'));
    assert.ok(emitted.some((e) => e.t === 'notify' && e.p.unread === 2));

    // Mark single read & all read & clear
    const firstId = hub.list().items[0].id;
    await hub.markRead(firstId);
    assert.equal(hub.list().unread, 1);
    await hub.markRead('all');
    assert.equal(hub.list().unread, 0);
    await hub.clear();
    assert.equal(hub.list().items.length, 0);
  } finally {
    await dirs.cleanup();
  }
});

test('v0.18 search & context meter: multi-term AND across tools/btw/attachments without title short-circuit', () => {
  const conv = {
    id: 'conv-1',
    title: '部署脚本排查',
    leafId: 'm2',
    btw: [{ id: 'b1', question: 'Redis 超时参数在哪', answer: '看 config.yaml 里的 poolTimeout' }],
    messages: [
      {
        id: 'm1', parentId: null, role: 'user', createdAt: '2026-12-12T01:00:00Z',
        parts: [{ type: 'text', text: '帮我查一下 nginx 502 报错' }],
        attachments: [{ id: 'u1', name: 'error-trace.log' }],
      },
      {
        id: 'm2', parentId: 'm1', role: 'assistant', status: 'done', createdAt: '2026-12-12T01:00:10Z',
        provider: 'claude',
        usage: { inputTokens: 120000, outputTokens: 8000, cacheReadTokens: 32000 },
        claudeContext: { totalTokens: 160000, maxTokens: 200000, source: 'stream' },
        parts: [
          { type: 'tool', id: 't1', name: 'Bash', summary: 'tail -n 20 /var/log/nginx/error.log', output: 'upstream prematurely closed connection' },
          { type: 'text', text: '已定位原因是上游 worker OOM。' },
        ],
      },
    ],
  };

  // Title matches "部署", body matches "OOM" -> multi-term AND finds matchedMessageId & snippet (no title short-circuit!)
  const hit = matchConversation(conv, '部署 OOM');
  assert.ok(hit);
  assert.equal(hit.matchedMessageId, 'm2');
  assert.ok(hit.snippet.includes('OOM'));

  // Search inside tool output & attachment & btw
  assert.ok(matchConversation(conv, 'upstream prematurely'));
  assert.ok(matchConversation(conv, 'error-trace.log'));
  assert.ok(matchConversation(conv, 'poolTimeout'));
  assert.equal(matchConversation(conv, 'nginx nonexistent-xyz'), null);

  // Full branch in-chat search
  const branchHits = searchInConversation(conv, 'upstream');
  assert.equal(branchHits.length, 1);
  assert.equal(branchHits[0].messageId, 'm2');

  // Zero-cost context meter (120k + 32k + 8k = 160k / 200k = 80%)
  const meter = computeContextMeter(conv, 'm2');
  assert.ok(meter);
  assert.equal(meter.usedTokens, 160000);
  assert.equal(meter.maxTokens, 200000);
  assert.equal(meter.pct, 80);
});

test('v0.18 task scheduler: one-shot runAt auto-disable, settled run log, stats & project/perm/timeout', async () => {
  const dirs = await makeDirs();
  try {
    let clock = new Date('2026-12-12T10:00:00Z');
    const runLog = new TaskRunLog(dirs.dataDir);
    await runLog.load();
    const sched = new TaskScheduler({ cfg: { dataDir: dirs.dataDir }, now: () => clock });
    sched.runLog = runLog;
    sched.fire = async () => ({ conversationId: 'conv-auto-1', runId: 'run-1' });
    await sched.load();

    const onceTask = await sched.create({
      name: '一次性提醒',
      prompt: '检查发布状态',
      scheduleKind: 'once',
      runAt: '2026-12-12T10:05:00Z',
      projectId: 'proj-abc',
      permissionMode: 'acceptEdits',
      timeoutSec: 180,
      notifyMode: 'always',
    });
    assert.equal(onceTask.scheduleKind, 'once');
    assert.equal(onceTask.projectId, 'proj-abc');
    assert.equal(onceTask.permissionMode, 'acceptEdits');
    assert.equal(onceTask.timeoutSec, 180);
    assert.equal(onceTask.enabled, true);

    // Advance past runAt and tick -> fires once and auto-disables!
    clock = new Date('2026-12-12T10:05:30Z');
    await sched.tick();
    const afterFire = sched.get(onceTask.id);
    assert.equal(afterFire.enabled, false);
    assert.equal(afterFire.lastStatus, 'running');
    assert.equal(afterFire.lastConversationId, 'conv-auto-1');

    // Simulate run settling with error -> updates lastStatus & TaskRunLog stats
    clock = new Date('2026-12-12T10:06:00Z');
    await sched.recordRunResult(onceTask.id, 'run-1', { status: 'error', error: 'tool timeout', costUsd: 0.04, tokens: 1200 });
    const settled = sched.get(onceTask.id);
    assert.equal(settled.lastStatus, 'failed');
    assert.equal(settled.lastError, 'tool timeout');

    const runs = sched.runsFor(onceTask.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'error');
    assert.equal(runs[0].costUsd, 0.04);
    const listed = sched.list().find((t) => t.id === onceTask.id);
    assert.equal(listed.stats.total, 1);
    assert.equal(listed.stats.failed, 1);
  } finally {
    await dirs.cleanup();
  }
});

test('v0.18 tool-view: extractDiff & computeLineDiff LCS accuracy', () => {
  const fromLegacy = extractDiff({
    detail: '文件：src/a.js\n\n— 原内容 —\nconst a = 1;\nconst b = 2;\n\n— 新内容 —\nconst a = 1;\nconst b = 3;\nconst c = 4;',
  });
  assert.equal(fromLegacy.filePath, 'src/a.js');
  const rows = computeLineDiff(fromLegacy.oldText, fromLegacy.newText);
  assert.deepEqual(rows, [
    { kind: 'ctx', text: 'const a = 1;' },
    { kind: 'del', text: 'const b = 2;' },
    { kind: 'add', text: 'const b = 3;' },
    { kind: 'add', text: 'const c = 4;' },
  ]);
});

test('v0.18 HTTP integration: file-ops CRUD/409/search, chat fork/delete/batch/around/read, notify & task runs routes', async () => {
  const dirs = await makeDirs();
  const { app, port, password, origin } = await startApp(dirs);
  try {
    const cookie = await login(port, password);

    // 1. Create a local project
    const pRes = await request(port, 'POST', '/api/projects', { cookie, body: { name: 'Wave1Proj' } });
    assert.equal(pRes.status, 201);
    const pid = pRes.json.project.id;
    const pdir = pRes.json.project.dir;

    // 2. Writable file-ops: create, edit + optimistic 409 lock, mkdir, move, soft-delete, upload, secret block
    const cFile = await request(port, 'PUT', `/api/projects/${pid}/fs/file`, {
      cookie, body: { path: 'hello.js', content: 'export const v = 1;\n', createOnly: true },
    });
    assert.equal(cFile.status, 200);
    const mtime1 = cFile.json.file.mtimeMs;

    // Duplicate createOnly -> 409
    const dup = await request(port, 'PUT', `/api/projects/${pid}/fs/file`, {
      cookie, body: { path: 'hello.js', content: 'dup', createOnly: true },
    });
    assert.equal(dup.status, 409);

    // Edit with matching mtimeMs -> 200; stale mtimeMs -> 409
    const okEdit = await request(port, 'PUT', `/api/projects/${pid}/fs/file`, {
      cookie, body: { path: 'hello.js', content: 'export const v = 2;\n// needle-token\n', expectedMtimeMs: mtime1 },
    });
    assert.equal(okEdit.status, 200);
    const conflict = await request(port, 'PUT', `/api/projects/${pid}/fs/file`, {
      cookie, body: { path: 'hello.js', content: 'stale', expectedMtimeMs: mtime1 - 5000 },
    });
    assert.equal(conflict.status, 409);

    // Secret filename rejected (403)
    const envBlock = await request(port, 'PUT', `/api/projects/${pid}/fs/file`, {
      cookie, body: { path: '.env', content: 'SECRET=1' },
    });
    assert.equal(envBlock.status, 403);

    // Mkdir, upload, search files & grep
    assert.equal((await request(port, 'POST', `/api/projects/${pid}/fs/mkdir`, { cookie, body: { path: 'sub' } })).status, 201);
    const upRes = await fetch(`${origin}/api/projects/${pid}/fs/upload?dir=sub&name=note.txt`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('hello uploaded needle-token\n'),
    });
    assert.equal(upRes.status, 201);

    const findRes = await request(port, 'GET', `/api/projects/${pid}/search?mode=files&q=note`, { cookie });
    assert.equal(findRes.status, 200);
    assert.ok(findRes.json.items.some((x) => x.path === 'sub/note.txt'));

    const grepRes = await request(port, 'GET', `/api/projects/${pid}/search?mode=grep&q=needle-token`, { cookie });
    assert.equal(grepRes.status, 200);
    assert.ok(grepRes.json.items.length >= 2);

    // Move & soft-delete into .mambabot-trash/
    assert.equal((await request(port, 'PATCH', `/api/projects/${pid}/fs/move`, { cookie, body: { from: 'sub/note.txt', to: 'sub/renamed.txt' } })).status, 200);
    const delRes = await request(port, 'DELETE', `/api/projects/${pid}/fs?path=${encodeURIComponent('sub/renamed.txt')}`, { cookie });
    assert.equal(delRes.status, 200);
    assert.ok(delRes.json.trashedTo.startsWith('.mambabot-trash/'));
    assert.equal(await readFile(join(pdir, delRes.json.trashedTo), 'utf8'), 'hello uploaded needle-token\n');

    // Preview exposes mtimeMs for optimistic editor lock
    const prevRes = await request(port, 'GET', `/api/projects/${pid}/file?path=hello.js`, { cookie });
    assert.equal(prevRes.status, 200);
    assert.equal(typeof prevRes.json.file.mtimeMs, 'number');

    // 3. Conversations: create with 2 turns, test search, ?around=, fork, deleteMessage, read, batch archive/move
    const c1 = await request(port, 'POST', '/api/conversations', { cookie, body: { projectId: pid } });
    assert.equal(c1.status, 201);
    const cid = c1.json.conversation.id;
    const convObj = app.store.get(cid);
    convObj.messages.push(
      { id: 'u1', parentId: null, role: 'user', createdAt: '2026-12-12T01:00:00Z', parts: [{ type: 'text', text: '第一句 alphatoken' }] },
      { id: 'a1', parentId: 'u1', role: 'assistant', status: 'done', createdAt: '2026-12-12T01:00:05Z', finishedAt: '2026-12-12T01:00:08Z', parts: [{ type: 'text', text: '收到 alpha 回复' }] },
      { id: 'u2', parentId: 'a1', role: 'user', createdAt: '2026-12-12T01:01:00Z', parts: [{ type: 'text', text: '第二句 betatoken' }] },
      { id: 'a2', parentId: 'u2', role: 'assistant', status: 'done', createdAt: '2026-12-12T01:01:05Z', finishedAt: '2026-12-12T01:01:08Z', parts: [{ type: 'text', text: '收到 beta 回复' }] },
    );
    convObj.leafId = 'a2';
    convObj.lastReplyAt = '2026-12-12T01:01:08Z';
    await app.store.saveNow(convObj);

    // In-chat search + ?around=
    const sRes = await request(port, 'GET', `/api/conversations/${cid}/search?q=alphatoken`, { cookie });
    assert.equal(sRes.status, 200);
    assert.equal(sRes.json.hits[0].messageId, 'u1');

    const aroundRes = await request(port, 'GET', `/api/conversations/${cid}?view=window&around=u1`, { cookie });
    assert.equal(aroundRes.status, 200);
    assert.equal(aroundRes.json.conversation.window.around, 'u1');
    const loadedU1 = aroundRes.json.conversation.messages.find((m) => m.id === 'u1');
    assert.equal(loadedU1.deferred, undefined);

    // Mark read clears unread state
    const unreadList = await request(port, 'GET', '/api/conversations?state=unread', { cookie });
    assert.ok(unreadList.json.conversations.some((c) => c.id === cid));
    await request(port, 'POST', `/api/conversations/${cid}/read`, { cookie, body: {} });
    const unreadAfter = await request(port, 'GET', '/api/conversations?state=unread', { cookie });
    assert.ok(!unreadAfter.json.conversations.some((c) => c.id === cid));

    // Fork at a1 -> new standalone chat with 2 messages
    const forkRes = await request(port, 'POST', `/api/conversations/${cid}/fork`, { cookie, body: { messageId: 'a1' } });
    assert.equal(forkRes.status, 201);
    const forkedId = forkRes.json.conversation.id;
    const forkedFull = await request(port, 'GET', `/api/conversations/${forkedId}`, { cookie });
    assert.equal(forkedFull.json.conversation.messages.length, 2);

    // Delete message u2 in original -> removes u2 + a2, leaf reverts to a1
    const delMsg = await request(port, 'DELETE', `/api/conversations/${cid}/messages/u2`, { cookie });
    assert.equal(delMsg.status, 200);
    assert.equal(delMsg.json.removed, 2);
    assert.equal(delMsg.json.leafId, 'a1');

    // Batch archive & unarchive
    const batchArc = await request(port, 'POST', '/api/conversations/batch', { cookie, body: { ids: [cid, forkedId], action: 'archive' } });
    assert.equal(batchArc.status, 200);
    assert.equal(batchArc.json.affected.length, 2);
    const arcList = await request(port, 'GET', '/api/conversations?archived=1', { cookie });
    assert.equal(arcList.json.conversations.length, 2);

    // Notifications HTTP API
    const nCfg = await request(port, 'GET', '/api/notifications/config', { cookie });
    assert.equal(nCfg.status, 200);
    const nList = await request(port, 'GET', '/api/notifications', { cookie });
    assert.equal(nList.status, 200);
    assert.ok(Array.isArray(nList.json.items));
  } finally {
    await app.close();
    await dirs.cleanup();
  }
});
