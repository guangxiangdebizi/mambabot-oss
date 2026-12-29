// The second run after a usage limit (limit-rerun.js) with the real server and each service's CLI
// as the fakes play it: how the limit shows, what the usage says, how the reply goes on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { client, makeDirs, startApp, until } from './helpers.js';

const MIN = 60_000;
const PLANNED = /^额度 (?:\d+月\d+日 )?\d\d:\d\d 重置，\d\d:\d\d 会再跑一次$/;
// A regular time half a year away, so that it never comes before the reset.
const far = () => { const d = new Date(Date.now() + 180 * 24 * 60 * MIN); return `0 0 ${Math.min(28, d.getDate())} ${d.getMonth() + 1} *`; };

async function setup(t) {
  const dirs = await makeDirs();
  const fake = (name) => [fileURLToPath(new URL(`./fixtures/fake-${name}.mjs`, import.meta.url))];
  const home = { codex: join(dirs.root, 'codex'), gemini: join(dirs.root, 'gemini') };
  for (const dir of Object.values(home)) await mkdir(dir, { recursive: true });
  const files = { claude: join(dirs.root, 'claude-usage.json'), gemini: join(dirs.root, 'agy-usage.json') };
  let shift = 0; // how far the scheduler's clock is ahead
  /** What the service's usage says from now on: this much of its 5 hours used, back in half an hour. */
  const used = async (runtime, percent) => {
    const resetsAt = Date.now() + shift + 30 * MIN;
    const iso = new Date(resetsAt).toISOString();
    if (runtime === 'claude') await writeFile(files.claude, JSON.stringify([{ kind: 'session', group: 'session', percent, resets_at: iso }]));
    if (runtime === 'gemini') await writeFile(files.gemini, JSON.stringify([{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 1 - percent / 100, reset_time: iso }] }]));
    if (runtime === 'codex') {
      await writeFile(join(home.codex, 'fake-codex-usage.json'), JSON.stringify({ usedPercent: percent, windowDurationMins: 300, resetsAt: Math.floor(resetsAt / 1000) }));
      if (percent < 100) await writeFile(join(home.codex, 'fake-codex-no-limit'), '');
    }
  };
  for (const runtime of ['claude', 'codex', 'gemini']) await used(runtime, 100);
  Object.assign(process.env, { FAKE_CLAUDE_USAGE: files.claude, FAKE_AGY_USAGE: files.gemini });
  const ctx = await startApp(dirs, {
    durableRuns: false, limitLookAgainMs: 1, codexBin: process.execPath, codexPrefixArgs: fake('codex'), codexHome: home.codex,
    geminiBin: process.execPath, geminiPrefixArgs: fake('gemini'), geminiDir: home.gemini, geminiEmail: 'fake@example.test',
  });
  t.after(async () => {
    delete process.env.FAKE_CLAUDE_USAGE;
    delete process.env.FAKE_AGY_USAGE;
    await ctx.app.close();
    await dirs.cleanup();
  });
  const c = await client(ctx);
  await ctx.app.catalog.probing; // Creating a task requires the initial Claude model list.
  await until(async () => {
    const { runtimes } = await c.api('GET', '/api/models');
    return ['codex', 'gemini'].every((id) => runtimes.find((r) => r.id === id)?.models.length);
  }, 'models');
  const { scheduler, notifications } = ctx.app;
  scheduler.now = () => new Date(Date.now() + shift);
  return {
    c, app: ctx.app, scheduler, used,
    later: async (min) => { shift += min * MIN; await scheduler.tick(); },
    create: async (prompt, runtime) => (await c.api('POST', '/api/tasks', { name: '日报', prompt, runtime, cron: far() })).task.id,
    run: (id, what, find) => until(() => scheduler.runsFor(id).find(find), what),
    /** The notices of a task are these, and a moment later still. */
    told: async (id, kinds) => {
      const got = () => notifications.list().items.filter((n) => n.taskId === id).map((n) => n.kind);
      if (kinds.length) await until(() => got().length >= kinds.length, `notices ${kinds}`);
      await new Promise((r) => { setTimeout(r, 100); });
      assert.deepEqual(got(), kinds);
    },
  };
}

test('each service: a run cut off by its limit goes on in the same chat after the reset', async (t) => {
  const w = await setup(t);
  for (const [runtime, prompt, refusal, done, before] of [
    ['claude', 'claude-limit after-work echo 日报', /hit your limit/, /^echo:claude-limit after-work echo 日报/, ['运行 npm test：成功', 'notes.md', 'checked highlights']],
    ['codex', 'codex-limit 日报', /hit your usage limit/, /^CODEX_OK/, []],
    ['gemini', 'agy-limit 日报', /^Individual quota reached/, /^GEMINI:agy-limit 日报/, ['先查了一遍日志']],
  ]) {
    await w.used(runtime, 100);
    const id = await w.create(prompt, runtime);
    await w.c.api('POST', `/api/tasks/${id}/run`, {});
    const first = await w.run(id, `${runtime}: planned`, (r) => r.note);
    assert.deepEqual([first.status, first.trigger], ['error', 'manual'], runtime);
    assert.match(first.error, refusal);
    assert.match(first.note, PLANNED);
    await w.told(id, ['task_rerun']);
    assert.match((await w.c.api('GET', '/api/tasks')).tasks.find((x) => x.id === id).rerun.text, PLANNED);

    await w.used(runtime, 3);
    await w.later(33);
    const second = await w.run(id, `${runtime}: second run`, (r) => r.trigger === 'rerun' && r.status !== 'running');
    assert.deepEqual([second.status, second.rerunOf, second.conversationId], ['done', first.runId, first.conversationId], second.error);
    const conv = await w.c.conv(first.conversationId);
    const [cut, went] = conv.messages.filter((m) => m.role === 'assistant');
    assert.deepEqual([cut.id, cut.status, went.parentId, conv.leafId], [first.replyId, 'error', cut.parentId, went.id], 'another version of the same reply');
    assert.match(went.parts[0].text, /额度已重置/);
    const text = await w.c.text(conv.id);
    assert.match(text, done);
    for (const step of before) assert.ok(text.includes(step), `${runtime} is told: ${step}`);
    if (before.length) {
      assert.match(text, /不要重复已经完成的修改和命令/);
      assert.match(text, /report_task_outcome/);
      assert.doesNotMatch(text.slice(text.indexOf('[本次请求')), refusal, 'the refusal is not part of the work');
    }
    await w.told(id, ['task_rerun']); // on_error: a success is quiet
  }
});

test('an answer that only talks about a limit is an answer', async (t) => {
  const w = await setup(t);
  await w.used('gemini', 40);
  const { id, run } = await w.c.start('mention limit', { runtime: 'gemini' });
  await w.c.follow(id, run.id);
  const reply = await w.c.reply(id);
  assert.deepEqual([reply.status, reply.error], ['done', undefined]);
});

test('a task its service refuses for a limit starts after the reset, or at once when the limit is over', async (t) => {
  const w = await setup(t);
  const service = w.app.catalog.codexOf(null);
  for (const [percent, wait, told] of [[100, 33, ['task_rerun']], [3, 0, []]]) {
    await w.used('codex', percent);
    await service.setAvailability('limit', 'Codex 额度已用完');
    const id = await w.create('整理日报', 'codex');
    w.scheduler.get(id).nextRunAt = new Date(w.scheduler.now() - 1000).toISOString();
    await w.later(0);
    const first = await w.run(id, 'planned', (r) => r.note);
    assert.deepEqual([first.trigger, first.error], ['cron', 'Codex 额度已用完']);
    await w.told(id, told);
    await w.later(wait);
    const second = await w.run(id, 'second run', (r) => r.trigger === 'rerun' && r.status !== 'running');
    assert.equal(second.status, 'done', second.error);
    assert.match(await w.c.text(second.conversationId), /^CODEX:整理日报/);
    assert.equal(w.scheduler.runsFor(id).length, 2);
  }
});

test('the backup of a task goes first: nothing is planned when it takes over', async (t) => {
  const w = await setup(t);
  const { task } = await w.c.api('POST', '/api/tasks', { name: '日报', prompt: 'claude-limit 日报', runtime: 'claude', cron: far(), fallback: { runtime: 'codex' } });
  await w.c.api('POST', `/api/tasks/${task.id}/run`, {});
  const rec = await w.run(task.id, 'the end', (r) => r.status !== 'running');
  assert.equal(rec.status, 'done');
  assert.equal(w.scheduler.get(task.id).reruns, undefined);

  // Both at their limit: the reset of the one the reply ended on counts, and the reply goes on there.
  const both = await w.c.api('POST', '/api/tasks', { name: '周报', prompt: 'claude-limit codex-limit', runtime: 'claude', cron: far(), fallback: { runtime: 'codex' } });
  await w.c.api('POST', `/api/tasks/${both.task.id}/run`, {});
  await w.run(both.task.id, 'planned', (r) => r.note);
  assert.equal(w.scheduler.get(both.task.id).reruns[0].runtime, 'codex');
  await w.used('codex', 3);
  await w.later(33);
  const second = await w.run(both.task.id, 'second run', (r) => r.trigger === 'rerun' && r.status !== 'running');
  assert.equal(second.status, 'done', second.error);
  assert.deepEqual((await w.c.conv(second.conversationId)).messages.filter((m) => m.role === 'assistant').map((m) => [m.provider, m.status]),
    [['claude', 'transferred'], ['codex', 'error'], ['codex', 'done']]);
});
