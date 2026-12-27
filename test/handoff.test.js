import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CARRY_BUDGET, carryContext, carryOver, continuationNotes, historyText, toolNotes } from '../src/handoff.js';
import { codexInput } from '../src/codex.js';
import { acpContent } from '../src/gemini-protocol.js';
import { SnippetStore, isSafeSnippetTool, snippetToolCall } from '../src/snippets.js';
import { RunTools } from '../src/run-tools.js';
import { rollOutWidgets } from '../src/widget-rollout.js';
import { DEFAULT_LAYOUTS } from '../src/ui-layout-schema.js';
import { createUiAdapter } from '../src/ui-config.js';
import { fillSnippet, localDay, matchSnippets, placeholdersIn, snippetQuery } from '../public/snippet-fill.js';
import { login, makeDirs, rawPost, readEvents, request, startApp } from './helpers.js';

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
const FAKE_GEMINI = fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** A straight branch of `n` turns; every reply ran a failing command and edited a file. */
function branch(n, { textLen = 50, images = false } = {}) {
  const messages = [];
  let parent = null;
  for (let i = 0; i < n; i++) {
    const u = { id: `u${i}`, parentId: parent, role: 'user', parts: [{ type: 'text', text: `问题${i} ${'问'.repeat(textLen)}` }],
      attachments: images ? [{ id: `img${i}`, name: `p${i}.png`, type: 'image/png', size: 1000, image: true }] : [] };
    const a = { id: `a${i}`, parentId: u.id, role: 'assistant', provider: 'claude', status: 'done', parts: [
      { type: 'tool', name: 'Bash', state: 'error', summary: 'run tests', detail: 'npm test', output: `Error: Exit code 1\nline a\nline b\nAssertionError ${i}` },
      { type: 'tool', name: 'Edit', state: 'done', summary: `src/f${i}.js`, diff: { filePath: `src/f${i}.js` } },
      { type: 'tool', name: 'Read', state: 'done', summary: 'README.md' },
      { type: 'text', text: `回答${i} ${'答'.repeat(textLen)}` },
    ] };
    messages.push(u, a);
    parent = a.id;
  }
  return { messages, leafId: parent };
}

test('history keeps the old text format and adds tool notes per reply', () => {
  const conv = { messages: [
    { id: 'a', role: 'user', parts: [{ type: 'text', text: 'root' }] },
    { id: 'b', parentId: 'a', role: 'assistant', parts: [{ type: 'text', text: 'chosen' }] },
  ] };
  assert.equal(historyText(conv, 'b'), 'user: root\n\nassistant: chosen');
  const text = historyText(branch(1), 'a0');
  assert.match(text, /\[本轮工具\]\n- 运行 npm test：失败（退出码 1）\n {2}…line a\n {2}…line b\n {2}…AssertionError 0/);
  assert.match(text, /- 改动文件：src\/f0\.js/);
  assert.match(text, /- 另有 1 次读取、搜索等操作/);
});

test('handoff keeps delivered follow-ups in order, under the right speaker, without counting another turn', () => {
  const conv = branch(1);
  const reply = conv.messages[1];
  const tool = reply.parts[0];
  const sent = { type: 'followup', text: 'Check B', translation: { original: '看 B' }, attachments: [{ name: 'b.txt' }] };
  reply.parts = [
    { type: 'text', text: 'A' }, sent, tool, { type: 'followup', text: 'Check C' },
    { type: 'text', text: 'D' }, { type: 'followup', text: 'draft', undelivered: true, attachments: [{ name: 'draft.png' }] },
  ];
  reply.queued = [{ text: 'queued' }];
  reply.status = 'stopped';
  const ctx = carryContext(conv, reply.id);
  assert.match(ctx.text, /assistant: A\n\nuser: Check B\n附件：b\.txt\n\nuser: Check C\n\nassistant: D\n\[上一条回复/);
  assert.deepEqual([ctx.turns, ctx.tools, ctx.omitted], [1, 1, 0]);
  const notes = continuationNotes(conv, reply);
  assert.match(notes, /user: Check B[\s\S]*user: Check C[\s\S]*assistant: D/);
  assert.doesNotMatch(ctx.text + notes, /draft|queued|看 B/);
  reply.parts = [sent];
  assert.ok(historyText(conv, reply.id).includes('\n\nuser: Check B'));
  reply.parts = [{ ...sent, undelivered: true }];
  assert.match(historyText(conv, reply.id), /assistant: \[上一条回复在输出文字前被用户打断\]$/);
  assert.equal(continuationNotes(conv, reply), '');
});

test('a new continuation starts as the assistant even after a trailing follow-up', () => {
  const first = { id: 'a1', role: 'assistant', parentId: 'u', parts: [{ type: 'followup', text: 'Check A' }] };
  const next = { id: 'a2', role: 'assistant', parentId: 'u', parts: [
    { type: 'carry', failover: { previous: 'a1' } }, { type: 'text', text: 'Checked A' },
  ] };
  assert.match(continuationNotes({ messages: [first, next] }, next), /user: Check A\n\nassistant: Checked A/);
});

test('follow-up images share the existing limits with reply images and keep the newest attribution', () => {
  const conv = branch(1);
  const img = (id) => ({ id, name: id + '.png', type: 'image/png', size: 10 });
  const file = (id) => ({ type: 'file', attachment: img(id) });
  const extra = (id) => ({ type: 'followup', text: '', attachments: [img(id)] });
  conv.messages[1].parts = [file('b'), file('a'), extra('b'), file('c'), { ...extra('d'), undelivered: true }];
  const ctx = carryContext(conv, 'a0');
  assert.deepEqual(ctx.images.map(i => [i.id, i.role]), [['c', 'assistant'], ['b', 'user'], ['a', 'assistant']]);
  assert.match(ctx.text, /附件：b\.png/);
  assert.doesNotMatch(ctx.text, /d\.png/);
  for (const limit of [{ maxImages: 2 }, { imageBytes: 20 }]) {
    assert.deepEqual(carryContext(conv, 'a0', limit).images.map(i => i.id), ['c', 'b']);
  }
  conv.messages[1].parts.push({ type: 'text', text: 'x'.repeat(500) });
  conv.messages.push({ id: 'u1', parentId: 'a0', role: 'user', parts: [{ type: 'text', text: 'next' }] });
  assert.deepEqual(carryContext(conv, 'u1', { budget: 100 }).images, []);
});

test('tool notes: Codex exit codes and changed files, Antigravity edits, other failures', () => {
  const codex = toolNotes([
    { type: 'tool', name: 'commandExecution', state: 'done', summary: 'git status', exitCode: 0, output: 'clean' },
    { type: 'tool', name: 'commandExecution', state: 'error', summary: 'make', exitCode: 2, output: 'cc: error: x.c\nmake: *** [all] Error 2' },
    { type: 'tool', name: 'fileChange', state: 'done', summary: 'fileChange', detail: JSON.stringify([{ path: 'a/b.js', kind: { type: 'update' } }, { path: 'c.md' }]) },
    { type: 'tool', name: 'WebFetch', state: 'error', summary: 'https://x.test', output: '403 Forbidden' },
  ]);
  assert.equal(codex.count, 4);
  assert.match(codex.text, /- 运行 git status：成功/);
  assert.match(codex.text, /- 运行 make：失败（退出码 2）\n {2}…cc: error: x\.c\n {2}…make: \*\*\* \[all\] Error 2/);
  assert.match(codex.text, /- WebFetch https:\/\/x\.test 出错：403 Forbidden/);
  assert.match(codex.text, /- 改动文件：a\/b\.js、c\.md/);
  const agy = toolNotes([{ type: 'tool', name: 'Edit', state: 'done', summary: '/w/app.py' }, { type: 'tool', name: 'Bash', state: 'done', summary: 'List', detail: 'ls -la' }]);
  assert.match(agy.text, /- 运行 ls -la：成功\n- 改动文件：\/w\/app\.py/);
  assert.deepEqual(toolNotes([{ type: 'tool', name: 'Read', state: 'done' }]), { text: '', count: 0 });
  const many = toolNotes(Array.from({ length: 80 }, (_, i) => ({ type: 'tool', name: 'Bash', state: 'error', detail: `cmd-${i} ${'x'.repeat(200)}`, output: 'boom\n'.repeat(5) })));
  assert.ok(many.text.length <= 900);
});

test('handoff never splits a surrogate pair at a summary or history boundary', () => {
  const cmd = summary => ({ type: 'tool', name: 'commandExecution', state: 'done', summary });
  const plain = cmd('x'.repeat(110));
  const fill = Array(7).fill(plain);
  const prefix = toolNotes([...fill, cmd('a')]).text.indexOf('a');
  const notes = toolNotes([...fill, cmd('y'.repeat(898 - prefix) + '🚀hello')]);
  assert.ok(notes.text.isWellFormed());
  assert.ok(notes.text.endsWith('y…'));
  assert.ok(notes.text.length <= 900);
  assert.ok(toolNotes([cmd('x'.repeat(118) + '🚀hello')]).text.isWellFormed());
  const conv = { messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: '🚀'.repeat(200) }] }] };
  for (let budget = 1; budget <= 150; budget++) {
    const text = historyText(conv, 'u', { budget });
    assert.ok(text.isWellFormed() && text.length <= budget);
  }
  assert.equal(historyText(conv, 'u'), 'user: ' + '🚀'.repeat(200));
});

test('handoff also repairs an error line already cut in a saved tool result', () => {
  const output = ('a'.repeat(15993) + '\nline 🚀').slice(0, 16000);
  assert.ok(!output.isWellFormed());
  const conv = branch(1);
  conv.messages[1].parts[0].output = output;
  assert.ok(historyText(conv, 'a0').isWellFormed());
});

test('the carried history never exceeds its budget, keeps the newest turns and says what it dropped', () => {
  for (const n of [1, 3, 12, 60]) {
    for (const textLen of [5, 400, 5000]) {
      const conv = branch(n, { textLen, images: true });
      for (const budget of [0, 30, 120, 500, 2000, 20000, CARRY_BUDGET]) {
        const ctx = carryContext(conv, conv.leafId, { budget });
        assert.ok(ctx.text.length <= budget, `n=${n} len=${textLen} budget=${budget}: ${ctx.text.length}`);
        if (budget >= 120) assert.match(ctx.text, new RegExp(`回答${n - 1}`), 'the newest reply is always there');
        if (ctx.omitted && budget >= 120) assert.match(ctx.text, new RegExp(`^\\[更早的 ${ctx.omitted} 条消息超出交接长度，未带上\\]`));
      }
    }
  }
  const big = branch(60, { textLen: 400 });
  const ctx = carryContext(big, big.leafId, { budget: 5000 });
  assert.ok(ctx.omitted > 0 && ctx.turns < 60 && ctx.tools > 0);
  assert.ok(!ctx.text.includes('问题0 '), 'the oldest turns go first');
  // A single huge newest message is cut in the middle, not dropped.
  const huge = { messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: `开头${'中'.repeat(50000)}结尾` }] }] };
  const one = carryContext(huge, 'u', { budget: 1000 });
  assert.ok(one.text.length <= 1000 && one.text.includes('开头') && one.text.endsWith('结尾') && one.text.includes('中间省略'));
});

test('carryOver: images per engine, captions inside the budget, the marker only on a real switch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'carry-'));
  try {
    const file = join(dir, 'p.png');
    await writeFile(file, PNG);
    const uploads = { get: (id) => (id === 'gone' ? { id, type: 'image/png', path: join(dir, 'missing.png') } : { id, type: 'image/png', path: file }) };
    const conv = branch(6, { textLen: 20, images: true });
    conv.messages[10].attachments.push({ id: 'gone', name: 'gone.png', type: 'image/png', size: 10, image: true });
    const to = { provider: 'codex', machine: null };
    const out = await carryOver(conv, conv.leafId, { uploads, header: 'H：', to, toName: 'Codex' });
    const images = out.blocks.filter((b) => b.type === 'image');
    assert.deepEqual(out.ctx.images.map((x) => x.id), ['gone', 'img5', 'img4', 'img3'], 'the newest four images');
    assert.equal(images.length, 3, 'one file is gone: the other three go along');
    assert.deepEqual(images[0].source, { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') });
    assert.equal(out.blocks.at(-1).text, '当前消息：');
    assert.match(out.blocks.find((b) => b.type === 'text' && b.text.includes('随交接附上')).text, /p\d\.png（所有者上传）/);
    assert.deepEqual(out.part, { type: 'carry', from: 'claude', to: 'codex', toName: 'Codex', turns: 6, tools: 12, images: 3, chars: out.ctx.text.length, omitted: 0 });
    // Codex gets data: URLs, ACP gets base64 parts, Claude the blocks as they are.
    const cx = codexInput(out.blocks);
    assert.equal(cx.filter((p) => p.type === 'image').length, 3);
    assert.ok(cx.find((p) => p.type === 'image').url.startsWith('data:image/png;base64,iVBOR'));
    const acp = acpContent(out.blocks);
    assert.deepEqual(acp.find((p) => p.type === 'image'), { type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' });
    // The whole carried text stays within the budget, captions included.
    for (const budget of [400, 3000]) {
      const small = await carryOver(conv, conv.leafId, { uploads, header: 'H：', to, budget });
      const chars = small.blocks.filter((b) => b.type === 'text').reduce((n, b) => n + b.text.length, 0) - 'H：\n'.length - '当前消息：'.length;
      assert.ok(chars <= budget, `${chars} > ${budget}`);
    }
    // Image-only additions keep their owner caption. Never request a draft from the upload store.
    const added = branch(1);
    const image = { id: 'added', name: 'added.png', type: 'image/png', size: PNG.length };
    added.messages[1].parts.push(
      { type: 'followup', attachments: [image] },
      { type: 'followup', attachments: [{ ...image, id: 'draft' }], undelivered: true },
    );
    const store = { get(id) { assert.equal(id, 'added'); return uploads.get(id); } };
    const moved = await carryOver(added, 'a0', { uploads: store, header: 'H：', to });
    assert.equal(moved.part.images, 1);
    assert.match(moved.blocks[1].text, /added\.png（所有者上传）/);
    assert.equal(moved.blocks[2].source.data, PNG.toString('base64'));
    // Same service, account and computer (an interrupted reply, a lost thread): no marker.
    const same = await carryOver(conv, conv.leafId, { uploads, header: 'H：', to: { provider: 'claude', account: null } });
    assert.equal(same.part, null);
    // No uploads store, no images; nothing on the branch, nothing to carry.
    assert.equal((await carryOver(conv, conv.leafId, { header: 'H：', to })).blocks.length, 1);
    assert.equal(await carryOver({ messages: [] }, null, { header: 'H：', to }), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a branch moves Claude → Antigravity → Codex → Antigravity with its images and tool notes; Codex → Claude too', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, {
    codexBin: process.execPath, codexPrefixArgs: [FAKE_CODEX], codexHome: dirs.root, codexEmail: '',
    geminiBin: process.execPath, geminiPrefixArgs: [FAKE_GEMINI], geminiDir: dirs.root,
  });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const up = await rawPost(ctx.port, '/api/uploads', PNG, { 'Content-Type': 'image/png', 'X-File-Name': 'shot.png', Cookie: cookie });
    assert.equal(up.status, 201, up.text);
    const imageId = up.json.attachment.id;
    const reply = async (conv, text, extra = {}) => {
      const sent = await api('POST', `/api/conversations/${conv}/messages`, { text, ...extra });
      assert.equal(sent.status, 201, sent.text);
      await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie);
      const msg = (await api('GET', `/api/conversations/${conv}`)).json.conversation.messages.find((x) => x.id === sent.json.assistantMessage.id);
      return { msg, text: msg.parts.filter((p) => p.type === 'text').map((p) => p.text).join(''), carry: msg.parts.find((p) => p.type === 'carry') || null };
    };

    const conv = (await api('POST', '/api/conversations', {})).json.conversation.id;
    const c1 = await reply(conv, 'echo look', { attachments: [imageId] });
    assert.equal(c1.msg.provider, 'claude');
    assert.equal(c1.carry, null, 'the first reply carries nothing');
    const g1 = await reply(conv, 'run bash tool', { parentId: c1.msg.id, runtime: 'gemini' });
    assert.equal(g1.text, 'TOOL_OK');
    assert.deepEqual({ ...g1.carry, chars: 0 }, { type: 'carry', from: 'claude', to: 'gemini', toName: 'Antigravity', turns: 1, tools: 0, images: 1, chars: 0, omitted: 0 });

    const x1 = await reply(conv, 'capture input', { parentId: g1.msg.id, runtime: 'codex' });
    const input = JSON.parse(x1.text);
    assert.match(input[0].text, /^以下是当前分支的可见文字历史：\nuser: echo look\n附件：shot\.png/);
    assert.match(input[0].text, /\[本轮工具\]\n- 运行 ls -la：成功/);
    const pic = input.find((p) => p.type === 'image');
    assert.equal(pic.url, `data:image/png;base64,${PNG.toString('base64')}`);
    assert.equal(input.at(-1).text, 'capture input');
    assert.equal(x1.carry.from, 'gemini');
    assert.equal(x1.carry.to, 'codex');
    assert.deepEqual([x1.carry.turns, x1.carry.tools, x1.carry.images], [2, 1, 1]);
    assert.equal(x1.msg.parts[0].type, 'carry', 'the marker sits at the start of the reply');

    // Continuing on Codex resumes its thread: nothing is carried, no marker.
    const x2 = await reply(conv, 'hello', { parentId: x1.msg.id, runtime: 'codex' });
    assert.equal(x2.text, 'CODEX:hello');
    assert.equal(x2.carry, null);

    const g2 = await reply(conv, 'capture context', { parentId: x2.msg.id, runtime: 'gemini' });
    const prompt = JSON.parse(g2.text);
    assert.deepEqual(prompt.find((p) => p.type === 'image'), { type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' });
    assert.match(prompt[0].text, /以下是当前分支的可见历史（跨服务切换时作为上下文）：/);
    assert.equal(g2.carry.from, 'codex');

    // Codex → Claude: Claude gets the image as a content block (the fake shows it as [image:…]).
    const conv2 = (await api('POST', '/api/conversations', {})).json.conversation.id;
    const y1 = await reply(conv2, 'hello', { attachments: [imageId], runtime: 'codex' });
    assert.equal(y1.msg.provider, 'codex');
    const y2 = await reply(conv2, 'echo again', { parentId: y1.msg.id, runtime: 'claude' });
    assert.match(y2.text, /^echo:从 Codex 切换到 Claude，以下是当前分支的可见历史：/);
    assert.match(y2.text, /\[随交接附上的图片：shot\.png（所有者上传）\] \[image:image\/png\] 当前消息： echo again/);
    assert.deepEqual([y2.carry.from, y2.carry.to, y2.carry.images], ['codex', 'claude', 1]);
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('prompt templates: placeholders, matching and the /p trigger', () => {
  assert.deepEqual(placeholdersIn('a {{selection}} b {{ Clipboard }} {{selection}} {{other}}'), ['selection', 'clipboard']);
  assert.equal(fillSnippet('翻译：{{selection}}｜{{clipboard}}｜{{ date }}｜{{other}}', { selection: 'S', date: '2026-12-12' }), '翻译：S｜｜2026-12-12｜{{other}}');
  assert.match(localDay(new Date(2026, 0, 5)), /^2026-01-05$/);
  const list = [{ name: '周报', text: '整理周报' }, { name: '翻译', text: '把下面翻成英文：周报' }, { name: 'Review', text: 'code review' }];
  assert.deepEqual(matchSnippets(list, '周').map((s) => s.name), ['周报', '翻译']);
  assert.deepEqual(matchSnippets(list, 'rev').map((s) => s.name), ['Review']);
  assert.equal(matchSnippets(list, '').length, 3);
  assert.equal(snippetQuery('/p'), '');
  assert.equal(snippetQuery('/p 周报'), '周报');
  assert.equal(snippetQuery('/perm'), null);
  assert.equal(snippetQuery('hello /p'), null);
});

test('prompt templates: store, HTTP routes and the assistant-tasks MCP tools', async () => {
  const dirs = await makeDirs();
  await mkdir(dirs.dataDir, { recursive: true });
  const store = await new SnippetStore(dirs.dataDir).load();
  const a = await store.create({ name: ' 周报 ', text: '整理成周报：\n{{selection}}\n\n' });
  assert.equal(a.name, '周报');
  assert.equal(a.text, '整理成周报：\n{{selection}}');
  await assert.rejects(store.create({ name: '周报', text: 'x' }), (e) => e.status === 409);
  await assert.rejects(store.create({ name: '', text: 'x' }), (e) => e.status === 400);
  await assert.rejects(store.create({ name: 'n', text: '   ' }), (e) => e.status === 400);
  await assert.rejects(store.create({ name: 'x'.repeat(41), text: 'x' }), (e) => e.status === 400);
  const b = await store.create({ name: '翻译', text: '翻成英文：{{clipboard}}' });
  await assert.rejects(store.update(b.id, { name: '周报' }), (e) => e.status === 409);
  assert.equal((await store.update(b.id, { text: '翻成日文' })).text, '翻成日文');
  assert.deepEqual((await store.save({ name: '周报', text: '新周报' })).created, false);
  assert.equal(store.byName('周报').text, '新周报');
  await store.remove(b.id);
  await assert.rejects(store.remove(b.id), (e) => e.status === 404);
  const reloaded = await new SnippetStore(dirs.dataDir).load();
  assert.deepEqual(reloaded.list().map((s) => [s.name, s.text]), [['周报', '新周报']]);
  assert.equal(JSON.parse(await readFile(join(dirs.dataDir, 'snippets.json'), 'utf8')).version, 1);
  // The MCP tools the AI uses for 「把这段存成模板」.
  const saved = await snippetToolCall(reloaded, 'save_prompt_template', { name: '日报', text: '今天 {{date}}' });
  assert.equal(saved.created, true);
  assert.deepEqual((await snippetToolCall(reloaded, 'list_prompt_templates', {})).templates.map((t) => t.name).sort(), ['周报', '日报'].sort());
  assert.equal((await snippetToolCall(reloaded, 'delete_prompt_template', { name: '日报' })).deleted.name, '日报');
  await assert.rejects(snippetToolCall(reloaded, 'delete_prompt_template', { name: '日报' }));
  assert.equal(isSafeSnippetTool('mcp__assistant-tasks__save_prompt_template'), true);
  assert.equal(isSafeSnippetTool('list_prompt_templates'), true);
  assert.equal(isSafeSnippetTool('mcp__assistant-tasks__delete_prompt_template'), false);
  const allowed = new RunTools({ dataDir: dirs.dataDir }).allowedToolsArg().split(',');
  assert.ok(allowed.includes('mcp__assistant-tasks__save_prompt_template'));
  assert.ok(!allowed.includes('mcp__assistant-tasks__delete_prompt_template'));
  await dirs.cleanup();

  const dirs2 = await makeDirs();
  const ctx = await startApp(dirs2);
  try {
    assert.equal((await request(ctx.port, 'GET', '/api/snippets')).status, 401);
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const made = await api('POST', '/api/snippets', { name: '审稿', text: '帮我审一下：{{selection}}' });
    assert.equal(made.status, 201, made.text);
    assert.equal((await api('POST', '/api/snippets', { name: '审稿', text: 'x' })).status, 409);
    const changed = await api('PUT', `/api/snippets/${made.json.snippet.id}`, { name: '审稿', text: '再审一下' });
    assert.equal(changed.json.snippet.text, '再审一下');
    assert.equal((await api('PUT', '/api/snippets/nope', { text: 'x' })).status, 404);
    // Saved by the AI through MCP: shows up in the owner's list.
    const token = ctx.app.taskMcp.serverFor('run-snip').headers.Authorization.slice(7);
    const mcp = (id, method, params) => request(ctx.port, 'POST', '/internal/mcp/tasks', {
      body: { jsonrpc: '2.0', id, method, params }, headers: { Authorization: `Bearer ${token}`, Origin: null },
    }).then((r) => r.json.result);
    const names = (await mcp(1, 'tools/list', {})).tools.map((t) => t.name);
    assert.ok(['list_prompt_templates', 'save_prompt_template', 'delete_prompt_template'].every((n) => names.includes(n)));
    const res = await mcp(2, 'tools/call', { name: 'save_prompt_template', arguments: { name: '会议纪要', text: '整理会议纪要：{{clipboard}}' } });
    assert.equal(JSON.parse(res.content[0].text).created, true);
    assert.deepEqual((await api('GET', '/api/snippets')).json.snippets.map((s) => s.name), ['会议纪要', '审稿']);
    assert.equal((await mcp(3, 'tools/call', { name: 'save_prompt_template', arguments: { name: '', text: 'x' } })).isError, true);
    const del = await api('DELETE', `/api/snippets/${made.json.snippet.id}`);
    assert.deepEqual(del.json.snippets.map((s) => s.name), ['会议纪要']);
    ctx.app.taskMcp.runEnded('run-snip');
  } finally { await ctx.app.close(); await dirs2.cleanup(); }
});

test('the voice widget reaches layouts saved before it existed, once', async () => {
  const old = structuredClone(DEFAULT_LAYOUTS.standard);
  for (const s of ['desktop', 'touch']) old[s].composer_bar = old[s].composer_bar.filter((x) => x.id !== 'voice');
  const rolled = rollOutWidgets(old, 'standard', null);
  assert.deepEqual(rolled, DEFAULT_LAYOUTS.standard);
  assert.equal(rollOutWidgets(old, 'standard', ['upload', 'voice']), null, 'removed by the owner: stays removed');
  const full = structuredClone(old);
  full.touch.composer_bar = [{ id: 'perm' }, { id: 'context' }, { id: 'compact' }];
  assert.deepEqual(rollOutWidgets(full, 'standard', null).touch.composer_bar.map((x) => x.id), ['perm', 'context', 'compact'], 'a full slot stays as it is');

  const dir = await mkdtemp(join(tmpdir(), 'mb-ui-voice-'));
  try {
    const config = { ...structuredClone((await createUiAdapter({ cfg: { dataDir: join(dir, 'x') }, runtimeList: () => [] })).get()), layout: old };
    await writeFile(join(dir, 'ui-config.json'), JSON.stringify({ schemaVersion: 2, epoch: 'e', rev: 3, config }));
    const adapter = await createUiAdapter({ cfg: { dataDir: dir }, runtimeList: () => [], events: { emit() {} } });
    assert.equal(adapter.get().preset, 'standard');
    assert.deepEqual(adapter.get().layout.touch.composer_bar.map((x) => x.id), ['translate', 'voice']);
    const removed = await adapter.editLayout({ surface: 'both', ops: [{ op: 'remove', widget: 'voice', slot: 'composer_bar' }] });
    assert.deepEqual(removed.uiConfig.layout.touch.composer_bar.map((x) => x.id), ['translate']);
    const again = await createUiAdapter({ cfg: { dataDir: dir }, runtimeList: () => [], events: { emit() {} } });
    assert.deepEqual(again.get().layout.desktop.composer_bar.map((x) => x.id), ['translate']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
