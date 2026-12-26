// Git Workspace Inspector (status, unified diff, stage/unstage/discard, commit, log), and beside it
// what each turn of the chat did to files (file-snapshots.js).
import { diffText } from './diff-text.js';
import { el } from './dom.js';
import { createDrillStack } from './drilldown.js';
import { createFileSnapshots } from './file-snapshots.js';
import { icon } from './icons.js';

const $ = (id) => document.getElementById(id);

let h = null; // { api, toast, confirm, currentConvId, currentProjectKey, findProject }
let activeTab = 'git'; // 'git' | 'checkpoints'
let activeKey = 'default';
let gitData = null;
let selectedDiff = null; // { title, text }
let stack = null;
let snapshots = null;

export function initGitPanel(hooks) {
  h = hooks;
  const dlg = $('git-dialog');
  if (!dlg) return;
  stack = createDrillStack({ host: $('git-body'), titleEl: $('git-title'), backBtn: $('git-back'), dialog: dlg });
  snapshots = createFileSnapshots({ api: h.api, toast: h.toast, confirm: h.confirm, stack, convId: () => h.currentConvId?.() || null });
  dlg.addEventListener('click', (e) => { if (e.target.closest('[data-close]') || e.target === dlg) dlg.close(); });
  dlg.addEventListener('close', () => stack.reset(null));
}

/** A turn of a chat changed files, or something was put back, here or in another tab. */
export function onCheckpointsEvent({ conversationId }) {
  if ($('git-dialog')?.open && activeTab === 'checkpoints' && conversationId === h.currentConvId?.()) snapshots.refresh().catch(() => {});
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
  const tab = activeTab;
  const title = titleNow();
  const show = (node) => stack.reset({ title, render: () => node });
  show(el('p', 'sheet-muted', '读取工作区状态中…'));
  try {
    if (tab === 'git') gitData = await h.api(`/api/projects/${encodeURIComponent(activeKey)}/git/status`);
    else await snapshots.load();
    if (tab === activeTab && $('git-dialog').open) stack.reset({ title, render: rootView });
  } catch (err) {
    if (err.status !== 401) show(el('p', 'sheet-error', err.message));
  }
}

function titleNow() {
  const p = activeKey !== 'default' ? h.findProject?.(activeKey) : null;
  return p ? `Git 与文件快照 · ${p.name}` : 'Git 与文件快照';
}

const render = () => stack.rerender();

function rootView() {
  const wrap = el('div');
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
  wrap.append(top, activeTab === 'git' ? buildGitView() : snapshots.view());
  return wrap;
}

function buildGitView() {
  const wrap = el('div', 'git-view');
  if (!gitData?.isRepo) {
    wrap.append(el('p', 'sheet-muted', '当前项目目录不是 Git 仓库。在「对话文件快照」里能看到每轮改过的文件，也能撤销。'));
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
    box.append(dh, diffText(selectedDiff.text));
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
