// Git Workspace Inspector (status, unified diff, stage/unstage/discard, commit, log)
// AND Turn-Level Workspace Checkpoints (view diff since turn & 1-click revert with safety net).
import { el } from './dom.js';
import { icon } from './icons.js';

const $ = (id) => document.getElementById(id);

let h = null; // { api, toast, confirm, currentConvId, currentProjectKey, findProject }
let activeTab = 'git'; // 'git' | 'checkpoints'
let activeKey = 'default';
let gitData = null;
let selectedDiff = null; // { title, text }
let cpList = [];

function renderUnifiedDiffText(text) {
  const pre = el('pre', 'diff-body git-diff-pre');
  const lines = String(text || '').split('\n');
  if (!lines.length || (lines.length === 1 && !lines[0])) {
    pre.append(el('div', 'diff-line diff-meta', '（无文本差异）'));
    return pre;
  }
  for (const line of lines.slice(0, 600)) {
    const kind = line.startsWith('+') && !line.startsWith('+++') ? 'add'
      : line.startsWith('-') && !line.startsWith('---') ? 'del'
      : line.startsWith('@@') || line.startsWith('diff ') ? 'meta' : 'ctx';
    const row = el('div', `diff-line diff-${kind}`);
    row.textContent = line;
    pre.append(row);
  }
  return pre;
}

export function initGitPanel(hooks) {
  h = hooks;
  const dlg = $('git-dialog');
  if (!dlg) return;
  dlg.addEventListener('click', (e) => { if (e.target.closest('[data-close]') || e.target === dlg) dlg.close(); });
}

export async function openGitPanel({ key = null, tab = 'git' } = {}) {
  const dlg = $('git-dialog');
  if (!dlg) return;
  activeKey = key || h.currentProjectKey?.() || 'default';
  activeTab = tab;
  selectedDiff = null;
  if (!dlg.open) dlg.showModal();
  await loadAndRender();
}

async function loadAndRender() {
  const body = $('git-body');
  if (!body) return;
  body.replaceChildren(el('p', 'sheet-muted', '读取工作区状态中…'));
  try {
    if (activeTab === 'git') {
      gitData = await h.api(`/api/projects/${encodeURIComponent(activeKey)}/git/status`);
    } else {
      const cid = h.currentConvId?.();
      cpList = cid ? (await h.api(`/api/conversations/${encodeURIComponent(cid)}/checkpoints`)).checkpoints || [] : [];
    }
    render();
  } catch (err) {
    if (err.status !== 401) body.replaceChildren(el('p', 'sheet-error', err.message));
  }
}

function render() {
  const body = $('git-body');
  if (!body) return;
  const p = activeKey !== 'default' ? h.findProject?.(activeKey) : null;
  $('git-title').textContent = p ? `Git 与文件快照 · ${p.name}` : 'Git 与文件快照';

  const top = el('div', 'git-top');
  const tabs = el('div', 'seg');
  for (const [id, label] of [['git', 'Git 变更'], ['checkpoints', '对话文件快照']]) {
    const b = el('button', '', label);
    b.type = 'button';
    b.setAttribute('aria-checked', String(activeTab === id));
    b.setAttribute('role', 'radio');
    b.addEventListener('click', () => { activeTab = id; selectedDiff = null; loadAndRender(); });
    tabs.append(b);
  }
  const refBtn = el('button', 'btn btn-ghost btn-sm', '刷新');
  refBtn.type = 'button';
  refBtn.addEventListener('click', loadAndRender);
  top.append(tabs, refBtn);

  const content = activeTab === 'git' ? buildGitView() : buildCheckpointsView();
  body.replaceChildren(top, content);
}

function buildGitView() {
  const wrap = el('div', 'git-view');
  if (!gitData?.isRepo) {
    wrap.append(el('p', 'sheet-muted', '当前项目目录不是 Git 仓库。你仍可切换到「对话文件快照」查看每轮自动备份。'));
    return wrap;
  }

  const head = el('div', 'git-branch-bar');
  head.append(
    icon('git-branch', 15),
    el('strong', '', gitData.branch),
    ...(gitData.ahead || gitData.behind ? [el('span', 'sheet-muted', `↑${gitData.ahead} ↓${gitData.behind}`)] : []),
    el('span', 'sheet-muted', gitData.clean ? '工作区干净' : `暂存 ${gitData.staged.length} · 修改 ${gitData.unstaged.length} · 未跟踪 ${gitData.untracked.length}`),
  );
  wrap.append(head);

  const act = async (ep, body, okMsg) => {
    try {
      const res = await h.api(`/api/projects/${encodeURIComponent(activeKey)}/git/${ep}`, { method: 'POST', body });
      gitData = res.status || res;
      if (okMsg) h.toast(okMsg);
      selectedDiff = null;
      render();
    } catch (err) { if (err.status !== 401) h.toast(err.message); }
  };

  const viewDiff = async (path, staged) => {
    try {
      const res = await h.api(`/api/projects/${encodeURIComponent(activeKey)}/git/diff?path=${encodeURIComponent(path)}&staged=${staged ? '1' : '0'}`);
      selectedDiff = { title: `${staged ? '[已暂存] ' : ''}${path}`, text: res.diff };
      render();
    } catch (err) { if (err.status !== 401) h.toast(err.message); }
  };

  const fileGroup = (title, items, { staged = false, untracked = false } = {}) => {
    if (!items.length) return null;
    const sec = el('section', 'git-sec');
    const sh = el('div', 'git-sec-head');
    sh.append(el('h4', '', `${title} (${items.length})`));
    if (staged) {
      const uAll = el('button', 'link-btn', '全部取消暂存'); uAll.type = 'button';
      uAll.addEventListener('click', () => act('unstage', { all: true }));
      sh.append(uAll);
    } else {
      const sAll = el('button', 'link-btn', '全部暂存'); sAll.type = 'button';
      sAll.addEventListener('click', () => act('stage', { all: true }));
      sh.append(sAll);
    }
    sec.append(sh);
    for (const f of items) {
      const row = el('div', 'git-file-row');
      const name = el('button', 'git-file-name', `${f.status}  ${f.path}`);
      name.type = 'button';
      if (!untracked) name.addEventListener('click', () => viewDiff(f.path, staged));
      const btns = el('div', 'git-file-acts');
      if (staged) {
        const b = el('button', 'link-btn', '取消暂存'); b.type = 'button';
        b.addEventListener('click', () => act('unstage', { paths: [f.path] }));
        btns.append(b);
      } else {
        const b = el('button', 'link-btn', '暂存'); b.type = 'button';
        b.addEventListener('click', () => act('stage', { paths: [f.path] }));
        btns.append(b);
        if (!untracked) {
          const d = el('button', 'link-btn danger-text', '撤销'); d.type = 'button';
          d.addEventListener('click', async () => {
            if (await h.confirm('撤销文件修改？', `将丢弃 ${f.path} 未暂存的改动，无法恢复。`, '撤销', true)) act('discard', { path: f.path }, '已撤销改动');
          });
          btns.append(d);
        }
      }
      row.append(name, btns);
      sec.append(row);
    }
    return sec;
  };

  for (const g of [
    fileGroup('已暂存更改', gitData.staged, { staged: true }),
    fileGroup('未暂存修改', gitData.unstaged),
    fileGroup('未跟踪文件', gitData.untracked, { untracked: true }),
  ]) if (g) wrap.append(g);

  if (gitData.staged.length) {
    const cf = el('form', 'git-commit-form');
    const inp = el('input');
    inp.placeholder = '输入提交说明 (Commit message)…';
    inp.required = true;
    const sub = el('button', 'btn btn-primary btn-sm', '提交');
    sub.type = 'submit';
    cf.append(inp, sub);
    cf.addEventListener('submit', (e) => { e.preventDefault(); act('commit', { message: inp.value }, '已提交'); });
    wrap.append(cf);
  }

  if (selectedDiff) {
    const box = el('div', 'diff-box');
    const dh = el('div', 'diff-head');
    dh.append(el('span', 'diff-file', selectedDiff.title));
    box.append(dh, renderUnifiedDiffText(selectedDiff.text));
    wrap.append(box);
  }

  if (gitData.commits?.length) {
    const det = el('details', 'git-log');
    det.append(el('summary', '', `最近提交 (${gitData.commits.length})`));
    const ul = el('ul', 'git-log-list');
    for (const c of gitData.commits.slice(0, 10)) {
      const li = el('li');
      li.append(el('code', '', c.short), el('span', '', ` ${c.subject} `), el('span', 'sheet-muted', c.author));
      ul.append(li);
    }
    det.append(ul);
    wrap.append(det);
  }
  return wrap;
}

function buildCheckpointsView() {
  const wrap = el('div', 'git-view');
  const cid = h.currentConvId?.();
  if (!cid) {
    wrap.append(el('p', 'sheet-muted', '当前还没有打开对话。进入对话后，每轮 AI 运行前会自动生成无污染的文件快照。'));
    return wrap;
  }

  const bar = el('div', 'git-sec-head');
  bar.append(el('span', 'sheet-muted', '每次运行自动创建工作区快照（Git 仓库存入隔离 ref，不污染提交历史）。'));
  const snapBtn = el('button', 'btn btn-ghost btn-sm', '+ 立即拍快照');
  snapBtn.type = 'button';
  snapBtn.addEventListener('click', async () => {
    try {
      await h.api(`/api/conversations/${encodeURIComponent(cid)}/checkpoints`, { method: 'POST', body: { label: '手动快照' } });
      h.toast('已保存工作区快照');
      loadAndRender();
    } catch (err) { if (err.status !== 401) h.toast(err.message); }
  });
  bar.append(snapBtn);
  wrap.append(bar);

  if (!cpList.length) {
    wrap.append(el('p', 'sheet-muted', '当前对话还没有文件快照。'));
    return wrap;
  }

  for (const cp of [...cpList].reverse()) {
    const row = el('div', 'git-file-row');
    const info = el('div', 'cp-info');
    info.append(
      el('strong', '', cp.label || `快照 ${cp.msgId.slice(0, 8)}`),
      el('span', 'sheet-muted', `${cp.kind === 'git' ? 'Git Ref' : `文件备份（${cp.partial ? '只含前 ' : ''}${cp.fileCount} 个文件）`} · ${new Date(cp.createdAt).toLocaleString('zh-CN', { hour12: false })}`),
    );
    const acts = el('div', 'git-file-acts');
    const dBtn = el('button', 'link-btn', '查看此后改动');
    dBtn.type = 'button';
    dBtn.addEventListener('click', async () => {
      try {
        const res = await h.api(`/api/conversations/${encodeURIComponent(cid)}/checkpoints/${encodeURIComponent(cp.msgId)}/diff`);
        selectedDiff = { title: `自快照「${cp.label || cp.msgId.slice(0, 8)}」以来的改动`, text: res.diff };
        render();
      } catch (err) { if (err.status !== 401) h.toast(err.message); }
    });
    const rBtn = el('button', 'link-btn danger-text', '一键回滚');
    rBtn.type = 'button';
    rBtn.addEventListener('click', async () => {
      const what = cp.partial ? `这个目录太大，快照里只有 ${cp.fileCount} 个文件：只有它们会恢复，其他文件不变` : '将把目录文件恢复到该快照状态';
      if (!(await h.confirm('回滚工作区文件？', `${what}（回滚前会自动再留一份“回滚前备份”以防误操作）。`, '回滚', true))) return;
      try {
        const res = await h.api(`/api/conversations/${encodeURIComponent(cid)}/checkpoints/${encodeURIComponent(cp.msgId)}/revert`, { method: 'POST', body: {} });
        h.toast(res.partial ? `已恢复快照里的 ${res.restoredFiles} 个文件，其他文件没有动` : '工作区已回滚到该快照');
        loadAndRender();
      } catch (err) { if (err.status !== 401) h.toast(err.message); }
    });
    acts.append(dBtn, rBtn);
    row.append(info, acts);
    wrap.append(row);
  }

  if (selectedDiff) {
    const box = el('div', 'diff-box');
    box.append(el('div', 'diff-head', selectedDiff.title), renderUnifiedDiffText(selectedDiff.text));
    wrap.append(box);
  }
  return wrap;
}
