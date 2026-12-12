// v0.23: one place per widget and surface. Old saved layouts lose their duplicate entries once;
// layouts the owner arranged keep their slots apart from the duplicates; MCP copy is a move.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUiAdapter, normalizeUiConfig } from '../src/ui-config.js';
import { DEFAULT_LAYOUTS, SURFACE_IDS, SLOT_IDS, applyLayoutOps } from '../src/ui-layout-schema.js';
import { LAYOUT_VERSION, dedupeSurface, migrateLayout } from '../src/ui-layout-migrate.js';

const it = (id, extra) => (extra ? { id, ...extra } : { id });
// The browser's copy (public/widget-registry.js needs `window`, so read its literal).
const clientSrc = fs.readFileSync(new URL('../public/widget-registry.js', import.meta.url), 'utf8');
const clientLiteral = clientSrc.match(/export const DEFAULT_LAYOUTS = (\{[\s\S]*?\n\});/)[1];
// eslint-disable-next-line no-new-func
const CLIENT_LAYOUTS = new Function('it', `return ${clientLiteral};`)(it);
const ids = (list) => list.map((x) => x.id);
const OLD_STANDARD = {
  composer_bar: [],
  composer_plus: ['upload', 'slash', 'perm', 'side', 'context', 'compact', 'usage', 'settings'].map(it),
  topbar_tools: [it('notify')],
  topbar_menu: ['files', 'terminal', 'browser', 'side'].map(it),
};

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aw-uimig-'));
}

async function adapterWith(envelope) {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'ui-config.json'), JSON.stringify(envelope));
  const ui = await createUiAdapter({ cfg: { dataDir: dir }, runtimeList: () => [] });
  return { ui, dir };
}

test('default layouts: the client copy matches the server and no widget sits in two slots', () => {
  assert.deepEqual(CLIENT_LAYOUTS, DEFAULT_LAYOUTS);
  for (const [preset, layout] of Object.entries(DEFAULT_LAYOUTS)) {
    for (const surface of SURFACE_IDS) {
      const all = SLOT_IDS.flatMap((s) => ids(layout[surface][s]));
      assert.equal(new Set(all).size, all.length, `${preset}/${surface} has a duplicate: ${all}`);
      assert.ok(!ids(layout[surface].composer_plus).includes('settings'), 'Settings is reached from the sidebar');
      assert.ok(!ids(layout[surface].composer_plus).includes('usage'), 'usage lives in Settings');
    }
  }
});

test('an old standard file still loads as the 标准 preset, with the new defaults, once', async () => {
  const cfg = { ...normalizeUiConfig({ preset: 'standard' }), preset: 'standard', layout: { desktop: OLD_STANDARD, touch: OLD_STANDARD } };
  const { ui, dir } = await adapterWith({ schemaVersion: 2, epoch: 'e1', rev: 3, config: cfg });
  const now = ui.get();
  assert.equal(now.preset, 'standard');
  assert.deepEqual(now.layout, DEFAULT_LAYOUTS.standard);
  assert.equal(ui.meta().canUndo, true, 'the cleanup can be undone');
  await new Promise((r) => setTimeout(r, 50));
  const disk = JSON.parse(fs.readFileSync(path.join(dir, 'ui-config.json'), 'utf8'));
  assert.equal(disk.layoutVersion, LAYOUT_VERSION);
  assert.equal(disk.rev, 4);
});

test('a file already at the current layout version is left alone', async () => {
  const cfg = { ...normalizeUiConfig({ preset: 'standard' }), layout: { desktop: OLD_STANDARD, touch: OLD_STANDARD } };
  const { ui } = await adapterWith({ schemaVersion: 2, layoutVersion: LAYOUT_VERSION, epoch: 'e2', rev: 7, config: cfg });
  assert.deepEqual(ids(ui.get().layout.desktop.composer_plus), ids(OLD_STANDARD.composer_plus));
  assert.equal(ui.meta().rev, 7);
});

test('an arranged layout keeps its slots; only a duplicate is merged, resident slot first', () => {
  const surface = {
    composer_bar: [it('git')],
    composer_plus: [it('upload'), it('settings'), it('files'), it('git')],
    topbar_tools: [it('notify')],
    topbar_menu: [it('files'), it('tasks')],
  };
  const { layout, changed } = migrateLayout({ desktop: surface, touch: structuredClone(surface) }, 'custom');
  assert.equal(changed, true);
  assert.deepEqual(ids(layout.desktop.composer_bar), ['git'], 'resident slot wins');
  assert.deepEqual(ids(layout.desktop.composer_plus), ['upload', 'settings'], 'what the owner put there stays');
  assert.deepEqual(ids(layout.desktop.topbar_menu), ['files', 'tasks'], 'files goes to its home menu');
  const plain = { composer_bar: [], composer_plus: [it('upload')], topbar_tools: [], topbar_menu: [it('files')] };
  assert.deepEqual(dedupeSurface(plain), []);
});

test('MCP place with mode=copy is a move and says so', () => {
  const cfg = normalizeUiConfig({ preset: 'standard' });
  const res = applyLayoutOps(cfg, { ops: [{ op: 'place', widget: 'files', slot: 'composer_plus', mode: 'copy' }], surface: 'desktop' });
  const desk = res.nextConfig.layout.desktop;
  assert.ok(ids(desk.composer_plus).includes('files'));
  assert.ok(!ids(desk.topbar_menu).includes('files'));
  assert.ok(res.warnings.some((w) => w.code === 'DUPLICATE_MERGED' && w.widget === 'files'));
});
