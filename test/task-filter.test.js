import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NO_FILTER, excerptOf, filterTasks, marked, wordsOf } from '../public/task-filter.js';

const long = `先登录后台，打开内容页。${'逐条核对标题和封面。'.repeat(20)}最后汇总成日报，发到群里，附上 Dashboard 链接。${'结束后清理临时文件。'.repeat(20)}`;
const tasks = [
  { id: 'a', name: '每日晨报', prompt: '汇总昨天的进展', enabled: true, projectId: 'p1' },
  { id: 'b', name: '平台巡检', prompt: long, enabled: true, projectId: 'p1' },
  { id: 'c', name: '日报归档', prompt: '归档上周文件', enabled: false, projectId: 'p1' },
  { id: 'd', name: 'Weekly DIGEST', prompt: '写日报的英文摘要', enabled: true, projectId: null },
  { id: 'e', name: '成本 (USD) 核算', prompt: 'a.b*c', enabled: false, projectId: 'gone' },
];
const show = (filter) => filterTasks(tasks, { ...NO_FILTER, ...filter });
const ids = (filter) => show(filter).shown.map((t) => t.id).join('');

test('words are looked for in the name and the whole instruction, all of them, whatever their case', () => {
  assert.equal(ids({}), 'abcde');
  assert.equal(ids({ query: '日报' }), 'bcd', 'also where the name does not have it');
  assert.equal(ids({ query: 'dashboard' }), 'b');
  assert.equal(ids({ query: 'digest 日报' }), 'd', 'one word in the name, the other in the instruction');
  assert.equal(ids({ query: '日报　归档' }), 'c', 'a full-width space parts words');
  assert.equal(ids({ query: '  ' }), 'abcde');
  assert.equal(ids({ query: '周报' }), '');
  assert.equal(ids({ query: '(usd)' }), 'e', 'typed signs are what they are');
  assert.equal(ids({ query: 'a.b*c' }), 'e');
  assert.equal(ids({ query: 'axbxc' }), '');
});

test('search, state and workspace work together, and each choice says how many it would show', () => {
  // What the person who asked for this does: the project, only those that are on, and a word of the instruction.
  const { shown, states, scopes } = show({ query: '日报', status: 'on', scope: 'p1' });
  assert.deepEqual(shown.map((t) => t.id), ['b']);
  assert.deepEqual(Object.fromEntries(states), { all: 2, on: 1, off: 1 }, 'in this project, with this word');
  assert.deepEqual(Object.fromEntries(scopes), { '*': 2, p1: 1, '': 1 }, 'on, with this word');
  assert.equal(ids({ scope: '' }), 'd', 'global tasks only');
  assert.equal(ids({ status: 'off' }), 'ce');
});

test('a hit only the instruction has is shown with what is around it', () => {
  const words = wordsOf('日报');
  const [b, c] = [tasks[1], tasks[2]];
  const text = excerptOf(b, words);
  assert.match(text, /^….{10}日报.{24}…$/u);
  assert.ok(text.length < 45, text);
  assert.equal(excerptOf(c, words), '', 'the name says it already');
  assert.equal(excerptOf({ name: 'x', prompt: '写日报' }, words), '写日报', 'nothing left out, nothing hinted');
  assert.match(excerptOf(b, wordsOf('日报 群里')), /^[^…]*…?.*日报，发到群里.*…$/u, 'near each other: one stretch');
  assert.equal(excerptOf(b, wordsOf('后台 dashboard')).split('…').filter(Boolean).length, 2, 'far apart: one for each');
  assert.equal(excerptOf({ name: 'x', prompt: `${'😀'.repeat(20)}日报` }, words).isWellFormed(), true);
});

test('hits are marked wherever the text shows them', () => {
  const pieces = marked('Weekly DIGEST 日报', wordsOf('digest 日报'));
  assert.deepEqual(pieces.map((p) => [p.text, p.hit]), [['Weekly ', false], ['DIGEST', true], [' ', false], ['日报', true]]);
  assert.deepEqual(marked('没有', []), [{ text: '没有', hit: false }]);
});
