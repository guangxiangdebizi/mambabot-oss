// 设置 › 额度与用量 › 上传的文件: how much is kept, what takes the room, and cleaning up. A clean-up
// always shows what would go before anything does; what may go is decided by the server
// (src/upload-cleanup.js).
import { formatSize } from './attachment-view.js';
import { el } from './dom.js';
import { drillGroup, drillRow } from './drilldown.js';
import { clock, dayLabel, shortTime } from './time.js';

const AGES = [[30, '1 个月'], [90, '3 个月'], [180, '半年'], [365, '1 年'], [0, '不限']];
const ROWS = 60; // of a long list, drawn at once
const URL = '/api/storage/uploads';

let mounted = null; // the overview on show: { reload }

const sizeText = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : formatSize(n));
const dateText = (iso) => shortTime(iso);
const dayText = (day) => { const [, m, d] = day.split('-'); return `${Number(m)}月${Number(d)}日`; }; // 2026-12-05
const note = (text) => el('p', 'st-note', text);

/** Files were cleaned or came back, or the look at everything is done: the open page draws what is known now. */
export function onStorageEvent() { mounted?.reload('?known=1'); }

function button(label, cls, fn, toast) {
  const b = el('button', `btn ${cls}`, label);
  b.type = 'button';
  b.addEventListener('click', async () => {
    if (b.disabled) return;
    b.disabled = true;
    b.setAttribute('aria-busy', 'true');
    try { await fn(); } catch (err) { if (err.status !== 401) toast(err.message); } finally { b.disabled = false; b.removeAttribute('aria-busy'); }
  });
  return b;
}

/** Rows in steps: a clean-up may be about thousands of files. */
function longList(title, items, rowOf, options) {
  const group = drillGroup(title, items.slice(0, ROWS).map(rowOf), options);
  let shown = ROWS;
  if (items.length <= shown) return group;
  const more = el('button', 'st-more');
  more.type = 'button';
  const label = () => { more.textContent = `继续显示（还有 ${items.length - shown} 个）`; };
  more.addEventListener('click', () => {
    more.before(...items.slice(shown, shown + ROWS).map(rowOf));
    shown += ROWS;
    if (shown >= items.length) more.remove(); else label();
  });
  label();
  group.querySelector('.dd-group-list').append(more);
  return group;
}

/** What becomes of the files and of the space. Daily snapshots, kept for `days`, hold on to both until the day `until`. */
const afterwards = ({ days, until }) => (until
  ? `清掉以后，到 ${dayText(until)}都能在这里找回。每日快照保留 ${days} 天，过了那天空间才会腾出来。`
  : '没有开每日快照：清掉就找不回来，空间马上腾出来。');

/** The row on the usage page that leads here. */
export function uploadsEntry(h, nav) {
  const row = drillRow({ iconName: 'file', title: '上传的文件', subtitle: '看占了多少，清理用不着的', value: ' ', onClick: () => nav.openSub('uploads') });
  h.api(`${URL}?brief=1`).then((o) => { row.querySelector('.dd-value').textContent = sizeText(o.bytes); }, () => {});
  return drillGroup('存储', [row]);
}

/* ---------- the overview ---------- */

function monthBars(months) {
  const most = Math.max(...months.map((m) => m.bytes), 1);
  return months.map((m) => {
    const row = el('div', 'st-month');
    const [y, mo] = m.month.split('-');
    const track = el('span', 'st-bar');
    const fill = el('span', 'st-bar-fill');
    fill.style.width = `${Math.max(0.5, (m.bytes / most) * 100)}%`;
    track.append(fill);
    row.append(el('span', 'st-month-name', `${y}年${Number(mo)}月`), track, el('span', 'st-month-size', sizeText(m.bytes)));
    row.title = `${m.files} 个文件`;
    return row;
  });
}

function overview(o, h, nav, reload) {
  const card = el('div', 'dd-detail-card');
  card.append(el('strong', 'st-total', sizeText(o.bytes)), el('div', 'dd-detail-meta', `${o.files} 个文件，包括你上传的和 AI 展示给你的`));
  if (o.shared) card.append(note(`其中 ${sizeText(o.shared)} 和服务器上的原文件共用同一份空间，清掉也不会多出来。`));
  if (!o.unused) { // the rest takes a moment: it goes through everything that was ever said
    const busy = note('正在核对哪些文件还有对话在用…');
    busy.setAttribute('role', 'status');
    card.append(busy);
    return [card, drillGroup('按月份', monthBars(o.months))];
  }

  const out = [card];
  const why = [
    o.waiting.files && !o.unread ? `另有 ${o.waiting.files} 个上传不到 ${o.waiting.days} 天、还没出现在对话里，可能正等着发送，先留着。` : '',
    o.unread ? `有 ${o.unread} 个数据文件读不出来，没法确认哪些没人用，先不清理。` : '', afterwards(o),
  ];
  out.push(drillGroup('清理', [
    drillRow({
      iconName: 'trash', title: '没有对话在用的文件', subtitle: o.unused.files ? `${o.unused.files} 个：所在的对话已删除，或传了没发出去` : '现在没有', value: o.unused.files ? sizeText(o.unused.bytes) : '',
      onClick: o.unused.files ? () => openPreview(h, nav, { kind: 'unused' }) : null,
    }),
    o.files ? drillRow({ iconName: 'history', title: '早先的文件', subtitle: '按时间和对话挑着清理', onClick: () => openPick(h, nav, {}) }) : null,
  ], { footer: why.filter(Boolean).join('') }));

  if (o.cleaned.length) {
    out.push(drillGroup('清理过、还能找回的', o.cleaned.map((b) => drillRow({
      title: `${b.files} 个文件 · ${sizeText(b.bytes)}`, subtitle: `${dayLabel(b.at)} ${clock(b.at)} 清理，能找回到 ${dayText(b.until)}`,
      trailing: button('找回', 'btn-ghost btn-sm', async () => {
        const res = await h.api(`${URL}/restore`, { method: 'POST', body: { at: b.at } });
        h.toast(`找回了 ${res.files} 个文件${res.missing ? `，${res.missing} 个已经过期` : ''}`);
        await reload();
      }, h.toast),
    }))));
  }
  if (o.months.length) out.push(drillGroup('按月份', monthBars(o.months)));
  if (o.chats.length) {
    out.push(drillGroup('占得最多的对话', [
      ...o.chats.map((c) => drillRow({
        title: c.title, subtitle: `${c.files} 个文件${c.archived ? ' · 已归档' : ''}`, value: sizeText(c.bytes), onClick: () => openPick(h, nav, { days: 0, chosen: [c.id] }),
      })),
      o.moreChats ? drillRow({ title: `另外 ${o.moreChats} 个对话`, onClick: () => openPick(h, nav, { days: 0 }) }) : null,
    ]));
  }
  return out;
}

export function uploadsPage(h, nav) {
  const page = el('div', 'dd-view st-page');
  page.append(note('读取中…'));
  let seen = '';
  const reload = async (query = '') => {
    try {
      const o = await h.api(`${URL}${query}`);
      const now = JSON.stringify({ ...o, at: null });
      if (now === seen || mounted !== self) return; // nothing new: what is being read or tapped stays
      seen = now;
      page.replaceChildren(...overview(o, h, nav, reload));
    } catch (err) { if (err.status !== 401 && !seen) page.replaceChildren(el('p', 'sheet-error', err.message)); }
  };
  const self = { reload };
  mounted = self;
  reload();
  page._cleanup = () => { if (mounted === self) mounted = null; };
  return page;
}

/* ---------- older files, by chat ---------- */

function openPick(h, nav, { days = 90, chosen = [] }) {
  const state = { days, chosen: new Set(chosen), chats: null };
  nav.pushDetail({ id: 'uploads-pick', title: '早先的文件', backLabel: '上传的文件', render: () => pickPage(h, nav, state) });
}

function pickPage(h, nav, state) {
  const page = el('div', 'dd-view st-pick');
  const seg = el('div', 'seg st-ages');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', '多久以前的文件');
  const list = el('div');
  const bar = el('div', 'st-bar-foot');
  const said = el('span', 'st-note');
  const look = button('看看会清掉什么', 'btn-primary', async () => openPreview(h, nav, { kind: 'old', days: state.days, chats: [...state.chosen] }), h.toast);
  bar.append(said, look);

  const count = () => {
    const mine = (state.chats || []).filter((c) => state.chosen.has(c.id));
    said.textContent = mine.length ? `已选 ${mine.length} 个对话，约 ${sizeText(mine.reduce((n, c) => n + c.bytes, 0))}` : '先在上面选对话';
    look.disabled = !mine.length;
  };
  const drawList = () => {
    if (!state.chats) { list.replaceChildren(note('读取中…')); return; }
    if (!state.chats.length) { list.replaceChildren(note('没有这么早的文件。')); return; }
    const all = state.chats.every((c) => state.chosen.has(c.id));
    const toggle = el('button', 'link-btn st-all', all ? '全不选' : '全选');
    toggle.type = 'button';
    toggle.addEventListener('click', () => { state.chosen = new Set(all ? [] : state.chats.map((c) => c.id)); drawList(); count(); });
    list.replaceChildren(longList('选对话', state.chats, (c) => {
      const box = el('input', 'st-check');
      box.type = 'checkbox';
      box.checked = state.chosen.has(c.id);
      box.tabIndex = -1;
      const row = drillRow({
        leading: box, title: c.title, subtitle: `${c.files} 个文件${c.archived ? ' · 已归档' : ''}`, value: sizeText(c.bytes), chevron: false,
        onClick: () => flip(),
      });
      const main = row.querySelector('.dd-row-main');
      main.setAttribute('role', 'checkbox');
      const show = () => { box.checked = state.chosen.has(c.id); main.setAttribute('aria-checked', String(box.checked)); };
      const flip = () => {
        if (state.chosen.has(c.id)) state.chosen.delete(c.id); else state.chosen.add(c.id);
        show();
        count();
      };
      box.addEventListener('click', (e) => { e.preventDefault(); setTimeout(flip); }); // the row and its box are one
      show();
      return row;
    }, { action: toggle }));
  };
  const load = async () => {
    const { days } = state;
    try {
      const { chats } = await h.api(`${URL}/chats?days=${days}`);
      if (days !== state.days) return;
      state.chats = chats;
      state.chosen = new Set([...state.chosen].filter((id) => chats.some((c) => c.id === id)));
    } catch (err) { if (err.status !== 401) list.replaceChildren(el('p', 'sheet-error', err.message)); return; }
    drawList();
    count();
  };
  for (const [days, label] of AGES) {
    const b = el('button', '', label);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(days === state.days));
    b.addEventListener('click', () => {
      if (state.days === days) return;
      state.days = days;
      state.chats = null;
      for (const x of seg.children) x.setAttribute('aria-checked', String(x === b));
      drawList();
      count();
      load();
    });
    seg.append(b);
  }
  const head = el('div', 'dd-group');
  head.append(el('h4', 'dd-group-title', '多久以前存的'), seg);
  page.append(head, list, bar);
  drawList();
  count();
  load();
  return page;
}

/* ---------- what would go ---------- */

const KEPT = {
  other: (n) => `${n} 个别的对话也在用，不动。`, elsewhere: (n) => `${n} 个在任务、记忆、交接文档或别处提到过，不动。`, running: (n) => `${n} 个所在的对话正在回复，不动。`,
};

function openPreview(h, nav, what) {
  nav.pushDetail({ id: 'uploads-preview', title: '会清掉什么', backLabel: what.kind === 'old' ? '早先的文件' : '上传的文件', render: () => previewPage(h, nav, what) });
}

function previewPage(h, nav, what) {
  const page = el('div', 'dd-view st-preview');
  page.append(note('正在核对…'));
  h.api(`${URL}/preview`, { method: 'POST', body: what }).then((p) => page.replaceChildren(...preview(p)), (err) => {
    if (err.status !== 401) page.replaceChildren(el('p', 'sheet-error', err.message));
  });

  function preview(p) {
    const card = el('div', 'dd-detail-card');
    card.append(el('h3', 'dd-detail-title', p.files ? `${p.files} 个文件，共 ${sizeText(p.bytes)}` : '没有可以清理的文件'));
    if (p.files) {
      if (p.frees === null) card.append(note(`最多能腾出 ${sizeText(p.bytes)}：和原文件共用空间的那些不会多出来。`));
      else if (p.frees < p.bytes) card.append(note(`能腾出 ${sizeText(p.frees)}。其余和服务器上的原文件共用同一份空间，清掉不会多出来。`));
      card.append(note(afterwards(p)));
      card.append(note(what.kind === 'old' ? '对话都还在，里面用到这些文件的地方会显示「文件已清理」，带名字、日期和原来的位置。'
        : '只查了 MambaBot 里的内容。如果你自己的文件里写了这些附件的路径，会打不开。'));
    }
    for (const k of p.kept) card.append(note(KEPT[k.why](k.files)));
    if (p.files) {
      const acts = el('div', 'dd-detail-acts');
      acts.append(button(`清理这 ${p.files} 个文件`, 'btn-danger', async () => {
        const res = await h.api(`${URL}/clean`, { method: 'POST', body: { token: p.token } });
        h.toast(res.files ? `清理了 ${res.files} 个文件，共 ${sizeText(res.bytes)}` : '这些文件刚刚又用上了，没有清理');
        nav.backTo('sub:uploads');
      }, h.toast));
      card.append(acts);
    }
    return [
      card,
      p.chats.length ? longList('来自这些对话', p.chats, (c) => drillRow({ title: c.title, subtitle: `${c.files} 个文件`, value: sizeText(c.bytes) })) : null,
      p.list.length ? longList('这些文件', p.list, (f) => drillRow({ title: f.name, subtitle: `${dateText(f.createdAt)}存入`, value: sizeText(f.size) })) : null,
    ].filter(Boolean);
  }
  return page;
}
