import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { isSafeInspectionCommand, sideHistoryText } from '../src/sidequestion.js';
import { finalStatus, login, makeDirs, readEvents, request, startApp, textOf } from './helpers.js';

let dirs;
let ctx;
let cookie;

before(async () => {
  dirs = await makeDirs();
  // Set maxRuns: 1 to prove Steer transfers the running reply's concurrency slot without deadlocking!
  ctx = await startApp(dirs, { maxRuns: 1 });
  cookie = await login(ctx.port, ctx.password);
});

after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

const get = (path) => request(ctx.port, 'GET', path, { cookie });
const post = (path, body) => request(ctx.port, 'POST', path, { body, cookie });
const del = (path) => request(ctx.port, 'DELETE', path, { cookie });
const events = (convId, runId) => readEvents(ctx.port, `/api/conversations/${convId}/events?run=${runId}&after=0`, cookie);

test('side question command allowlist permits read-only inspection and blocks mutations', () => {
  assert.equal(isSafeInspectionCommand('ps aux | grep node'), true);
  assert.equal(isSafeInspectionCommand('ss -tlnp 2>/dev/null'), true);
  assert.equal(isSafeInspectionCommand('git status && git diff --stat'), true);
  assert.equal(isSafeInspectionCommand('tail -n 40 /tmp/app.log 2>&1'), true);
  assert.equal(isSafeInspectionCommand('find src -maxdepth 2 -name "*.js"'), true);

  assert.equal(isSafeInspectionCommand('rm -rf /tmp/x'), false);
  assert.equal(isSafeInspectionCommand('git checkout .'), false);
  assert.equal(isSafeInspectionCommand('git reset --hard'), false);
  assert.equal(isSafeInspectionCommand('echo hacked > out.txt'), false);
  assert.equal(isSafeInspectionCommand('sudo ls'), false);
  assert.equal(isSafeInspectionCommand('find . -delete'), false);
  assert.equal(isSafeInspectionCommand('sed -i "s/a/b/" file.txt'), false);
  assert.equal(isSafeInspectionCommand('cat $(whoami)'), false);
});

test('steer interrupts a running reply and immediately dispatches queued follow-ups as the next turn (even when maxRuns=1)', async () => {
  const created = await post('/api/conversations', { message: { text: 'slow' } });
  assert.equal(created.status, 201, created.text);
  const convId = created.json.conversation.id;
  const firstMsgId = created.json.assistantMessage.id;

  // Wait for streaming before interrupting. Before init, Claude has no session to resume
  // and the fixture would see the previous "slow" prompt again in the carried history.
  await readEvents(ctx.port, `/api/conversations/${convId}/events?run=${created.json.run.id}&after=0`,
    cookie, (ev) => ev.type === 'text' ? 'close' : undefined);

  // Queue a follow-up while the slow reply is streaming
  const fRes = await post(`/api/conversations/${convId}/followups`, { text: 'echo 立刻回答新问题' });
  assert.equal(fRes.status, 201, fRes.text);

  // Press Pause/Steer: interrupts A1, pulls the queued follow-up (no undelivered ghost), and starts A2 immediately!
  const steered = await post(`/api/conversations/${convId}/steer`, { idemKey: 'steer-1' });
  assert.equal(steered.status, 201, steered.text);
  assert.equal(steered.json.steered, true);
  assert.deepEqual(steered.json.pulledIds, [fRes.json.followup.id]);
  assert.equal(steered.json.userMessage.parts[0].text, 'echo 立刻回答新问题');
  assert.equal(steered.json.userMessage.parentId, firstMsgId);

  // Idempotent retry returns the same result without spawning a duplicate turn
  const dup = await post(`/api/conversations/${convId}/steer`, { idemKey: 'steer-1' });
  assert.equal(dup.json.run.id, steered.json.run.id);

  const { events: evs } = await events(convId, steered.json.run.id);
  assert.equal(finalStatus(evs), 'done');
  assert.match(textOf(evs), /echo:echo 立刻回答新问题/);

  const conv = (await get(`/api/conversations/${convId}`)).json.conversation;
  const a1 = conv.messages.find((m) => m.id === firstMsgId);
  assert.equal(a1.status, 'stopped');
  assert.equal((a1.parts || []).some((p) => p.type === 'followup' && p.undelivered), false);
});

test('queued follow-ups can be withdrawn with attachments while waiting on approval', async () => {
  const upRes = await fetch(`http://127.0.0.1:${ctx.port}/api/uploads`, {
    method: 'POST',
    body: Buffer.from('hello-note'),
    headers: {
      Cookie: cookie,
      Origin: `http://127.0.0.1:${ctx.port}`,
      'Content-Type': 'text/plain',
      'X-File-Name': 'note.txt',
    },
  });
  assert.equal(upRes.status, 201);
  const upJson = await upRes.json();

  const created = await post('/api/conversations', { message: { text: 'tool' } });
  const convId = created.json.conversation.id;
  // Wait until the approval card arrives
  await readEvents(ctx.port, `/api/conversations/${convId}/events?run=${created.json.run.id}&after=0`, cookie, (ev) => (
    ev.type === 'part' && ev.part?.type === 'approval' ? 'close' : undefined
  ));

  const fRes = await post(`/api/conversations/${convId}/followups`, { text: '先改一下描述', attachments: [upJson.attachment.id] });
  assert.equal(fRes.status, 201, fRes.text);

  const withdrawn = await del(`/api/conversations/${convId}/followups/${fRes.json.followup.id}`);
  assert.equal(withdrawn.status, 200, withdrawn.text);
  assert.equal(withdrawn.json.followup.text, '先改一下描述');
  assert.equal(withdrawn.json.followup.attachments[0].id, upJson.attachment.id);

  await post(`/api/conversations/${convId}/stop`, {});
  await events(convId, created.json.run.id);
});

test('/btw works on empty conversations, supports stopping with partial answer, multi-turn history, and promotion to a standalone chat', async () => {
  const emptyConv = (await post('/api/conversations', {})).json.conversation;

  // 1. Ask on an empty conversation before any main message
  const q1 = await post(`/api/conversations/${emptyConv.id}/btw`, { text: '第一问', allowTools: true });
  assert.equal(q1.status, 202, q1.text);
  let b1;
  for (let i = 0; i < 80; i++) {
    b1 = (await get(`/api/conversations/${emptyConv.id}/btw/${q1.json.btw.id}`)).json.btw;
    if (b1.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(b1.status, 'done');
  assert.equal(b1.allowTools, true);

  // 2. Multi-turn side history formats Q1+A1
  const loaded = (await get(`/api/conversations/${emptyConv.id}`)).json.conversation;
  assert.match(sideHistoryText(loaded), /问：第一问/);

  // 3. Stop a running slow side question while preserving partial text
  const q2 = await post(`/api/conversations/${emptyConv.id}/btw`, { text: 'slow' });
  assert.equal(q2.status, 202, q2.text);
  for (let i = 0; i < 60; i++) {
    const cur = (await get(`/api/conversations/${emptyConv.id}/btw/${q2.json.btw.id}`)).json.btw;
    if (cur.answer && cur.answer.includes('第1行')) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  const stopped = await post(`/api/conversations/${emptyConv.id}/btw/${q2.json.btw.id}`, { action: 'stop' });
  assert.equal(stopped.status, 200, stopped.text);
  assert.equal(stopped.json.btw.status, 'stopped');
  assert.match(stopped.json.btw.answer, /第1行/);

  // 4. Promote side Q&A chain into a standalone conversation
  const promoted = await post(`/api/conversations/${emptyConv.id}/btw/${q2.json.btw.id}`, { action: 'promote' });
  assert.equal(promoted.status, 201, promoted.text);
  const fullPromoted = (await get(`/api/conversations/${promoted.json.conversation.id}`)).json.conversation;
  assert.equal(fullPromoted.messages.length, 4);
  assert.equal(fullPromoted.messages[0].parts[0].text, '第一问');

  // 5. Clear side topic
  const cleared = await del(`/api/conversations/${emptyConv.id}/btw`);
  assert.equal(cleared.status, 200);
  const afterClear = (await get(`/api/conversations/${emptyConv.id}`)).json.conversation;
  assert.equal(sideHistoryText(afterClear), '');
});
