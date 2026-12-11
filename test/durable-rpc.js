import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCounting, client, makeDirs, startApp, until } from './helpers.js';

// Codex and Antigravity replies that outlive a restart of the server.

export const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const SERVICES = {
  codex: (dirs) => ({ codexBin: process.execPath, codexPrefixArgs: [fixture('fake-codex.mjs')], codexHome: dirs.root }),
  gemini: (dirs) => ({ geminiBin: process.execPath, geminiPrefixArgs: [fixture('fake-gemini.mjs')], geminiDir: dirs.root, geminiEmail: 'g@example.test' }),
};
// What the fake services answer to 'next', and what makes them ask for an approval.
const SAYS = { codex: 'CODEX:next', gemini: 'GEMINI:next' };
const ASKS = { codex: 'permission', gemini: 'ask permission' };

export const textOf = (msg) => msg.parts.filter((p) => p.type === 'text').map((p) => p.text).join('');

/** The counting alone, without the answer to a queued message after it. */
const counted = (msg) => textOf({ parts: msg.parts.slice(0, (msg.parts.findIndex((p) => p.type === 'followup') + 1 || Infinity) - 1) });

export function durableTests(provider) {
  const setup = async () => {
    const dirs = await makeDirs();
    const cfg = SERVICES[provider](dirs);
    const box = { dirs, ctx: await startApp(dirs, cfg), cookie: null };
    box.open = async () => {
      const c = await client(box.ctx, box.cookie);
      box.cookie = c.cookie;
      return c;
    };
    box.restart = async (between = () => {}) => {
      await box.ctx.app.close();
      await between();
      box.ctx = await startApp(dirs, cfg);
      return box.open();
    };
    box.file = (id) => join(dirs.dataDir, 'conversations', `${id}.json`);
    box.end = async () => { await box.ctx.app.close(); await dirs.cleanup(); };
    const c = await box.open();
    await c.api('PUT', '/api/prefs', { provider });
    return { box, c };
  };
  const done = (c, id) => until(async () => { const m = await c.reply(id); return m.status !== 'running' && m; }, 'the end', 20000);

  test(`a ${provider} reply keeps running through two restarts, then takes its queued message`, async () => {
    const { box, c: c0 } = await setup();
    let c = c0;
    try {
      const { id } = await c.start('count', { runtime: provider });
      await until(async () => (await c.text(id)).includes('第5行'), 'the first lines');
      await c.api('POST', `/api/conversations/${id}/followups`, { text: 'next' });
      for (let i = 0; i < 2; i += 1) {
        const started = Date.now();
        c = await box.restart();
        assert.ok(Date.now() - started < 6000, 'a running reply does not hold up the restart');
        const msg = await c.reply(id);
        assert.ok(msg.status === 'running' || (i && msg.status === 'done'), msg.error);
        if (msg.status === 'done') break;
        const before = assertCounting(counted(msg), 5);
        await until(async () => { const m = await c.reply(id); return m.status === 'done' || assertCounting(counted(m)) > before + 5; }, 'more lines');
      }
      const msg = await done(c, id);
      assert.equal(msg.status, 'done', msg.error);
      const at = msg.parts.findIndex((p) => p.type === 'followup');
      assert.ok(at > 0, 'the queued message was taken');
      assert.equal(assertCounting(msg.parts.slice(0, at).filter((p) => p.type === 'text').map((p) => p.text).join('')), 60);
      assert.equal(textOf({ parts: msg.parts.slice(at) }), SAYS[provider]);
      assert.ok(!msg.queued?.length);
      if (provider === 'gemini') assert.equal(msg.usage.inputTokens, 100);
      else assert.equal(msg.usage.inputTokens + msg.usage.cacheReadTokens, 800);
      await until(async () => !JSON.parse(await readFile(box.file(id), 'utf8')).live, 'the last save');

      // The next message continues the same session of the CLI.
      const key = provider === 'codex' ? 'codexThreadId' : 'geminiSessionId';
      await c.api('POST', `/api/conversations/${id}/messages`, { text: 'again', parentId: msg.id });
      assert.equal((await done(c, id))[key], msg[key]);
    } finally { await box.end(); }
  });

  test(`a ${provider} approval asked before a restart can be answered after it`, async () => {
    const { box, c: c0 } = await setup();
    try {
      const { id } = await c0.start(ASKS[provider], { runtime: provider });
      const pending = async (c) => (await c.reply(id)).parts.find((p) => p.type === 'approval' && p.state === 'pending');
      const first = await until(() => pending(c0), 'the approval');
      const c = await box.restart();
      const ask = await until(() => pending(c), 'the approval after the restart');
      assert.equal(ask.id, first.id);
      await c.api('POST', `/api/conversations/${id}/approvals/${ask.id}`, { decision: 'allow_run' });
      const msg = await done(c, id);
      assert.equal(msg.status, 'done', msg.error);
      assert.equal(textOf(msg), 'ALLOWED');
    } finally { await box.end(); }
  });

  test(`a ${provider} reply is stopped after a restart, and one whose process is gone says so`, async () => {
    const { box, c: c0 } = await setup();
    try {
      const { id } = await c0.start('count', { runtime: provider });
      await until(async () => (await c0.text(id)).includes('第3行'), 'the first lines');
      let c = await box.restart();
      await c.api('POST', `/api/conversations/${id}/stop`, {});
      const stopped = await done(c, id);
      assert.equal((await until(async () => { const m = await c.reply(id); return m.status === 'stopped' && m; }, 'the stop')).status, 'stopped');
      assertCounting(textOf(stopped), 3);

      const other = await c.start('count', { runtime: provider });
      await until(async () => (await c.text(other.id)).includes('第3行'), 'the first lines');
      c = await box.restart(async () => {
        const saved = JSON.parse(await readFile(box.file(other.id), 'utf8'));
        saved.live.runId = '00000000-0000-4000-8000-000000000000';
        await writeFile(box.file(other.id), JSON.stringify(saved));
      });
      const msg = await done(c, other.id);
      assert.equal(msg.status, 'interrupted');
      assert.match(msg.error, /服务在回复过程中重启/);
    } finally { await box.end(); }
  });

  test(`a crash during a ${provider} reply loses nothing`, async () => {
    const { box, c: c0 } = await setup();
    try {
      const { id } = await c0.start('count', { runtime: provider });
      await until(async () => (await readFile(box.file(id), 'utf8')).includes('第10行'), 'a save');
      const disk = readFileSync(box.file(id), 'utf8');
      for (const run of box.ctx.app.runs.active.values()) { run.detached = true; run.child.detach(); }
      box.ctx.app.runs.active.clear();
      const c = await box.restart(() => writeFileSync(box.file(id), disk));
      const msg = await done(c, id);
      assert.equal(msg.status, 'done', msg.error);
      assert.equal(assertCounting(textOf(msg)), 60);
    } finally { await box.end(); }
  });
}
