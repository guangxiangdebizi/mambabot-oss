import test from 'node:test';
import assert from 'node:assert/strict';
import { selectVisibleProjects } from '../public/sidebar-collapse.js';

const projects = Array.from({ length: 13 }, (_, i) => ({ id: `p${i}` }));
const ids = (r) => r.visible.map((p) => p.id);

test('the sidebar lists the first five projects in the owner order and folds the rest', () => {
  const r = selectVisibleProjects(projects);
  assert.deepEqual(ids(r), ['p0', 'p1', 'p2', 'p3', 'p4']);
  assert.equal(r.hiddenCount, 8);
  assert.equal(selectVisibleProjects(projects, { expanded: true }).visible.length, 13);
});

test('pinned, running, open and current projects stay listed beyond the limit', () => {
  const list = projects.map((p) => ({ ...p, pinned: p.id === 'p6', running: p.id === 'p8' }));
  const r = selectVisibleProjects(list, { openIds: new Set(['p10']), currentId: 'p12' });
  assert.deepEqual(ids(r), ['p0', 'p1', 'p2', 'p3', 'p4', 'p6', 'p8', 'p10', 'p12']);
  assert.equal(r.hiddenCount, 4);
});

test('a list only one over the limit is not worth a fold button', () => {
  const r = selectVisibleProjects(projects.slice(0, 6));
  assert.equal(r.visible.length, 6);
  assert.equal(r.expandable, false);
});
