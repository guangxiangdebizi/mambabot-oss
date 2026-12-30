// Per-project deep settings sheet (#project-config-dialog):
// Cross-engine Custom Instructions (Claude / Codex / Antigravity), Pinned Reference Files,
// and project-level default permissionMode / runtime.
import { el } from './dom.js';
import { remotePanel } from './remote-work.js';
import { browserField, initProjectBrowser } from './project-browser.js';

const $ = (id) => document.getElementById(id);
const PERM_OPTS = [
  ['inherit', '继承全局权限模式'], ['auto', '自动判断'], ['acceptEdits', '自动改文件'],
  ['manual', '逐条确认'], ['bypassPermissions', '完全放行'],
];

let h = null; // { api, toast, findProject, runtimes }
let currentId = null;

export function initProjectSettings(hooks) {
  h = hooks;
  initProjectBrowser({ api: h.api, toast: h.toast, openSettings: openProjectSettings });
  const dlg = $('project-config-dialog');
  if (!dlg) return;
  dlg.addEventListener('click', (e) => { if (e.target.closest('[data-close]') || e.target === dlg) dlg.close(); });
}

export async function openProjectSettings(projectId) {
  const dlg = $('project-config-dialog');
  const body = $('project-config-body');
  const title = $('project-config-title');
  const p = h?.findProject?.(projectId);
  if (!dlg || !body || !p) return;
  currentId = projectId;
  title.textContent = `项目设置 · ${p.name}`;
  body.replaceChildren(el('p', 'sheet-muted', '读取项目配置中…'));
  if (!dlg.open) dlg.showModal();

  try {
    const { config } = await h.api(`/api/projects/${encodeURIComponent(projectId)}/config`);
    if (currentId !== projectId) return;
    renderForm(body, p, config);
  } catch (err) {
    if (err.status !== 401) body.replaceChildren(el('p', 'sheet-error', err.message));
  }
}

function renderForm(body, project, cfg) {
  const form = el('form', 'pc-form');
  form.noValidate = true;

  const instrLab = el('label', 'field-label', '项目专属指令（跨 Claude / Codex / Antigravity 统一生效）');
  const instr = el('textarea', 'pc-textarea');
  instr.rows = 6;
  instr.maxLength = 8000;
  instr.placeholder = '例如：本仓库使用 Node 22 原生 ESM，零第三方依赖；修改后端路由前先阅读 scripts/archscan.mjs 门禁规则。';
  instr.value = cfg.instructions || '';

  const pinLab = el('label', 'field-label', '固定参考文件（每行一个项目内相对路径，最多 8 个，自动注入上下文摘要）');
  const pins = el('textarea', 'pc-textarea mono');
  pins.rows = 3;
  pins.placeholder = 'README.md\nARCHITECTURE.md\nsrc/config.js';
  pins.value = (cfg.pinnedFiles || []).join('\n');

  const permLab = el('label', 'field-label', '项目默认权限模式');
  const permSel = el('select');
  for (const [v, l] of PERM_OPTS) {
    const o = el('option', '', l); o.value = v; permSel.append(o);
  }
  permSel.value = cfg.defaultPermissionMode || 'inherit';
  const grant = el('label', 'field-label');
  const dispatch = el('input');
  dispatch.type = 'checkbox';
  dispatch.checked = cfg.allowChatDispatch === true;
  grant.append(dispatch, ' 允许 AI 在本项目新建对话并派活');
  const scope = el('p', 'sheet-muted', '可跟进自己创建的对话。沿用项目权限和并发设置，会消耗所选账号额度。关闭后，尚未开始的派活不能执行。');

  const browser = browserField(project.id, cfg.browser);

  const err = el('p', 'sheet-error');
  err.hidden = true;

  const actions = el('div', 'dialog-actions');
  const cancel = el('button', 'btn btn-ghost', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', () => $('project-config-dialog')?.close());
  const save = el('button', 'btn btn-primary', '保存配置');
  save.type = 'submit';
  actions.append(cancel, save);

  form.append(
    el('p', 'sheet-muted', `目录：${project.remote ? `${project.remote.machine} · ${project.remote.display}` : project.dir}（配置保存在 MambaBot 数据目录，不污染项目 Git 仓库）`),
    instrLab, instr, pinLab, pins, permLab, permSel, grant, scope, browser.node, err, actions,
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    save.disabled = true;
    err.hidden = true;
    const pinnedFiles = pins.value.split('\n').map((s) => s.trim()).filter(Boolean);
    try {
      await h.api(`/api/projects/${encodeURIComponent(project.id)}/config`, {
        method: 'PUT',
        body: { instructions: instr.value, pinnedFiles, defaultPermissionMode: permSel.value, allowChatDispatch: dispatch.checked, browser: browser.value() },
      });
      browser.saved();
      h.toast('项目设置已保存');
      $('project-config-dialog')?.close();
    } catch (ex) {
      if (ex.status !== 401) { err.textContent = ex.message; err.hidden = false; }
      save.disabled = false;
    }
  });

  body.replaceChildren(form);
  if (project.remote) body.prepend(remotePanel(project, h));
  {
    const sharing = el('button', 'btn btn-ghost', '协作设置 · 对话共享与成员 AI');
    sharing.type = 'button';
    sharing.onclick = () => h.openTeam(project.id, 'settings');
    body.prepend(sharing);
  }
}
