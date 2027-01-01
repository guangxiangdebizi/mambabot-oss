import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic } from '../src/fsutil.js';
import { idOfRuntime } from '../src/runtimes.js';
import { client, makeDirs, startApp, until } from './helpers.js';

const fake = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
const model = 'codex-test';
const effort = 'high';

// The read succeeds; the *turn* then hits the limit. The unselected default
// has even more room than both members and would succeed if ever used.
async function profile(home, name, usedPercent, healthy) {
  await mkdir(home, { recursive: true });
  await writeJsonAtomic(join(home, 'auth.json'), {
    email: 'owner@example.test', workspace_name: name, account_id: 'id-' + name, plan: 'team',
  });
  const now = Math.floor(Date.now() / 1000);
  await writeJsonAtomic(join(home, 'fake-reset.json'), {
    accountId: 'id-' + name,
    rateLimits: {
      primary: { usedPercent, windowDurationMins: 300, resetsAt: now + 7200 },
      secondary: { usedPercent, windowDurationMins: 10080, resetsAt: now + 86400 },
    },
  });
  if (healthy) await writeFile(join(home, 'fake-codex-no-limit'), '');
}

async function turnCount(home) {
  try {
    const threads = JSON.parse(await readFile(join(home, 'fake-codex-threads.json'), 'utf8'));
    return Object.values(threads).flat().length;
  } catch (err) {
    if (err.code === 'ENOENT') return 0;
    throw err;
  }
}

test('unknown tool effect blocks both pool takeover and later automatic replay', async t => {
  const dirs = await makeDirs();
  const a = join(dirs.root, 'default');
  const b = join(a + '-profiles', 'p-b');
  await profile(a, 'A', 3, false);
  await profile(b, 'B', 8, true);
  const ids = ['codex', 'codex:' + b];
  const { app } = await startApp(dirs, { codexHome: a, codexBin: process.execPath, codexPrefixArgs: [fake], codexEmail: '' });
  t.after(async () => { await app.close(); await dirs.cleanup(); });
  const { scheduler } = app;
  await until(() => ids.every(id => scheduler.hasModels(id)), 'catalogues');
  const task = await scheduler.create({
    name: 'Opaque operation', prompt: 'opaque-action codex-limit', enabled: false, cron: '0 8 * * *',
    runtime: 'codex', accountPool: ids, model, effort,
  });
  await scheduler.runNow(task.id);
  await until(() => task.lastStatus === 'failed', 'unsafe continuation rejected');
  assert.match(task.lastError, /已有操作可能生效/);
  assert.equal(task.reruns, undefined);
  assert.equal(scheduler.runsFor(task.id)[0].aliases, undefined);
  assert.deepEqual(await Promise.all([a, b].map(turnCount)), [1, 0]);
});

for (const healthy of [true, false]) {
  const expected = healthy ? 'done' : 'error';
  test('scheduled mid-turn pool transfer: ' + (healthy ? 'same selection continues' : 'both reject, no escape or replay'), async t => {
    const dirs = await makeDirs();
    t.after(dirs.cleanup);
    const primary = join(dirs.root, 'default');
    const a = join(primary + '-profiles', 'p-a');
    const b = join(primary + '-profiles', 'p-b');
    await profile(primary, 'Outside', 0, true);
    await profile(a, 'A', 2, false);
    await profile(b, 'B', 25, healthy);
    const pool = [a, b].map(home => 'codex:' + home);
    const options = { codexHome: primary, codexBin: process.execPath, codexPrefixArgs: [fake], codexEmail: '' };
    const ctx = await startApp(dirs, options);
    const { app } = ctx;
    let taskId, runId, alias, convId;
    try {
      await until(() => ['codex', ...pool].every(id => app.scheduler.hasModels(id)), 'Codex catalogues');
      const c = await client(ctx);
      const global = await c.api('PUT', '/api/failover', {
        enabled: true, scope: 'all', chain: [{ runtime: 'codex', model, effort: 'low' }, { runtime: 'claude' }],
      });
      assert.equal(global.failover.enabled, true);
      const { task } = await c.api('POST', '/api/tasks', {
        name: 'Pool transfer', prompt: 'codex-limit', enabled: false, cron: '0 8 * * *',
        runtime: 'codex', accountPool: [...pool].reverse(), model, effort,
      });
      taskId = task.id;
      const started = await c.api('POST', '/api/tasks/' + taskId + '/run', {});
      convId = started.task.lastConversationId;
      await until(() => ['done', 'failed'].includes(app.scheduler.get(taskId).lastStatus), 'pool run settles');
      await app.scheduler.runLog.writeChain;
      await app.scheduler.writes;
      const conv = await c.conv(convId);
      const attempts = conv.messages.filter(m => m.role === 'assistant');
      assert.deepEqual(attempts.map(m => idOfRuntime(m.requested)), pool);
      assert.deepEqual(attempts.map(m => m.status), ['transferred', expected]);
      assert.equal(conv.messages.filter(m => m.role === 'user').length, 1);
      const [first, last] = attempts;
      assert.equal(first.parentId, last.parentId);
      assert.equal(conv.leafId, last.id);
      for (const m of attempts) {
        assert.equal(m.requested.model, model);
        assert.equal(m.requested.effort, effort);
        assert.equal(m.scheduledTaskId, taskId);
        assert.equal(m.parts[0].accountPool, true);
      }
      const move = last.parts[0].failover;
      assert.equal(move.previous, first.id);
      assert.equal(move.reason, 'limit');
      assert.deepEqual(move.tried, pool);
      if (healthy) assert.match(last.parts.map(p => p.text).join(''), /CODEX_OK:B/);
      else assert.match(last.error, /usage limit/);
      const { runs } = await c.api('GET', '/api/tasks/' + taskId + '/runs');
      assert.equal(runs.length, 1);
      const [rec] = runs;
      assert.equal(rec.status, expected);
      assert.equal(rec.replyId, last.id);
      assert.equal(rec.poolRuntime, pool[1]);
      assert.equal(rec.poolTransferred, true);
      assert.equal(rec.aliases.length, 1);
      assert.equal(rec.budget, undefined, 'partial work is not a whole-task quota sample');
      runId = rec.runId;
      alias = rec.aliases[0];
      assert.notEqual(alias, runId);
      assert.equal(app.scheduler.get(taskId).reruns, undefined);
    } finally { await app.close(); }

    const resumed = await startApp(dirs, options);
    try {
      const scheduler = resumed.app.scheduler;
      const runs = scheduler.runsFor(taskId);
      assert.equal(runs.length, 1);
      assert.equal(runs[0].status, expected);
      assert.equal(runs[0].conversationId, convId);
      assert.equal(runs[0].runId, runId);
      assert.deepEqual(runs[0].aliases, [alias]);
      assert.equal(scheduler.runLog.byRunId.get(alias), scheduler.runLog.byRunId.get(runId));
      assert.equal(scheduler.runLog.running(alias), null);
      assert.equal(scheduler.get(taskId).reruns, undefined);
      assert.equal(scheduler.get(taskId).account, null, 'the original anchor was not changed');
      assert.deepEqual(scheduler.get(taskId).accountPool, [...pool].reverse());
    } finally { await resumed.app.close(); }
    assert.deepEqual(await Promise.all([primary, a, b].map(turnCount)), [0, 1, 1]);
  });
}
