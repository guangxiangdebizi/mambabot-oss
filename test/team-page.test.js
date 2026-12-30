// The members' page and the owner's settings without a browser: what is asked of the server, what
// is on the page, and that it leaves the page when the right to it ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeDocument, pending, tick } from './fake-dom.js';

fakeDocument();
globalThis.Option = function Option(text, value) { const o = document.createElement('option'); Object.assign(o, { value, textContent: text }); return o; };
const { createTeamChats, whatYouCan } = await import('../public/team-chats-view.js');
const { shownChats } = await import('../public/team-settings.js');

const row = (convId, extra = {}) => ({ convId, title: `对话 ${convId}`, at: '2026-12-30T00:00:00.000Z', ...extra });
const entry = (n, role = 'assistant') => ({ role, text: `第${n}条`, ref: `m${n}:0` });
const texts = (host, cls) => host.querySelectorAll(cls).map((n) => n.textContent);

function page(data, answers = {}, issue = null) {
  const asked = [];
  const said = [];
  const host = document.createElement('div');
  const state = { data };
  const chats = createTeamChats({
    at: (p) => p, toast: (t) => said.push(t), data: () => state.data, media: (c, f, n) => `/media/${c}/${f}/${n}`, issue: () => issue,
    api: async (path) => {
      asked.push(path);
      const answer = typeof answers === 'function' ? answers(path) : answers[path];
      if (answer === undefined) throw Object.assign(new Error('不存在'), { status: 404 });
      return answer;
    },
    changed: () => chats.render(host),
  });
  return { host, chats, asked, said, state, update(next) { state.data = next; chats.sync(next); chats.render(host); } };
}
const me = { role: 'viewer', chats: 'inherit' };
const chatOf = (messages, extra = {}) => ({ ...row('a'), messages, earlier: 0, later: 0, ...extra });

test('nothing shared: the page says what a member can and cannot do, and offers no search', () => {
  const p = page({ me, live: [], liveCount: 0, published: [] });
  p.chats.render(p.host);
  assert.match(p.host.textContent, /还没有对你开放的对话/);
  assert.match(p.host.textContent, /你可以[\s\S]*看和下载项目里的文件[\s\S]*你看不到[\s\S]*主人的 AI 账号和终端/);
  assert.equal(p.host.querySelector('.jt-search').hidden, true);
  const editor = whatYouCan({ me: { role: 'editor' }, live: [], remote: true, frozen: false }).textContent;
  assert.match(editor, /直接修改、上传[\s\S]*提 Issue[\s\S]*那台电脑上的其他文件夹/);
  assert.match(whatYouCan({ me: { role: 'editor' }, live: [row('a')], frozen: true }).textContent, /没有开放写入/);
  // The other side is from before chats could be shared.
  const old = page({ me });
  old.chats.render(old.host);
  assert.match(old.host.textContent, /版本较旧/);
});

test('an open chat follows along: a new reply is added below, what was there stays the same piece of page', async () => {
  let now = chatOf([entry(1, 'user'), entry(2)]);
  const p = page({ me, live: [row('a'), row('b', { task: true })], liveCount: 2, published: [] }, () => now);
  p.chats.render(p.host);
  assert.deepEqual(texts(p.host, '.jt-live-link').map((t) => t.split(' ')[1].slice(0, 1)), ['a', 'b']);
  await p.host.querySelectorAll('.jt-live-link')[0].click();
  await tick();
  assert.deepEqual(p.asked, ['/live/a']);
  assert.deepEqual(texts(p.host, '.jt-text'), ['第1条', '第2条']);
  const first = p.host.querySelectorAll('.jt-msg')[0];

  p.update({ ...p.state.data, live: [row('a'), row('b', { at: '2027-01-01T00:00:00.000Z' })] });
  await tick();
  assert.equal(p.asked.length, 1, 'another chat changed: nothing to ask');
  now = chatOf([entry(1, 'user'), entry(2), entry(3)], { at: '2026-12-30T00:01:00.000Z' });
  p.update({ ...p.state.data, live: [row('a', { at: now.at, running: true })] });
  await tick();
  assert.deepEqual(p.asked.at(-1), '/live/a?from=m1%3A0');
  assert.deepEqual(texts(p.host, '.jt-text'), ['第1条', '第2条', '第3条']);
  assert.equal(p.host.querySelectorAll('.jt-msg')[0], first);

  // Switched off: the text leaves the page at once.
  p.update({ ...p.state.data, live: [], liveCount: 0 });
  assert.ok(!p.host.textContent.includes('第1条'));
  assert.match(p.said.at(-1), /不再对你开放/);
});

test('older and later messages join in their place; a message that is gone still opens its chat', async () => {
  const answers = {
    '/live/a?around=m5%3A0': chatOf([entry(4), entry(5), entry(6)], { earlier: 3, later: 2 }),
    '/live/a?before=m4%3A0': chatOf([entry(1), entry(2), entry(3)], { earlier: 0, later: 5 }),
    '/live/a?after=m6%3A0': chatOf([entry(7), entry(8)], { earlier: 6, later: 0 }),
    '/live/a': chatOf([entry(8)]),
  };
  const p = page({ me, live: [row('a')], liveCount: 1, published: [] }, answers);
  await p.chats.show('a', 'm5:0');
  assert.equal(p.host.querySelectorAll('.jt-found')[0].textContent.includes('第5条'), true);
  const more = () => p.host.querySelectorAll('.jt-more-chat').filter((b) => !b.hidden);
  await more()[0].click();
  await more().at(-1).click();
  await tick();
  assert.deepEqual(texts(p.host, '.jt-text'), [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `第${n}条`));
  assert.deepEqual(more(), []);
  await p.chats.show('a', 'weg:0');
  assert.deepEqual(texts(p.host, '.jt-text'), ['第8条']);
  assert.match(p.said.at(-1), /不在当前分支/);
});

test('search: only the last question counts, and hits lead to their message', async () => {
  const slow = pending();
  const p = page({ me, live: [row('a'), row('b')], liveCount: 2, published: [] }, (path) => {
    if (path === `/chat-search?q=${encodeURIComponent('慢')}`) return slow.promise;
    if (path.startsWith('/chat-search')) return { matches: [{ ...row('b'), ref: 'm9:0', excerpt: '…灯塔旁边…' }] };
    return chatOf([entry(9)]);
  });
  p.chats.render(p.host);
  const form = p.host.querySelector('.jt-search');
  const field = form.querySelector('input');
  const ask = (text) => { field.value = text; return form.fire('submit'); };
  ask('慢');
  await ask('灯塔');
  await tick();
  slow.resolve({ matches: [row('a')] });
  await tick();
  assert.equal(p.host.querySelectorAll('.jt-live-link').length, 1);
  assert.match(p.host.textContent, /灯塔旁边/);
  assert.equal(p.host.querySelector('.jt-search').querySelector('input'), field, 'the field was not drawn anew');
  await p.host.querySelectorAll('.jt-live-link')[0].click();
  assert.equal(p.asked.at(-1), '/live/b?around=m9%3A0');
});

test('a reader gets no Issue button, a writer one that names the message; attachments as far as they are open', async () => {
  const raised = [];
  const messages = [{ ...entry(1), files: [{ id: 'f1', name: '图.png' }] }, { ...entry(2), closed: 2 }];
  const data = { me, live: [row('a')], liveCount: 1, published: [] };
  const reader = page(data, () => chatOf(messages));
  await reader.chats.show('a');
  assert.deepEqual(reader.host.querySelectorAll('.jt-guide'), []);
  assert.equal(reader.host.querySelector('a').href, '/media/a/f1/图.png');
  assert.match(reader.host.textContent, /有 2 个附件，主人没有开放/);
  const writer = page(data, () => chatOf(messages), (source) => raised.push(source));
  await writer.chats.show('a');
  await writer.host.querySelectorAll('.jt-guide')[1].click();
  assert.deepEqual(raised, [{ kind: 'live', convId: 'a', ref: 'm2:0' }]);
});

test('the settings preview counts what the server will show', () => {
  const choices = [
    { id: 'a', from: null, away: false }, { id: 'copy', from: 'a', away: false }, { id: 'copy2', from: 'copy', away: false },
    { id: 'old', archived: true }, { id: 'else', from: 'x', away: true },
  ];
  const ids = (mode, include = [], exclude = []) => shownChats(choices, { mode, include: new Set(include), exclude: new Set(exclude) }).map((c) => c.id);
  assert.deepEqual(ids('manual', ['a']), []);
  assert.deepEqual(ids('all'), ['a', 'copy', 'copy2']);
  assert.deepEqual(ids('all', [], ['a']), []);
  assert.deepEqual(ids('all', ['copy2', 'else'], ['a']), ['copy2', 'else']);
  assert.deepEqual(ids('selected', ['copy', 'old']), ['copy']);
});
