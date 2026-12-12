// 每日任务 (Daily Plan) L2 timeline + L3 Task Check-in & Comment drill-down.
// Local add-block form is collapsed behind a compact "+ 添加" toggle so the timeline starts clean;
// tapping any task drills into L3 for full status switching, notes & planner comments.
import { icon } from './icons.js';
import { el } from './dom.js';

const STATUS = { todo: '未开始', started: '进行中', partial: '部分完成', done: '已完成', skipped: '跳过', missed: '错过', snoozed: '推迟' };
const SETTABLE = ['todo', 'started', 'partial', 'done', 'skipped'];
const WEEK = '日一二三四五六';

let ctx = null;
let root = null;
const st = {
  enabled: null, mode: 'remote', today: '', date: '', day: null, scheduledTasks: [], loading: false, error: '',
  notes: new Set(), drafts: new Map(), busy: new Set(), seq: 0, clock: null,
  addingBlock: false, detailTaskId: null,
};

const pad = (n) => String(n).padStart(2, '0');
function shift(date, days) {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}
function dateLabel(date) {
  const [y, m, d] = date.split('-').map(Number);
  const wd = WEEK[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${m}月${d}日 周${wd}`;
}
function relLabel(date) {
  if (!st.today) return '';
  const [a, b] = [date, st.today].map((s) => Date.UTC(...s.split('-').map((x, i) => Number(x) - (i === 1 ? 1 : 0))));
  const diff = Math.round((a - b) / 86400000);
  return { 0: '今天', 1: '明天', [-1]: '昨天' }[diff] || '';
}
const nowHm = () => { const t = new Date(); return `${pad(t.getHours())}:${pad(t.getMinutes())}`; };

function setClock(now) {
  if (!now || !Number.isFinite(now.offsetMin)) return;
  st.clock = { offsetMin: now.offsetMin, skew: Number.isFinite(now.epochMs) ? now.epochMs - Date.now() : 0 };
}

function serverNow() {
  if (!st.clock) return { date: st.today, hm: nowHm() };
  const t = new Date(Date.now() + st.clock.skew + st.clock.offsetMin * 60000);
  return {
    date: `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`,
    hm: `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`,
  };
}

function button(cls, label, onClick, iconName) {
  const b = el('button', cls);
  b.type = 'button';
  if (iconName) b.append(icon(iconName, 17));
  if (label) b.append(el('span', '', label));
  b.addEventListener('click', onClick);
  return b;
}

function syncNowMarks() {
  if (!root || !st.day) return;
  const clock = serverNow();
  const isToday = st.date === clock.date;
  const t = clock.hm;
  for (const li of root.querySelectorAll('.dl-block[data-start]')) {
    const start = li.dataset.start;
    const end = li.dataset.end;
    li.classList.toggle('now', Boolean(isToday && start && end && start <= t && t < end));
    li.classList.toggle('past', Boolean(isToday && end && end <= t));
  }
}

export function initDaily(c, node) {
  ctx = c;
  root = node;
  setInterval(() => { if (root.closest('dialog')?.open && !document.hidden) syncNowMarks(); }, 60000);
}

export function onDailyEvent() {
  if (root?.closest('dialog')?.open && !root.hidden) loadDaily();
}

export async function loadDaily(date = st.date || null) {
  const seq = ++st.seq;
  st.loading = true;
  if (date && date !== st.date) { st.day = null; st.notes.clear(); st.addingBlock = false; }
  if (date) st.date = date;
  render();
  try {
    const d = await ctx.api(`/api/daily${st.date ? `?date=${st.date}` : ''}`);
    if (seq !== st.seq) return;
    st.enabled = d.enabled;
    st.mode = d.mode || 'remote';
    st.today = d.today || st.today;
    st.date = d.date || st.today;
    st.day = d.day || null;
    st.scheduledTasks = d.scheduledTasks || [];
    st.error = '';
    setClock(d.now);
    if (st.day && st.date === st.today) {
      const p = progress(st.day);
      ctx.setCount('daily', p.total ? `${p.done}/${p.total}` : '');
    }
  } catch (err) {
    if (seq !== st.seq || err.status === 401) return;
    st.error = err.message;
  } finally {
    if (seq === st.seq) st.loading = false;
  }
  render();
  if (st.detailTaskId) refreshDetail();
}

function progress(day) {
  let total = 0;
  let done = 0;
  for (const b of day?.blocks || []) for (const t of b.tasks || []) { total += 1; if (t.status === 'done') done += 1; }
  return { total, done };
}

function findTask(id) {
  for (const b of st.day?.blocks || []) for (const t of b.tasks || []) if (t.id === id) return t;
  return null;
}

async function post(path, body, taskId) {
  if (st.busy.has(taskId)) return false;
  st.busy.add(taskId);
  const date = st.date;
  try {
    const d = await ctx.api(path, { method: 'POST', body: { date, ...body, taskId } });
    if (st.date === date && d.day) st.day = d.day;
    ctx.changed();
    return true;
  } catch (err) {
    if (err.status !== 401) ctx.flash(err.message);
    return false;
  } finally {
    st.busy.delete(taskId);
    render();
    if (st.detailTaskId === taskId) refreshDetail();
  }
}

async function setStatus(task, status) {
  if (st.busy.has(task.id) || task.status === status) return;
  const prev = task.status;
  task.status = status;
  render();
  if (st.detailTaskId === task.id) refreshDetail();
  const ok = await post('/api/daily/checkin', { status, note: task.ownerNote || undefined }, task.id);
  if (!ok && st.day && findTask(task.id) === task) { task.status = prev; render(); if (st.detailTaskId === task.id) refreshDetail(); }
}

async function sendNote(task, input) {
  const text = input.value.trim();
  if (!text) return;
  if (await post('/api/daily/comment', { text }, task.id)) st.drafts.delete(task.id);
}

/* ---------------- L3 Task Check-in Detail ---------------- */

let detailHost = null;

function openTaskDetail(t) {
  st.detailTaskId = t.id;
  ctx.pushDetail?.({
    title: '任务打卡',
    backLabel: '每日任务',
    onPop: () => { st.detailTaskId = null; detailHost = null; },
    render: () => {
      detailHost = el('div', 'dd-detail');
      renderTaskDetail(detailHost, t.id);
      return detailHost;
    },
  });
}

function refreshDetail() {
  if (detailHost && detailHost.isConnected && st.detailTaskId) {
    renderTaskDetail(detailHost, st.detailTaskId);
  }
}

function renderTaskDetail(host, taskId) {
  const t = findTask(taskId);
  host.replaceChildren();
  if (!t) {
    host.append(el('p', 'sheet-muted', '未找到这条任务。'));
    return;
  }
  const status = t.status || 'todo';
  const busy = st.busy.has(t.id);

  const card = el('div', 'dd-detail-card');
  card.append(el('h3', 'dd-detail-title', t.title || t.id));
  const meta = el('div', 'dd-detail-meta');
  if (t.priority) meta.append(el('span', `dl-prio p-${String(t.priority).toLowerCase()}`, t.priority));
  if (t.estMin) meta.append(el('span', '', `预计 ${t.estMin} 分钟`));
  if (t.milestone) meta.append(el('span', '', t.milestone));
  meta.append(el('span', `dl-state s-${status}`, STATUS[status] || status));
  card.append(meta);

  if (t.output) {
    const p = el('p', 'dl-line');
    p.append(el('span', 'dl-label', '产出'), document.createTextNode(t.output));
    card.append(p);
  }
  const plan = t.planNote ?? (t.ownerNote ? '' : t.note);
  if (plan) card.append(el('p', 'dl-line dl-muted', plan));
  if (t.ownerNote) {
    const p = el('p', 'dl-line');
    p.append(el('span', 'dl-label', '打卡备注'), document.createTextNode(t.ownerNote));
    card.append(p);
  }

  const seg = el('div', 'dl-status');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', '任务状态');
  for (const s of SETTABLE) {
    const b = button('', STATUS[s], () => setStatus(t, s));
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(status === s));
    b.disabled = busy;
    seg.append(b);
  }
  card.append(seg);
  host.append(card);

  // Comments card
  const cmtCard = el('div', 'dd-detail-card');
  cmtCard.append(el('h4', 'dd-group-title', `留言记录（${t.comments?.length || 0}）`));
  if (t.comments?.length) {
    const ul = el('ul', 'dl-comments');
    for (const c of t.comments) {
      const li = el('li', `dl-comment from-${c.from === 'claude' ? 'claude' : 'owner'}`);
      const head = el('span', 'dl-who', c.from === 'claude' ? '规划助手' : '我');
      if (c.at) head.append(el('time', '', String(c.at).slice(5, 16).replace('T', ' ')));
      li.append(head, el('p', '', c.text));
      ul.append(li);
    }
    cmtCard.append(ul);
  } else {
    cmtCard.append(el('p', 'sheet-muted', '暂无留言。'));
  }
  const form = el('form', 'dl-note-form');
  form.noValidate = true;
  const input = el('input');
  input.type = 'text';
  input.maxLength = 2000;
  input.placeholder = '记录进展或给规划助手留言…';
  input.setAttribute('aria-label', `给“${t.title}”留言`);
  input.value = st.drafts.get(t.id) || '';
  input.addEventListener('input', () => st.drafts.set(t.id, input.value));
  const send = el('button', 'btn btn-primary btn-sm', '留言');
  send.type = 'submit';
  send.disabled = busy;
  form.append(input, send);
  form.addEventListener('submit', (e) => { e.preventDefault(); sendNote(t, input); });
  cmtCard.append(form);
  host.append(cmtCard);
}

/* ---------------- L2 Timeline Rendering ---------------- */

function navBar() {
  const bar = el('div', 'dl-nav');
  const prev = button('icon-btn', '', () => loadDaily(shift(st.date, -1)), 'chevron-left');
  prev.setAttribute('aria-label', '前一天');
  const next = button('icon-btn', '', () => loadDaily(shift(st.date, 1)), 'chevron-right');
  next.setAttribute('aria-label', '后一天');
  const label = el('div', 'dl-date');
  label.append(el('strong', '', st.date ? dateLabel(st.date) : '今天'));
  const sub = [relLabel(st.date), st.day?.type === 'workday' ? '工作日' : st.day?.type === 'weekend' ? '周末' : ''].filter(Boolean).join(' · ');
  if (sub) label.append(el('span', '', sub));
  bar.append(prev, label, next, el('div', 'dl-spacer'));
  if (st.date && st.today && st.date !== st.today) bar.append(button('btn btn-ghost btn-sm', '今天', () => loadDaily(st.today)));
  if (st.mode === 'local') {
    const addBtn = button(`btn btn-sm ${st.addingBlock ? 'btn-primary' : 'btn-ghost'}`, st.addingBlock ? '收起' : '添加', () => {
      st.addingBlock = !st.addingBlock;
      render();
    }, st.addingBlock ? '' : 'plus');
    bar.append(addBtn);
  }
  const refresh = button(`icon-btn${st.loading ? ' spinning' : ''}`, '', () => loadDaily(), 'refresh');
  refresh.setAttribute('aria-label', '刷新');
  bar.append(refresh);
  return bar;
}

function hero(day) {
  const box = el('div', 'dl-hero');
  if (day.headline) box.append(el('p', 'dl-headline', day.headline));
  if (day.minimum) {
    const p = el('p', 'dl-min');
    p.append(el('span', 'dl-tag', '保底'), document.createTextNode(day.minimum));
    box.append(p);
  }
  const { total, done } = progress(day);
  if (total) {
    const row = el('div', 'dl-progress');
    const bar = el('div', 'dl-bar');
    const fill = el('i');
    fill.style.width = `${Math.round((done / total) * 100)}%`;
    bar.append(fill);
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', String(total));
    bar.setAttribute('aria-valuenow', String(done));
    bar.setAttribute('aria-label', '完成进度');
    row.append(bar, el('span', 'dl-progress-text', done >= total ? `${total} 项完成` : `${done}/${total}`));
    box.append(row);
  }
  if (day.coach) {
    const d = el('details', 'dl-coach');
    d.append(el('summary', '', '今日安排说明'), el('p', '', day.coach));
    box.append(d);
  }
  return box;
}

function taskNode(t) {
  const status = t.status || 'todo';
  const done = status === 'done';
  const busy = st.busy.has(t.id);
  const li = el('li', `dl-task s-${status}${busy ? ' busy' : ''}`);
  const check = button('dl-check', '', () => setStatus(t, done ? 'todo' : 'done'), 'check');
  check.setAttribute('role', 'checkbox');
  check.setAttribute('aria-checked', String(done));
  check.setAttribute('aria-label', `${done ? '取消完成' : '完成'}：${t.title}`);
  check.disabled = busy;
  const main = button('dl-task-main', '', () => openTaskDetail(t));
  const row = el('span', 'dl-task-head');
  row.append(el('span', 'dl-task-title', t.title || t.id), icon('chevron-right', 14));
  main.append(row);
  const meta = el('span', 'dl-task-meta');
  if (t.priority) meta.append(el('span', `dl-prio p-${String(t.priority).toLowerCase()}`, t.priority));
  if (t.estMin) meta.append(el('span', '', `${t.estMin} 分钟`));
  if (!['todo', 'done'].includes(status)) meta.append(el('span', `dl-state s-${status}`, STATUS[status] || status));
  if (t.comments?.length) meta.append(el('span', 'dl-cmt', `留言 ${t.comments.length}`));
  if (meta.childNodes.length) main.append(meta);
  li.append(check, main);
  return li;
}

function blockNode(b, { now, past }) {
  const tasks = b.tasks || [];
  const li = el('li', `dl-block${now ? ' now' : ''}${past ? ' past' : ''}${tasks.length ? '' : ' plain'}`);
  if (b.start) li.dataset.start = b.start;
  if (b.end) li.dataset.end = b.end;
  const time = el('div', 'dl-time');
  time.append(el('span', '', b.start || ''));
  if (b.end) time.append(el('span', 'dl-end', b.end));
  const body = el('div', 'dl-bbody');
  const head = el('div', 'dl-bhead');
  head.append(el('span', 'dl-btitle', b.title || ''));
  if (now) head.append(el('span', 'dl-now', '进行中'));
  body.append(head);
  if (b.note) {
    const full = st.notes.has(b.id);
    const note = button(`dl-bnote${full ? ' full' : ''}`, '', () => { if (full) st.notes.delete(b.id); else st.notes.add(b.id); render(); });
    note.append(document.createTextNode(b.note));
    note.setAttribute('aria-expanded', String(full));
    body.append(note);
  }
  if (tasks.length) {
    const ul = el('ul', 'dl-tasks');
    for (const t of tasks) ul.append(taskNode(t));
    body.append(ul);
  }
  li.append(time, el('div', 'dl-rail'), body);
  return li;
}

function empty(title, text) {
  const box = el('div', 'uc-empty');
  box.append(icon('calendar', 28), el('p', 'uc-empty-title', title));
  if (text) box.append(el('p', 'uc-empty-text', text));
  return box;
}

function render() {
  if (!root || root.hidden) return;
  const scroller = root.closest('.sheet-body');
  const top = scroller?.scrollTop || 0;
  root.replaceChildren();
  if (st.enabled === false) {
    root.append(empty('还没有接入每日任务', '在 site.env 里设置 AW_PLANNER_URL 和 AW_PLANNER_TOKEN_FILE 后重启服务。'));
    return;
  }
  root.append(navBar());
  if (st.mode === 'local' && st.addingBlock) {
    const addForm = el('form', 'dl-add-bar');
    const stIn = el('input'); stIn.type = 'time'; stIn.value = '09:00'; stIn.setAttribute('aria-label', '开始时间');
    const enIn = el('input'); enIn.type = 'time'; enIn.value = '10:30'; enIn.setAttribute('aria-label', '结束时间');
    const ttl = el('input'); ttl.type = 'text'; ttl.placeholder = '时间块标题或任务名…';
    const sub = el('button', 'btn btn-primary btn-sm', '保存时间块'); sub.type = 'submit';
    addForm.append(stIn, enIn, ttl, sub);
    addForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!ttl.value.trim()) { ttl.focus(); return; }
      try {
        const res = await ctx.api('/api/daily/blocks', {
          method: 'POST',
          body: { date: st.date, start: stIn.value, end: enIn.value, title: ttl.value.trim(), tasks: [ttl.value.trim()] },
        });
        st.day = res.day;
        st.addingBlock = false;
        ctx.changed();
        render();
      } catch (err) { if (err.status !== 401) ctx.flash(err.message); }
    });
    root.append(addForm);
  }
  if (st.error) root.append(el('p', 'sheet-error', st.error));
  if (!st.day) {
    if (st.loading && st.enabled === null) root.append(el('p', 'sheet-muted uc-loading', '正在读取…'));
    else if (!st.error && !st.loading) root.append(empty('这一天还没有安排', st.mode === 'local' ? '点击右上角「+ 添加」新建时间块，或直接让 AI 帮你规划今日安排。' : ''));
  } else {
    root.append(hero(st.day));
    const ol = el('ol', 'dl-timeline');
    const clock = serverNow();
    const isToday = st.date === clock.date;
    const t = clock.hm;
    for (const b of st.day.blocks || []) {
      ol.append(blockNode(b, { now: isToday && b.start && b.end && b.start <= t && t < b.end, past: isToday && b.end && b.end <= t }));
    }
    root.append(ol);
  }
  if (st.scheduledTasks?.length) {
    const sec = el('div', 'dl-sched-sec');
    sec.append(el('strong', '', `当日自动定时任务（${st.scheduledTasks.length}）`));
    for (const tk of st.scheduledTasks) {
      // In the server's clock, like the day's blocks and the task's own schedule text (cron runs there).
      let hm = '';
      if (tk.nextRunAt) {
        const at = Date.parse(tk.nextRunAt);
        if (st.clock) {
          const d = new Date(at + st.clock.offsetMin * 60000);
          hm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
        } else {
          hm = new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
        }
      }
      sec.append(el('p', 'sheet-muted', `${hm} · ${tk.name}（${tk.scheduleText}）`));
    }
    root.append(sec);
  }
  if (scroller) scroller.scrollTop = top;
}
