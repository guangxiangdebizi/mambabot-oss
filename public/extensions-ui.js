import { el } from './dom.js';
import { getLifecycle, getUiConfig } from './ui-prefs.js';
import { extensionCatalog } from './extensions-share.js';
import { takeSource } from './extension-source.js';
import { activeProjects } from './sidebar-archive.js';

const kind = { mcp: 'MCP', skill: '技能', rule: '规则' };

function selector(label, options, value) {
  const select = el('select');
  select.setAttribute('aria-label', label);
  for (const [key, text] of options) select.add(new Option(text, key));
  if (!options.some(([id]) => id === value)) select.add(new Option('目标不可用，请重新选择', value));
  select.value = value;
  return select;
}

function action(text, fn) {
  const b = el('button', 'btn btn-ghost btn-sm', text);
  b.type = 'button';
  b.onclick = async () => {
    b.disabled = true;
    try { await fn(); } finally { b.disabled = false; }
  };
  return b;
}

function status(item) {
  if (item.source === '调用记录') return '历史记录 · 只读';
  if (item.builtin) return '内置';
  if (item.observed) return (item.observed.enabled ? 'CLI 配置已启用' : 'CLI 配置已停用') + ' · ' +
    new Date(item.observed.at).toLocaleTimeString();
  if (item.imported) return item.kind === 'skill' ? '按需读取' : '已添加 · 待启动核验';
  if (item.configured === false) return '配置已关闭 · 只读';
  if (item.desired === false) return '要求停用 · 待启动核验';
  return item.controllable ? '已配置 · 待核验' : '已发现 · 只读';
}

export function extensionsSection(section, h) {
  const sec = section('扩展、MCP 与技能');
  const box = el('div', 'eco-box mc-form');
  const source = takeSource();
  const runtimes = (h.runtimes?.() || []).filter(r => !r.agent);
  const runtime = selector('运行服务与电脑', runtimes.map(rt => [rt.id, rt.name]), source?.runtime ||
    h.currentRuntime?.()?.id || h.defaultRuntime?.() || runtimes[0]?.id || '');
  const project = selector('工作空间', [['', '无工作空间'], ...activeProjects(h.projects?.()).map(p => [p.id, p.name])],
    source ? source.projectId || '' : h.currentProject?.()?.id || '');
  const search = el('input');
  search.type = 'search';
  search.placeholder = '按用途、名称、版本或来源查找';
  search.setAttribute('aria-label', '查找扩展');
  search.value = source?.name || '';
  const filter = selector('扩展分类', [['', '全部类型'], ...Object.entries(kind)], '');
  const info = el('div', 'eco-group'), list = el('div', 'eco-list'), catalog = el('div', 'eco-group');
  const notice = el('p', 'eco-hint');
  notice.setAttribute('role', 'status');
  const preset = getUiConfig().preset;
  if (getLifecycle().effective?.showEmptySubtitle) box.append(el('p', 'eco-desc', '先选服务和工作空间，再查找可用工具。'));
  box.append(runtime, project, search, filter, info, notice, catalog, list);
  sec.append(box);
  let serial = 0, rows = [];
  const target = () => ({ runtime: runtime.value, projectId: project.value || null });
  function renderList() {
    const q = search.value.trim().toLowerCase();
    list.replaceChildren();
    for (const item of rows) {
      if (filter.value && filter.value !== item.kind) continue;
      if (q && ![item.name, item.description, item.source, item.engine, item.version, kind[item.kind]]
        .some(text => text?.toLowerCase().includes(q))) continue;
      const row = el('details', 'eco-info');
      const top = el('summary', 'eco-name', item.name + ' · ' + kind[item.kind]);
      top.append(el('span', 'eco-desc', ' · ' + status(item)));
      if (item.description) top.append(el('div', 'eco-desc', item.description));
      const detail = el('p', 'eco-desc', [item.source, item.transport, item.version, item.bytes && item.bytes + ' 字节'].filter(Boolean).join(' · '));
      (preset === 'simple' ? row : top).append(detail);
      row.prepend(top);
      if (item.lastCall) {
        const { result, at } = item.lastCall;
        const description = { done: '成功', error: '失败', declined: '被拒绝' }[result] || '结果未知';
        row.append(el('p', 'eco-desc', '上次调用' + description + ' · ' + new Date(at).toLocaleString()));
      }
      if (item.controllable) {
        row.append(el('p', 'eco-desc', '仅影响此范围下之后启动的 Codex 回复，不改全局配置或已在执行的任务。恢复时沿用 CLI 设置。'));
        row.append(action(item.desired ? '停用' : '恢复默认', () => change('toggle', { id: item.id, enabled: !item.desired }, 'PUT')));
      } else if (item.imported) {
        for (const rollback of item.canRollback ? [true, false] : [false]) {
          const title = rollback ? '回退' : '移除';
          row.append(action(title, async () => {
            if (window.confirm(title + '当前工作空间中的 ' + item.name + '？原文件不受影响。')) {
              await change('remove', { id: item.id, version: item.version, revision: item.revision, rollback, confirm: true });
            }
          }));
        }
      } else row.append(el('p', 'eco-desc', item.builtin ? '由平台管理。' : '没有可验证的开关，请在对应 CLI 中管理。'));
      const frame = el('div', 'eco-row');
      frame.append(row);
      list.append(frame);
    }
    if (rows.length && !list.childElementCount) list.append(el('p', 'sheet-muted', '没有匹配项，请更换关键词或类型。'));
  }
  async function change(path, body, method = 'POST') {
    const at = serial;
    try {
      await h.api('/api/extensions/' + path, { method, body: { ...body, ...target() } });
      if (at === serial) await load('已保存。正在执行的回复不会重新启动。');
    } catch (err) { if (at === serial) notice.textContent = err.message; }
  }
  async function load(message = '') {
    const request = ++serial;
    rows = [];
    list.replaceChildren();
    catalog.replaceChildren();
    notice.textContent = message;
    info.replaceChildren(el('p', 'sheet-muted', '正在检查所选范围…'));
    try {
      const data = await h.api('/api/extensions/inspect', { method: 'POST', body: target() });
      if (request !== serial) return;
      rows = [...data.mcpServers, ...data.skills, ...data.rules];
      const text = data.offline ? '服务不可用。仅显示历史记录，请在重连后刷新。' :
        data.remote ? '仅显示此次服务启动以来的调用记录，不读取远端配置。' :
          data.unsupported ? '此服务尚未提供扩展检查。' :
            rows.length ? '发现配置不代表实际加载；仅标明已核验的 CLI 状态。' : '未发现配置，请检查账号。';
      info.replaceChildren(el('p', 'eco-desc', text + ' · ' + new Date(data.checkedAt).toLocaleTimeString()), action('重新检查', () => load()));
      if (data.legacyCount) info.append(el('p', 'eco-hint', '旧版停用记录未区分同名技能和服务，请在对应范围重新设置。'));
      if ((runtime.value === 'codex' || runtime.value.startsWith('codex:')) && project.value) {
        extensionCatalog(catalog, { h, action, selector, target: target(), change, valid: () => serial === request });
      }
      renderList();
    } catch (err) {
      if (request === serial) info.replaceChildren(el('p', 'sheet-error', err.message), action('重试', () => load()));
    }
  }
  search.oninput = filter.onchange = renderList;
  project.onchange = runtime.onchange = () => load();
  sec._cleanup = () => { serial++; };
  load();
  return sec;
}
