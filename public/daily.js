// 每日任务 tab of the user center: one day of the owner's plan from the planner service (blocks
// with a time range, each with tasks to check off). Ticking a task, changing its status or leaving
// a note (留言) goes straight to the planner, so the phone app and the planner's own check-ins see
// the same day. Other days are a tap away; the block that is under way today is marked, by the
// server's clock (the planner's), not the browser's time zone.
import { icon } from './icons.js';
import { el } from './dom.js';

const STATUS = { todo: '未开始', started: '进行中', partial: '部分完成', done: '已完成', skipped: '跳过', missed: '错过', snoozed: '推迟' };
const SETTABLE = ['todo', 'started', 'partial', 'done', 'skipped'];
const WEEK = '日一二三四五六';

let ctx = null;
let root = null;
const st = {
  enabled: null, mode: 'remote', today: '', date: '', day: null, scheduledTasks: [], loading: false, error: '',
  open: new Set(), notes: new Set(), drafts: new Map(), busy: new Set(), seq: 0,
  clock: null, // { offsetMin, skew }: the server's UTC offset, and its clock minus ours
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

/** Keeps the server's clock from a response (`now`: see serverClock in src/planner.js). */
function setClock(now) {
  if (!now || !Number.isFinite(now.offsetMin)) return;
  st.clock = { offsetMin: now.offsetMin, skew: Number.isFinite(now.epochMs) ? now.epochMs - Date.now() : 0 };
}

/** The server's date and HH:MM right now; the browser's own time only for a server without `now`. */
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
  if (iconName) b.append(icon(iconName, 18));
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
    const now = Boolean(isToday && start && end && start <= t && t < end);
    const past = Boolean(isToday && end && end <= t);
    li.classList.toggle('now', now);
    li.classList.toggle('past', past);
  }
}

export function initDaily(c, node) {
  ctx = c;
  root = node;
  // Updates .now/.past classes in-place every 60s without wiping DOM or interrupting note typing.
  setInterval(() => { if (root.closest('dialog')?.open && !document.hidden) syncNowMarks(); }, 60000);
}

export function onDailyEvent() {
  if (root?.closest('dialog')?.open && !root.hidden) loadDaily();
}

/** Loads a date (default: the one shown, or today). Answers out of order are dropped. */
export async function loadDaily(date = st.date || null) {
  const seq = ++st.seq;
  st.loading = true;
  if (date && date !== st.date) { st.day = null; st.open.clear(); st.notes.clear(); }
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
}

function progress(day) {
  let total = 0;
  let done = 0;
  for (const b of day?.blocks || []) for (const t of b.tasks || []) { total += 1; if (t.status === 'done') done += 1; }
  return { total, done };
}

/* ---------------- actions ---------------- */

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
  }
}

async function setStatus(task, status) {
  if (st.busy.has(task.id) || task.status === status) return;
  const prev = task.status;
  task.status = status; // shown at once; the planner's merged day replaces it
  render();
  // A check-in replaces the task's last one, note included: carry the owner's note over.
  const ok = await post('/api/daily/checkin', { status, note: task.ownerNote || undefined }, task.id);
  if (!ok && st.day && findTask(task.id) === task) { task.status = prev; render(); }
}

async function sendNote(task, input) {
  const text = input.value.trim();
  if (!text) return;
  if (await post('/api/daily/comment', { text }, task.id)) st.drafts.delete(task.id);
  render();
}

/* ---------------- rendering ---------------- */

function navBar() {
  const bar = el('div', 'dl-nav');
  const prev = button('icon-btn', '', () => loadDaily(shift(st.date, -1)), 'chevron-left');
  prev.setAttribute('aria-label', '前一天');
  prev.title = '前一天';
  const next = button('icon-btn', '', () => loadDaily(shift(st.date, 1)), 'chevron-right');
  next.setAttribute('aria-label', '后一天');
  next.title = '后一天';
  const label = el('div', 'dl-date');
  label.append(el('strong', '', st.date ? dateLabel(st.date) : '今天'));
  const sub = [relLabel(st.date), st.day?.type === 'workday' ? '工作日' : st.day?.type === 'weekend' ? '周末' : ''].filter(Boolean).join(' · ');
  if (sub) label.append(el('span', '', sub));
  bar.append(prev, label, next, el('div', 'dl-spacer'));
  if (st.date && st.today && st.date !== st.today) bar.append(button('btn btn-ghost btn-sm', '回到今天', () => loadDaily(st.today)));
  const refresh = button(`icon-btn${st.loading ? ' spinning' : ''}`, '', () => loadDaily(), 'refresh');
  refresh.setAttribute('aria-label', '刷新');
  refresh.title = '刷新';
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
    row.append(bar, el('span', 'dl-progress-text', done >= total ? `${total} 项全部完成` : `已完成 ${done}/${total}`));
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
  const open = st.open.has(t.id);
  const main = button('dl-task-main', '', () => { if (open) st.open.delete(t.id); else st.open.add(t.id); render(); });
  main.setAttribute('aria-expanded', String(open));
  main.append(el('span', 'dl-task-title', t.title || t.id));
  const meta = el('span', 'dl-task-meta');
  if (t.priority) meta.append(el('span', `dl-prio p-${String(t.priority).toLowerCase()}`, t.priority));
  if (t.estMin) meta.append(el('span', '', `${t.estMin} 分钟`));
  if (t.milestone) meta.append(el('span', '', t.milestone));
  if (!['todo', 'done'].includes(status)) meta.append(el('span', `dl-state s-${status}`, STATUS[status] || status));
  if (t.comments?.length) meta.append(el('span', 'dl-cmt', `留言 ${t.comments.length}`));
  if (meta.childNodes.length) main.append(meta);
  li.append(check, main);
  if (open) li.append(detail(t, status, busy));
  return li;
}

function detail(t, status, busy) {
  const box = el('div', 'dl-detail');
  if (t.output) {
    const p = el('p', 'dl-line');
    p.append(el('span', 'dl-label', '产出'), document.createTextNode(t.output));
    box.append(p);
  }
  const plan = t.planNote ?? (t.ownerNote ? '' : t.note);
  if (plan) box.append(el('p', 'dl-line dl-muted', plan));
  if (t.ownerNote) {
    const p = el('p', 'dl-line');
    p.append(el('span', 'dl-label', '打卡备注'), document.createTextNode(t.ownerNote));
    box.append(p);
  }
  // Wrapping pills, not equal columns: five labels never squeeze into a narrow timeline column.
  const seg = el('div', 'dl-status');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', '状态');
  for (const s of SETTABLE) {
    const b = button('', STATUS[s], () => setStatus(t, s));
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(status === s));
    b.disabled = busy;
    seg.append(b);
  }
  box.append(seg);
  if (t.comments?.length) {
    const ul = el('ul', 'dl-comments');
    for (const c of t.comments) {
      const li = el('li', `dl-comment from-${c.from === 'claude' ? 'claude' : 'owner'}`);
      const head = el('span', 'dl-who', c.from === 'claude' ? '规划助手' : '我');
      if (c.at) head.append(el('time', '', String(c.at).slice(5, 16).replace('T', ' ')));
      li.append(head, el('p', '', c.text));
      ul.append(li);
    }
    box.append(ul);
  }
  const form = el('form', 'dl-note-form');
  form.noValidate = true;
  const input = el('input');
  input.type = 'text';
  input.maxLength = 2000;
  input.placeholder = '给规划助手留言，下次检查时会看到';
  input.setAttribute('aria-label', `给“${t.title}”留言`);
  input.value = st.drafts.get(t.id) || '';
  input.addEventListener('input', () => st.drafts.set(t.id, input.value));
  const send = el('button', 'btn btn-ghost btn-sm', '留言');
  send.type = 'submit';
  send.disabled = busy;
  form.append(input, send);
  form.addEventListener('submit', (e) => { e.preventDefault(); sendNote(t, input); });
  box.append(form);
  return box;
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
  if (now) head.append(el('span', 'dl-now', '正在进行'));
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
  const focused = document.activeElement && root.contains(document.activeElement) ? document.activeElement.getAttribute('aria-label') : null;
  root.replaceChildren();
  if (st.enabled === false) {
    root.append(empty('还没有接入每日任务', '在 site.env 里设置 AW_PLANNER_URL 和 AW_PLANNER_TOKEN_FILE 后重启服务。'));
    return;
  }
  root.append(navBar());
  if (st.mode === 'local') {
    const addForm = el('form', 'dl-add-bar');
    const stIn = el('input'); stIn.type = 'time'; stIn.value = '09:00'; stIn.setAttribute('aria-label', '开始时间');
    const enIn = el('input'); enIn.type = 'time'; enIn.value = '10:30'; enIn.setAttribute('aria-label', '结束时间');
    const ttl = el('input'); ttl.type = 'text'; ttl.placeholder = '添加时间块或任务（内置本地日计划）'; ttl.style.flex = '1';
    const sub = el('button', 'btn btn-primary btn-sm', '+ 添加'); sub.type = 'submit';
    addForm.append(stIn, enIn, ttl, sub);
    addForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!ttl.value.trim()) return;
      try {
        const res = await ctx.api('/api/daily/blocks', {
          method: 'POST',
          body: { date: st.date, start: stIn.value, end: enIn.value, title: ttl.value.trim(), tasks: [ttl.value.trim()] },
        });
        st.day = res.day;
        ctx.changed();
        render();
      } catch (err) { if (err.status !== 401) ctx.flash(err.message); }
    });
    root.append(addForm);
  }
  if (st.error) root.append(el('p', 'sheet-error', st.error));
  if (!st.day) {
    if (st.loading && st.enabled === null) root.append(el('p', 'sheet-muted uc-loading', '正在读取…'));
    else if (!st.error && !st.loading) root.append(empty('这一天还没有安排', st.mode === 'local' ? '用上方输入框添加今天的时间块，或直接让 AI 帮你安排今日计划。' : (st.date === st.today ? '每日规划排好以后会出现在这里。' : '')));
  } else {
    root.append(hero(st.day));
    const ol = el('ol', 'dl-timeline');
    const clock = serverNow();
    const isToday = st.date === clock.date;
    const t = clock.hm;
    for (const b of st.day.blocks || []) {
      const now = isToday && b.start && b.end && b.start <= t && t < b.end;
      const past = isToday && b.end && b.end <= t;
      ol.append(blockNode(b, { now, past }));
    }
    root.append(ol);
  }
  if (st.scheduledTasks?.length) {
    const sec = el('div', 'dl-sched-sec');
    sec.append(el('strong', '', `当日自动定时任务（${st.scheduledTasks.length}）`));
    for (const tk of st.scheduledTasks) {
      const hm = tk.nextRunAt ? new Date(tk.nextRunAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
      sec.append(el('p', 'sheet-muted', `${hm} · ${tk.name}（${tk.scheduleText}）`));
    }
    root.append(sec);
  }
  if (scroller) scroller.scrollTop = top;
  if (focused) [...root.querySelectorAll('[aria-label]')].find((n) => n.getAttribute('aria-label') === focused)?.focus({ preventScroll: true });
}
