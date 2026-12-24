export const ALL_TASKS = '*';

export function scopeName(projectId, projects) {
  if (!projectId) return '全局';
  return projects.find((p) => p.id === projectId)?.name || '工作空间已失效';
}

export function scopeSelect(projects, selected, { filter = false } = {}) {
  const select = document.createElement('select');
  select.setAttribute('aria-label', filter ? '筛选工作空间' : '任务归属');
  if (filter) select.add(new Option('全部任务', ALL_TASKS));
  select.add(new Option(filter ? '仅全局' : '全局 · 默认工作目录', ''));
  // An archived project is offered only while it is the one chosen.
  for (const { id, name, archived } of projects) {
    if (!archived || id === selected) select.add(new Option(`工作空间 · ${name}${archived ? '（已归档）' : ''}`, id));
  }
  select.value = selected || '';
  if (select.selectedIndex < 0) {
    const stale = new Option('工作空间已失效，请重选', selected);
    stale.disabled = true;
    select.add(stale);
    select.value = selected;
  }
  return select;
}

export function zoneLabel(tz) {
  return ({ 'Asia/Shanghai': '北京时间', 'Asia/Chongqing': '北京时间', 'Asia/Hong_Kong': '香港时间' }[tz] || tz || '服务器时区');
}

export function zoneSuffix(tz) {
  if (!tz || tz === Intl.DateTimeFormat().resolvedOptions().timeZone) return '';
  return `（${zoneLabel(tz)}）`;
}

// datetime-local carries a wall clock, not an instant. The server parses it in its scheduling zone.
export function wallTime(iso, tz) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
