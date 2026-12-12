// Device monitor (设备监控): the owner's machines this server can reach, and which AI tools are
// working on each (see src/monitor.js). The server scans slowly and only while this panel is open;
// the page just re-reads the server's latest picture every 20 s.
//
// Each computer can also be hidden here (not connected to or scanned; shown again from the list at
// the bottom), and connected for AI (接入 AI): its own Claude Code / Codex then appear in the model
// picker, and replies on them run on that computer (src/remote-runtimes.js).
import { icon } from './icons.js';
import { el } from './dom.js';

let h = null;
const mon = { data: null, devices: null, error: '', poll: null, open: {}, refreshing: false, busy: new Set() };

const $ = (id) => document.getElementById(id);

export function initMonitor(hooks) {
  h = hooks;
  const dlg = $('monitor-dialog');
  dlg.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]') || e.target === dlg) dlg.close();
  });
  dlg.addEventListener('close', () => { clearInterval(mon.poll); mon.poll = null; });
}

export function openMonitor() {
  const dlg = $('monitor-dialog');
  if (!dlg.open) dlg.showModal();
  render();
  load();
  clearInterval(mon.poll);
  mon.poll = setInterval(() => { if (!document.hidden) load(); }, 20000);
}

async function load() {
  try {
    const [mData, dData] = await Promise.all([
      h.api('/api/monitor'),
      h.api('/api/devices').catch(() => null),
    ]);
    mon.data = mData;
    if (dData) mon.devices = dData;
    mon.error = '';
  } catch (err) {
    if (err.status === 401) return;
    mon.error = err.message;
  }
  render();
}

async function toggleWatcher(m, watched) {
  await act(m.id, async () => {
    await h.api('/api/devices/watchers', { method: 'POST', body: { host: m.id, enabled: !watched, notifyOffline: true } });
    mon.devices = await h.api('/api/devices').catch(() => mon.devices);
    h.toast(!watched ? `已开启 ${m.label} 掉线提醒` : `已关闭 ${m.label} 掉线提醒`);
  });
}

function askAiDiagnose(m) {
  const details = `设备「${m.label}」（${m.id}）状态：${m.online === false ? `离线（${m.error || '未知原因'}）` : '在线'}。请帮我检查它的 SSH 连通性、进程状态或服务日志。`;
  $('monitor-dialog')?.close();
  window.dispatchEvent(new CustomEvent('mambabot:quote', { detail: details }));
}

async function refresh() {
  mon.refreshing = true;
  render();
  try {
    const d = await h.api('/api/monitor/refresh', { method: 'POST' });
    mon.data = d;
    if (!d.started) h.toast('刚刚扫描过，稍等一会儿再刷新');
    // The scan runs in the background; look again once it has had time to finish.
    setTimeout(load, 6000);
    setTimeout(load, 15000);
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  } finally {
    mon.refreshing = false;
    render();
  }
}

/* ---------------- actions ---------------- */

/** One action on a computer; the card's buttons are disabled until it is done. */
async function act(id, fn) {
  if (mon.busy.has(id)) return;
  mon.busy.add(id);
  render();
  try {
    await fn();
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  } finally {
    mon.busy.delete(id);
    render();
  }
}

async function setHidden(m, hidden) {
  if (hidden && !(await h.confirm('隐藏这台设备？', `隐藏后不再连接和扫描「${m.label}」，也不在这里显示；可以随时在面板底部恢复。${aiOf(m) ? '已接入的 AI 不受影响。' : ''}`, '隐藏', false))) return;
  await act(m.id, async () => {
    const d = await h.api('/api/monitor/hidden', { method: 'POST', body: { id: m.id, hidden } });
    mon.data = d;
    h.toast(hidden ? `已隐藏 ${m.label}` : `已恢复显示 ${m.label}`);
    if (!hidden) { setTimeout(load, 6000); setTimeout(load, 15000); }
  });
}

const toolText = (ai) => Object.entries(ai.tools || {}).filter(([, t]) => t).map(([k, t]) => `${k === 'claude' ? 'Claude Code' : 'Codex'} ${t.version || ''}`.trim());

function afterAi(d, host) {
  if (mon.data) mon.data.remoteHosts = d.hosts;
  h.modelsChanged?.();
  return (d.hosts || []).find((x) => x.host === host) || null;
}

function connectAi(m) {
  h.askName(`接入 AI：给「${m.label}」起个名字`, m.label, 40, async (name) => {
    await act(m.id, async () => {
      const d = await h.api('/api/remote-hosts', { method: 'POST', body: { host: m.id, name } });
      const ai = afterAi(d, m.id);
      const tools = ai ? toolText(ai) : [];
      if (ai?.online === false) h.toast(`已接入，但现在连不上：${ai.error || '离线'}`);
      else if (!tools.length) h.toast(`已接入，但这台电脑上没有找到 Claude Code 或 Codex`);
      else h.toast(`已接入 ${name}：${tools.join('、')} 已出现在模型选择里`);
    });
  }, { allowSame: true });
}

async function disconnectAi(m, ai) {
  if (!(await h.confirm('取消接入 AI？', `模型选择里将不再出现「${ai.name}」上的 Claude / Codex。已经在它上面进行的对话之后会改回服务器上的服务。`, '取消接入'))) return;
  await act(m.id, async () => {
    afterAi(await h.api(`/api/remote-hosts/${encodeURIComponent(ai.host)}`, { method: 'DELETE' }), ai.host);
    h.toast(`已取消接入 ${ai.name}`);
  });
}

function renameAi(m, ai) {
  h.askName('改名', ai.name, 40, async (name) => {
    await act(m.id, async () => {
      afterAi(await h.api(`/api/remote-hosts/${encodeURIComponent(ai.host)}`, { method: 'PATCH', body: { name } }), ai.host);
    });
  });
}

async function recheckAi(m, ai) {
  await act(m.id, async () => {
    const now = afterAi(await h.api(`/api/remote-hosts/${encodeURIComponent(ai.host)}/check`, { method: 'POST' }), ai.host);
    h.toast(now?.online === false ? `仍然连不上：${now.error || '离线'}` : `已重新检查：${toolText(now || {}).join('、') || '没有找到 Claude Code 或 Codex'}`);
  });
}

/** The 接入 AI entry of a monitor card (its aliases include the connected host), or null. */
const aiOf = (m) => (mon.data?.remoteHosts || []).find((x) => m.id === x.host || m.aliases?.includes(x.host)) || null;

/* ---------------- formatting ---------------- */

function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

function since(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))} 分钟`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时${Math.floor((s % 3600) / 60) ? ` ${Math.floor((s % 3600) / 60)} 分` : ''}`;
  return `${Math.floor(s / 86400)} 天 ${Math.floor((s % 86400) / 3600)} 小时`;
}

const mem = (mb) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
const STATE_TEXT = { working: '工作中', idle: '空闲', unknown: '检测中' };
const shortPath = (p) => {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? `…${p.includes('\\') ? '\\' : '/'}${parts.slice(-3).join(p.includes('\\') ? '\\' : '/')}` : p;
};

function stateDot(state) {
  const d = el('span', `mon-dot ${state || 'unknown'}`);
  d.title = STATE_TEXT[state] || '';
  return d;
}

/* ---------------- rendering ---------------- */

function render() {
  const body = $('monitor-body');
  if (!body) return;
  body.replaceChildren();
  const d = mon.data;
  if (!d) {
    body.append(el('p', mon.error ? 'sheet-error' : 'sheet-muted', mon.error || '正在读取…'));
    return;
  }
  if (!d.enabled) {
    body.append(el('p', 'sheet-muted', '设备监控已在服务器设置里关闭（AW_MONITOR=0）。'));
    return;
  }

  const online = d.machines.filter((m) => m.online === true);
  const working = d.machines.reduce((n, m) => n + m.tools.filter((t) => t.state === 'working').length
    + m.sessions.filter((s) => s.state === 'working').length, 0);
  const tools = d.machines.reduce((n, m) => n + m.tools.length, 0);

  const bar = el('div', 'mon-bar');
  const stats = el('div', 'mon-stats');
  const stat = (num, label, cls = '') => { const s = el('div', `mon-stat ${cls}`); s.append(el('b', '', String(num)), el('span', '', label)); return s; };
  stats.append(stat(`${online.length}/${d.machines.length}`, '台在线'), stat(tools, '个 AI 进程'), stat(working, '个正在工作', working ? 'hot' : ''));
  const btn = el('button', 'btn btn-ghost btn-sm', mon.refreshing ? '刷新中…' : '立即刷新');
  btn.type = 'button';
  btn.prepend(icon('refresh', 16));
  btn.disabled = mon.refreshing;
  btn.addEventListener('click', refresh);
  bar.append(stats, btn);
  body.append(bar);
  const mins = d.intervalSec >= 60 ? `${Math.round(d.intervalSec / 60)} 分钟` : `${d.intervalSec} 秒`;
  body.append(el('p', 'sheet-muted mon-note', `每台设备约每 ${mins}扫描一次，只在这个面板打开时进行（关闭几分钟后自动停止），只读进程列表和最近一小时的会话记录，不做任何修改。${d.scanning ? ' 正在扫描…' : ''}`));
  if (mon.error) body.append(el('p', 'sheet-error', mon.error));
  if (d.link) body.append(linkHealth(d.link));

  for (const m of d.machines) body.append(machineCard(m));

  const agy = mon.devices?.localAntigravity || [];
  if (agy.length) {
    const sec = el('section', 'mon-card');
    sec.append(el('p', 'mon-sec', `本机 Antigravity 近期会话（${agy.length}）`));
    const ul = el('ul', 'mon-list');
    for (const s of agy) {
      const li = el('li', `mon-item ${s.active ? 'working' : 'idle'}`);
      const top = el('div', 'mon-item-top');
      const nm = el('div', 'mon-item-name');
      nm.append(stateDot(s.active ? 'working' : 'idle'), el('b', '', 'Antigravity CLI'), el('span', 'mon-tag', s.id.slice(0, 8)));
      top.append(nm, el('span', `mon-state ${s.active ? 'working' : 'idle'}`, s.active ? '活跃' : '近期'));
      li.append(top, el('p', 'mon-facts', `最近更新 ${ago(s.updatedAt)} · 日志 ${Math.max(1, Math.round((s.size || 0) / 1024))} KB`));
      ul.append(li);
    }
    sec.append(ul);
    body.append(sec);
  }

  if (d.hidden?.length) {
    const box = el('div', 'mon-hidden');
    box.append(el('p', 'mon-sec', `已隐藏 ${d.hidden.length} 台（不连接、不扫描）`));
    const list = el('div', 'mon-hidden-list');
    for (const x of d.hidden) {
      const chip = el('span', 'mon-hidden-item');
      chip.append(el('span', '', x.id));
      chip.title = x.aliases.length > 1 ? `别名 ${x.aliases.join('、')}` : x.id;
      const b = el('button', 'btn btn-ghost btn-sm', '恢复显示');
      b.type = 'button';
      b.disabled = mon.busy.has(x.id);
      b.addEventListener('click', () => setHidden({ id: x.id, label: x.id, aliases: x.aliases }, false));
      chip.append(b);
      list.append(chip);
    }
    box.append(list);
    body.append(box);
  }

  if (d.excluded?.length) {
    const ex = el('div', 'mon-excluded');
    ex.append(icon('shield', 16), el('span', '', `不监控：${d.excluded.map((e) => e.id).join('、')}（公司电脑，按设置从不连接、不扫描）`));
    body.append(ex);
  }
}

/** 接入 AI status and the actions of a remote computer's card. */
function cardActions(m) {
  const box = el('div', 'mon-actions');
  const ai = aiOf(m);
  const devRec = (mon.devices?.devices || []).find((x) => x.host === m.id);
  const watched = Boolean(devRec?.watcher);
  const busy = mon.busy.has(m.id);
  const btn = (label, fn, cls = 'btn btn-ghost btn-sm') => {
    const b = el('button', cls, label);
    b.type = 'button';
    b.disabled = busy;
    b.addEventListener('click', fn);
    return b;
  };
  const watchBtn = btn(watched ? '已开启掉线提醒' : '掉线提醒', () => toggleWatcher(m, watched));
  const diagBtn = btn('AI 诊断', () => askAiDiagnose(m));
  if (ai) {
    const line = el('p', 'mon-ai');
    const tools = toolText(ai);
    line.append(el('b', '', `已接入 AI · ${ai.name}`), el('span', '', ai.online === false
      ? `现在连不上${ai.error ? `：${ai.error}` : ''}`
      : tools.length ? `模型选择里可用：${tools.join('、')}` : ai.online ? '没有找到 Claude Code 或 Codex' : '正在检查…'));
    box.append(line);
    const row = el('div', 'mon-btns');
    row.append(btn('改名', () => renameAi(m, ai)), btn(busy ? '检查中…' : '重新检查', () => recheckAi(m, ai)), watchBtn, diagBtn, btn('取消接入', () => disconnectAi(m, ai)), btn('隐藏', () => setHidden(m, true)));
    box.append(row);
  } else {
    const row = el('div', 'mon-btns');
    const connect = btn(busy ? '处理中…' : '接入 AI', () => connectAi(m));
    connect.title = '把这台电脑上的 Claude Code / Codex 加进模型选择，回复在这台电脑上运行，用它自己的账号和额度';
    row.append(connect, watchBtn, diagBtn, btn('隐藏', () => setHidden(m, true)));
    box.append(row);
  }
  return box;
}

/** 连接健康: how often connections broke lately, and that they were repaired (src/link-stats.js). */
function linkHealth(k) {
  const facts = [
    k.page ? `网页重连 ${k.page} 次${k.gapSec ? `（平均 ${Math.max(1, Math.round(k.gapSec / k.page))} 秒接上）` : ''}` : '',
    k.drop ? `电脑断线 ${k.drop} 次，接回 ${k.back} 次` : '',
    k.resumed ? `重启后接着跑 ${k.resumed} 条回复` : '',
    k.repeat ? `拦下重复发送 ${k.repeat} 次` : '',
  ].filter(Boolean);
  return el('p', 'sheet-muted mon-note mon-link', `连接健康（近 ${k.days} 天）：${facts.join('，') || '没有断线'}`);
}

function machineCard(m) {
  const card = el('section', `mon-card ${m.online === false ? 'offline' : ''}`);
  const head = el('div', 'mon-head');
  const name = el('div', 'mon-name');
  name.append(icon(m.local ? 'globe' : 'monitor', 18));
  const title = el('div', 'mon-title');
  title.append(el('b', '', m.label));
  const sub = [m.host?.name && m.host.name !== m.label ? m.host.name : '', m.aliases.length > 1 ? `别名 ${m.aliases.slice(1).join('、')}` : '', m.host?.os || ''].filter(Boolean).join(' · ');
  if (sub) title.append(el('span', 'mon-sub', sub));
  name.append(title);
  const badge = el('span', `mc-state ${m.online === true ? 'on' : m.online === false ? 'off' : ''}`,
    m.scanning && m.online === null ? '扫描中' : m.online === true ? '在线' : m.online === false ? '离线' : '等待扫描');
  head.append(name, badge);
  card.append(head);

  const meta = [];
  if (m.checkedAt) meta.push(`${ago(m.checkedAt)}扫描`);
  if (m.host?.memTotalMb && m.host?.memFreeMb !== null && m.online) meta.push(`内存可用 ${mem(m.host.memFreeMb)} / ${mem(m.host.memTotalMb)}`);
  if (m.host?.uptimeSec && m.online) meta.push(`已开机 ${since(new Date(Date.now() - m.host.uptimeSec * 1000).toISOString())}`);
  const drops = mon.data?.link?.hosts?.[aiOf(m)?.host]?.drop;
  if (drops) meta.push(`近 ${mon.data.link.days} 天回复途中断线 ${drops} 次`);
  if (meta.length) card.append(el('p', 'mon-meta', meta.join(' · ')));
  if (!m.local) card.append(cardActions(m));
  if (m.online === false) {
    card.append(el('p', 'mon-meta', `连不上：${m.error || '未知原因'}（离线设备每几分钟重试一次）`));
    return card;
  }
  if (m.online === null) return card;

  if (!m.tools.length && !m.apps.length && !m.sessions.length) {
    card.append(el('p', 'mon-empty', '没有发现正在运行的 AI 工具'));
    return card;
  }
  if (m.tools.length) {
    const ul = el('ul', 'mon-list');
    for (const t of m.tools) ul.append(toolRow(t));
    card.append(ul);
  }
  if (m.sessions.length) {
    card.append(el('p', 'mon-sec', '最近一小时的会话（没对上进程）'));
    const ul = el('ul', 'mon-list');
    for (const s of m.sessions) ul.append(sessionRow(s));
    card.append(ul);
  }
  if (m.apps.length) {
    const apps = el('div', 'mon-apps');
    for (const a of m.apps) {
      const chip = el('span', 'mon-app');
      chip.append(stateDot(a.state), el('span', '', `${a.tool}${a.count > 1 ? ` ×${a.count}` : ''}`), el('small', '', mem(a.memMb)));
      chip.title = [a.start ? `已运行 ${since(a.start)}` : '', a.cpuPct !== null ? `CPU ${a.cpuPct}%` : ''].filter(Boolean).join(' · ');
      apps.append(chip);
    }
    card.append(apps);
  }
  return card;
}

function sessionLines(box, s) {
  if (!s) return;
  if (s.title) box.append(el('p', 'mon-line mon-strong', s.title));
  if (s.prompt) {
    const p = el('p', 'mon-line');
    p.append(el('span', 'mon-k', '任务'), el('span', '', s.prompt));
    box.append(p);
  }
  if (s.action && !s.idle) {
    const p = el('p', 'mon-line');
    p.append(el('span', 'mon-k', '在做'), el('code', '', s.action));
    box.append(p);
  } else if (s.reply) {
    const p = el('p', 'mon-line');
    p.append(el('span', 'mon-k', s.idle ? '回复' : '最新'), el('span', 'mon-muted', s.reply));
    box.append(p);
  }
}

function toolRow(t) {
  const li = el('li', `mon-item ${t.state}`);
  const top = el('div', 'mon-item-top');
  const name = el('div', 'mon-item-name');
  name.append(stateDot(t.state), el('b', '', t.tool));
  const tags = [t.name, t.mode, t.model].filter(Boolean);
  for (const tag of tags) name.append(el('span', 'mon-tag', tag));
  if (t.via) name.append(el('span', 'mon-tag accent', t.via));
  top.append(name, el('span', `mon-state ${t.state}`, STATE_TEXT[t.state] || ''));
  li.append(top);
  const where = t.cwd || t.session?.cwd;
  const facts = [
    where ? shortPath(where) : '',
    t.start ? `运行 ${since(t.start)}` : '',
    t.session?.updatedAt ? `最近活动 ${ago(t.session.updatedAt)}` : '',
    t.cpuPct !== null && t.cpuPct !== undefined ? `CPU ${t.cpuPct}%` : '',
    t.memMb ? mem(t.memMb) : '',
  ].filter(Boolean);
  const f = el('p', 'mon-facts', facts.join(' · '));
  if (where) f.title = where;
  li.append(f);
  sessionLines(li, t.session);
  return li;
}

function sessionRow(s) {
  const li = el('li', `mon-item ${s.state}`);
  const top = el('div', 'mon-item-top');
  const name = el('div', 'mon-item-name');
  name.append(stateDot(s.state), el('b', '', s.kind));
  if (s.model) name.append(el('span', 'mon-tag', s.model));
  top.append(name, el('span', `mon-state ${s.state}`, s.state === 'working' ? '工作中' : (s.idle ? '已结束一轮' : '无新动静')));
  li.append(top);
  const facts = [s.cwd ? shortPath(s.cwd) : '', s.updatedAt ? `最近活动 ${ago(s.updatedAt)}` : ''].filter(Boolean);
  const f = el('p', 'mon-facts', facts.join(' · '));
  if (s.cwd) f.title = s.cwd;
  li.append(f);
  sessionLines(li, s);
  return li;
}
