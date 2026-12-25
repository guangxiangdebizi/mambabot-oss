// Message times in the owner's local time zone. No DOM here, so the tests can import it.

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const pad = (n) => String(n).padStart(2, '0');

function toDate(iso) {
  const d = new Date(iso);
  return iso && !Number.isNaN(d.getTime()) ? d : null;
}

/** "14:05"; empty for a missing or broken time. */
export function clock(iso) {
  const d = toDate(iso);
  return d ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : '';
}

/** For a tooltip: "2026年12月3日 星期四 14:05:09". */
export function fullTime(iso) {
  const d = toDate(iso);
  if (!d) return '';
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAYS[d.getDay()]} ${clock(iso)}:${pad(d.getSeconds())}`;
}

/** Same value for two times on the same local day. */
export function dayKey(iso) {
  const d = toDate(iso);
  return d ? `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}` : '';
}

/** Divider between days: 今天 / 昨天 / 12月3日 星期四 / 2025年12月3日 星期三. */
export function dayLabel(iso, now = new Date()) {
  const d = toDate(iso);
  if (!d) return '';
  if (dayKey(iso) === dayKey(now)) return '今天';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (dayKey(iso) === dayKey(yesterday)) return '昨天';
  const date = `${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAYS[d.getDay()]}`;
  return d.getFullYear() === now.getFullYear() ? date : `${d.getFullYear()}年${date}`;
}

/** For a narrow row: "14:05" today, then 昨天 / 12月3日 / 2025/12/3. */
export function shortTime(iso, now = new Date()) {
  const d = toDate(iso);
  if (!d) return '';
  if (dayKey(iso) === dayKey(now)) return clock(iso);
  if (d.getFullYear() !== now.getFullYear()) return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  return dayLabel(iso, now).split(' ')[0];
}

/** How long a reply took: "8 秒", "2 分 13 秒", "1 小时 5 分"; empty when unknown. */
export function elapsed(fromIso, toIso) {
  const a = toDate(fromIso);
  const b = toDate(toIso);
  if (!a || !b || b < a) return '';
  const s = Math.round((b - a) / 1000);
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分${s % 60 ? ` ${s % 60} 秒` : ''}`;
  const m = Math.floor((s % 3600) / 60);
  return `${Math.floor(s / 3600)} 小时${m ? ` ${m} 分` : ''}`;
}
