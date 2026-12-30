// The chats of a shared project on the members' page: the list, a search through what may be read,
// and one chat that follows along while it is open. The server decides what is there; what it stops
// giving is taken off the page as soon as it says so.
import { el, iconButton } from './dom.js';
import { ago, button } from './team-view.js';

const RUNS_SHOWN = 3;

/** What a member can do here and what stays closed, in plain words; the first thing an empty space shows. */
export function whatYouCan({ me, live, remote, frozen }) {
  const edits = me.role !== 'viewer';
  const box = el('div', 'jt-about-box jt-can');
  const part = (title, items) => {
    const ul = el('ul');
    for (const t of items) ul.append(el('li', '', t));
    box.append(el('h3', '', title), ul);
  };
  part('你可以', [
    edits && !frozen ? '看和下载项目里的文件，也能直接修改、上传' : `看和下载项目里的文件${edits ? '（项目所在的电脑没有开放写入）' : ''}`,
    edits ? '认领、新建任务，提 Issue，发讨论消息' : '看任务、Issue 和讨论',
    live?.length ? '看主人开放的对话，新回复会自动出现' : null,
  ].filter(Boolean));
  part('你看不到', [
    live?.length ? '主人没有开放的对话' : '主人的对话：主人还没有对你开放。开放后会自动出现在「对话」里，不用一条条分享',
    `隐藏文件和密钥、其他项目、${remote ? '那台电脑上的其他文件夹、' : ''}主人的 AI 账号和终端`,
  ]);
  return box;
}

/**
 * hooks: { api, at, toast, changed(), data() → the overview, media(convId, fileId, name) → address,
 * issue(source) or null for those who only read }
 */
export function createTeamChats(hooks) {
  const { api, at, toast } = hooks;
  let query = '';
  let matches = null; // of the last search
  let asked = 0;
  let open = null; // { convId, title, at, version, items, earlier, later, running, snapshot, node, ... }
  let allRuns = false;

  /* ---------- one chat ---------- */

  const refOf = (list, i) => list.at(i)?.ref;
  const rowOf = (convId) => hooks.data()?.live?.find((c) => c.convId === convId);
  const versionOf = (row) => (row ? `${row.at}|${Boolean(row.running)}|${row.title}` : '');

  async function show(convId, ref = null) {
    open = { convId, items: null, title: rowOf(convId)?.title || '', anchor: ref };
    hooks.changed();
    try {
      await load(ref ? { around: ref } : {});
    } catch (err) {
      if (open?.convId !== convId || !ref || err.status !== 404) { failed(err, convId); return; }
      // The message may be off the branch while the chat is still there.
      open.anchor = null;
      try { await load({}); toast('原消息已不在当前分支，下面是这个对话的最新内容'); } catch (again) { failed(again, convId); }
    }
  }

  function failed(err, convId) {
    if (open?.convId !== convId) return;
    if (err.status === 404) { close(); toast('这个对话没有对你开放，或已被收回'); return; }
    if (open.items) toast(err.message); else { open.error = err.message; hooks.changed(); }
  }

  /** Asks for a window of the open chat; `join`: how it goes with what is there. */
  async function load(params, join = 'all') {
    const mine = open;
    const turn = mine.turn = (mine.turn || 0) + 1;
    mine.loading = true;
    const text = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    const chat = await api(at(`/live/${mine.convId}${text ? `?${text}` : ''}`)).finally(() => { mine.loading = false; });
    if (open !== mine || mine.turn !== turn) return;
    const items = join === 'before' ? [...chat.messages, ...mine.items] : join === 'after' ? [...mine.items, ...chat.messages] : chat.messages;
    Object.assign(mine, {
      items, title: chat.title, at: chat.at, running: Boolean(chat.running), version: versionOf(chat), error: '',
      earlier: join === 'after' ? mine.earlier : chat.earlier, later: join === 'before' ? mine.later : chat.later,
    });
    hooks.changed();
  }

  async function showSnapshot(item) {
    open = { convId: item.convId, items: null, title: item.title, at: item.at, snapshot: true };
    hooks.changed();
    try {
      const { messages } = await api(at(`/published/${item.convId}`));
      if (open?.convId === item.convId && open.snapshot) { open.items = messages; hooks.changed(); }
    } catch (err) { failed(err, item.convId); }
  }

  function close() { open = null; hooks.changed(); }

  /** The overview is new: the open chat goes on from where it stands, or leaves with its right. */
  function sync(data) {
    if (!data) { open = null; matches = null; return; }
    const row = open && data.live?.find((c) => c.convId === open.convId);
    if (matches) matches = matches.filter((m) => data.live?.some((c) => c.convId === m.convId) || data.liveCount > data.live?.length);
    if (!open) return;
    if (open.snapshot) {
      if (!data.published?.some((p) => p.convId === open.convId && p.at === open.at)) { open = null; toast('主人收回了这份对话'); }
      return;
    }
    if (!row && !(data.liveCount > data.live?.length)) { open = null; toast('这个对话不再对你开放'); return; }
    if (row && versionOf(row) === open.version) return;
    if (open.later) { open.version = versionOf(row); return; } // reading further up: what is new comes after 「后面的消息」
    const { convId } = open;
    if (open.items) load(refOf(open.items, 0) ? { from: refOf(open.items, 0) } : {}).catch((err) => failed(err, convId));
  }

  function message(m) {
    const box = el('article', `jt-msg jt-msg-${m.role}`);
    const head = el('div', 'jt-msg-head');
    head.append(el('h3', 'jt-hint', m.role === 'user' ? '提问' : 'AI'));
    if (m.ref && hooks.issue()) head.append(button('提 Issue', 'link-btn jt-guide', () => hooks.issue()({ kind: 'live', convId: open.convId, ref: m.ref })));
    box.append(head);
    if (m.text) box.append(el('p', 'jt-text', m.text));
    for (const f of m.files || []) {
      const link = el('a', 'jt-chat-pick', `下载附件 · ${f.name}`);
      link.href = hooks.media(open.convId, f.id, f.name);
      link.download = f.name;
      box.append(link);
    }
    if (m.closed) box.append(el('p', 'jt-hint', `有 ${m.closed} 个附件，主人没有开放`));
    return box;
  }

  /** Brings the messages on the page up to date and leaves those that stay alone, with any selection in them. */
  function fill(list, items) {
    items.forEach((m, i) => {
      const sig = JSON.stringify(m);
      if (list.children[i]?.sig === sig) return;
      const known = m.ref && [...list.children].slice(i).find((n) => n.sig === sig);
      const node = known || Object.assign(message(m), { sig });
      if (m.ref) node.dataset.ref = m.ref;
      if (known) list.insertBefore(node, list.children[i] || null);
      else if (list.children[i] && list.children.length >= items.length) list.children[i].replaceWith(node);
      else list.insertBefore(node, list.children[i] || null);
    });
    while (list.children.length > items.length) list.lastChild.remove();
  }

  function chatPage(host) {
    if (open.node?.root !== host.firstChild) {
      const root = el('section', 'jt-live-reader');
      const back = iconButton('chevron-left', '返回对话列表');
      back.addEventListener('click', close);
      const name = el('h2', 'jt-name');
      const bar = el('div', 'jt-view-bar');
      bar.append(back, name);
      const state = el('p', 'jt-hint');
      const top = button('', 'btn btn-ghost btn-sm jt-more-chat', () => load({ before: refOf(open.items, 0) }, 'before').catch((err) => failed(err, open?.convId)));
      const list = el('div');
      const end = el('div', 'jt-chat-end');
      root.append(bar, state, top, list, end);
      host.replaceChildren(root);
      open.node = { root, name, state, top, list, end };
      open.drawn = false;
    }
    const { name, state, top, list, end } = open.node;
    const stick = open.drawn && !open.later && host.scrollHeight - host.scrollTop - host.clientHeight < 40;
    const height = host.scrollHeight;
    const first = list.firstChild;
    name.textContent = open.title || '对话';
    state.textContent = open.snapshot ? `固定快照 · 分享于 ${new Date(open.at).toLocaleString('zh-CN')}` : '只读 · 新回复会自动出现，敏感内容已打码';
    top.hidden = !open.earlier;
    top.textContent = `更早的消息（${open.earlier || 0}）`;
    if (!open.items) { end.replaceChildren(el('p', 'jt-empty', open.error || '正在打开…')); return; }
    fill(list, open.items);
    end.replaceChildren(...(open.later ? [button(`后面的消息（${open.later}）`, 'btn btn-ghost btn-sm jt-more-chat', () => load({ after: refOf(open.items, -1) }, 'after').catch((err) => failed(err, open?.convId)))]
      : open.running ? [el('p', 'jt-hint jt-writing', 'AI 正在回复，写完后显示在这里')] : []),
    ...(open.items.length || open.running ? [] : [el('p', 'jt-empty', '这个对话还没有可以显示的文字')]));
    if (!open.drawn) {
      open.drawn = true;
      const target = open.anchor && [...list.children].find((n) => n.dataset.ref === open.anchor);
      if (target) { target.classList.add('jt-found'); target.scrollIntoView({ block: 'center' }); } else host.scrollTop = open.snapshot ? 0 : host.scrollHeight;
    } else if (first && list.firstChild !== first && list.contains(first)) host.scrollTop += host.scrollHeight - height; // older ones came in above
    else if (stick) host.scrollTop = host.scrollHeight;
  }

  /* ---------- the list ---------- */

  function row(c) {
    const b = button(c.title, 'jt-chat-pick jt-chat-row jt-live-link', () => show(c.convId, c.ref || null), 'message');
    if (c.excerpt) b.append(el('span', 'jt-hint jt-excerpt', c.excerpt));
    b.append(el('small', 'jt-hint', c.running ? '回复中' : ago(c.at)));
    return b;
  }

  async function run(text) {
    query = text.trim();
    const turn = asked += 1;
    if (!query) { matches = null; hooks.changed(); return; }
    matches = 'busy';
    hooks.changed();
    try {
      const found = (await api(at(`/chat-search?q=${encodeURIComponent(query)}`))).matches;
      if (turn === asked) matches = found;
    } catch (err) { if (turn === asked) { matches = null; toast(err.message); } }
    if (turn === asked) hooks.changed();
  }

  function listPage(host) {
    let root = host.querySelector(':scope > .jt-chats');
    if (!root) {
      root = el('section', 'jt-chats');
      const form = el('form', 'jt-search');
      const input = el('input');
      input.type = 'search';
      input.placeholder = '搜索标题和正文';
      input.maxLength = 200;
      input.value = query;
      input.setAttribute('aria-label', input.placeholder);
      input.addEventListener('input', () => { if (!input.value) run(''); });
      const go = el('button', 'btn btn-ghost btn-sm', '搜索');
      form.append(input, go);
      form.addEventListener('submit', (e) => { e.preventDefault(); run(input.value); });
      root.append(form, el('div', 'jt-chat-list'));
      host.replaceChildren(root);
    }
    // Only the list is drawn anew: whoever is typing above it keeps the field.
    const data = hooks.data();
    const { live = [], published = [] } = data;
    root.querySelector('.jt-search').hidden = !live.length;
    const parts = [];
    if (matches === 'busy') parts.push(el('p', 'jt-hint', '正在找…'));
    else if (matches) parts.push(...(matches.length ? matches.map(row) : [el('p', 'jt-empty', `没有找到「${query}」`)]));
    else {
      parts.push(...live.filter((c) => !c.task).map(row));
      const runs = live.filter((c) => c.task);
      if (runs.length) {
        parts.push(el('h3', 'jt-subheading', '定时任务的对话'), ...(allRuns ? runs : runs.slice(0, RUNS_SHOWN)).map(row));
        if (!allRuns && runs.length > RUNS_SHOWN) parts.push(button(`显示全部 ${runs.length} 个`, 'link-btn jt-guide', () => { allRuns = true; hooks.changed(); }));
      }
      if (data.liveCount > live.length) parts.push(el('p', 'jt-hint', `只列出最近的 ${live.length} 个，更早的可以搜索`));
    }
    if (!matches && published.length) {
      parts.push(el('h3', 'jt-subheading', '固定快照'), ...published.map((c) => {
        const b = button(c.title, 'jt-chat-pick jt-chat-row', () => showSnapshot(c), 'file-text');
        b.append(el('small', 'jt-hint', ago(c.at)));
        return b;
      }));
    }
    if (!live.length && !published.length) {
      parts.push(el('p', 'jt-empty', data.live ? '这里还没有对你开放的对话' : '对方的 MambaBot 版本较旧，还不能同步对话。请对方升级'), whatYouCan(data));
    }
    root.querySelector('.jt-chat-list').replaceChildren(...parts);
  }

  return {
    show, sync,
    reset() { open = null; matches = null; query = ''; allRuns = false; asked += 1; },
    render(host) { if (open) chatPage(host); else listPage(host); },
  };
}
