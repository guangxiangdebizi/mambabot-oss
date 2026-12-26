// 对话文件快照 in the Git panel: which files each turn changed, what changed in them, and the way back.
// A list of turns, a page per turn, a page per file. Whether a turn can be undone, and what of it
// cannot, is worked out by the server (src/checkpoints.js, src/turn-files.js).
import { diffText } from './diff-text.js';
import { el } from './dom.js';
import { drillGroup, drillRow } from './drilldown.js';
import { clock, dayKey, dayLabel } from './time.js';

const ROWS = 100; // of a long list, drawn at once

const CHANGE = { created: ['新建', 'ok'], changed: ['修改', ''], mode: ['改权限', ''], deleted: ['删除', 'danger'] };
const PUT_BACK = { created: ['放回', 'ok'], changed: ['改回', ''], mode: ['改回权限', ''], deleted: ['移走', 'danger'] };
const NOW = { since: '之后又改过', before: '现在已是之前的样子', other: '现在是文件夹或链接，恢复不了' };
const NO_COPY = {
  secret: '可能含有登录信息，不留副本', unreadable: '没有权限读取', failed: '留副本时出错', late: '改得太快，没赶上留副本',
  busy: '当时还有别的程序在写它', large: '太大，没有留副本', space: '磁盘空间不够，没有留副本',
};

const tracked = (cp) => cp.kind === 'turn' || cp.kind === 'undo';
const titleOf = (cp) => {
  const label = cp.label || (tracked(cp) ? '（没有文字的消息）' : `快照 ${cp.msgId.slice(0, 8)}`);
  return cp.kind === 'undo' ? `${cp.redo ? '重做了' : '撤销了'}：${label}` : label;
};
const whenOf = (cp) => `${dayLabel(cp.createdAt)} ${clock(cp.createdAt)}`;
const sizeText = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} 字节`);
const namesOf = (files) => files.slice(0, 3).map((f) => f.path.split('/').pop()).join('、') + (files.length > 3 ? ` 等 ${files.length} 个文件` : '');

function summaryOf(cp) {
  if (cp.kind === 'git') return '整个文件夹';
  if (cp.kind === 'fs') return `${cp.partial ? '只含前 ' : ''}${cp.fileCount} 个文件`;
  const words = cp.kind === 'undo' ? PUT_BACK : CHANGE;
  const n = (...kinds) => cp.files.filter((f) => kinds.includes(f.change)).length;
  const said = [[words.created[0], n('created')], [words.changed[0], n('changed', 'mode')], [words.deleted[0], n('deleted')]]
    .filter(([, many]) => many).map(([word, many]) => `${word} ${many}`);
  const left = (cp.touched?.count || 0) + (cp.missed?.length || 0);
  if (left) said.push(said.length ? `另有 ${left} 个无法撤销` : `${left} 个改动无法撤销`);
  return said.join(' · ') || '没有查完改了什么';
}

/** Rows in steps, as a turn's commands may have changed thousands of files. */
function longGroup(title, items, rowOf, footer) {
  const group = drillGroup(title, items.slice(0, ROWS).map(rowOf), { footer });
  const list = group.querySelector('.dd-group-list');
  let shown = ROWS;
  if (items.length > shown) {
    const more = el('button', 'cp-more');
    more.type = 'button';
    const label = () => { more.textContent = `继续显示（还有 ${items.length - shown} 个）`; };
    more.addEventListener('click', () => {
      more.before(...items.slice(shown, shown + ROWS).map(rowOf));
      shown += ROWS;
      if (shown >= items.length) more.remove(); else label();
    });
    label();
    list.append(more);
  }
  return group;
}

/** `key` finds the control again after its page was drawn anew. */
function keyed(row, key) { row.firstChild.dataset.key = key; return row; }

/** One path: its name, and below it the folder with what else there is to say. */
function pathRow(path, notes, more = {}) {
  const cut = path.lastIndexOf('/');
  return keyed(drillRow({ title: path.slice(cut + 1), subtitle: [cut > 0 ? path.slice(0, cut) : cut === 0 ? '/' : '', ...notes].filter(Boolean).join(' · '), cls: 'cp-path', ...more }), path);
}

/** @param stack  the panel's drill stack; @param convId  () → id of the open chat, or null */
export function createFileSnapshots({ api, toast, confirm, stack, convId }) {
  let list = null; // { checkpoints, keep, elsewhere }
  const entries = new Map(); // id -> entry with how its files are now, or { error }
  const failed = new Map(); // id -> files the last undo could not put back

  const at = (id = null, rest = '') => `/api/conversations/${encodeURIComponent(convId())}/checkpoints${id ? `/${encodeURIComponent(id)}` : ''}${rest}`;
  const say = (err) => { if (err.status !== 401) toast(err.message); };

  async function load() {
    list = convId() ? await api(at()) : null;
    entries.clear();
  }

  function button(label, cls, fn) {
    const b = el('button', `btn ${cls}`, label);
    b.type = 'button';
    b.addEventListener('click', async () => {
      if (b.disabled) return;
      b.disabled = true;
      try { await fn(); } catch (err) { say(err); } finally { b.disabled = false; }
    });
    return b;
  }

  /* ---------- the list ---------- */

  function view() {
    const wrap = el('div', 'git-view');
    if (!list) {
      wrap.append(el('p', 'sheet-muted', '先打开一个对话，再来看它改过哪些文件。'));
      return wrap;
    }
    const bar = el('div', 'cp-bar');
    bar.append(
      el('span', 'sheet-muted', `AI 每轮改过的文件都留着改之前的样子，可以整轮撤销。留最近 ${list.keep} 条。`),
      button('立即拍快照', 'btn-ghost btn-sm', async () => {
        await api(at(), { method: 'POST', body: {} });
        toast('已留下现在的快照');
        await refresh();
      }),
    );
    wrap.append(bar);
    if (list.elsewhere) wrap.append(el('p', 'cp-note', '在其他电脑上运行的回复不在这里：那边的文件不留快照。'));
    else if (!list.checkpoints.length) wrap.append(el('p', 'cp-note', '这个对话还没有改过文件。'));
    const days = new Map();
    for (const cp of [...list.checkpoints].reverse()) days.set(dayKey(cp.createdAt), [...(days.get(dayKey(cp.createdAt)) || []), cp]);
    for (const cps of days.values()) {
      wrap.append(drillGroup(dayLabel(cps[0].createdAt), cps.map((cp) => keyed(drillRow({
        iconName: { turn: 'edit', undo: 'undo', git: 'git-branch' }[cp.kind] || 'copy', title: titleOf(cp),
        subtitle: `${clock(cp.createdAt)} · ${summaryOf(cp)}`, cls: 'cp-info', onClick: () => open(cp),
      }), cp.msgId))));
    }
    return wrap;
  }

  /** Draws the page on top anew. What has the focus in it keeps it. */
  function redraw() {
    const key = document.activeElement?.dataset?.key;
    stack.rerender();
    if (key) document.querySelector(`#git-body [data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  }

  /** Something changed, here or elsewhere: reads the list again, and the turn that is on show. */
  async function refresh() {
    const was = JSON.stringify(list);
    const { cp } = stack.top() || {};
    const known = cp && entries.get(cp.msgId);
    await load();
    if (cp) {
      if (known) entries.set(cp.msgId, known);
      if (tracked(cp)) await reread(cp);
    } else if (stack.depth() === 1 && JSON.stringify(list) !== was) redraw();
  }

  /* ---------- one turn ---------- */

  function open(cp) {
    const frame = { id: `cp:${cp.msgId}`, title: cp.kind === 'undo' ? '撤销记录' : tracked(cp) ? '这一轮的改动' : '快照', backLabel: '文件快照' };
    stack.push({ ...frame, cp, render: () => {
      if (!tracked(cp)) return snapshotPage(cp);
      if (!entries.has(cp.msgId)) reread(cp); // opened for the first time, or something changed since
      return turnPage(entries.get(cp.msgId), cp);
    } });
  }

  /** Reads one turn again. Its page is drawn anew if that says anything else than before. */
  async function reread(cp) {
    const got = await api(at(cp.msgId)).then((res) => res.checkpoint, (err) => ({ error: err.message }));
    const same = JSON.stringify(got) === JSON.stringify(entries.get(cp.msgId));
    entries.set(cp.msgId, got);
    if (!same && stack.top()?.id === `cp:${cp.msgId}`) redraw();
  }

  function headCard(cp, notes, actions) {
    const card = el('div', 'dd-detail-card');
    card.append(el('h3', 'dd-detail-title', titleOf(cp)), el('div', 'dd-detail-meta', `${whenOf(cp)} · ${summaryOf(cp)}`));
    for (const note of notes.filter(Boolean)) card.append(el('p', 'cp-note', note));
    if (actions.length) {
      const acts = el('div', 'dd-detail-acts');
      acts.append(...actions);
      card.append(acts);
    }
    return card;
  }

  function turnPage(cp, listed) {
    const page = el('div', 'dd-view');
    if (!cp || cp.error) {
      page.append(headCard(listed, [cp?.error || '读取中…'], []));
      return page;
    }
    const words = cp.kind === 'undo' ? PUT_BACK : CHANGE;
    const open = cp.files.filter((f) => f.now !== 'before');
    const noteOf = (f) => (open.length || f.now !== 'before' ? NOW[f.now] || '' : ''); // said once for all of them above
    const again = cp.kind === 'undo' && !cp.redo;
    page.append(headCard(cp, [
      cp.late ? '服务在这一轮的中途重启过，到重启为止的改动都算在内。' : '',
      cp.files.length && !open.length ? `这些文件现在就是${cp.kind === 'undo' ? '这一步' : '这一轮'}之前的样子。` : '',
    ], open.length ? [button(again ? '重做这些改动' : cp.kind === 'undo' ? '再次撤销' : '撤销这一轮的改动', again ? 'btn-ghost' : 'btn-danger', () => putBack(cp, open))] : []));

    const stuck = failed.get(cp.msgId);
    if (stuck?.length) page.append(longGroup('刚才没能恢复的', stuck, (f) => pathRow(f.path, [f.why], { chevron: false })));
    if (cp.files.length) {
      page.append(longGroup(cp.kind === 'undo' ? '动过的文件' : '改过的文件', cp.files, (f) => pathRow(f.path, [noteOf(f), f.base === 'edit' ? '命令可能先动过，只能回到 AI 编辑之前' : ''], {
        badge: words[f.change][0], badgeTone: words[f.change][1], onClick: () => openFile(cp, f),
      })));
    }
    if (cp.touched) {
      const { list: found, shared, unfinished } = cp.touched;
      page.append(longGroup('由命令改动，无法撤销', found, (f) => pathRow(f.path, [
        f.count ? `新文件夹，里面 ${f.count} 个文件` : f.moved ? '改了名字或换了位置' : f.unsure ? '现在不在了，可能被命令删掉或移走' : f.gone ? '已被删除' : '',
      ]), [
        '在这个对话的文件夹里按修改时间找出来的：同一时间别的程序改动的也在里面；命令删掉的文件，没有点名的看不出来；上传的附件不查。',
        shared ? '当时另一个对话也在这个文件夹里运行命令，分不清是谁改的。' : '', unfinished ? '文件夹太大或太慢，没有全部查完。' : '',
      ].join('')));
    }
    if (cp.missed) page.append(longGroup('没有副本，无法撤销', cp.missed, (f) => pathRow(f.path, [NO_COPY[f.why] || NO_COPY.failed])));
    return page;
  }

  async function putBack(cp, open) {
    const doable = open.filter((f) => f.now !== 'other');
    const made = doable.filter((f) => f.change === 'created').length;
    const since = doable.filter((f) => f.now === 'since');
    const left = (cp.touched?.count || 0) + (cp.missed?.length || 0);
    const undo = cp.kind !== 'undo';
    const moves = [doable.length - made && `${doable.length - made} 个文件回到${undo ? '这一轮' : '这一步'}之前`, made && `${made} 个${undo ? '新建' : '放回'}的文件移到回收站（.mambabot-trash）`];
    const text = [
      `${moves.filter(Boolean).join('，') || '没有能恢复的文件'}。`,
      since.length ? `${namesOf(since)} 之后又改过，那些改动也会一起退掉。` : '',
      left ? `无法撤销的 ${left} 个不会变。` : '', '现在的样子会先留一份，还可以再改回来。',
    ].join('');
    const [title, ok] = undo ? ['撤销这一轮的改动？', '撤销'] : cp.redo ? ['再次撤销？', '撤销'] : ['重做这些改动？', '重做'];
    if (!(await confirm(title, text, ok, undo || Boolean(cp.redo)))) return;
    const res = await api(at(cp.msgId, '/revert'), { method: 'POST', body: {} });
    failed.set(cp.msgId, res.failed);
    const did = [res.restoredFiles && `恢复了 ${res.restoredFiles} 个文件`, res.trashed && `${res.trashed} 个移到了回收站`, res.failed.length && `${res.failed.length} 个没能恢复`];
    toast(did.filter(Boolean).join('，') || '文件已经是那时的样子');
    await load();
    await reread(cp);
  }

  /* ---------- one file ---------- */

  function openFile(cp, f) {
    let got = null;
    const id = `cp:${cp.msgId}:${f.path}`;
    stack.push({ id, title: f.path.split('/').pop(), backLabel: '返回', render: () => filePage(cp, f, got) });
    api(at(cp.msgId, `/diff?path=${encodeURIComponent(f.path)}`)).then((res) => { got = res; }, (err) => { got = { error: err.message }; })
      .then(() => { if (stack.top()?.id === id) stack.rerender(); });
  }

  function filePage(cp, f, d) {
    const page = el('div', 'dd-view cp-diff');
    const words = (cp.kind === 'undo' ? PUT_BACK : CHANGE)[f.change][0];
    const card = el('div', 'dd-detail-card');
    if (f.path.includes('/')) card.append(el('div', 'cp-file-path', f.path)); // else the title says it all
    const meta = el('div', 'dd-detail-meta', words);
    card.append(meta);
    page.append(card);
    if (!d) { card.append(el('p', 'cp-note', '读取中…')); return page; }
    if (d.error) { card.append(el('p', 'sheet-error', d.error)); return page; }
    const [was, is] = d.sizes;
    meta.textContent = [words, was === null ? sizeText(is) : is === null ? sizeText(was) : was === is ? sizeText(is) : `${sizeText(was)} → ${sizeText(is)}`,
      f.change === 'mode' ? `权限 ${d.modes.map((m) => m.toString(8)).join(' → ')}` : ''].filter(Boolean).join(' · ');
    if (d.since) card.append(el('p', 'cp-note', '这个文件后来又改过，下面比的是那之前和现在的样子。'));
    if (d.binary) { card.append(el('p', 'cp-note', '不是文本文件，看不了改了什么。')); return page; }
    if (f.change === 'mode') { card.append(el('p', 'cp-note', '内容没有变，只改了权限。')); return page; }
    const box = el('div', 'diff-box');
    box.append(diffText(d.diff, { plain: true }));
    page.append(box);
    if (d.truncated) page.append(el('p', 'cp-note', '改动很长，后面的没有列出来；撤销仍是完整的。'));
    return page;
  }

  /* ---------- a snapshot of the whole folder (Git, by hand, or from before 0.44) ---------- */

  /** `M path` and `D path`, one per line: all that is known of a snapshot by hand outside Git. */
  function changedList(text) {
    const rows = text.split('\n').map((line) => /^([MD]) (.+)$/.exec(line)).filter(Boolean);
    if (!rows.length) return el('p', 'cp-note', '快照里的文件都没有变。');
    return longGroup('此后变了的文件', rows, ([, mark, path]) => {
      const [badge, badgeTone] = mark === 'D' ? CHANGE.deleted : CHANGE.changed;
      return pathRow(path, [], { badge, badgeTone });
    });
  }

  function snapshotPage(cp) {
    const page = el('div', 'dd-view');
    const about = cp.kind === 'git' ? '当时整个文件夹的样子，不影响 Git 的提交历史。'
      : `${cp.partial ? '文件夹太大，只含一部分文件' : '不含 2 MB 以上的文件和可能有登录信息的文件'}：回滚只恢复快照里有的，其他文件不变。`;
    page.append(headCard(cp, [about], [
      button('查看此后改动', 'btn-ghost', async () => {
        const res = await api(at(cp.msgId, '/diff'));
        page.querySelector('.cp-since')?.remove();
        const since = el('div', 'cp-since');
        since.append(cp.kind === 'git' ? diffText(res.diff) : changedList(res.diff));
        if (cp.kind === 'git') since.className = 'cp-since diff-box';
        page.append(since, ...(res.truncated ? [el('p', 'cp-note', '改动很长，后面的没有列出来；回滚仍是完整的。')] : []));
      }),
      button('一键回滚', 'btn-danger', async () => {
        const what = cp.partial ? `快照里的 ${cp.fileCount} 个文件会恢复成当时的样子，其他文件不变。` : '文件夹里的文件会恢复成当时的样子。';
        if (!(await confirm('回滚到这个快照？', `${what}现在的样子会先留一份，还可以再改回来。`, '回滚', true))) return;
        const res = await api(at(cp.msgId, '/revert'), { method: 'POST', body: {} });
        toast(res.failed?.length ? `恢复了 ${res.restoredFiles} 个文件，${res.failed.length} 个没能恢复：${res.failed[0].why}`
          : res.partial ? `已恢复快照里的 ${res.restoredFiles} 个文件，其他文件没有动` : '已回滚到这个快照');
        await load();
      }),
    ]));
    return page;
  }

  return { load, view, refresh };
}
