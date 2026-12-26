/* ---------------- cron ---------------- */

const FIELDS = [
  { name: '分钟', min: 0, max: 59 },
  { name: '小时', min: 0, max: 23 },
  { name: '日', min: 1, max: 31 },
  { name: '月', min: 1, max: 12 },
  { name: '星期', min: 0, max: 7 },
];

function parseField(src, { name, min, max }) {
  const set = new Set();
  for (const part of src.split(',')) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) throw new Error(`${name}字段格式不正确：${part}`);
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      const [a, b] = m[1].split('-').map(Number);
      lo = a;
      hi = b ?? (m[2] ? max : a);
    }
    const step = m[2] ? Number(m[2]) : 1;
    if (lo < min || hi > max || lo > hi || step < 1) throw new Error(`${name}字段超出范围：${part}`);
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return set;
}

/** Standard 5-field cron in server local time. Day-of-month and day-of-week OR when both set. */
export function parseCron(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('时间表达式需要 5 段：分 时 日 月 星期');
  const [minute, hour, dom, month, dow] = parts.map((p, i) => parseField(p, FIELDS[i]));
  if (dow.has(7)) dow.add(0);
  return { minute, hour, dom, month, dow, domAny: parts[2] === '*', dowAny: parts[4] === '*' };
}

function dayMatches(c, d) {
  const domOk = c.dom.has(d.getDate());
  const dowOk = c.dow.has(d.getDay());
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dowOk;
  if (c.dowAny) return domOk;
  return domOk || dowOk;
}

/** First matching minute strictly after `from`, or null if none within ~4 years. */
export function nextRun(expr, from = new Date()) {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  const d = new Date(from.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = from.getTime() + 4 * 366 * 24 * 3600 * 1000;
  while (d.getTime() <= limit) {
    if (!c.month.has(d.getMonth() + 1)) { d.setMonth(d.getMonth() + 1, 1); d.setHours(0, 0, 0, 0); continue; }
    if (!dayMatches(c, d)) { d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0); continue; }
    if (!c.hour.has(d.getHours())) { d.setHours(d.getHours() + 1, 0, 0, 0); continue; }
    if (!c.minute.has(d.getMinutes())) { d.setMinutes(d.getMinutes() + 1, 0, 0); continue; }
    return d;
  }
  return null;
}

const pad = (n) => String(n).padStart(2, '0');
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** Short Chinese description for the common shapes; falls back to the expression. */
export function describeCron(expr) {
  const p = String(expr).trim().split(/\s+/);
  if (p.length !== 5) return expr;
  const [mi, h, dom, mon, dow] = p;
  const simple = (s) => /^\d+$/.test(s);
  const every = mi.match(/^\*\/(\d+)$/);
  // A step starts over with every hour (day): only one that divides it is really "every N".
  const steps = (n, of) => Array.from({ length: Math.ceil(of / n) }, (_, i) => i * n).join('、');
  if (every && h === '*' && dom === '*' && mon === '*' && dow === '*') return 60 % every[1] ? `每小时第 ${steps(Number(every[1]), 60)} 分` : `每 ${every[1]} 分钟`;
  const everyH = h.match(/^\*\/(\d+)$/);
  if (simple(mi) && everyH && dom === '*' && mon === '*' && dow === '*') return 24 % everyH[1] ? `每天 ${steps(Number(everyH[1]), 24)} 点（第 ${mi} 分）` : `每 ${everyH[1]} 小时（第 ${mi} 分）`;
  if (simple(mi) && h === '*' && dom === '*' && mon === '*' && dow === '*') return `每小时第 ${mi} 分`;
  if (simple(mi) && simple(h) && mon === '*') {
    const t = `${pad(h)}:${pad(mi)}`;
    if (dom === '*' && dow === '*') return `每天 ${t}`;
    if (dom === '*' && dow === '1-5') return `工作日 ${t}`;
    if (dom === '*' && /^[0-7](,[0-7])*$/.test(dow)) return `每${[...new Set(dow.split(',').map((x) => WEEK[Number(x) % 7]))].join('、')} ${t}`;
    if (simple(dom) && dow === '*') return `每月 ${dom} 日 ${t}`;
  }
  return `cron: ${expr}`;
}
