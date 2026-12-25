// Links to chats in the owner's bubble: what counts as one, that a title is only text, and where
// titles come from. The page itself is checked by scripts/e2e-chat-link.mjs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { client, makeDirs, startApp } from './helpers.js';

/** As much of a document as a bubble needs. */
class Node {
  constructor(tag, text = '') { Object.assign(this, { tag, text, kids: [], dataset: {}, parent: null }); }
  append(...nodes) { for (const n of nodes) this.kids.push(Object.assign(typeof n === 'string' ? new Node('#text', n) : n, { parent: this })); }
  replaceWith(n) { const i = this.parent.kids.indexOf(this); this.parent.kids[i] = Object.assign(typeof n === 'string' ? new Node('#text', n) : n, { parent: this.parent }); }
  get textContent() { return this.text + this.kids.map((k) => k.textContent).join(''); }
  set textContent(v) { this.kids = []; this.text = v; }
  set innerHTML(v) { throw new Error(`HTML written: ${v}`); }
}
const ORIGIN = 'https://bot.example.com';
const live = [];
globalThis.location = { origin: ORIGIN };
globalThis.document = {
  createElement: (tag) => new Node(tag), createTextNode: (text) => new Node('#text', text),
  addEventListener() {}, querySelectorAll: () => live,
};
const { chatLinkParts, forgetChatTitle, initChatLinks, noteChatTitle, userBubble } = await import('../public/chat-link.js');

const ID = '0af7bb24-c713-4eae-8994-8d92e5329ac1';
const settled = () => new Promise((r) => { setTimeout(r, 5); });
const show = (box) => box.kids.map((k) => (k.tag === 'a' ? { a: k.textContent, href: k.href } : k.textContent));

test('only this site\'s links to a chat are taken out of the text; together they are the text', () => {
  const links = (text) => {
    const parts = chatLinkParts(text, ORIGIN);
    assert.equal(parts.map((p) => p.source ?? p).join(''), text);
    return parts.filter((p) => p.source).map((p) => [p.id, p.label, p.source]);
  };
  const url = `${ORIGIN}/#${ID}`;
  assert.deepEqual(links(`看 [上线 [二]](${url})，和 ${url}。`), [[ID, '上线 [二]', `[上线 [二]](${url})`], [ID, null, url]]);
  assert.deepEqual(links(`见${url.toUpperCase()}`).map((l) => l[0]), [ID]);
  assert.deepEqual(links(`(${url})\n${url}?`).length, 2);
  for (const text of [
    `[甲](https://other.example.com/#${ID}) https://other.example.com/#${ID}`, // another host
    `http://bot.example.com/#${ID} https://bot.example.com:8443/#${ID}`, // another scheme, another port
    `https://bot.example.com@evil.example/#${ID} https://x@bot.example.com/#${ID}`,
    `${ORIGIN}/s/abc#${ID} ${ORIGIN}/?q=1#${ID}`, // another page
    `${url}0 ${url}-1 ${url}/x ${url}?x=1 ${ORIGIN}/#section`, // not an id
    `![图](${url}) [甲](${url} "说明") [甲][1] ${ID} #${ID}`, // other Markdown, an id alone
    '**粗** `代码` [文档](https://example.com) <b>x</b>',
  ]) assert.deepEqual(links(text), [], text);
});

test('the bubble: titles as text, asked for once, kept up to date', async () => {
  const url = `${ORIGIN}/#${ID}`;
  const gone = crypto.randomUUID();
  const asked = [];
  let title = '<img src=x onerror=alert(1)>';
  initChatLinks({ api: async (path) => { asked.push(path); return { conversations: [{ id: ID, title }] }; } });

  const text = `**看** [旧名](${url}) 和 ${url} <b>`;
  const box = userBubble(text);
  // Before the title is there: the link's own words; an address alone as it was written.
  assert.deepEqual(show(box), ['**看** ', { a: '旧名', href: `#${ID}` }, ' 和 ', url, ' <b>']);
  await settled();
  assert.deepEqual(show(box), ['**看** ', { a: title, href: `#${ID}` }, ' 和 ', { a: title, href: `#${ID}` }, ' <b>']);
  assert.deepEqual(asked, [`/api/conversations?ids=${ID}`]);
  assert.equal(box.kids[1].dataset.source, `[旧名](${url})`);

  // The next redraw has it at once. A rename reaches what is on the page.
  const again = userBubble(url);
  assert.deepEqual(show(again), [{ a: title, href: `#${ID}` }]);
  live.push(again.kids[0]);
  noteChatTitle(ID, '新名');
  assert.deepEqual(show(again), [{ a: '新名', href: `#${ID}` }]);
  assert.equal(asked.length, 1);

  // Not a chat, or not any more: the text as written.
  const lost = `[没了](${ORIGIN}/#${gone})`;
  const dead = userBubble(lost);
  await settled();
  assert.equal(dead.textContent, lost);
  assert.deepEqual(show(userBubble(lost)), [lost]);
  forgetChatTitle(ID);
  title = '又回来';
  const back = userBubble(url);
  await settled();
  assert.deepEqual(show(back), [{ a: '又回来', href: `#${ID}` }]);
});

test('without a connection the words of a link do, and the title is asked for again later', async () => {
  const id = crypto.randomUUID();
  const url = `${ORIGIN}/#${id}`;
  initChatLinks({ api: async () => { throw new Error('offline'); } });
  const box = userBubble(`[甲](${url}) ${url}`);
  await settled();
  assert.deepEqual(show(box), [{ a: '甲', href: `#${id}` }, ' ', url]);
  initChatLinks({ api: async () => ({ conversations: [{ id, title: '乙' }] }) });
  const later = userBubble(url);
  await settled();
  assert.deepEqual(show(later), [{ a: '乙', href: `#${id}` }]);
});

let dirs;
let ctx;
let c;
before(async () => {
  dirs = await makeDirs();
  ctx = await startApp(dirs);
  c = await client(ctx);
});
after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

test('titles by id: the chats asked for and no others, archived ones too', async () => {
  const make = async (title) => {
    const { conversation } = await c.api('POST', '/api/conversations', {});
    await c.api('PATCH', `/api/conversations/${conversation.id}`, { title });
    return conversation.id;
  };
  const one = await make('一');
  const two = await make('二');
  await make('三');
  await c.api('PATCH', `/api/conversations/${two}`, { archived: true });
  const get = async (ids) => (await c.api('GET', `/api/conversations?ids=${ids}`)).conversations.map((x) => x.title).sort();
  assert.deepEqual(await get(`${one},${two},${crypto.randomUUID()}`), ['一', '二']);
  assert.deepEqual(await get(''), []);
});
