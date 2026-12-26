// Device monitor (#monitor-dialog): compact 1-line stat bar + scannable L2 device rows -> L3 single-device detail.
import { icon } from './icons.js';
import { el } from './dom.js';
import { createDrillStack, drillGroup, drillRow } from './drilldown.js';

let h = null;
let stack = null;
const mon = { data: null, devices: null, error: '', poll: null, refreshing: false, busy: new Set() };

const $ = (id) => document.getElementById(id);

export function initMonitor(hooks) {
  h = hooks;
  const dlg = $('monitor-dialog');
  if (!dlg) return;
  stack = createDrillStack({
    host: $('monitor-body'),
    titleEl: $('monitor-title'),
    backBtn: $('monitor-back'),
    dialog: dlg,
  });
  dlg.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]') || e.target === dlg) dlg.close();
  });
  dlg.addEventListener('close', () => {
    clearInterval(mon.poll);
    mon.poll = null;
    stack?.reset(null);
  });
}

export function openMonitor() {
  const dlg = $('monitor-dialog');
  if (!dlg) return;
  if (!dlg.open) dlg.showModal();
  stack?.reset(rootFrame());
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
  if ($('monitor-dialog')?.open) stack?.rerender();
}

async function act(id, fn) {
  if (mon.busy.has(id)) return;
  mon.busy.add(id);
  stack?.rerender();
  try { await fn(); } catch (err) { if (err.status !== 401) h.toast(err.message); }
  finally { mon.busy.delete(id); stack?.rerender(); }
}

async function toggleWatcher(m, watched) {
  await act(m.id, async () => {
    await h.api('/api/devices/watchers', { method: 'POST', body: { host: m.id, enabled: !watched, notifyOffline: true } });
    mon.devices = await h.api('/api/devices').catch(() => mon.devices);
    h.toast(!watched ? `已开启 ${m.label} 掉线提醒` : `已关闭 ${m.label} 掉线提醒`);
  });
}

function askAiDiagnose(m) {
  const details = `设备「${m.label}」（${m.id}）状态：${m.online === false ? `暂时连不上（${m.error || '未知原因'}）` : m.online ? '在线' : '状态未确认'}。请帮我检查它的 SSH 连通性、进程状态或服务日志。`;
  $('monitor-dialog')?.close();
  window.dispatchEvent(new CustomEvent('mambabot:quote', { detail: details }));
}

async function refresh() {
  mon.refreshing = true;
  stack?.rerender();
  try {
    const d = await h.api('/api/monitor/refresh', { method: 'POST' });
    mon.data = d;
    if (!d.started) h.toast('刚刚扫描过，稍等一会儿再刷新');
    setTimeout(load, 6000);
    setTimeout(load, 15000);
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  } finally {
    mon.refreshing = false;
    stack?.rerender();
  }
}

async function setHidden(m, hidden, popIfHidden = false) {
  if (hidden && !(await h.confirm('隐藏这台设备？', `隐藏后不再连接和扫描「${m.label}」，可随时在底部恢复。${aiOf(m) ? '已接入的 AI 不受影响。' : ''}`, '隐藏', false))) return;
  await act(m.id, async () => {
    mon.data = await h.api('/api/monitor/hidden', { method: 'POST', body: { id: m.id, hidden } });
    h.toast(hidden ? `已隐藏 ${m.label}` : `已恢复显示 ${m.label}`);
    if (hidden && popIfHidden) stack?.pop();
    if (!hidden) { setTimeout(load, 6000); setTimeout(load, 15000); }
  });
}

const toolText = (ai) => Object.entries(ai.tools || {}).filter(([, t]) => t).map(([k, t]) => `${t.name || k} ${t.version || ''}`.trim());
const aiOf = (m) => (mon.data?.remoteHosts || []).find((x) => m.id === x.host || m.aliases?.includes(x.host)) || null;

function afterAi(d, host) {
  if (mon.data) mon.data.remoteHosts = d.hosts;
  h.modelsChanged?.();
  return (d.hosts || []).find((x) => x.host === host) || null;
}

function connectAi(m) {
  h.askName(`接入 AI：给「${m.label}」起个名字`, m.label, 40, async (name) => {
    await act(m.id, async () => {
      const ai = afterAi(await h.api('/api/remote-hosts', { method: 'POST', body: { host: m.id, name } }), m.id);
      const tools = ai ? toolText(ai) : [];
      if (ai?.error) h.toast(`已接入，检查失败：${ai.error || '检查未通过'}`);
      else if (!tools.length) h.toast('已接入，但这台电脑上没有找到 Claude Code、Codex 或 Antigravity');
      else h.toast(`已接入 ${name}：${tools.join('、')}`);
    });
  }, { allowSame: true });
}

async function disconnectAi(m, ai) {
  if (!(await h.confirm('取消接入 AI？', `模型选择里将不再出现「${ai.name}」上的 AI。`, '取消接入'))) return;
  await act(m.id, async () => {
    afterAi(await h.api(`/api/remote-hosts/${encodeURIComponent(ai.host)}`, { method: 'DELETE' }), ai.host);
    h.toast(`已取消接入 ${ai.name}`);
  });
}

function renameAi(m, ai) {
  h.askName('改名', ai.name, 40, async (name) => {
    await act(m.id, async () => { afterAi(await h.api(`/api/remote-hosts/${encodeURIComponent(ai.host)}`, { method: 'PATCH', body: { name } }), ai.host); });
  });
}

async function recheckAi(m, ai) {
  await act(m.id, async () => {
    const now = afterAi(await h.api(`/api/remote-hosts/${encodeURIComponent(ai.host)}/check`, { method: 'POST' }), ai.host);
    h.toast(now?.error ? `检查失败：${now.error || '检查未通过'}` : `已重新检查：${toolText(now || {}).join('、') || '无可用引擎'}`);
  });
}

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
  if (s < 86400) return `${Math.floor(s / 3600)} 小时`;
  return `${Math.floor(s / 86400)} 天`;
}

const mem = (mb) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
const STATE_TEXT = { working: '工作中', idle: '空闲', unknown: '检测中' };
const shortPath = (p) => {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? `…${p.includes('\\') ? '\\' : '/'}${parts.slice(-3).join(p.includes('\\') ? '\\' : '/')}` : p;
};
const stateDot = (state) => Object.assign(el('span', `mon-dot ${state || 'unknown'}`), { title: STATE_TEXT[state] || '' });

/* ---------------- L2 Overview ---------------- */

function deviceSubtitle(m) {
  if (m.online === false) return m.error || '暂时连不上';
  if (m.online === null) return m.scanning ? '正在扫描…' : m.error || '等待扫描';
  const bits = [];
  if (m.tools.length) bits.push(`${m.tools.length} 个 AI 进程`);
  if (m.host?.memTotalMb && m.host?.memFreeMb !== null) bits.push(`内存 ${mem(m.host.memFreeMb)}/${mem(m.host.memTotalMb)}`);
  if (m.checkedAt) bits.push(`${ago(m.checkedAt)}扫描`);
  return bits.join(' · ') || '在线 · 空闲';
}

function rootFrame() {
  return {
    id: 'mon-root',
    title: '设备监控',
    render: () => {
      const wrap = el('div', 'dd-view');
      const d = mon.data;
      if (!d) { wrap.append(el('p', mon.error ? 'sheet-error' : 'sheet-muted', mon.error || '正在读取…')); return wrap; }
      if (!d.enabled) { wrap.append(el('p', 'sheet-muted', '设备监控已在服务器设置里关闭（AW_MONITOR=0）。')); return wrap; }

      const online = d.machines.filter((m) => m.online === true);
      const working = d.machines.reduce((n, m) => n + m.tools.filter((t) => t.state === 'working').length + m.sessions.filter((s) => s.state === 'working').length, 0);
      const tools = d.machines.reduce((n, m) => n + m.tools.length, 0);

      const bar = el('div', 'mon-bar');
      const stats = el('div', 'mon-stats');
      const stat = (num, label, cls = '') => { const s = el('div', `mon-stat ${cls}`); s.append(el('b', '', String(num)), el('span', '', label)); return s; };
      stats.append(stat(`${online.length}/${d.machines.length}`, '在线'), stat(tools, '进程'), stat(working, '工作中', working ? 'hot' : ''));
      const btn = el('button', 'btn btn-ghost btn-sm', mon.refreshing || d.scanning ? '扫描中…' : '立即刷新');
      btn.type = 'button';
      btn.prepend(icon('refresh', 15));
      btn.disabled = mon.refreshing;
      btn.addEventListener('click', refresh);
      bar.append(stats, btn);
      wrap.append(bar);

      if (mon.error) wrap.append(el('p', 'sheet-error', mon.error));
      if (d.link) wrap.append(linkHealth(d.link));

      wrap.append(drillGroup('受管设备', d.machines.map((m) => {
        const ai = aiOf(m);
        const busy = m.tools.some((t) => t.state === 'working');
        const dot = m.online === true ? 'ok' : m.online === false ? 'danger' : 'off';
        const badge = busy ? '工作中' : ai ? '已接入 AI' : (m.online === false ? '暂时连不上' : '');
        const badgeTone = busy ? 'accent' : m.online === false ? 'danger' : '';
        return drillRow({
          iconName: m.local ? 'globe' : 'monitor',
          title: m.label,
          subtitle: deviceSubtitle(m),
          dot,
          badge,
          badgeTone,
          onClick: () => openMachineDetail(m.id),
        });
      })));

      if (d.lines?.length) wrap.append(drillGroup(`线路（近 ${d.lines[0].days} 天）`, d.lines.map((l) => {
        const [badge, badgeTone] = lineBadge(l);
        return drillRow({ iconName: l.backup ? 'swap' : 'monitor', title: l.name, subtitle: lineFacts(l), badge, badgeTone });
      })));

      const agy = mon.devices?.localAntigravity || [];
      if (agy.length) {
        wrap.append(drillGroup(`本机 Antigravity 近期会话 (${agy.length})`, agy.map((s) => drillRow({
          iconName: 'sparkles',
          title: `Antigravity · ${s.id.slice(0, 8)}`,
          subtitle: `更新于 ${ago(s.updatedAt)} · ${Math.max(1, Math.round((s.size || 0) / 1024))} KB`,
          badge: s.active ? '活跃' : '近期',
          badgeTone: s.active ? 'ok' : '',
          chevron: false,
        }))));
      }

      if (d.hidden?.length) {
        const det = el('details', 'sec-card');
        det.append(el('summary', '', `已隐藏设备 (${d.hidden.length})`));
        const list = el('div', 'mon-hidden-list');
        for (const x of d.hidden) {
          const chip = el('span', 'mon-hidden-item');
          chip.append(el('span', '', x.id));
          const b = el('button', 'btn btn-ghost btn-sm', '恢复');
          b.type = 'button';
          b.disabled = mon.busy.has(x.id);
          b.addEventListener('click', () => setHidden({ id: x.id, label: x.id, aliases: x.aliases }, false));
          chip.append(b);
          list.append(chip);
        }
        det.append(list);
        wrap.append(det);
      }

      if (d.excluded?.length) {
        const ex = el('div', 'mon-excluded');
        ex.append(icon('shield', 15), el('span', '', `不监控：${d.excluded.map((e) => e.id).join('、')}`));
        wrap.append(ex);
      }
      return wrap;
    },
  };
}

function lineBadge(l) {
  if (l.online === null) return ['还没检查', ''];
  if (!l.online) return ['断开', 'danger'];
  return l.flaky ? ['时断时续', 'warn'] : ['连通', 'ok'];
}

const duration = (sec) => (sec < 90 ? `${Math.max(1, sec)} 秒` : sec < 5400 ? `${Math.round(sec / 60)} 分钟` : sec < 129600 ? `${Math.round(sec / 3600)} 小时` : `${Math.round(sec / 86400)} 天`);

/** How a line has held: whether it is down now, then its share of the time, drops and usual cause. */
function lineFacts(l) {
  const pct = Math.floor((l.ratio || 0) * 1000) / 10; // rounded down: 99.97 % is not "100 %"
  return [
    l.online === false ? `${l.detail}，已断 ${since(l.since)}` : '',
    l.seenSec < 3600 ? '刚开始统计' : `连通 ${pct}%`,
    l.drops ? `断过 ${l.drops} 次，最长 ${duration(l.longestSec)}` : l.seenSec < 3600 ? '' : '没有断过',
    l.drops && l.cause && l.online !== false ? `多为 ${l.cause}` : '',
  ].filter(Boolean).join(' · ');
}

function linkHealth(k) {
  const facts = [
    k.page ? `重连 ${k.page} 次` : '',
    k.drop ? `断线 ${k.drop} 次` : '',
    k.resumed ? `续跑 ${k.resumed} 条` : '',
  ].filter(Boolean);
  return el('p', 'sheet-muted mon-link', facts.length ? `近 ${k.days} 天的回复：${facts.join(' · ')}` : `近 ${k.days} 天的回复没有中断过`);
}

/* ---------------- L3 Single-Device Detail ---------------- */

function openMachineDetail(machineId) {
  const initial = mon.data?.machines?.find((x) => x.id === machineId);
  stack?.push({
    id: `mon:${machineId}`,
    title: initial?.label || machineId,
    backLabel: '设备监控',
    render: () => {
      const m = mon.data?.machines?.find((x) => x.id === machineId);
      const wrap = el('div', 'dd-detail');
      if (!m) { wrap.append(el('p', 'sheet-muted', '未找到该设备。')); return wrap; }

      const card = el('div', 'dd-detail-card');
      const head = el('div', 'dd-detail-head');
      const title = el('h3', 'dd-detail-title', m.label);
      const badge = el('span', `mc-state ${m.online === true ? 'on' : m.online === false ? 'off' : ''}`,
        m.scanning && m.online === null ? '扫描中' : m.online === true ? '在线' : m.online === false ? '暂时连不上' : m.error ? '扫描失败' : '等待扫描');
      head.append(title, badge);
      card.append(head);

      const meta = [];
      if (m.host?.os) meta.push(m.host.os);
      if (m.checkedAt) meta.push(`${ago(m.checkedAt)}扫描`);
      if (m.host?.memTotalMb && m.host?.memFreeMb !== null && m.online) meta.push(`内存 ${mem(m.host.memFreeMb)} / ${mem(m.host.memTotalMb)}`);
      if (m.host?.uptimeSec && m.online) meta.push(`已开机 ${since(new Date(Date.now() - m.host.uptimeSec * 1000).toISOString())}`);
      if (meta.length) card.append(el('p', 'dd-detail-meta', meta.join(' · ')));
      if (!m.local) card.append(cardActions(m));
      if (!m.online && m.error) card.append(el('p', 'sheet-error', m.error));
      wrap.append(card);

      if (m.online) {
        if (!m.tools.length && !m.apps.length && !m.sessions.length) {
          wrap.append(el('p', 'sheet-muted', '当前未发现正在运行的 AI 进程或近期会话。'));
        }
        if (m.tools.length) {
          const sec = el('div', 'dd-detail-card');
          sec.append(el('h4', 'dd-group-title', `AI 进程 (${m.tools.length})`));
          const ul = el('ul', 'mon-list');
          for (const t of m.tools) ul.append(toolRow(t));
          sec.append(ul);
          wrap.append(sec);
        }
        if (m.sessions.length) {
          const sec = el('div', 'dd-detail-card');
          sec.append(el('h4', 'dd-group-title', `最近一小时会话 (${m.sessions.length})`));
          const ul = el('ul', 'mon-list');
          for (const s of m.sessions) ul.append(sessionRow(s));
          sec.append(ul);
          wrap.append(sec);
        }
        if (m.apps.length) {
          const apps = el('div', 'mon-apps');
          for (const a of m.apps) {
            const chip = el('span', 'mon-app');
            chip.append(stateDot(a.state), el('span', '', `${a.tool}${a.count > 1 ? ` ×${a.count}` : ''}`), el('small', '', mem(a.memMb)));
            apps.append(chip);
          }
          wrap.append(apps);
        }
      }
      return wrap;
    },
  });
}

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
  const watchBtn = btn(watched ? '已开掉线提醒' : '掉线提醒', () => toggleWatcher(m, watched));
  const diagBtn = btn('AI 诊断', () => askAiDiagnose(m));
  if (ai) {
    const tools = toolText(ai);
    box.append(el('p', 'mon-ai', `已接入 AI · ${ai.name}（${ai.error || tools.join('、') || '检查中'}）`));
    if (ai.sftpRates?.get || ai.sftpRates?.put) {
      const speed = n => n ? (n / 1024).toFixed(1) + ' KiB/s' : '未测';
      box.append(el('p', 'mon-ai', `SFTP · 发到电脑 ${speed(ai.sftpRates.put)} · 从电脑接收 ${speed(ai.sftpRates.get)}`));
    }
    const row = el('div', 'mon-btns');
    row.append(btn('改名', () => renameAi(m, ai)), btn(busy ? '检查中…' : '重新检查', () => recheckAi(m, ai)), watchBtn, diagBtn, btn('取消接入', () => disconnectAi(m, ai)), btn('隐藏', () => setHidden(m, true, true)));
    box.append(row);
  } else {
    const row = el('div', 'mon-btns');
    row.append(btn(busy ? '处理中…' : '接入 AI', () => connectAi(m), 'btn btn-primary btn-sm'), watchBtn, diagBtn, btn('隐藏', () => setHidden(m, true, true)));
    box.append(row);
  }
  return box;
}

function sessionLines(box, s) {
  if (!s) return;
  if (s.title) box.append(el('p', 'mon-line mon-strong', s.title));
  if (s.prompt) { const p = el('p', 'mon-line'); p.append(el('span', 'mon-k', '任务'), el('span', '', s.prompt)); box.append(p); }
  if (s.action && !s.idle) { const p = el('p', 'mon-line'); p.append(el('span', 'mon-k', '在做'), el('code', '', s.action)); box.append(p); }
  else if (s.reply) { const p = el('p', 'mon-line'); p.append(el('span', 'mon-k', s.idle ? '回复' : '最新'), el('span', 'mon-muted', s.reply)); box.append(p); }
}

function toolRow(t) {
  const li = el('li', `mon-item ${t.state}`);
  const top = el('div', 'mon-item-top');
  const name = el('div', 'mon-item-name');
  name.append(stateDot(t.state), el('b', '', t.tool));
  for (const tag of [t.name, t.mode, t.model].filter(Boolean)) name.append(el('span', 'mon-tag', tag));
  if (t.via) name.append(el('span', 'mon-tag accent', t.via));
  top.append(name, el('span', `mon-state ${t.state}`, STATE_TEXT[t.state] || ''));
  li.append(top);
  const where = t.cwd || t.session?.cwd;
  const facts = [where ? shortPath(where) : '', t.start ? `运行 ${since(t.start)}` : '', t.memMb ? mem(t.memMb) : ''].filter(Boolean);
  if (facts.length) li.append(el('p', 'mon-facts', facts.join(' · ')));
  sessionLines(li, t.session);
  return li;
}

function sessionRow(s) {
  const li = el('li', `mon-item ${s.state}`);
  const top = el('div', 'mon-item-top');
  const name = el('div', 'mon-item-name');
  name.append(stateDot(s.state), el('b', '', s.kind));
  if (s.model) name.append(el('span', 'mon-tag', s.model));
  top.append(name, el('span', `mon-state ${s.state}`, s.state === 'working' ? '工作中' : '近期'));
  li.append(top);
  const facts = [s.cwd ? shortPath(s.cwd) : '', s.updatedAt ? ago(s.updatedAt) : ''].filter(Boolean);
  if (facts.length) li.append(el('p', 'mon-facts', facts.join(' · ')));
  sessionLines(li, s);
  return li;
}
