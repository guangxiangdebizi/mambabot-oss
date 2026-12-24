import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUiAdapter } from '../src/ui-config.js';
import { UI_TOOLS, isSafeUiMcpTool, uiToolCall } from '../src/ui-mcp.js';
import { resolveSlotId, resolveWidgetId } from '../src/ui-layout-schema.js';
import { login, makeDirs, request, startApp } from './helpers.js';

function walkSchemaKeys(obj, hits = []) {
  if (!obj || typeof obj !== 'object') return hits;
  for (const [k, v] of Object.entries(obj)) {
    if (['oneOf', 'anyOf', 'allOf', '$ref'].includes(k)) hits.push(k);
    if (v && typeof v === 'object') walkSchemaKeys(v, hits);
  }
  return hits;
}

test('UI_TOOLS schemas are completely flat with zero oneOf/anyOf/allOf/$ref', () => {
  assert.ok(UI_TOOLS.length >= 6);
  for (const tool of UI_TOOLS) {
    const bad = walkSchemaKeys(tool.inputSchema);
    assert.deepEqual(bad, [], `tool ${tool.name} schema contains forbidden combinators: ${bad}`);
  }
});

test('isSafeUiMcpTool matches Claude/Codex/Antigravity names and excludes destructive non-UI tools', () => {
  assert.equal(isSafeUiMcpTool('edit_ui_layout'), true);
  assert.equal(isSafeUiMcpTool('mcp__assistant-tasks__edit_ui_layout'), true);
  assert.equal(isSafeUiMcpTool('mcp__assistant-tasks__undo_ui_config'), true);
  assert.equal(isSafeUiMcpTool('mcp__assistant-tasks__get_ui_config'), true);
  assert.equal(isSafeUiMcpTool('mcp__assistant-tasks__reset_ui_config'), true);
  assert.equal(isSafeUiMcpTool('mcp__assistant-tasks__delete_todo'), false);
  assert.equal(isSafeUiMcpTool('Bash'), false);
  assert.equal(isSafeUiMcpTool('Edit'), false);
});

test('Alias resolution for widgets and slots', () => {
  assert.equal(resolveWidgetId('permission_mode').id, 'perm');
  assert.equal(resolveWidgetId('context_meter').id, 'context');
  assert.equal(resolveWidgetId('compact_action').id, 'compact');
  assert.equal(resolveSlotId('composer.plus_menu').id, 'composer_plus');
  assert.equal(resolveSlotId('topbar.right').id, 'topbar_tools');
  assert.equal(resolveWidgetId('nonexistent_widget').id, null);
});

test('createUiAdapter editLayout atomic ops, capacity invariants, dryRun, REV_CONFLICT, persistent 30-step undo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-ui-v021-'));
  const pushed = [];
  const events = { emit: (type, ev) => pushed.push({ type, ...ev }) };
  try {
    const adapter = await createUiAdapter({ cfg: { dataDir: dir }, runtimeList: () => [], events, version: '0.21.0' });
    const meta0 = adapter.meta();
    assert.equal(meta0.rev, 1);
    assert.equal(meta0.canUndo, false);

    // 1. dryRun previews without bumping rev or mutating stored state
    const dry = await adapter.editLayout({
      surface: 'desktop',
      dryRun: true,
      ops: [{ op: 'place', widget: 'context', slot: 'composer_bar' }],
      reason: '预览移动上下文',
    }, { actor: 'ai' });
    assert.equal(dry.dryRun, true);
    assert.equal(adapter.meta().rev, 1);
    assert.deepEqual(adapter.get().layout.desktop.composer_bar.map((x) => x.id), ['translate', 'voice']);

    // 2. Real edit: move context + perm to desktop composer_bar, keep touch untouched
    const r1 = await adapter.editLayout({
      surface: 'desktop',
      expectedRev: 1,
      ops: [
        { op: 'place', widget: 'context', slot: 'composer_bar' },
        { op: 'place', widget: 'perm', slot: 'composer_bar', position: 'start' },
      ],
      reason: '桌面端把权限和上下文放到输入栏',
    }, { actor: 'ai' });
    assert.equal(r1.rev, 2);
    assert.equal(r1.canUndo, true);
    assert.deepEqual(r1.uiConfig.layout.desktop.composer_bar.map((x) => x.id), ['perm', 'translate', 'voice', 'context']);
    assert.deepEqual(r1.uiConfig.layout.touch.composer_bar.map((x) => x.id), ['translate', 'voice']);
    assert.equal(r1.uiConfig.composer.showPermChip, true);
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].type, 'ui');
    assert.equal(pushed[0].rev, 2);
    assert.equal(pushed[0].mutation.actor, 'ai');

    // 3. REV_CONFLICT rejects stale expectedRev
    await assert.rejects(() => adapter.editLayout({
      surface: 'desktop',
      expectedRev: 1,
      ops: [{ op: 'remove', widget: 'perm', slot: 'composer_bar' }],
    }), (err) => err.extra?.code === 'REV_CONFLICT');

    // 4. Touch composer_bar capacity invariant (max 3 items on touch)
    await assert.rejects(() => adapter.editLayout({
      surface: 'touch',
      ops: [
        { op: 'place', widget: 'context', slot: 'composer_bar' },
        { op: 'place', widget: 'perm', slot: 'composer_bar' },
        { op: 'place', widget: 'compact', slot: 'composer_bar' },
        { op: 'place', widget: 'model', slot: 'composer_bar' },
      ],
    }), (err) => err.extra?.code === 'SLOT_CAPACITY_EXCEEDED');
    assert.deepEqual(adapter.get().layout.touch.composer_bar.map((x) => x.id), ['translate', 'voice']);

    // 5. set_rule updates compact threshold cleanly
    const r2 = await adapter.editLayout({
      surface: 'touch',
      ops: [{
        op: 'set_rule', widget: 'compact', slot: 'composer_plus',
        when: 'conditional', conditions: [{ fact: 'context_pct', op: '>=', value: '85' }],
      }],
      reason: '压缩按钮改为 85% 才出现',
    }, { actor: 'ai' });
    assert.equal(r2.rev, 3);
    const compItem = r2.uiConfig.layout.touch.composer_plus.find((x) => x.id === 'compact');
    assert.equal(compItem.when, 'conditional');
    assert.equal(compItem.conditions[0].value, 85);

    // 6. Persistent undo across fresh createUiAdapter instance (simulates restart)
    const reloaded = await createUiAdapter({ cfg: { dataDir: dir }, runtimeList: () => [], events, version: '0.21.0' });
    assert.equal(reloaded.meta().rev, 3);
    assert.equal(reloaded.meta().undoDepth, 2);
    assert.equal(reloaded.history(10).length, 2);

    const undone = await reloaded.undo({ steps: 1 }, { actor: 'user' });
    assert.equal(undone.rev, 4);
    assert.deepEqual(undone.uiConfig.layout.desktop.composer_bar.map((x) => x.id), ['perm', 'translate', 'voice', 'context']);

    const toOne = await reloaded.undo({ targetRev: 1 }, { actor: 'user' });
    assert.deepEqual(toOne.uiConfig.layout.desktop.composer_bar.map((x) => x.id), ['translate', 'voice']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('uiToolCall handles get_ui_config, edit_ui_layout, undo_ui_config, reset_ui_config end-to-end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-ui-mcp-'));
  try {
    const adapter = await createUiAdapter({ cfg: { dataDir: dir }, runtimeList: () => [], events: { emit: () => {} }, version: '0.21.0' });
    const before = await uiToolCall(adapter, 'get_ui_config', {});
    assert.equal(before.rev, 1);
    assert.ok(before.effectiveSlots.desktop);
    assert.ok(before.effectiveSlots.touch);

    const edited = await uiToolCall(adapter, 'edit_ui_layout', {
      surface: 'touch',
      ops: [{ op: 'place', widget: 'compact', slot: 'composer_plus', position: 'start' }],
      reason: '手机端压缩放 + 号首位',
    });
    assert.equal(edited.rev, 2);
    assert.equal(edited.uiConfig.layout.touch.composer_plus[0].id, 'compact');

    const hist = await uiToolCall(adapter, 'undo_ui_config', { listHistory: true });
    assert.equal(hist.history.length, 1);
    assert.equal(hist.history[0].actor, 'ai');

    const undone = await uiToolCall(adapter, 'undo_ui_config', { steps: 1 });
    assert.equal(undone.rev, 3);

    const reset = await uiToolCall(adapter, 'reset_ui_config', { scope: 'touch' });
    assert.ok(reset.uiConfig);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP /api/ui-config/layout, /undo, /history routes work and reject unauthenticated requests', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  try {
    const unauth = await request(ctx.port, 'GET', '/api/ui-config/history');
    assert.equal(unauth.status, 401);

    const cookie = await login(ctx.port, ctx.password);
    const res = await request(ctx.port, 'POST', '/api/ui-config/layout', {
      cookie,
      body: {
        surface: 'desktop',
        reason: '测试移动',
        ops: [{ op: 'place', widget: 'context', slot: 'composer_bar' }],
      },
    });
    assert.equal(res.status, 200);
    assert.ok(res.json.rev >= 2);
    assert.equal(res.json.canUndo, true);
    assert.deepEqual(res.json.uiConfig.layout.desktop.composer_bar.map((x) => x.id), ['translate', 'voice', 'context']);

    const hist = await request(ctx.port, 'GET', '/api/ui-config/history', { cookie });
    assert.equal(hist.status, 200);
    assert.equal(hist.json.history.length, 1);

    const undone = await request(ctx.port, 'POST', '/api/ui-config/undo', { cookie, body: { steps: 1 } });
    assert.equal(undone.status, 200);
    assert.deepEqual(undone.json.uiConfig.layout.desktop.composer_bar.map((x) => x.id), ['translate', 'voice']);
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});
