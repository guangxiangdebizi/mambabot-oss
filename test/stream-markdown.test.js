import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDocument } from './fake-dom.js';
import { renderMarkdown, renderMarkdownTail } from '../public/markdown.js';

fakeDocument();
document.createDocumentFragment = () => document.createElement('fragment');

test('streaming a suffix keeps a completed table and code block, including their local state', () => {
  let highlights = 0;
  const opts = { highlight(text) { highlights++; return document.createTextNode(text); } };
  const src = '| A | B |\n|---|---|\n| x | y |\n\n```js\nconst n = 1;\n```\n\nmore';
  const first = renderMarkdownTail(src, document, opts);
  const next = renderMarkdownTail(src + ' text', document, opts, first.keys);
  assert.equal(next.keep, 2);
  assert.equal(highlights, 1);
  assert.equal(next.tail.textContent, 'more text');
  assert.equal(next.tail.children.length, 1);
  const changed = renderMarkdownTail(src.replace('x', 'z'), document, opts, next.keys);
  assert.equal(changed.keep, 0);
  assert.equal(changed.tail.children.length, 3);
});

test('every prefix renders like fresh Markdown, even when a new line reinterprets earlier blocks', () => {
  const structure = n => [n.tagName, n.className, n.data, n.dataset, n.style, n.childNodes.map(structure)];
  const src = '# 检查\n\nA|B\n---|---\n1|2\n\n> example\n> more\n\n- one\n- [x] two\n\n```js\nlet i = 1;\n```\n\n$$\na+b\n$$\n\nend';
  let keys = [];
  let nodes = [];
  for (let i = 1; i <= src.length; i++) {
    const text = src.slice(0, i);
    const result = renderMarkdownTail(text, document, {}, keys);
    nodes = [...nodes.slice(0, result.keep), ...result.tail.childNodes];
    keys = result.keys;
    assert.deepEqual(nodes.map(structure), renderMarkdown(text, document).childNodes.map(structure));
  }
  const image = renderMarkdownTail(src + '\n\n![alt](a.png)', document, {}, keys);
  assert.equal(image.keep, 0);
  assert.equal(image.keys.length, 0);
});
