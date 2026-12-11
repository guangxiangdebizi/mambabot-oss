import { renderMarkdown } from './markdown.js';
import { hydrateIcons, icon } from './icons.js';
import {
  browserSnapshot, close as closeBrowser, helpKindLabel, open as openBrowser, startBrowserEvents, stopBrowserEvents,
} from './browser.js';
import {
  closeFiles, initFiles, openFiles, openPath, openRemote, openUpload, refreshFilesSoon, setFilesRoot,
} from './files.js';
import {
  findMachine, folderPicker, initMachines, loadMachines, machines, onMachinesChange,
} from './machines.js';
import {
  currentProject, findConv, initSidebar, refreshList, renderList, saveOpenProjects, setChatPinned,
} from './sidebar.js';
import { isDataImage, mdImage, remoteImageUrl } from './reader.js';
import { highlight } from './highlight.js';
import {
  closeTerminal, initTerminal, openTerminal, refreshTerminalClaude, setTerminalRoot, showClaudeCommand,
} from './terminal.js';
import {
  exportMarkdown, initExtras, notify, openPlusMenu, openSettings, openShare, openStatus, openTasks,
} from './extras.js';
import { initResizers } from './resize.js';
import { LatestRequest, mergeWindow } from './conversation-load.js';
import { closeSide, initSide, askSide, openSide, syncSide } from './side.js';
import { Drafts } from './drafts.js';
import { el, iconButton } from './dom.js';
import { initMonitor, openMonitor } from './monitor.js';
import { initCenter, refreshCenter } from './center.js';
import { buildEmptyStarters, getUiConfig, initUiPrefs, onUiConfigChange, setServerFeatures, setUiConfig, startAppEvents, stopAppEvents, syncTopbarTools } from './ui-prefs.js';
import { buildBehaviorNudge, initBehavior, noteWorkspacePick, onBehaviorAuthed, onBehaviorInsightsChange, onBehaviorLoggedOut, setBehaviorInsights } from './behavior.js';
import { initMemory, openMemory, refreshMemoryIfOpen } from './memory.js';
import { dayKey, dayLabel } from './time.js';
import {
  createSteerController, followupView, replyTime, runtimeDisplayName, syncStopButton, timeStamp,
} from './steer.js';

const conversationReads = new LatestRequest();
const historyReads = new LatestRequest();
let commandIndex = { convId: null, commands: [] };

const $ = (id) => document.getElementById(id);
const ui = {
  boot: $('boot'), loginView: $('login-view'), loginForm: $('login-form'), password: $('password'),
  loginError: $('login-error'), loginSubmit: $('login-submit'), app: $('app-view'), sidebar: $('sidebar'),
  scrim: $('scrim'), menu: $('menu'), topNew: $('top-new'), sbCollapse: $('sb-collapse'), sbNew: $('sb-new'),
  newChat: $('new-chat'), search: $('search'), groups: $('conv-groups'), convEmpty: $('conv-empty'),
  title: $('chat-title'),
  modelBtn: $('model-btn'), modelBtnName: $('model-btn-name'), modelBtnEffort: $('model-btn-effort'),
  convMenuBtn: $('conv-menu-btn'), banner: $('banner'), scroller: $('scroller'), messages: $('messages'),
  jump: $('jump'), composer: $('composer'), attachList: $('attach-list'), input: $('input'),
  attachBtn: $('attach-btn'), fileInput: $('file-input'), composerModel: $('composer-model'), send: $('send'),
  stop: $('stop'), composerError: $('composer-error'), modelPop: $('model-pop'), modelList: $('model-list'),
  runtimeBox: $('runtime-box'), runtimeList: $('runtime-list'), runtimeNote: $('runtime-note'),
  modelMore: $('model-more'), modelListMore: $('model-list-more'), modelRefresh: $('model-refresh'),
  effortSeg: $('effort-seg'), effortHint: $('effort-hint'), modelTiming: $('model-timing'), menuPop: $('menu-pop'),
  popScrim: $('pop-scrim'), renameDialog: $('rename-dialog'), renameForm: $('rename-form'), renameInput: $('rename-input'),
  renameCancel: $('rename-cancel'), confirmDialog: $('confirm-dialog'), confirmTitle: $('confirm-title'),
  confirmText: $('confirm-text'), confirmOk: $('confirm-ok'), toast: $('toast'), live: $('live'),
  projChip: $('proj-chip'), projChipName: $('proj-chip-name'), projectDialog: $('project-dialog'),
  projectForm: $('project-form'), projectName: $('project-name'), projectDir: $('project-dir'),
  projectHint: $('project-hint'), projectError: $('project-error'), projectWhere: $('project-where'),
  projectLoc: $('project-loc'), projectLocal: $('project-local'), projectRemote: $('project-remote'),
  askMode: $('ask-mode'),
};

const EFFORT_LABEL = { low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: 'Ultra' };
const EFFORT_RANK = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const EFFORT_HINT = {
  low: '最快，适合简单问题', medium: '速度与质量平衡', high: '更深入的推理', xhigh: '更长时间思考', max: '最充分的推理，最慢', ultra: '更高推理预算，可能自动委派子任务',
};
function nearestEffort(effort, supported) {
  if (!effort || !supported?.length) return null;
  if (supported.includes(effort)) return effort;
  const idx = EFFORT_RANK.indexOf(effort);
  if (idx < 0) return null;
  for (let i = idx - 1; i >= 0; i -= 1) if (supported.includes(EFFORT_RANK[i])) return EFFORT_RANK[i];
  for (let i = idx + 1; i < EFFORT_RANK.length; i += 1) if (supported.includes(EFFORT_RANK[i])) return EFFORT_RANK[i];
  return null;
}
// Aliases track the newest model of a family; pinned versions go under "更多版本".
const PRIMARY = new Set(['default', 'opus', 'sonnet', 'fable', 'haiku']);
const TOOL_LABELS = {
  Bash: '运行命令', Read: '读取文件', Write: '写入文件', Edit: '编辑文件', MultiEdit: '编辑文件',
  NotebookEdit: '编辑笔记本', Glob: '查找文件', Grep: '搜索内容', WebFetch: '获取网页', WebSearch: '网络搜索',
  'mcp__assistant-media__show_file': '展示文件',
  Agent: '子任务', Task: '子任务', TodoWrite: '更新待办', Skill: '使用技能', ToolSearch: '加载工具',
};
const BROWSER_TOOLS = {
  tabs: '标签页', navigate: '打开网页', snapshot: '读取页面结构', act: '操作页面', read: '读取页面', grep: '搜索页面',
  screenshot: '页面截图', run: '浏览器脚本', wait: '等待页面', evaluate: '执行页面脚本', diff: '查看页面变化',
  name_session: '命名浏览任务', windows: '浏览器窗口', tab_groups: '标签组', history: '浏览记录', credentials: '已保存密码',
  download: '下载文件', upload: '上传文件', pdf: '保存为 PDF', request_human_help: '请求你协助', await_human_help: '等待你完成',
  browser_profiles: '浏览器配置', browser_target: '选择浏览器', save_skill: '保存浏览技能', mark_skill_run: '记录技能运行',
};
const BROWSER_PREFIX = 'mcp__browseros-neo__';
const toolLabel = (name) => {
  if (TOOL_LABELS[name]) return TOOL_LABELS[name];
  if (name?.startsWith(BROWSER_PREFIX)) return `浏览器 · ${BROWSER_TOOLS[name.slice(BROWSER_PREFIX.length)] || name.slice(BROWSER_PREFIX.length)}`;
  return name?.startsWith('mcp__') ? name.split('__').slice(1).join(' · ') : name || '工具';
};
const isHelpTool = (name) => name === `${BROWSER_PREFIX}request_human_help`;
// Tools whose summary is a file path (clickable into the file panel), and those that may change files.
const PATH_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const CHANGE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash']);
// Inline code in a reply that looks like a file path: has a slash or a file extension, no spaces.
const PATH_RE = /^(?:~\/|\.{1,2}\/|\/)?(?:[\w.\-\u4e00-\u9fff]+\/)*[\w\-\u4e00-\u9fff][\w.\-\u4e00-\u9fff]*(?:\.[A-Za-z][A-Za-z0-9]{0,7}|\/)$/;
// A Windows path (D:\Projects\x.docx) can only be on one of the owner's computers.
const WIN_PATH_RE = /^[A-Za-z]:[\\/](?:[^\\/:*?"<>|\r\n]+[\\/])*[^\\/:*?"<>|\r\n]*$/;
const looksLikePath = (s) => s.length < 300 && ((PATH_RE.test(s) && (s.includes('/') || /\.[A-Za-z]/.test(s)) && !/^\d/.test(s))
  || (WIN_PATH_RE.test(s) && machines().length > 0));
// The shown file itself appears in the reply, so its tool call needs no activity row.
const isQuietTool = (name) => name === `${BROWSER_PREFIX}await_human_help` || name === 'mcp__assistant-media__show_file';

const state = {
  conversations: [],
  conv: null, // { id, title, settings, messages, leafId, run }
  loading: false,
  es: null,
  run: null, // { id, messageId }
  sending: false,
  models: [],
  prefs: { model: 'default', effort: null },
  draftSel: null, // selection for a chat that does not exist yet: { runtime, model, effort }
  runtimes: [], // [{ id, provider, account, name, detail, available, message, features, defaultModel, models }]
  defaultRuntime: null, // the runtime new chats start on
  attachments: [], // { key, file, status, id, name, type, size, image, url, error }
  editing: null, // user message id being edited
  stick: true,
  query: '',
  listCursor: null,
  listLoading: false,
  renderCount: 30, // newest messages rendered; more appear as the reader scrolls up
  projects: [],
  projectConvs: new Map(), // project id -> its chats (expanded projects only)
  openProjects: new Set(), // expanded in the sidebar
  draftProject: null, // project of a chat that does not exist yet
  defaultDir: '',
  askMode: 'add', // while a reply runs: 'add' joins the running turn, 'ask' is a side question (/btw)
};
const MSG_PAGE = 30;
// Each chat has its own composer: unsent text, attachments and 补充/提问 mode stay with it.
const drafts = new Drafts('aw.drafts');

const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* storage unavailable */ } },
};

class ApiError extends Error {
  constructor(message, status, data) { super(message); this.status = status; this.data = data; }
}

async function api(path, { method = 'GET', body, raw, headers = {}, signal } = {}) {
  const timeout = method === 'GET' && path.startsWith('/api/conversations/') ? AbortSignal.timeout(30000) : null;
  const fetchSignal = timeout ? (signal ? AbortSignal.any([signal, timeout]) : timeout) : signal;
  let res;
  try {
    res = await fetch(path, {
      method,
      signal: fetchSignal,
      credentials: 'same-origin',
      headers: raw ? headers : (body === undefined ? headers : { 'Content-Type': 'application/json', ...headers }),
      body: raw || (body === undefined ? undefined : JSON.stringify(body)),
    });
  } catch (err) {
    if (timeout?.aborted && !signal?.aborted) throw new ApiError('加载超时，请重试', 0);
    if (signal?.aborted || err.name === 'AbortError') throw err;
    throw new ApiError('无法连接服务器，请检查网络', 0);
  }
  let data = null;
  try { data = await res.json(); } catch (err) {
    if (timeout?.aborted && !signal?.aborted) throw new ApiError('加载超时，请重试', 0);
    if (signal?.aborted || err.name === 'AbortError') throw err;
    if (res.ok) throw new ApiError('响应未完整接收，请重试', 0);
  }
  if (res.status === 401 && path !== '/api/login') {
    showLogin();
    throw new ApiError('登录已失效，请重新登录', 401, data);
  }
  if (!res.ok) throw new ApiError(data?.error || `请求失败（${res.status}）`, res.status, data);
  if (path.includes('view=window')) {
    const timing = performance.getEntriesByName(new URL(path, location.href).href).at(-1);
    if (timing) console.debug('conversation-network', {
      queueAndConnectMs: Math.round(timing.requestStart - timing.fetchStart),
      ttfbMs: Math.round(timing.responseStart - timing.requestStart),
      downloadMs: Math.round(timing.responseEnd - timing.responseStart),
      bytes: timing.encodedBodySize, serverTiming: res.headers.get('Server-Timing'),
    });
  }
  return data;
}



function toast(text) {
  ui.toast.textContent = text;
  ui.toast.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { ui.toast.hidden = true; }, 2200);
}

function announce(text) { ui.live.textContent = text; }

function setError(node, message) {
  node.textContent = message || '';
  node.hidden = !message;
}

function showBanner(text, tone = 'warn') {
  ui.banner.textContent = text;
  ui.banner.dataset.tone = tone;
  ui.banner.hidden = false;
}
function hideBanner() { ui.banner.hidden = true; }

/* ================= browser hooks ================= */

let authed = false;
const browserHooks = {
  api, toast, isAuthed: () => authed, browserEnabled: () => state.serverFeatures?.browser !== false,
  currentConvId: () => state.conv?.id || null,
  confirm: (title, text, ok = '接管') => confirmDialog(title, text, ok, false),
  onOpen: () => { closeFiles({ focus: false }); closeTerminal({ focus: false }); closeSide({ focus: false }); },
  onHelp(help) {
    announce(`助理需要你在浏览器中操作：${help.reason}`);
    if (help.convId !== state.conv?.id) {
      const c = findConv(help.convId);
      showBanner(`对话“${c?.title || '另一个对话'}”中的助理在等你在浏览器里操作：${help.reason}`, 'warn');
    }
  },
  onChange(next, prev) {
    if (!state.conv) return;
    const relevant = (next.help?.convId === state.conv.id) || (prev.help?.convId === state.conv.id) || next.mode !== prev.mode;
    if (relevant) { const m = runMessage(); if (m) scheduleMessageRender(m); else render(); }
  },
};

/* ================= theme ================= */

// The control lives in the user center (center.js); the choice is kept per device.
const THEMES = ['system', 'light', 'dark'];
function applyTheme(t) {
  if (t === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.dataset.theme = t;
}
const getTheme = () => (THEMES.includes(store.get('aw.theme')) ? store.get('aw.theme') : 'system');
function setTheme(t) {
  if (!THEMES.includes(t)) return;
  store.set('aw.theme', t);
  applyTheme(t);
}

/* ================= views ================= */

function showLogin() {
  conversationReads.cancel();
  historyReads.cancel();
  closeStream();
  stopBrowserEvents();
  stopAppEvents();
  onBehaviorLoggedOut();
  authed = false;
  ui.boot.hidden = true;
  ui.app.hidden = true;
  ui.loginView.hidden = false;
  ui.password.value = '';
  ui.password.focus();
}

async function showApp() {
  ui.boot.hidden = true;
  ui.loginView.hidden = true;
  ui.app.hidden = false;
  if (store.get('aw.sb') === 'collapsed' && !narrow.matches) document.body.classList.add('sb-collapsed');
  authed = true;
  try { state.openProjects = new Set(JSON.parse(store.get('aw.projOpen') || '[]')); } catch { /* keep none */ }
  startAppEvents();
  refreshCenter();
  await Promise.all([loadModels(), refreshList(), loadMachines()]);
  onBehaviorAuthed();
  if (state.serverFeatures?.browser !== false) startBrowserEvents(browserHooks);
  if (!store.get('aw.sb') && getUiConfig().sidebar?.defaultCollapsed && !narrow.matches) document.body.classList.add('sb-collapsed');
  const id = location.hash.slice(1);
  if (id) await openConversation(id);
  else startDraft();
}

/* ================= models ================= */

function applyModels(data) {
  state.models = data.models || [];
  state.prefs = data.prefs || state.prefs;
  state.runtimes = data.runtimes || [];
  state.defaultRuntime = data.defaultRuntime || state.runtimes[0]?.id || null;
  if (data.serverFeatures) { state.serverFeatures = data.serverFeatures; setServerFeatures(data.serverFeatures); }
  if (data.uiConfig) setUiConfig(data.uiConfig, { source: 'boot', quiet: true });
}

async function loadModels() {
  try {
    applyModels(await api('/api/models'));
  } catch (err) {
    if (err.status !== 401) showBanner(`无法读取模型列表：${err.message}`, 'error');
  }
  updateModelChrome();
}

/* Every chat runs on its own runtime (service + account, or a service on another computer; see src/runtimes.js). */
const runtimeIdOf = (st) => {
  if (!st?.provider) return null;
  if (st.machine) return `${st.provider}@${st.machine}`;
  return (st.provider === 'claude' || st.provider === 'gemini') && st.account ? `${st.provider}:${st.account}` : st.provider;
};
const machineOf = (rt) => (rt?.machine ? { machine: rt.machine } : {});
const runtimeInfo = (id) => state.runtimes.find((r) => r.id === id) || null;
/** The runtime the next reply in the open chat (or the draft) will use. */
function currentRuntime() {
  const id = state.conv ? runtimeIdOf(state.conv.settings) : state.draftSel?.runtime;
  return runtimeInfo(id) ? id : (runtimeInfo(state.defaultRuntime) ? state.defaultRuntime : state.runtimes[0]?.id || null);
}
const modelsOf = (id = currentRuntime()) => runtimeInfo(id)?.models || state.models;
/** Short label for the top bar: the service, or the account when there are several Claude ones. */
function runtimeShort(id) {
  const r = runtimeInfo(id);
  if (!r) return '';
  if (r.short) return r.short;
  if (r.provider !== 'claude') return r.name.split('·')[0].trim();
  return state.runtimes.filter((x) => x.provider === 'claude' && !x.machine).length > 1 ? r.name.replace(/^Claude\s*·\s*/, '') : 'Claude';
}

function matchModelIn(list, value) {
  if (!value || !Array.isArray(list)) return null;
  const direct = list.find((m) => m.value === value);
  if (direct) return direct;
  for (const m of list) {
    if (!m.variants) continue;
    for (const [eff, vid] of Object.entries(m.variants)) {
      if (vid === value) return { ...m, inferredEffort: eff };
    }
  }
  return null;
}
const findModel = (value, rt = currentRuntime()) => matchModelIn(modelsOf(rt), value)
  || matchModelIn(state.runtimes.flatMap((r) => r.models), value) || null;
const modelByResolved = (id) => {
  const all = [...modelsOf(), ...state.runtimes.flatMap((r) => r.models)];
  return all.find((m) => m.resolvedModel === id && !PRIMARY.has(m.value))
    || all.find((m) => m.resolvedModel === id)
    || matchModelIn(all, id)
    || null;
};

/** The selection the next reply will use. */
function currentSel() {
  const runtime = currentRuntime();
  const rt = runtimeInfo(runtime);
  const list = modelsOf(runtime);
  const own = (m) => (m && list.some((x) => x.value === m.value) ? m : null);
  const base = state.conv?.settings?.model ? state.conv.settings : (state.draftSel || (runtime === state.defaultRuntime ? state.prefs : rt?.defaultModel) || {});
  const m = own(findModel(base.model, runtime)) || own(findModel(rt?.defaultModel?.model, runtime)) || own(findModel('default', runtime)) || list[0] || null;
  let effort = base.effort || m?.inferredEffort || null;
  if (m && effort && !m.efforts.includes(effort)) effort = null;
  return { runtime, model: m?.value || null, effort, info: m, rt };
}

function effortText(sel) {
  if (!sel.info?.efforts?.length) return '';
  if (sel.effort) return EFFORT_LABEL[sel.effort] || sel.effort;
  return sel.info.defaultEffort ? `默认（${EFFORT_LABEL[sel.info.defaultEffort] || sel.info.defaultEffort}）` : '默认强度';
}

function updateModelChrome() {
  const sel = currentSel();
  const model = sel.info ? (sel.info.value === 'default' ? `默认 · ${sel.info.description.split('·')[0].trim()}` : sel.info.displayName) : '模型不可用';
  const name = state.runtimes.length > 1 && sel.runtime ? `${runtimeShort(sel.runtime)} · ${model}` : model;
  ui.modelBtnName.textContent = name;
  ui.modelBtnEffort.textContent = sel.effort ? EFFORT_LABEL[sel.effort] : '';
  ui.modelBtn.setAttribute('aria-label', `模型：${name}${sel.effort ? `，推理强度 ${EFFORT_LABEL[sel.effort]}` : ''}。点击更换`);
  ui.composerModel.textContent = sel.info ? `${state.runtimes.length > 1 ? `${runtimeShort(sel.runtime)} · ` : ''}${sel.info.value === 'default' ? '默认模型' : sel.info.displayName} · ${effortText(sel) || '—'}` : '';
  if (!ui.modelPop.hidden) renderModelPop();
  updatePermChip();
}

const PERM_LABEL = { manual: '逐条确认', acceptEdits: '自动改文件', auto: '自动判断', bypassPermissions: '完全放行' };
function updatePermChip() {
  const chip = $('perm-chip');
  const mode = state.prefs?.permissionMode || 'auto';
  chip.textContent = PERM_LABEL[mode] || mode;
  chip.classList.toggle('danger', mode === 'bypassPermissions');
  chip.setAttribute('aria-label', `权限：${PERM_LABEL[mode] || mode}。点击修改`);
  chip.title = '权限模式（点击修改）';
  chip.hidden = false;
}

function renderModelPop() {
  const sel = currentSel();
  const focused = ui.modelPop.contains(document.activeElement) ? document.activeElement.dataset : null;
  const option = (m) => {
    const b = el('button', 'model-opt');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(m.value === sel.model));
    b.dataset.model = m.value;
    const text = el('span', 'model-opt-text');
    text.append(el('span', 'model-opt-name', m.value === 'default' ? `默认（${m.description.split('·')[0].trim()}）` : m.displayName));
    text.append(el('span', 'model-opt-desc', m.value === 'default' ? '跟随 Claude Code 推荐的模型' : `${m.description}${m.value !== m.resolvedModel ? '' : ''}`));
    const check = el('span', 'model-opt-check');
    check.append(icon('check', 18));
    b.append(text, check);
    return b;
  };
  ui.runtimeBox.hidden = state.runtimes.length < 2;
  ui.runtimeList.replaceChildren(...state.runtimes.map((r) => {
    const b = el('button', 'model-opt');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(r.id === sel.runtime));
    b.dataset.runtime = r.id;
    b.disabled = !r.available && r.id !== sel.runtime;
    const text = el('span', 'model-opt-text');
    text.append(el('span', 'model-opt-name', r.name));
    const desc = !r.available ? r.message : r.detail;
    if (desc) text.append(el('span', 'model-opt-desc', desc));
    const check = el('span', 'model-opt-check');
    check.append(icon('check', 18));
    b.append(text, check);
    return b;
  }));
  ui.runtimeNote.textContent = state.conv
    ? '只改这个对话（下一条回复起生效）；其他对话和定时任务各自保持原来的服务。'
    : '新对话用这里选的服务；已有对话和定时任务各自保持原来的服务。';
  const models = modelsOf(sel.runtime);
  const hasAliases = models.some((m) => PRIMARY.has(m.value));
  ui.modelList.replaceChildren(...models.filter((m) => !hasAliases || PRIMARY.has(m.value)).map(option));
  const more = hasAliases ? models.filter((m) => !PRIMARY.has(m.value)) : [];
  ui.modelListMore.replaceChildren(...more.map(option));
  ui.modelMore.hidden = !more.length;
  if (more.some((m) => m.value === sel.model)) {
    ui.modelListMore.hidden = false;
    ui.modelMore.setAttribute('aria-expanded', 'true');
  }
  if (!models.length) ui.modelList.replaceChildren(el('p', 'conv-empty', '还没有拿到模型列表，点“刷新列表”重试。'));

  const efforts = sel.info?.efforts || [];
  ui.effortSeg.replaceChildren();
  const opts = efforts.length
    ? [['', '默认'], ...efforts.map((e) => [e, EFFORT_LABEL[e] || e])]
    : [['', '固定档位']];
  for (const [value, label] of opts) {
    const b = el('button', '', label);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.dataset.effort = value;
    b.setAttribute('aria-checked', String((sel.effort || '') === value));
    b.disabled = !efforts.length || Boolean(value && !efforts.includes(value));
    ui.effortSeg.append(b);
  }
  ui.effortHint.textContent = !efforts.length
    ? '此模型不支持调节推理强度'
    : (sel.effort ? (EFFORT_HINT[sel.effort] || '') : (sel.info?.defaultEffort ? `默认使用「${EFFORT_LABEL[sel.info.defaultEffort] || sel.info.defaultEffort}」强度` : '由当前 AI 服务决定'));
  const live = isLive();
  ui.modelTiming.hidden = !live;
  ui.modelTiming.textContent = live ? '当前回复仍在进行，所做更改从下一条回复开始生效。' : '';
  const again = focused?.runtime ? `[data-runtime="${CSS.escape(focused.runtime)}"]`
    : focused?.model ? `[data-model="${CSS.escape(focused.model)}"]` : null;
  if (again && !ui.modelPop.contains(document.activeElement)) ui.modelPop.querySelector(again)?.focus();
}

/**
 * Moves the open chat (or the draft) to a runtime/model/effort. Only that chat changes; the
 * choice also becomes the default for new chats, never for other chats or tasks.
 */
async function setSelection(model, effort, runtime = currentRuntime()) {
  const m = findModel(model, runtime);
  if (!m || !modelsOf(runtime).some((x) => x.value === m.value)) return;
  model = m.value;
  effort = nearestEffort(effort, m.efforts);
  const rt = runtimeInfo(runtime);
  const prev = { conv: state.conv?.settings, draft: state.draftSel, prefs: state.prefs, def: state.defaultRuntime };
  const moved = runtime !== currentRuntime();
  const sel = { runtime, model, effort: effort || null };
  if (state.conv) state.conv.settings = { provider: rt?.provider, account: rt?.account ?? null, ...machineOf(rt), model, effort: sel.effort };
  else state.draftSel = sel;
  state.prefs = { ...state.prefs, model, effort: sel.effort };
  state.defaultRuntime = runtime;
  updateModelChrome();
  try {
    const jobs = [api('/api/prefs', { method: 'PUT', body: sel })];
    if (state.conv) jobs.push(api(`/api/conversations/${state.conv.id}`, { method: 'PATCH', body: { settings: sel } }));
    await Promise.all(jobs);
    const name = m.value === 'default' ? '默认模型' : m.displayName;
    announce(`已选择 ${moved ? `${rt?.name} · ` : ''}${name}${sel.effort ? `，${EFFORT_LABEL[sel.effort]}强度` : ''}`);
    if (moved && state.conv) toast(`这个对话改用 ${rt?.name}，从下一条回复开始；其他对话不变`);
    else if (isLive()) toast(`${name}将用于下一条回复`);
  } catch (err) {
    if (state.conv) state.conv.settings = prev.conv; else state.draftSel = prev.draft;
    state.prefs = prev.prefs;
    state.defaultRuntime = prev.def;
    updateModelChrome();
    if (err.status !== 401) toast(`保存失败：${err.message}`);
  }
}

/** Picks a runtime: its last-used (or default) model comes along. */
function setRuntime(id) {
  const rt = runtimeInfo(id);
  if (!rt || id === currentRuntime()) return;
  const pick = (id === state.defaultRuntime ? state.prefs : null) || rt.defaultModel || {};
  const m = rt.models.find((x) => x.value === pick.model) || rt.models.find((x) => x.value === rt.defaultModel?.model) || rt.models[0];
  if (!m) { toast(`${rt.name} 还没有可用的模型列表`); return; }
  setSelection(m.value, pick.effort || null, id);
}

/* ================= popovers ================= */

let popAnchor = null;
function openPop(pop, anchor) {
  closePops();
  popAnchor = anchor;
  pop.hidden = false;
  ui.popScrim.hidden = false;
  anchor.setAttribute('aria-expanded', 'true');
  positionPop(pop, anchor);
}
function positionPop(pop, anchor) {
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
  pop.style.left = `${left}px`;
  const below = r.bottom + 6;
  const h = pop.offsetHeight;
  pop.style.top = `${below + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 6) : below}px`;
}
function closePops(restoreFocus = false) {
  for (const pop of [ui.modelPop, ui.menuPop]) pop.hidden = true;
  ui.popScrim.hidden = true;
  if (popAnchor) {
    popAnchor.setAttribute('aria-expanded', 'false');
    if (restoreFocus) popAnchor.focus();
  }
  popAnchor = null;
}

function openModelPop() {
  renderModelPop();
  openPop(ui.modelPop, ui.modelBtn);
  (ui.modelPop.querySelector('[aria-checked="true"]') || ui.modelPop.querySelector('.model-opt'))?.focus();
  // Service states change (a check finishing after a restart, a computer coming online).
  loadModels();
}

function openMenu(anchor, items) {
  ui.menuPop.replaceChildren();
  for (const item of items) {
    const b = el('button', `menu-item${item.danger ? ' danger' : ''}`);
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.append(icon(item.icon, 18), el('span', '', item.label));
    b.addEventListener('click', () => { closePops(); item.run(); });
    ui.menuPop.append(b);
  }
  openPop(ui.menuPop, anchor);
  ui.menuPop.querySelector('.menu-item')?.focus();
}

/* ================= projects ================= */

const LOCAL_HINT = () => `目录留空时新建 ${state.defaultDir ? `${state.defaultDir}/projects/` : 'projects/'}<名称>；也可以填服务器上已有目录的绝对路径。项目里的对话都在这个目录中运行，共用其中的文件、CLAUDE.md 和记忆。`;
// The folder chosen in the remote picker (new project on one of the owner's computers).
let pickedDir = '';

function newProject() {
  ui.projectName.value = '';
  ui.projectDir.value = '';
  setError(ui.projectError, '');
  // Location: this server, or one of the remote machines set up in Settings.
  const ms = machines();
  ui.projectWhere.hidden = !ms.length;
  ui.projectLoc.replaceChildren();
  const opt = (value, text) => { const o = el('option', '', text); o.value = value; ui.projectLoc.append(o); };
  opt('', '云机（这台服务器）');
  for (const m of ms) opt(m.id, `${m.name} · ${m.host}${m.online === false ? '（离线）' : ''}`);
  ui.projectLoc.value = '';
  projectLocation();
  ui.projectDialog.showModal();
  ui.projectName.focus();
}

function projectLocation() {
  const m = findMachine(ui.projectLoc.value);
  ui.projectLocal.hidden = Boolean(m);
  ui.projectRemote.hidden = !m;
  ui.projectRemote.replaceChildren();
  pickedDir = '';
  if (!m) { ui.projectHint.textContent = LOCAL_HINT(); return; }
  const manualWrap = el('details', 'picker-manual');
  manualWrap.append(el('summary', '', '或手动填写路径（填写后以它为准）'));
  const manual = el('input');
  manual.id = 'project-rdir';
  manual.autocomplete = 'off';
  manual.spellcheck = false;
  manual.placeholder = m.roots[0]?.display || '例如 E:\\2027-Graduation-Design';
  manualWrap.append(manual);
  ui.projectRemote.append(el('span', 'field-label', '选择文件夹'), folderPicker(m, (path) => { pickedDir = path; }), manualWrap);
  ui.projectHint.textContent = `项目文件留在 ${m.name} 上，Claude 仍在服务器上运行（工作目录 projects/<名称>，放这个项目的 CLAUDE.md 和记忆），通过 ssh ${m.host} 操作这些文件。可直接浏览磁盘选定具体文件夹（不能直接选整个磁盘或凭据目录）。`;
}

async function createProject() {
  const name = ui.projectName.value.trim();
  if (!name) { setError(ui.projectError, '请填写项目名称'); return; }
  const machine = findMachine(ui.projectLoc.value);
  const body = { name, dir: ui.projectDir.value.trim() };
  if (machine) {
    const typed = $('project-rdir')?.value.trim();
    Object.assign(body, { dir: '', machineId: machine.id, remoteDir: typed || pickedDir });
    if (!body.remoteDir) { setError(ui.projectError, '请选择或填写这台电脑上的文件夹'); return; }
  }
  const submit = ui.projectForm.querySelector('[type="submit"]');
  submit.disabled = true;
  try {
    const { project } = await api('/api/projects', { method: 'POST', body });
    ui.projectDialog.close();
    state.openProjects.add(project.id);
    saveOpenProjects();
    newChat(project.id);
    await refreshList();
    toast(`已创建项目“${project.name}”`);
  } catch (err) {
    if (err.status !== 401) setError(ui.projectError, err.message);
  } finally {
    submit.disabled = false;
  }
}

function convMenu(anchor, id) {
  const c = findConv(id) || state.conv;
  openMenu(anchor, [
    { icon: 'share', label: '分享', run: () => openShare(id) },
    { icon: 'gauge', label: '上下文与花费', run: () => openStatus(id) },
    { icon: 'file', label: '导出 Markdown', run: () => exportMarkdown(id) },
    { icon: 'pin', label: c?.pinned ? '取消置顶' : '置顶', run: () => setChatPinned(id, !c?.pinned) },
    { icon: 'pencil', label: '重命名', run: () => renameConversation(id, c?.title || '') },
    { icon: 'trash', label: '删除', danger: true, run: () => removeConversation(id, c?.title || '新对话') },
  ]);
}

/** The shared rename dialog: calls `save(name)` when the owner changes the name. */
/** `allowSame`: saving the unchanged name is a choice too (a default offered for a new name). */
function askName(title, current, max, save, { allowSame = false } = {}) {
  ui.renameDialog.querySelector('.dialog-title').textContent = title;
  ui.renameInput.maxLength = max;
  ui.renameInput.value = current;
  ui.renameDialog.showModal();
  ui.renameInput.select();
  ui.renameDialog.onclose = async () => {
    if (ui.renameDialog.returnValue !== 'ok') return;
    const name = ui.renameInput.value.trim();
    if (!name || (name === current && !allowSame)) return;
    try {
      await save(name);
    } catch (err) {
      if (err.status !== 401) toast(err.message);
    }
  };
}

function renameConversation(id, current) {
  askName('重命名对话', current, 80, async (title) => {
    await api(`/api/conversations/${id}`, { method: 'PATCH', body: { title } });
    if (state.conv?.id === id) state.conv.title = title;
    await refreshList();
    updateChrome();
  });
}

function confirmDialog(title, text, okText = '删除', danger = true) {
  ui.confirmTitle.textContent = title;
  ui.confirmText.textContent = text;
  ui.confirmOk.textContent = okText;
  ui.confirmOk.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
  ui.confirmDialog.returnValue = '';
  ui.confirmDialog.showModal();
  return new Promise((resolve) => { ui.confirmDialog.onclose = () => resolve(ui.confirmDialog.returnValue === 'ok'); });
}

async function removeConversation(id, title) {
  const c = findConv(id);
  if (c?.running) { toast('请先停止正在进行的回复'); return; }
  if (!(await confirmDialog('删除对话？', `将删除“${title}”。删除后无法恢复。`))) return;
  try {
    await api(`/api/conversations/${id}`, { method: 'DELETE' });
    if (state.conv?.id === id) startDraft(state.conv.projectId || null);
    drafts.delete(`c:${id}`);
    await refreshList();
    toast('已删除');
  } catch (err) {
    if (err.status !== 401) toast(err.message);
  }
}

/* ================= conversation & tree ================= */

const byId = () => new Map((state.conv?.messages || []).map((m) => [m.id, m]));
function pathTo(leafId) {
  const map = byId();
  const out = [];
  for (let m = map.get(leafId); m; m = map.get(m.parentId)) out.unshift(m);
  return out;
}
const childrenOf = (parentId) => (state.conv?.messages || [])
  .filter((m) => (m.parentId ?? null) === (parentId ?? null))
  .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
function deepestLeaf(id) {
  let cur = id;
  for (;;) {
    const kids = childrenOf(cur);
    if (!kids.length) return cur;
    cur = kids[kids.length - 1].id;
  }
}
const visiblePath = () => (state.conv ? pathTo(state.conv.leafId) : []);
const runMessage = () => (state.run ? byId().get(state.run.messageId) : null);
function isLive() {
  const m = runMessage();
  return Boolean(m && (m.status === 'running' || m.status === 'stopping'));
}

/** Mirrors the server's resumePlan(): can a new turn start under this assistant reply? */
function canBranchFrom(parentId) {
  const map = byId();
  let m = map.get(parentId);
  while (m && !(m.role === 'assistant' && m.sessionId)) m = map.get(m.parentId);
  if (!m) return true;
  return Boolean(m.tailUuid || (m.tipKey && state.conv.tips?.[m.sessionId] === m.tipKey));
}

function startDraft(projectId = null) {
  conversationReads.cancel();
  historyReads.cancel();
  state.loading = false;
  state.loadingEarlier = false;
  closeStream();
  saveComposer();
  state.conv = null;
  state.run = null;
  state.editing = null;
  state.draftSel = null;
  state.draftProject = projectId;
  state.renderCount = MSG_PAGE;
  loadComposer();
  history.replaceState(null, '', location.pathname);
  render(true);
  renderList();
  updateModelChrome();
  if (!coarse.matches) ui.input.focus();
}

async function openConversation(id) {
  const request = conversationReads.begin();
  historyReads.cancel();
  state.loadingEarlier = false;
  const started = performance.now();
  state.historyFailed = false;
  commandIndex = { convId: null, commands: [] };
  closeStream();
  imageNodes.clear();
  state.loading = true;
  state.editing = null;
  state.renderCount = MSG_PAGE;
  saveComposer();
  state.conv = { id, title: '', messages: [], leafId: null, settings: null };
  state.run = null;
  loadComposer();
  render();
  try {
    const { conversation } = await api(`/api/conversations/${id}?view=window`, { signal: request.signal });
    if (!request.current() || state.conv?.id !== id) return;
    state.conv = conversation;
    state.renderCount = conversation.window?.count || MSG_PAGE;
    console.debug('conversation-load', { downloadAndParseMs: Math.round(performance.now() - started) });
    state.run = conversation.run ? { id: conversation.run.id, messageId: conversation.run.messageId } : null;
    history.replaceState(null, '', `#${id}`);
    if (!$('term-panel').hidden) loadCommandIndex().catch((err) => { if (err.name !== 'AbortError' && err.status !== 401) toast(err.message); });
    if (conversation.projectId && !state.openProjects.has(conversation.projectId)) {
      state.openProjects.add(conversation.projectId);
      saveOpenProjects();
      refreshList();
    }
    if (conversation.run) openStream(conversation.run.id, conversation.run.seq);
  } catch (err) {
    if (!request.current()) return;
    if (err.status === 401) return;
    saveComposer();
    state.conv = null;
    loadComposer();
    history.replaceState(null, '', location.pathname);
    showBanner(err.status === 404 ? '这个对话不存在或已被删除' : err.message, 'error');
  } finally {
    if (!request.current()) return;
    state.loading = false;
    const rendering = performance.now();
    render(true);
    renderList();
    updateModelChrome();
    console.debug('conversation-load', { renderMs: Math.round(performance.now() - rendering), totalMs: Math.round(performance.now() - started) });
  }
}

async function switchBranch(messageId, dir) {
  if (isLive()) { toast('回复进行中，结束后再切换分支'); return; }
  const msg = byId().get(messageId);
  const sibs = childrenOf(msg.parentId);
  const i = sibs.findIndex((s) => s.id === messageId) + dir;
  if (i < 0 || i >= sibs.length) return;
  const leafId = deepestLeaf(sibs[i].id);
  const conv = state.conv;
  const request = conversationReads.begin();
  historyReads.cancel();
  state.loading = true;
  state.loadingEarlier = false;
  render();
  try {
    await api(`/api/conversations/${conv.id}`, { method: 'PATCH', body: { leafId } });
    if (!request.current()) return;
    const { conversation } = await api(`/api/conversations/${conv.id}?view=window&leaf=${leafId}`, { signal: request.signal });
    if (!request.current()) return;
    state.conv = conversation;
    commandIndex = { convId: null, commands: [] };
    state.renderCount = conversation.window?.count || MSG_PAGE;
  } catch (err) {
    if (!request.current()) return;
    if (err.status !== 401) toast(err.message);
  } finally {
    if (request.current()) { state.loading = false; render(true); }
  }
}

/* ================= streaming ================= */

function closeStream() {
  if (state.es) state.es.close();
  state.es = null;
}

function openStream(runId, after) {
  closeStream();
  const convId = state.conv.id;
  const es = new EventSource(`/api/conversations/${convId}/events?run=${encodeURIComponent(runId)}&after=${after}`);
  state.es = es;
  es.onopen = () => hideBanner();
  es.onmessage = (e) => {
    if (state.es !== es || state.conv?.id !== convId) return;
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    applyEvent(ev);
  };
  es.addEventListener('gone', () => {
    if (state.es !== es) return;
    closeStream();
    reloadCurrent();
  });
  es.onerror = () => {
    if (state.es !== es) return;
    if (es.readyState === EventSource.CLOSED) {
      closeStream();
      showBanner('连接已断开，正在重新连接…', 'warn');
      setTimeout(reloadCurrent, 1500);
    } else {
      showBanner('连接中断，正在重新连接…', 'warn');
    }
  };
}

async function reloadCurrent() {
  if (!state.conv || state.loading) return;
  const previous = state.conv;
  const request = conversationReads.begin();
  try {
    const { conversation } = await api(`/api/conversations/${previous.id}?view=window`, { signal: request.signal });
    if (!request.current() || state.conv?.id !== conversation.id) return;
    state.conv = mergeWindow(state.conv, conversation);
    state.run = conversation.run ? { id: conversation.run.id, messageId: conversation.run.messageId } : null;
    hideBanner();
    if (conversation.run) openStream(conversation.run.id, conversation.run.seq);
  } catch (err) {
    if (!request.current()) return;
    if (err.status === 0) {
      showBanner('无法连接服务器，稍后自动重试…', 'warn');
      setTimeout(() => { if (request.current()) reloadCurrent(); }, 4000);
      return;
    }
    if (err.status !== 401) showBanner(err.message, 'error');
  }
  render();
  refreshList();
}

function applyEvent(ev) {
  const msg = runMessage();
  if (!msg) return;
  if (ev.type === 'part') {
    msg.parts[ev.index] = ev.part;
    if (ev.part.type === 'tool' && ev.part.state !== 'running' && CHANGE_TOOLS.has(ev.part.name)) refreshFilesSoon();
    if (ev.part.type === 'approval' && ev.part.state === 'pending') {
      announce('有操作需要你的授权');
      notify(`有操作需要你的授权：${ev.part.summary || ev.part.tool || ''}`);
    }
  } else if (ev.type === 'text') {
    if (!msg.parts[ev.index]) msg.parts[ev.index] = { type: 'text', text: '' };
    msg.parts[ev.index].text += ev.delta;
  } else if (ev.type === 'meta') {
    if (ev.modelUsed) msg.modelUsed = ev.modelUsed;
    if (ev.usage) msg.usage = ev.usage;
    if (ev.queued) msg.queued = ev.queued;
    if (ev.background !== undefined) msg.background = ev.background;
    if (ev.media) msg.media = ev.media;
  } else if (ev.type === 'status') {
    msg.status = ev.status;
    if (ev.error) msg.error = ev.error;
    const title = state.conv?.title || '对话';
    if (ev.status === 'done') { announce('回复完成'); notify(`“${title}”回复完成`); }
    else if (ev.status === 'error') { announce('回复出错'); notify(`“${title}”回复出错`); }
    else if (ev.status === 'stopped') announce('已停止');
  } else if (ev.type === 'end') {
    closeStream();
    refreshFilesSoon();
    // Pick up session/branch metadata written at the end of the run.
    reloadCurrent();
    return;
  }
  scheduleMessageRender(msg);
}

/* ================= rendering ================= */

// A streaming reply is redrawn at most this often: text arrives in many small pieces, and a
// long reply (dozens of steps) takes several milliseconds to build, too much for every frame.
const STREAM_RENDER_MS = 120;
let rafPending = null;
let renderTimer = null;
let lastStreamRender = 0;
function scheduleMessageRender(msg) {
  if (rafPending || renderTimer) return;
  const wait = STREAM_RENDER_MS - (performance.now() - lastStreamRender);
  if (wait > 0) {
    renderTimer = setTimeout(() => { renderTimer = null; scheduleMessageRender(byId().get(msg.id) || msg); }, wait);
    return;
  }
  rafPending = requestAnimationFrame(() => {
    rafPending = null;
    lastStreamRender = performance.now();
    const node = ui.messages.querySelector(`[data-id="${msg.id}"]`);
    if (node) fillMessage(node, msg);
    else renderMessages();
    updateChrome();
    refreshTerminalClaude();
    if (state.stick) scrollToBottom();
    else ui.jump.hidden = false;
  });
}

function distanceFromBottom() {
  const s = ui.scroller;
  return s.scrollHeight - s.scrollTop - s.clientHeight;
}
function scrollToBottom(smooth = false) {
  ui.scroller.scrollTo({ top: ui.scroller.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  state.stick = true;
  ui.jump.hidden = true;
}

function render(toBottom = false) {
  const keep = !toBottom && !state.stick ? ui.scroller.scrollTop : null;
  renderMessages();
  updateChrome();
  refreshTerminalClaude();
  syncSide();
  if (toBottom || state.stick) scrollToBottom();
  else if (keep !== null) ui.scroller.scrollTop = keep;
}

/**
 * After sending: follows the new message only when the reader was already at the bottom. Someone
 * reading further up stays where they are; the jump button shows where the reply is.
 */
function renderKeepingPlace() {
  render();
  if (!state.stick) ui.jump.hidden = false;
}

function updateChrome() {
  const conv = state.conv;
  ui.title.textContent = conv?.title || (conv && state.loading ? '加载中…' : '新对话');
  document.title = conv?.title ? `${conv.title} · MambaBot` : 'MambaBot';
  const live = isLive();
  const uploading = state.attachments.some((a) => a.status === 'uploading');
  const hasContent = Boolean(ui.input.value.trim() || state.attachments.some((a) => a.status === 'ready'));
  const rt = runtimeInfo(currentRuntime());
  const who = runtimeDisplayName(rt);
  const canBtw = rt?.features?.btw !== false;
  if (!canBtw && state.askMode === 'ask') state.askMode = 'add';
  const asking = live && canBtw && state.askMode === 'ask';
  const queuedCount = (runMessage()?.queued || []).filter((q) => !q.sending).length;
  const steerMode = live && !asking && (queuedCount > 0 || hasContent);
  const showStop = live && (!hasContent || !asking);
  ui.stop.hidden = !showStop;
  ui.send.hidden = live && !hasContent;
  ui.askMode.hidden = !live || !canBtw;
  for (const b of ui.askMode.querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.mode === state.askMode));
  ui.input.placeholder = !live
    ? '给 MambaBot 发消息'
    : (asking ? '提问：在右侧“提问”面板马上回答，不打断当前任务' : `补充要求：点发送排队交给 ${who}，或点旁边的快进键打断立即发送`);
  ui.send.setAttribute('aria-label', asking ? '旁路提问' : (live ? '排队补充到当前任务' : '发送'));
  const stopping = runMessage()?.status === 'stopping';
  syncStopButton(ui.stop, { live, stopping, steerMode, hasDraft: hasContent, queuedCount });
  ui.send.disabled = state.sending || state.loading || uploading || !hasContent
    || state.attachments.some((a) => a.status === 'error') || !modelsOf().length;
  ui.send.title = uploading ? '附件上传中…' : (asking ? '旁路提问' : (live ? '排队补充（不打断当前工作）' : '发送'));
  ui.convMenuBtn.hidden = !conv?.id || state.loading;
  const project = currentProject();
  ui.projChip.hidden = !project;
  ui.projChipName.textContent = project?.name || '';
  ui.projChip.title = project ? (project.remote
    ? `项目在 ${project.remote.machine || '远程机器'}：${project.remote.display}（点击浏览文件）`
    : `项目目录：${project.dir}（点击浏览文件）`) : '';
  const pr = project?.remote ? {
    machineId: project.remote.machineId, root: project.remote.path, label: project.remote.machine || '远程机器', display: project.remote.display,
  } : null;
  setFilesRoot(project ? project.id : 'default', project?.name || '', pr);
  setTerminalRoot(project ? project.id : 'default', project?.name || '');
  syncTopbarTools();
}

/** Commands Claude ran on the shown branch, for the terminal panel. */
function claudeCommands() {
  const out = new Map((commandIndex.convId === state.conv?.id ? commandIndex.commands : []).map((c) => [c.id, c]));
  for (const m of visiblePath()) {
    if (m.role !== 'assistant') continue;
    for (const p of m.parts) {
      if (p.type !== 'tool' || p.name !== 'Bash') continue;
      out.set(p.id, { id: p.id, messageId: m.id, command: p.detail || p.summary || '', desc: p.summary, output: p.output,
        state: p.state, at: p.at || m.createdAt, deferredDetail: p.deferredDetail });
    }
  }
  return [...out.values()];
}

async function loadCommandIndex() {
  const conv = state.conv;
  if (!conv?.id) return;
  const { commands } = await api(`/api/conversations/${conv.id}/commands`, { signal: conversationReads.current?.signal });
  if (state.conv?.id !== conv.id || state.conv.leafId !== conv.leafId) return;
  commandIndex = { convId: conv.id, commands };
  refreshTerminalClaude();
}

const toolLoads = new Map();
async function loadToolDetail(messageId, toolId) {
  const conv = state.conv;
  const msg = conv?.messages.find((m) => m.id === messageId);
  const cached = msg?.parts.find((p) => p.id === toolId);
  if (cached && !cached.deferredDetail) return cached;
  const key = `${conv?.id}:${messageId}:${toolId}`;
  if (toolLoads.has(key)) return toolLoads.get(key);
  const promise = (async () => {
    const { part } = await api(`/api/conversations/${conv.id}/messages/${messageId}?tool=${encodeURIComponent(toolId)}`, { signal: conversationReads.current?.signal });
    if (state.conv?.id !== conv.id) throw new DOMException('Conversation changed', 'AbortError');
    const current = state.conv.messages.find((m) => m.id === messageId);
    const index = current?.parts.findIndex((p) => p.id === toolId) ?? -1;
    if (index >= 0) current.parts[index] = part;
    const command = commandIndex.convId === conv.id && commandIndex.commands.find((c) => c.id === toolId);
    if (command) Object.assign(command, { command: part.detail || part.summary || '', output: part.output, deferredDetail: false });
    return part;
  })();
  toolLoads.set(key, promise);
  try { return await promise; } finally { toolLoads.delete(key); }
}

async function loadFullText(msg) {
  if (!msg?.deferredText) return msg;
  const conv = state.conv;
  const { message } = await api(`/api/conversations/${conv.id}/messages/${msg.id}`, { signal: conversationReads.current?.signal });
  if (state.conv?.id !== conv.id) throw new DOMException('Conversation changed', 'AbortError');
  const index = state.conv.messages.findIndex((m) => m.id === msg.id);
  if (index >= 0) state.conv.messages[index] = message;
  return message;
}

function pickFiles() {
  if (state.attachments.length >= 8) { toast('一次最多 8 个附件'); return; }
  ui.fileInput.click();
}

function setComposer(text) {
  ui.input.value = text;
  autosize();
  ui.input.focus();
  ui.input.setSelectionRange(text.length, text.length);
  ui.input.dispatchEvent(new Event('input'));
}

/* ---------- one composer per chat ---------- */

/** The draft slot of a chat, or of the new-chat page of a project (or of no project). */
const draftKey = (conv) => (conv?.id ? `c:${conv.id}` : `new:${(conv ? conv.projectId : state.draftProject) || ''}`);
const composerKey = () => draftKey(state.conv);
let composerLoaded = false; // until the first chat is shown, the empty composer is no one's draft

/** Keeps what is in the composer under `key` (the shown chat by default) before switching away. */
function saveComposer(key = composerKey()) {
  if (!composerLoaded) return;
  const extra = state.attachments.length || state.askMode !== 'add'
    ? { attachments: state.attachments, askMode: state.askMode } : null;
  drafts.set(key, ui.input.value, extra);
}

/** Shows the shown chat's own draft (empty for a chat without one). */
function loadComposer() {
  composerLoaded = true;
  const d = drafts.get(composerKey());
  ui.input.value = d?.text || '';
  state.attachments = d?.attachments || [];
  state.askMode = d?.askMode || 'add';
  setError(ui.composerError, '');
  renderAttachments();
  autosize();
}

/** A failed send whose chat is no longer shown: its text goes back to that chat's draft. */
function stashDraft(conv, text, attachments = []) {
  const key = draftKey(conv);
  if (drafts.get(key)) { for (const a of attachments) if (a.url) URL.revokeObjectURL(a.url); return; }
  drafts.set(key, text, attachments.length ? { attachments, askMode: 'add' } : null);
}

function renderMessages() {
  const box = ui.messages;
  const focusKey = document.activeElement?.dataset?.focusKey;
  box.replaceChildren();
  if (state.loading) {
    box.append(emptyState('加载对话中…', ''));
    return;
  }
  const fullPath = visiblePath();
  const path = fullPath.filter((m) => !m.deferred);
  if (!state.conv || path.length === 0) {
    const project = currentProject();
    if (project) {
      box.append(emptyState(`项目：${project.name}`, project.remote
        ? `项目文件在 ${project.remote.machine || '远程机器'} 的 ${project.remote.display}，Claude 会通过 SSH 操作它们${project.remote.online === false ? '（这台电脑现在离线）' : ''}。同一项目的对话共用服务器上 ${project.dir} 里的 CLAUDE.md 和记忆；右侧“文件”面板显示远程目录。`
        : `这个对话在项目目录 ${project.dir} 中运行，和同一项目的其他对话共用这里的文件、CLAUDE.md 和记忆。Claude 写的文档可以在右侧“文件”面板里预览。`));
    } else {
      const wrap = emptyState('有什么可以帮忙的？', '发送文字、图片或文件开始对话；也可以直接问我平台功能或让我帮你定制界面。');
      const nudge = buildBehaviorNudge();
      wrap.append(...(nudge ? [nudge] : []), buildEmptyStarters());
      box.append(wrap);
    }
    return;
  }
  // Long chats: only the newest messages are built; older ones on demand (scroll up / button).
  // The message being edited always stays in the window.
  const editIdx = state.editing ? path.findIndex((m) => m.id === state.editing) : -1;
  let start = Math.max(0, path.length - state.renderCount);
  if (editIdx >= 0 && editIdx < start) start = editIdx;
  earlierObserver.disconnect();
  const remaining = fullPath.length - path.length + start;
  if (remaining > 0) {
    const more = el('button', 'load-earlier', state.loadingEarlier ? '加载更早的消息…' : `显示更早的消息（还有 ${remaining} 条）`);
    more.type = 'button';
    more.disabled = state.loadingEarlier;
    more.addEventListener('click', loadEarlier);
    box.append(more);
    earlierObserver.observe(more);
  }
  let day = '';
  for (const msg of path.slice(start)) {
    if (dayKey(msg.createdAt) && dayKey(msg.createdAt) !== day) {
      day = dayKey(msg.createdAt);
      const divider = el('div', 'day-divider');
      divider.append(el('span', '', dayLabel(msg.createdAt)));
      divider.setAttribute('role', 'separator');
      box.append(divider);
    }
    const node = el('article', `msg msg-${msg.role}`);
    node.dataset.id = msg.id;
    fillMessage(node, msg);
    box.append(node);
  }
  if (focusKey) box.querySelector(`[data-focus-key="${focusKey}"]`)?.focus();
}

/** Renders one more page above, keeping what the reader is looking at in place. */
async function loadEarlier() {
  if (state.loadingEarlier || state.loading || !state.conv) return;
  const conv = state.conv;
  const request = historyReads.begin();
  state.loadingEarlier = true;
  state.historyFailed = false;
  const button = ui.messages.querySelector('.load-earlier');
  if (button) { button.disabled = true; button.textContent = '加载更早的消息…'; }
  const s = ui.scroller;
  const fromBottom = s.scrollHeight - s.scrollTop;
  const loaded = visiblePath().filter((m) => !m.deferred);
  try {
    if (loaded.length <= state.renderCount && loaded[0]?.parentId) {
      const { conversation } = await api(`/api/conversations/${conv.id}?view=window&leaf=${conv.leafId}&before=${loaded[0].id}`, { signal: request.signal });
      if (!request.current() || state.conv?.id !== conv.id || state.conv.leafId !== conv.leafId) return;
      state.conv = mergeWindow(state.conv, conversation);
    }
    state.renderCount += MSG_PAGE;
  } catch (err) {
    if (request.current() && err.name !== 'AbortError' && err.status !== 401) {
      state.historyFailed = true;
      toast(err.message);
    }
  } finally {
    if (request.current() && state.conv?.id === conv.id) {
      state.loadingEarlier = false;
      renderMessages();
      s.scrollTop = s.scrollHeight - fromBottom;
    }
  }
}

// Fires when the "earlier" button nears the top of the viewport, but not on the initial
// render (which scrolls to the bottom), so opening a chat never cascades through history.
const earlierObserver = new IntersectionObserver((entries) => {
  if (entries.some((e) => e.isIntersecting) && !state.stick && !state.historyFailed) loadEarlier();
}, { root: ui.scroller, rootMargin: '300px 0px 0px 0px' });

function emptyState(title, hint) {
  const wrap = el('div', 'empty');
  wrap.append(el('p', 'empty-title', title));
  if (hint) wrap.append(el('p', 'empty-hint', hint));
  return wrap;
}

function fillMessage(node, msg) {
  const focusKey = node.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
  node.replaceChildren();
  node.append(el('h2', 'sr-only', msg.role === 'user' ? '你说' : '助理回复'));
  if (msg.role === 'user') fillUser(node, msg);
  else fillAssistant(node, msg);
  if (focusKey) node.querySelector(`[data-focus-key="${focusKey}"]`)?.focus();
}

const textOf = (msg) => msg.parts.filter((p) => p.type === 'text').map((p) => p.text || '').join('\n\n');

function formatSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function attachmentView(a) {
  if (a.image) {
    const link = el('a');
    link.href = `/api/uploads/${a.id}`;
    link.target = '_blank';
    link.rel = 'noopener';
    link.dataset.view = a.name;
    const img = el('img');
    img.src = `/api/uploads/${a.id}`;
    img.alt = a.name;
    img.loading = 'lazy';
    link.append(img);
    return link;
  }
  const chip = el('a', 'file-chip');
  chip.href = `/api/uploads/${a.id}`;
  // Opens in the reader (PDF, Word, Excel, PPT, media…); the reader has the download button.
  chip.dataset.upload = a.id;
  chip.dataset.name = a.name;
  chip.title = `在网页中打开 ${a.name}`;
  chip.append(icon('file', 18), el('span', 'file-chip-name', a.name), el('span', 'file-chip-size', formatSize(a.size)));
  return chip;
}

/* ---------- images in replies ---------- */

// Web images the owner tapped to load (when 外链图片 is set to 点击后显示).
const revealed = new Set();
// <img> nodes per message, reused while a reply streams so its images do not reload or flicker.
const imageNodes = new Map();

/**
 * Where an image of a reply or a Markdown file loads from: the copy saved when the reply
 * ended, the web (through the server's proxy), or a path on the host (relative ones against
 * `resolveLocal`, i.e. the chat's directory or the Markdown file's).
 */
function imageTarget(srcText, { media = null, resolveLocal }) {
  const src = String(srcText || '').trim();
  if (media?.[src]) return { url: `/api/uploads/${encodeURIComponent(media[src].id)}` };
  if (isDataImage(src)) return { url: src.replace(/\s+/g, '') };
  if (/^https?:\/\//i.test(src)) {
    const url = remoteImageUrl(src);
    return { url, remote: true, deferred: state.prefs?.remoteImages === 'click' && !revealed.has(url) };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) && !/^file:\/\//i.test(src)) return { url: null };
  return { url: resolveLocal(src) };
}

const chatFileUrl = (path) => `/api/files/raw?path=${encodeURIComponent(path)}${state.conv?.id ? `&conv=${encodeURIComponent(state.conv.id)}` : ''}`;

function replyMarkdownOptions(msg) {
  let cache = imageNodes.get(msg.id);
  if (!cache) { cache = new Map(); imageNodes.set(msg.id, cache); }
  const used = new Set();
  return {
    image(tok, block) {
      const t = imageTarget(tok.src, { media: msg.media, resolveLocal: chatFileUrl });
      const key = `${block ? 'b' : 'i'}|${t.url}|${t.deferred ? 1 : 0}`;
      const hit = cache.get(key);
      if (hit && !used.has(key)) { used.add(key); return hit.replacement || hit; }
      const node = mdImage({ ...t, alt: tok.alt, title: tok.title, block, src: tok.src });
      if (!used.has(key)) { cache.set(key, node); used.add(key); }
      return node;
    },
    highlight: (code, lang) => highlight(document, code, lang),
    fileLink(path, label) {
      const a = el('a', 'path-link file-link', label || path);
      a.href = chatFileUrl(path);
      a.dataset.path = path;
      a.title = `在网页中打开 ${path}`;
      return a;
    },
  };
}

/** For Markdown files in the reader: relative images resolve against the file's own folder. */
function readerImage(tok, block, src) {
  const t = imageTarget(tok.src, { resolveLocal: (p) => src.resolve(p)?.raw() || null });
  return mdImage({ ...t, alt: tok.alt, title: tok.title, block, src: tok.src });
}

/** A file Claude showed with assistant-media show_file. */
function shownFile(part) {
  const fig = el('figure', `shown-file${part.attachment?.image ? ' image' : ''}`);
  fig.append(attachmentView(part.attachment));
  if (part.caption) fig.append(el('figcaption', '', part.caption));
  return fig;
}

/** Full-screen image viewer; `list` ({ src, name }) adds previous/next (buttons, ←/→, swipe). */
const gallery = { list: [], index: 0 };
function openViewer(src, name, list = null, index = 0) {
  gallery.list = list && list.length > 1 ? list : [{ src, name }];
  gallery.index = list && list.length > 1 ? Math.max(0, index) : 0;
  showViewerImage();
  const dlg = $('image-viewer');
  if (!dlg.open) dlg.showModal();
}
function showViewerImage() {
  const { src, name } = gallery.list[gallery.index];
  $('viewer-img').src = src;
  $('viewer-img').alt = name || '';
  $('viewer-name').textContent = name || '';
  $('viewer-open').href = src;
  const many = gallery.list.length > 1;
  $('viewer-prev').hidden = !many;
  $('viewer-next').hidden = !many;
  $('viewer-count').hidden = !many;
  $('viewer-count').textContent = `${gallery.index + 1} / ${gallery.list.length}`;
}
function stepViewer(d) {
  if (gallery.list.length < 2) return;
  gallery.index = (gallery.index + d + gallery.list.length) % gallery.list.length;
  showViewerImage();
}
/** Every zoomable image in a container, for the viewer's previous/next. */
function galleryOf(root, link) {
  const all = [...root.querySelectorAll('a[data-view]')].filter((a) => a.querySelector('img'));
  return { list: all.map((a) => ({ src: a.href, name: a.dataset.view })), index: Math.max(0, all.indexOf(link)) };
}

function branchNav(msg) {
  const sibs = childrenOf(msg.parentId);
  if (sibs.length < 2) return null;
  const i = sibs.findIndex((s) => s.id === msg.id);
  const nav = el('span', 'branch-nav');
  const prev = iconButton('chevron-left', '上一个版本');
  prev.dataset.action = 'branch';
  prev.dataset.dir = '-1';
  prev.dataset.id = msg.id;
  prev.dataset.focusKey = `${msg.id}-prev`;
  prev.disabled = i === 0;
  const next = iconButton('chevron-right', '下一个版本');
  next.dataset.action = 'branch';
  next.dataset.dir = '1';
  next.dataset.id = msg.id;
  next.dataset.focusKey = `${msg.id}-next`;
  next.disabled = i === sibs.length - 1;
  const label = el('span', '', `${i + 1} / ${sibs.length}`);
  label.setAttribute('aria-label', `第 ${i + 1} 个版本，共 ${sibs.length} 个`);
  nav.append(prev, label, next);
  return nav;
}

function fillUser(node, msg) {
  if (msg.attachments?.length) {
    const box = el('div', 'user-attach');
    for (const a of msg.attachments) box.append(attachmentView(a));
    node.append(box);
  }
  if (state.editing === msg.id) {
    node.append(editBox(msg));
    return;
  }
  const text = textOf(msg);
  if (text) node.append(el('div', 'bubble', text));
  if (msg.status === 'sending') {
    node.classList.add('sending');
    node.append(el('div', 'msg-sending', '发送中…'));
    return;
  }
  const actions = el('div', 'msg-actions');
  const copy = iconButton('copy', '复制');
  copy.dataset.action = 'copy-msg';
  copy.dataset.id = msg.id;
  actions.append(copy);
  if (!isLive() && canBranchFrom(msg.parentId)) {
    const edit = iconButton('edit', '编辑消息');
    edit.dataset.action = 'edit';
    edit.dataset.id = msg.id;
    edit.dataset.focusKey = `${msg.id}-edit`;
    actions.append(edit);
  }
  const nav = branchNav(msg);
  if (nav) actions.append(nav);
  const time = timeStamp(msg.createdAt);
  if (time) actions.append(time);
  node.append(actions);
}

function editBox(msg) {
  const box = el('div', 'edit-box');
  const ta = el('textarea');
  ta.value = textOf(msg);
  ta.setAttribute('aria-label', '编辑消息');
  ta.dataset.focusKey = `${msg.id}-editing`;
  const resize = () => { ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight, window.innerHeight * 0.5)}px`; };
  ta.addEventListener('input', resize);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { state.editing = null; render(); }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && !coarse.matches) {
      e.preventDefault();
      submitEdit(msg, ta.value);
    }
  });
  const actions = el('div', 'edit-actions');
  actions.append(el('span', 'edit-note', '发送后会生成新的分支，原消息仍可切换查看'));
  const cancel = el('button', 'btn btn-ghost btn-sm', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', () => { state.editing = null; render(); });
  const ok = el('button', 'btn btn-primary btn-sm', '发送');
  ok.type = 'button';
  ok.addEventListener('click', () => submitEdit(msg, ta.value));
  actions.append(cancel, ok);
  box.append(ta, actions);
  requestAnimationFrame(() => { resize(); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); });
  return box;
}

function modelBadge(msg) {
  const used = msg.modelUsed;
  const reqRt = msg.requested ? runtimeIdOf(msg.requested) : currentRuntime();
  const want = msg.requested?.model ? findModel(msg.requested.model, reqRt) : null;
  const usedInfo = used ? modelByResolved(used) : null;
  const name = usedInfo?.displayName || used || (want ? (want.value === 'default' ? '默认模型' : want.displayName) : '');
  if (!name) return null;
  const effVal = msg.requested?.effort || want?.inferredEffort || usedInfo?.inferredEffort || '';
  const effort = effVal ? ` · ${EFFORT_LABEL[effVal] || effVal}` : '';
  const stripEff = (s) => String(s || '').replace(/-(low|medium|high|xhigh|max)$/, '');
  const sameGemini = (msg.provider === 'gemini' || msg.requested?.provider === 'gemini')
    && want && (want.value.includes('orchestrator') || stripEff(want.resolvedModel) === stripEff(used));
  const mismatch = Boolean(used && want && want.resolvedModel !== used && !sameGemini);
  const b = el('span', `model-badge${mismatch ? ' mismatch' : ''}`, `${name}${effort}${mismatch ? '（与所选不同）' : ''}`);
  b.title = used ? `运行时报告的模型：${used}` : '等待运行时确认模型';
  return b;
}

const fmtTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n ?? '—'));

function compactNote(part) {
  const p = el('p', `compact-note ${part.state}`);
  p.append(icon('collapse', 16));
  let text = '正在压缩上下文…';
  if (part.state === 'failed') text = '压缩上下文失败，上下文保持不变';
  else if (part.state === 'done') {
    const label = part.trigger === 'auto' ? '上下文接近上限，已自动压缩' : '上下文已压缩';
    text = part.preTokens !== null && part.postTokens !== null ? `${label}：${fmtTokens(part.preTokens)} → ${fmtTokens(part.postTokens)} tokens` : label;
  }
  p.append(el('span', '', text));
  return p;
}

/** Sends a CLI slash command as the next message on the current branch. */
function sendCommand(text) {
  if (!state.conv?.id) { toast('当前对话还没有内容'); return; }
  if (isLive() || state.sending) { toast('请等这条回复结束'); return; }
  ui.input.value = text;
  autosize();
  send();
}

// The streaming reply's text parts as built last time: only the part still growing is rebuilt.
const liveText = { msgId: null, media: null, parts: [] };

/** One text part of a reply as Markdown (reused while a reply streams and the text is the same). */
function textNode(msg, i, text, mdOpts, live) {
  const build = () => {
    const div = el('div', 'md');
    div.append(renderMarkdown(text, document, mdOpts));
    linkPaths(div);
    return div;
  };
  if (!live) {
    if (liveText.msgId === msg.id) liveText.msgId = null;
    return build();
  }
  if (liveText.msgId !== msg.id || liveText.media !== msg.media) Object.assign(liveText, { msgId: msg.id, media: msg.media, parts: [] });
  const hit = liveText.parts[i];
  if (hit?.text === text) return hit.node;
  const node = build();
  liveText.parts[i] = { text, node };
  return node;
}

function fillAssistant(node, msg) {
  const body = el('div', 'msg-body');
  const mdOpts = replyMarkdownOptions(msg);
  let tools = [];
  const flushTools = (running) => {
    if (!tools.length) return;
    body.append(activityBlock(tools, running, msg.id));
    tools = [];
  };
  const live = msg.status === 'running' || msg.status === 'stopping';
  msg.parts.forEach((part, i) => {
    if (part.type === 'tool' && isQuietTool(part.name)) return;
    if (part.type === 'tool' && isHelpTool(part.name)) {
      flushTools(false);
      body.append(handoffCard(part, msg));
      return;
    }
    if (part.type === 'tool') { tools.push(part); return; }
    flushTools(live && i === msg.parts.length);
    if (part.type === 'text') {
      body.append(textNode(msg, i, part.text, mdOpts, live));
    } else if (part.type === 'approval') {
      body.append(renderApproval(part, msg));
    } else if (part.type === 'notice') {
      body.append(el('p', 'notice', part.text));
    } else if (part.type === 'compact') {
      body.append(compactNote(part));
    } else if (part.type === 'file' && part.attachment) {
      body.append(shownFile(part));
    } else if (part.type === 'followup') {
      body.append(followupView(part, { rt: runtimeInfo(currentRuntime()), attachmentView }));
    }
  });
  flushTools(live);
  if (msg.deferredText) {
    const more = el('button', 'link-btn', '展开完整回复');
    more.type = 'button';
    more.addEventListener('click', async () => {
      more.disabled = true;
      more.textContent = '加载完整回复…';
      try { const full = await loadFullText(msg); fillMessage(node, full); }
      catch (err) {
        if (err.name !== 'AbortError' && err.status !== 401) toast(err.message);
        more.disabled = false; more.textContent = '展开完整回复';
      }
    });
    body.append(more);
  }
  const msgRt = runtimeInfo(currentRuntime());
  for (const q of msg.queued || []) body.append(followupView(q, { queued: true, msg, rt: msgRt, attachmentView }));
  node.append(body);

  const status = renderStatus(msg);
  if (status) node.append(status);
  if (live) return;
  const actions = el('div', 'msg-actions');
  const copy = iconButton('copy', '复制回复');
  copy.dataset.action = 'copy-msg';
  copy.dataset.id = msg.id;
  actions.append(copy);
  const parent = byId().get(msg.parentId);
  if (parent && canBranchFrom(parent.parentId) && !isLive()) {
    const regen = iconButton('refresh', '重新生成');
    regen.dataset.action = 'regenerate';
    regen.dataset.id = msg.id;
    regen.dataset.focusKey = `${msg.id}-regen`;
    actions.append(regen);
  }
  const nav = branchNav(msg);
  if (nav) actions.append(nav);
  const badge = modelBadge(msg);
  if (badge) actions.append(badge);
  const time = replyTime(msg);
  if (time) actions.append(time);
  node.append(actions);
}

/** Inline code that names a file becomes a link into the file panel. */
function linkPaths(root) {
  for (const code of root.querySelectorAll('code')) {
    if (code.closest('pre') || !looksLikePath(code.textContent)) continue;
    markPath(code, code.textContent);
  }
}
function markPath(node, path) {
  node.classList.add('path-link');
  node.dataset.path = path;
  node.tabIndex = 0;
  node.setAttribute('role', 'link');
  node.title = '在文件面板中打开';
}

function handoffCard(part, msg) {
  const snap = browserSnapshot();
  const live = msg.status === 'running' || msg.status === 'stopping';
  const pending = live && snap.help?.convId === state.conv?.id;
  const box = el('div', `handoff${pending ? ' pending' : ''}`);
  box.setAttribute('role', 'group');
  const head = el('p', 'handoff-head');
  const kind = /登录|扫码|login/i.test(part.summary || '') ? 'login' : (snap.help?.kind || 'other');
  head.append(icon('hand', 18), el('span', '', pending ? `需要你在浏览器中${helpKindLabel(snap.help.kind)}` : `助理请求过你的协助（${helpKindLabel(kind)}）`));
  box.append(head);
  box.append(el('p', 'handoff-reason', (pending ? snap.help.reason : part.summary) || '需要你在浏览器中操作'));
  if (pending && snap.help.details) box.append(el('p', 'handoff-sub', snap.help.details));
  if (pending) {
    box.append(el('p', 'handoff-sub', snap.mode === 'human'
      ? '你正在操作。完成后在浏览器面板点“交还给助理”。'
      : '助理已暂停。打开浏览器面板，点“开始操作”，即可扫码、输入或点击。'));
    const b = el('button', 'btn btn-primary btn-sm', snap.mode === 'human' ? '回到浏览器' : '打开浏览器');
    b.type = 'button';
    b.dataset.action = 'open-browser';
    b.dataset.focusKey = `${part.id}-open`;
    box.append(b);
  } else {
    box.append(el('p', 'handoff-state', live ? '已交还，助理正在核实并继续。' : (part.state === 'error' ? '这次协助请求没有完成。' : '已处理。')));
  }
  return box;
}

function activityBlock(tools, running, messageId) {
  const det = el('details', `activity${running ? ' running' : ''}`);
  const sum = el('summary');
  const last = tools[tools.length - 1];
  const active = tools.filter((t) => t.state === 'running');
  const failed = tools.filter((t) => t.state === 'error').length;
  let text;
  if (active.length) text = `${toolLabel(active[active.length - 1].name)}${active[active.length - 1].summary ? `：${active[active.length - 1].summary}` : ''}`;
  else text = `已完成 ${tools.length} 个操作${failed ? `（${failed} 个失败）` : ''}`;
  if (!active.length && tools.length === 1) text = `${toolLabel(last.name)}${last.summary ? `：${last.summary}` : ''}${failed ? '（失败）' : ''}`;
  sum.append(icon('tool', 16), el('span', 'activity-text', text));
  const chev = icon('chevron-down', 16);
  chev.classList.add('chev');
  sum.append(chev);
  det.append(sum);
  let built = false;
  const build = () => {
  if (built) return;
  built = true;
  const ul = el('ul', 'tool-list');
  for (const t of tools) {
    const li = el('li', `tool-li tool-${t.state}`);
    const row = el('div', 'tool-row');
    row.append(el('span', 'tool-label', toolLabel(t.name)));
    const summaryNode = el('span', 'tool-summary', t.summary || '');
    if (PATH_TOOLS.has(t.name) && t.summary && !t.summary.endsWith('…')) markPath(summaryNode, t.summary);
    row.append(summaryNode);
    row.append(el('span', 'tool-state', { running: '进行中', done: '完成', error: '失败' }[t.state] || ''));
    li.append(row);
    const details = el('details', 'tool-lazy-detail');
    details.append(el('summary', '', '查看详情'));
    const content = el('div');
    details.append(content);
    let loaded = false;
    let loading = false;
    const populate = async () => {
      if (loaded || loading || !details.open) return;
      loading = true;
      content.textContent = '加载详情…';
      try {
        const part = t.deferredDetail ? await loadToolDetail(messageId, t.id) : t;
        content.replaceChildren();
        if (part.detail) content.append(el('pre', 'tool-detail', part.detail));
        if (part.output) content.append(el('pre', 'tool-output', part.output.length > 2000 ? `${part.output.slice(0, 2000)}\n…` : part.output));
        if (!part.detail && !part.output) content.append(el('p', '', '没有更多详情'));
        loaded = true;
      } catch (err) {
        content.textContent = err.name === 'AbortError' ? '加载已取消' : '加载失败';
        const retry = el('button', 'link-btn', '重试');
        retry.type = 'button'; retry.addEventListener('click', populate); content.append(retry);
      } finally { loading = false; }
    };
    details.addEventListener('toggle', populate);
    li.append(details);
    if (t.name === 'Bash') {
      const open = el('button', 'link-btn tool-open', '在终端面板查看');
      open.type = 'button';
      open.dataset.tool = t.id;
      li.append(open);
    }
    ul.append(li);
  }
  det.append(ul);
  };
  det.dataset.key = tools[0].id;
  if (openActivities.has(tools[0].id)) { det.open = true; build(); }
  det.addEventListener('toggle', () => {
    if (det.open) { openActivities.add(tools[0].id); build(); } else openActivities.delete(tools[0].id);
  });
  return det;
}
const openActivities = new Set();

function renderApproval(part, msg) {
  const box = el('div', `approval approval-${part.state}`);
  box.setAttribute('role', 'group');
  const titleId = `ap-${part.id}`;
  box.setAttribute('aria-labelledby', titleId);
  const head = el('p', 'approval-head');
  head.id = titleId;
  head.append(icon('shield', 18), el('span', '', part.state === 'pending' ? `需要你的授权：${toolLabel(part.tool)}` : `授权请求：${toolLabel(part.tool)}`));
  box.append(head);
  if (part.summary) box.append(el('p', 'approval-summary', part.summary));
  if (part.reason) box.append(el('p', 'approval-reason', `${part.safetyCheck ? 'Claude Code 安全检查（任何权限模式下都会询问）' : '原因'}：${part.reason}`));
  box.append(el('pre', 'approval-detail', part.detail || ''));
  if (part.state === 'pending' && msg.status === 'running') {
    const actions = el('div', 'approval-actions');
    const choices = [['allow', '允许', 'btn-primary']];
    if (part.canAllowForRun) choices.push(['allow_run', '本次回复内都允许', 'btn-ghost']);
    choices.push(['deny', '拒绝', 'btn-ghost']);
    for (const [decision, text, cls] of choices) {
      const b = el('button', `btn ${cls} btn-sm`, text);
      b.type = 'button';
      b.dataset.action = 'approve';
      b.dataset.decision = decision;
      b.dataset.approval = part.id;
      b.dataset.focusKey = `${part.id}-${decision}`;
      actions.append(b);
    }
    box.append(actions);
  } else {
    box.append(el('p', 'approval-state', { allowed: '已允许', allowed_run: '已允许（本次回复内不再询问同类操作）', denied: '已拒绝', expired: '已失效，未执行', pending: '已失效，未执行' }[part.state] || ''));
  }
  return box;
}

function renderStatus(msg) {
  const p = el('div', `msg-status status-${msg.status}`);
  const waiting = msg.parts.some((x) => x.type === 'approval' && x.state === 'pending');
  switch (msg.status) {
    case 'running':
      if (waiting) { p.textContent = '等待你的授权…'; break; }
      if (browserSnapshot().help?.convId === state.conv?.id) { p.textContent = '等待你在浏览器中操作…'; break; }
      if (msg.background) { p.textContent = `等待 ${msg.background} 个后台任务 · 可以继续发消息`; break; }
      if (msg.parts.length) return null;
      p.append(thinkingDots(), el('span', 'sr-only', '正在思考'));
      break;
    case 'stopping': p.textContent = '正在停止…'; break;
    case 'stopped': p.textContent = '已停止生成'; break;
    case 'error': {
      p.setAttribute('role', 'alert');
      p.append(el('span', '', `出错了：${msg.error || '未知错误'}`));
      const parent = byId().get(msg.parentId);
      if (parent && canBranchFrom(parent.parentId) && !isLive()) {
        const retry = el('button', 'btn btn-ghost btn-sm', '重试');
        retry.type = 'button';
        retry.dataset.action = 'regenerate';
        retry.dataset.id = msg.id;
        p.append(retry);
      }
      break;
    }
    case 'interrupted': p.textContent = msg.error || '这条回复已中断'; break;
    default: return null;
  }
  return p;
}

function thinkingDots() {
  const d = el('span', 'thinking');
  d.append(el('i'), el('i'), el('i'));
  return d;
}

/* ================= actions ================= */

function selBody() {
  const sel = currentSel();
  return { runtime: sel.runtime || undefined, model: sel.model, effort: sel.effort || undefined };
}

async function ensureConversation() {
  if (state.conv) return state.conv.id;
  const sel = currentSel();
  const { conversation } = await api('/api/conversations', {
    method: 'POST', body: { runtime: sel.runtime || undefined, model: sel.model, effort: sel.effort || undefined, projectId: state.draftProject || undefined },
  });
  state.conv = { ...conversation, messages: [], leafId: null, run: null };
  history.replaceState(null, '', `#${conversation.id}`);
  return conversation.id;
}

function afterStart(res) {
  state.askMode = 'add';
  state.conv.leafId = res.leafId;
  state.run = { id: res.run.id, messageId: res.run.messageId };
  const req = res.assistantMessage.requested;
  state.conv.settings = { provider: req.provider, account: req.account ?? null, ...machineOf(req), model: req.model, effort: req.effort || null };
  renderKeepingPlace();
  openStream(res.run.id, res.run.seq);
  refreshList();
}

const localId = () => `local-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Puts the text back into an empty composer after a failed send (never over newer typing). */
function restoreComposer(text, attachments = []) {
  if (ui.input.value.trim() || state.attachments.length) {
    for (const a of attachments) if (a.url) URL.revokeObjectURL(a.url);
    return false;
  }
  ui.input.value = text;
  state.attachments = attachments;
  renderAttachments();
  autosize();
  return true;
}

/**
 * Sends the composer. The message shows at once (marked 发送中) and the composer clears; if the
 * request fails both come back with the reason. A new chat is created by the same request.
 * While a reply runs the text joins it (补充) or goes to a side question (提问, or /btw …).
 */
async function send(extra = {}) {
  const text = ui.input.value.trim();
  const ready = state.attachments.filter((a) => a.status === 'ready');
  if ((!text && !ready.length) || state.sending) return;
  if (state.attachments.some((a) => a.status === 'uploading')) { setError(ui.composerError, '附件还在上传，请稍候'); return; }
  setError(ui.composerError, '');
  const btw = text.match(/^\/btw(?:\s+([\s\S]*))?$/);
  if (btw || (isLive() && state.askMode === 'ask')) {
    const question = btw ? (btw[1] || '').trim() : text;
    if (!question) { setError(ui.composerError, '用法：/btw 你的问题'); return; }
    if (ready.length) { setError(ui.composerError, '旁路提问不能带附件'); return; }
    if (runtimeInfo(currentRuntime())?.features?.btw === false) {
      setError(ui.composerError, '当前服务不支持旁路提问，请直接发送普通消息');
      return;
    }
    // Answered in the 提问 panel, never in the transcript; the composer is free again.
    ui.input.value = '';
    saveComposer();
    autosize();
    askSide(question);
    return;
  }
  if (isLive()) { sendFollowup(text, ready); return; }
  state.sending = true;
  const saved = { text: ui.input.value, attachments: state.attachments.slice() };
  const draft = !state.conv;
  if (draft) {
    state.conv = {
      id: null, title: '', messages: [], leafId: null, settings: null, projectId: state.draftProject, btw: [], pending: true,
    };
  }
  const conv = state.conv;
  const path = visiblePath();
  const parentId = path.length ? path[path.length - 1].id : null;
  const temp = {
    id: localId(), role: 'user', parentId, createdAt: new Date().toISOString(), status: 'sending',
    parts: [{ type: 'text', text }], attachments: ready.map((a) => ({ id: a.id, name: a.name, type: a.type, size: a.size, image: a.image })),
  };
  const prevLeaf = conv.leafId;
  conv.messages.push(temp);
  conv.leafId = temp.id;
  ui.input.value = '';
  state.attachments = [];
  drafts.delete(draftKey(conv));
  renderAttachments();
  autosize();
  renderKeepingPlace();
  let retryOffline = false;
  try {
    const attachments = ready.map((a) => a.id);
    let res;
    if (draft) {
      res = await api('/api/conversations', {
        method: 'POST', body: { ...selBody(), projectId: conv.projectId || undefined, message: { text, attachments }, ...extra },
      });
      Object.assign(conv, res.conversation, { pending: false });
      if (state.conv === conv) history.replaceState(null, '', `#${conv.id}`);
    } else {
      res = await api(`/api/conversations/${conv.id}/messages`, {
        method: 'POST', body: { text, parentId, attachments, ...selBody(), ...extra },
      });
    }
    conv.messages = conv.messages.filter((m) => m !== temp);
    conv.messages.push(res.userMessage, res.assistantMessage);
    for (const a of saved.attachments) if (a.url) URL.revokeObjectURL(a.url);
    if (state.conv !== conv) { refreshList(); return; }
    if (!conv.title) conv.title = (text || ready[0]?.name || '').slice(0, 40);
    afterStart(res);
  } catch (err) {
    conv.messages = conv.messages.filter((m) => m !== temp);
    conv.leafId = prevLeaf;
    if (state.conv !== conv) { stashDraft(conv, saved.text, saved.attachments); return; }
    if (draft) state.conv = null;
    const restored = restoreComposer(saved.text, saved.attachments);
    render();
    if (err.status === 409 && err.data?.remoteOffline && restored) retryOffline = `${err.data.machine || '这台电脑'} `;
    else if (err.status !== 401) setError(ui.composerError, `发送失败：${err.message}${restored ? '。内容已放回输入框，可以重试' : ''}`);
  } finally {
    state.sending = false;
    updateChrome();
  }
  // The project's computer is offline: ask before sending anyway (Claude is told so).
  if (retryOffline && await confirmDialog('远程机器离线', `${retryOffline}当前离线，Claude 无法访问项目文件。仍然发送吗？发送后会告诉 Claude 这台电脑离线，不让它反复尝试连接。`, '仍然发送', false)) send({ ignoreOffline: true });
}

/** Adds to the running reply; Claude Code picks it up after the step it is on. */
async function sendFollowup(text, ready) {
  const conv = state.conv;
  const msgId = state.run.messageId;
  const saved = { text: ui.input.value, attachments: state.attachments.slice() };
  const temp = {
    id: localId(), text, createdAt: new Date().toISOString(), sending: true,
    attachments: ready.map((a) => ({ id: a.id, name: a.name, type: a.type, size: a.size, image: a.image })),
  };
  const msg = byId().get(msgId);
  if (msg) { msg.queued = [...(msg.queued || []), temp]; scheduleMessageRender(msg); }
  ui.input.value = '';
  state.attachments = [];
  drafts.delete(draftKey(conv));
  renderAttachments();
  autosize();
  state.sending = true;
  updateChrome();
  try {
    const { followup } = await api(`/api/conversations/${conv.id}/followups`, {
      method: 'POST', body: { text, attachments: ready.map((a) => a.id) },
    });
    for (const a of saved.attachments) if (a.url) URL.revokeObjectURL(a.url);
    // The stream usually reports it too; whichever comes first shows it.
    const m = conv.messages.find((x) => x.id === msgId);
    if (m) {
      m.queued = (m.queued || []).filter((q) => q !== temp);
      if (!m.queued.some((q) => q.id === followup.id) && !m.parts.some((p) => p.id === followup.id)) m.queued.push(followup);
      if (state.conv === conv) scheduleMessageRender(m);
    }
  } catch (err) {
    const m = conv.messages.find((x) => x.id === msgId);
    if (m) m.queued = (m.queued || []).filter((q) => q !== temp);
    if (state.conv?.id !== conv.id) { stashDraft(conv, saved.text, saved.attachments); return; }
    if (m && state.conv === conv) scheduleMessageRender(m);
    const restored = restoreComposer(saved.text, saved.attachments);
    if (err.status === 409 && err.message === '这条回复已经结束，请直接发送') {
      // A definite rejection, not a transport failure. Refresh the route, never replay the POST.
      await reloadCurrent();
      if (state.conv?.id === conv.id) {
        const reason = isLive() ? '这条回复的输入已关闭，补充未送达。请等当前回复结束后发送。' : '上一条回复已结束，现在可以直接发送。';
        setError(ui.composerError, reason + (restored ? '内容已放回输入框。' : ''));
      }
      return;
    }
    if (err.status !== 401) setError(ui.composerError, `${err.message}${restored ? '（内容已放回输入框）' : ''}`);
  } finally {
    state.sending = false;
    updateChrome();
  }
}

const quoteLines = (text) => text.split('\n').map((l) => (l.trim() ? `> ${l}` : '>')).join('\n');

/** Appends a block (a quote, a side answer) to the composer, after what is already typed. */
function appendToComposer(block) {
  const cur = ui.input.value.replace(/\s+$/, '');
  ui.input.value = `${cur ? `${cur}\n\n` : ''}${block}\n`;
  autosize();
  ui.input.focus();
  const end = ui.input.value.length;
  ui.input.setSelectionRange(end, end);
  ui.input.scrollTop = ui.input.scrollHeight;
  ui.input.dispatchEvent(new Event('input'));
}

/** A side answer, pasted into the composer as background for the next message. */
function bringBtw(b) {
  appendToComposer(`（以下是刚才的一条旁路问答，供参考）\n${quoteLines(`问：${b.question}`)}\n>\n${quoteLines(`答：${b.answer}`)}`);
}

/* ---------- quoting a selection ---------- */

const quoteBtn = el('button', 'quote-btn');
quoteBtn.type = 'button';
quoteBtn.hidden = true;
quoteBtn.append(icon('quote', 16), el('span', '', '引用'));
quoteBtn.setAttribute('aria-label', '引用选中的内容到输入框');
let pendingQuote = null;
let quoteHide = null;
let selecting = false;

/** The selected text in the chat as a Markdown quote (code stays a code block), or null. */
function selectionQuote() {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const anc = node.nodeType === 1 ? node : node.parentElement;
  if (!anc || !ui.messages.contains(anc) || anc.closest('.edit-box, textarea, button')) return null;
  const raw = sel.toString().replace(/[​‎‏]/g, '');
  if (!raw.trim()) return null;
  const pre = anc.closest('pre');
  let text;
  if (pre) {
    const lang = pre.closest('.code-block')?.querySelector('.code-lang')?.textContent || '';
    const body = raw.replace(/^\n+|\s+$/g, '');
    const fence = body.includes('```') ? '````' : '```';
    text = `${fence}${lang && lang !== '代码' ? lang : ''}\n${body}\n${fence}`;
  } else {
    text = quoteLines(raw.trim().replace(/\n{3,}/g, '\n\n'));
  }
  return { text, rect: range.getBoundingClientRect() };
}

function placeQuoteBtn() {
  clearTimeout(quoteHide);
  const q = selecting ? null : selectionQuote();
  if (!q) {
    // A short grace period: on phones tapping the button can clear the selection first.
    quoteHide = setTimeout(() => { quoteBtn.hidden = true; pendingQuote = null; }, 300);
    return;
  }
  pendingQuote = q.text;
  quoteBtn.hidden = false;
  const w = quoteBtn.offsetWidth;
  const hgt = quoteBtn.offsetHeight;
  let left;
  let top;
  if (coarse.matches) {
    // Above the composer, away from the system's copy / select-all menu.
    const r = ui.composer.getBoundingClientRect();
    left = r.left + (r.width - w) / 2;
    top = r.top - hgt - 10;
  } else {
    const r = q.rect;
    left = r.left + (r.width - w) / 2;
    top = r.top - hgt - 8;
    if (top < 8) top = r.bottom + 8;
  }
  quoteBtn.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, left))}px`;
  quoteBtn.style.top = `${Math.max(8, top)}px`;
}

async function submitEdit(msg, value) {
  const text = value.trim();
  if (!text && !msg.attachments?.length) return;
  if (isLive()) return;
  try {
    const res = await api(`/api/conversations/${state.conv.id}/messages`, {
      method: 'POST', body: { text, parentId: msg.parentId, attachments: (msg.attachments || []).map((a) => a.id), ...selBody() },
    });
    state.editing = null;
    state.conv.messages.push(res.userMessage, res.assistantMessage);
    afterStart(res);
  } catch (err) {
    if (err.status !== 401) toast(err.message);
  }
}

async function regenerate(assistantId) {
  if (isLive()) return;
  const msg = byId().get(assistantId);
  try {
    const res = await api(`/api/conversations/${state.conv.id}/regenerate`, {
      method: 'POST', body: { userMessageId: msg.parentId, ...selBody() },
    });
    state.conv.messages.push(res.assistantMessage);
    afterStart(res);
  } catch (err) {
    if (err.status !== 401) toast(err.message);
  }
}

const steerCtrl = createSteerController({
  state, ui, api, toast, setError, localId, runMessage, selBody, afterStart,
  closeStream, reloadCurrent, restoreComposer, renderAttachments, autosize, updateChrome, drafts, draftKey,
});

async function decide(button) {
  const { approval, decision } = button.dataset;
  const group = button.closest('.approval-actions');
  group?.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try {
    await api(`/api/conversations/${state.conv.id}/approvals/${approval}`, { method: 'POST', body: { decision } });
  } catch (err) {
    if (err.status === 401) return;
    showBanner(err.message, 'error');
    reloadCurrent();
  }
}

async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    if (button) {
      button.replaceChildren(icon('check', 18));
      setTimeout(() => button.replaceChildren(icon('copy', 18)), 1500);
    }
    announce('已复制');
  } catch {
    toast('复制失败，请手动选择文本');
  }
}

async function copyCode(button) {
  const code = button.closest('.code-block')?.querySelector('code')?.textContent || '';
  try {
    await navigator.clipboard.writeText(code);
    button.textContent = '已复制';
  } catch {
    button.textContent = '复制失败';
  }
  setTimeout(() => { button.textContent = '复制'; }, 1500);
}

/* ================= attachments ================= */

let attKey = 0;
function addFiles(files) {
  for (const file of files) {
    if (state.attachments.length >= 8) { toast('一次最多 8 个附件'); break; }
    if (file.size > 50 * 1024 * 1024) { toast(`${file.name || '文件'} 超过 50 MB`); continue; }
    const a = {
      key: ++attKey, file, status: 'uploading', name: file.name || `粘贴的图片.${(file.type.split('/')[1] || 'png')}`,
      type: file.type, size: file.size, image: /^image\/(png|jpeg|gif|webp)$/.test(file.type),
    };
    if (a.image) a.url = URL.createObjectURL(file);
    state.attachments.push(a);
    upload(a);
  }
  renderAttachments();
}

/** Still wanted: in the composer, or parked in another chat's draft while it uploads. */
const attachmentKept = (a) => state.attachments.includes(a) || drafts.allExtras().some((d) => d.attachments?.includes(a));

async function upload(a) {
  try {
    const { attachment } = await api('/api/uploads', {
      method: 'POST', raw: a.file, headers: { 'Content-Type': a.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(a.name) },
    });
    if (!attachmentKept(a)) return;
    Object.assign(a, { status: 'ready', id: attachment.id, image: attachment.image });
  } catch (err) {
    if (!attachmentKept(a)) return;
    a.status = 'error';
    a.error = err.status === 413 ? '文件过大' : err.message;
  }
  renderAttachments();
}

function removeAttachment(key) {
  const i = state.attachments.findIndex((a) => a.key === key);
  if (i < 0) return;
  const [a] = state.attachments.splice(i, 1);
  if (a.url) URL.revokeObjectURL(a.url);
  renderAttachments();
  ui.input.focus();
}

function clearAttachments() {
  for (const a of state.attachments) if (a.url) URL.revokeObjectURL(a.url);
  state.attachments = [];
  renderAttachments();
}

function renderAttachments() {
  ui.attachList.replaceChildren();
  ui.attachList.hidden = !state.attachments.length;
  for (const a of state.attachments) {
    const item = el('div', `att${a.image && a.url ? ' image' : ''}${a.status === 'error' ? ' error' : ''}`);
    item.title = a.error ? `${a.name}：${a.error}` : a.name;
    if (a.image && a.url) {
      const img = el('img');
      img.src = a.url;
      img.alt = a.name;
      item.append(img);
    } else {
      const ic = el('span', 'att-icon');
      ic.append(icon('file', 18));
      const meta = el('span', 'att-meta');
      meta.append(el('span', 'att-name', a.name));
      meta.append(el('span', 'att-sub', a.status === 'error' ? a.error : (a.status === 'uploading' ? '上传中…' : formatSize(a.size))));
      item.append(ic, meta);
    }
    if (a.status === 'uploading' && a.image) item.append(el('span', 'att-progress', '上传中'));
    if (a.status === 'error' && a.image) item.append(el('span', 'att-progress', '失败'));
    const x = iconButton('x', `移除 ${a.name}`, 'att-x');
    x.addEventListener('click', () => removeAttachment(a.key));
    item.append(x);
    ui.attachList.append(item);
  }
  updateChrome();
}

/* ================= layout ================= */

const narrow = window.matchMedia('(max-width: 767px)');
const coarse = window.matchMedia('(pointer: coarse)');

function setDrawer(open) {
  document.body.classList.toggle('drawer-open', open);
  ui.scrim.hidden = !open;
  ui.menu.setAttribute('aria-expanded', String(open));
  if (open) ui.newChat.focus();
}

function toggleSidebar() {
  if (narrow.matches) { setDrawer(!document.body.classList.contains('drawer-open')); return; }
  const collapsed = document.body.classList.toggle('sb-collapsed');
  store.set('aw.sb', collapsed ? 'collapsed' : 'open');
  ui.menu.setAttribute('aria-expanded', String(!collapsed));
  (collapsed ? ui.menu : ui.sbCollapse).focus();
}

function autosize() {
  ui.input.style.height = 'auto';
  ui.input.style.height = `${Math.min(ui.input.scrollHeight, window.innerHeight * 0.4)}px`;
  updateChrome();
}

function newChat(projectId = null) {
  startDraft(projectId);
  if (narrow.matches) setDrawer(false);
}

/* ================= wiring ================= */

hydrateIcons();
applyTheme(getTheme());

ui.loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const password = ui.password.value;
  if (!password) { setError(ui.loginError, '请输入登录密钥'); return; }
  setError(ui.loginError, '');
  ui.loginSubmit.disabled = true;
  ui.loginSubmit.textContent = '登录中…';
  try {
    await api('/api/login', { method: 'POST', body: { password } });
    await showApp();
  } catch (err) {
    const wait = err.data?.retryAfterSec;
    setError(ui.loginError, err.status === 429 && wait ? `尝试次数过多，请 ${Math.ceil(wait / 60)} 分钟后再试` : err.message);
    ui.password.select();
  } finally {
    ui.loginSubmit.disabled = false;
    ui.loginSubmit.textContent = '登录';
  }
});

ui.composer.addEventListener('submit', (e) => { e.preventDefault(); send(); });
ui.composer.addEventListener('click', (e) => { if (e.target === ui.composer) ui.input.focus(); });
let draftTimer = null;
ui.input.addEventListener('input', () => {
  autosize();
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => saveComposer(), 400);
});
window.addEventListener('pagehide', () => { if (authed) saveComposer(); });
ui.input.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229 || coarse.matches) return;
  if ((e.metaKey || e.ctrlKey) && isLive() && state.askMode !== 'ask') {
    e.preventDefault();
    steerCtrl.steerNow({ includeComposer: true });
    return;
  }
  e.preventDefault();
  if (!ui.send.disabled) send();
});
ui.input.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return;
  e.preventDefault();
  addFiles(files);
});
ui.composer.addEventListener('dragover', (e) => {
  if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
  e.preventDefault();
  ui.composer.classList.add('dragover');
});
ui.composer.addEventListener('dragleave', () => ui.composer.classList.remove('dragover'));
ui.composer.addEventListener('drop', (e) => {
  ui.composer.classList.remove('dragover');
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  addFiles([...e.dataTransfer.files]);
});
ui.attachBtn.addEventListener('click', () => openPlusMenu(ui.attachBtn));
$('perm-chip').addEventListener('click', () => openSettings());
const doLogout = async () => {
  try { await api('/api/logout', { method: 'POST', body: {} }); } catch { /* already logged out */ }
  showLogin();
};
const askAiPrompt = (text) => {
  if (state.conv?.id || isLive()) newChat(null);
  setComposer(text);
  send();
};
initCenter({
  api, confirm: confirmDialog, isAuthed: () => authed, closeDrawer: () => { if (narrow.matches) setDrawer(false); },
  open: { memory: openMemory, tasks: openTasks, monitor: openMonitor, settings: openSettings },
  prefs: () => state.prefs || {}, getTheme, setTheme,
});
initMemory({ api, toast, confirm: confirmDialog, askAi: askAiPrompt, refreshCenter });
initResizers();
initFiles({
  api, toast, openViewer, mdImage: readerImage, machines, closeOthers: () => { closeBrowser({ focus: false }); closeTerminal({ focus: false }); closeSide({ focus: false }); },
});
initMachines({ api, toast, confirm: (title, text) => confirmDialog(title, text, '删除', true) });
initMonitor({
  api, toast, confirm: confirmDialog, askName,
  // Connecting or disconnecting a computer changes the runtimes the model picker offers.
  modelsChanged: async () => { await loadModels(); updateModelChrome(); },
});
onMachinesChange(() => { if (authed) updateChrome(); });
initTerminal({ api, toast, claudeCommands, loadCommandIndex,
  loadClaudeCommand: (id) => {
    const command = claudeCommands().find((c) => c.id === id);
    return command ? loadToolDetail(command.messageId, id) : Promise.resolve();
  }, closeOthers: () => { closeBrowser({ focus: false }); closeFiles({ focus: false }); closeSide({ focus: false }); } });
initSidebar({
  state, api, toast, showBanner, updateChrome, store, openMenu, askName, confirmDialog, newChat, openFiles, newProject,
  openConversation, convMenu, render, closeDrawer: () => { if (narrow.matches) setDrawer(false); },
});
initSide({
  api, toast, announce, bring: bringBtw,
  conv: () => state.conv,
  supported: () => runtimeInfo(currentRuntime())?.features?.btw !== false,
  serviceName: () => runtimeDisplayName(runtimeInfo(currentRuntime())),
  ensureConv: async () => { await ensureConversation(); refreshList(); return state.conv; },
  onPromoted: async (newId) => { await refreshList(); await openConversation(newId); },
  blockedReason: () => '',
  closeOthers: () => { closeBrowser({ focus: false }); closeFiles({ focus: false }); closeTerminal({ focus: false }); },
});
const PANELS = { files: openFiles, terminal: openTerminal, browser: openBrowser, side: openSide };
for (const b of document.querySelectorAll('.panel-tab[data-panel]')) b.addEventListener('click', () => PANELS[b.dataset.panel]());
initUiPrefs({
  api, toast, openMenu, isAuthed: () => authed,
  sideSupported: () => runtimeInfo(currentRuntime())?.features?.btw !== false,
  openPanel: PANELS, openCustomizer: () => openSettings('ui'), askAi: askAiPrompt,
  onWorkspacePick: noteWorkspacePick, onBehaviorEvent: setBehaviorInsights, onMemoryEvent: () => { refreshMemoryIfOpen(); refreshCenter(); },
});
initBehavior({ api, toast, isAuthed: () => authed, askAi: askAiPrompt });
const rerenderEmpty = () => { if (!state.conv || visiblePath().length === 0) renderMessages(); };
onUiConfigChange(rerenderEmpty);
onBehaviorInsightsChange(rerenderEmpty);
initExtras({
  api, toast, openMenu, newChat: () => newChat(currentProject()?.id || null), openModelPop, openBrowser, openFiles, openTerminal, openSide, pickFiles, setComposer, sendCommand,
  getTheme, setTheme, logout: doLogout, confirmLogout: confirmDialog, askAi: askAiPrompt, openMemory,
  input: () => ui.input,
  currentConv: () => (state.conv?.id ? { id: state.conv.id, live: isLive() } : null),
  models: () => modelsOf(),
  runtimes: () => state.runtimes,
  defaultRuntime: () => state.defaultRuntime,
  currentRuntime: () => runtimeInfo(currentRuntime()),
  reloadModels: loadModels,
  prefs: () => state.prefs || { model: 'default', effort: null },
  setPrefs: (p) => { state.prefs = { ...state.prefs, ...p }; updateModelChrome(); },
  rerender: () => { imageNodes.clear(); render(); },
  confirm: (title, text) => confirmDialog(title, text, '删除', true),
  openConversation: (id) => { if (narrow.matches) setDrawer(false); openConversation(id); },
  renameCurrent: () => (state.conv?.id ? renameConversation(state.conv.id, state.conv.title || '') : toast('当前还没有对话')),
});
ui.fileInput.addEventListener('change', () => {
  addFiles([...ui.fileInput.files]);
  ui.fileInput.value = '';
});
ui.stop.addEventListener('click', () => steerCtrl.stopOrSteer());
// The new chat buttons stay in the current project, as in its sidebar section.
for (const b of [ui.newChat, ui.sbNew, ui.topNew]) b.addEventListener('click', () => newChat(b === ui.newChat ? null : currentProject()?.id || null));
ui.sbCollapse.addEventListener('click', toggleSidebar);
ui.menu.addEventListener('click', toggleSidebar);
ui.scrim.addEventListener('click', () => setDrawer(false));
ui.convMenuBtn.addEventListener('click', () => state.conv && convMenu(ui.convMenuBtn, state.conv.id));
/**
 * A path a reply names that lives on one of the owner's computers: inside the remote project's
 * folder, or a Windows path inside a machine's allowed folders. Null otherwise (a host path).
 */
function remoteTarget(raw) {
  let p = String(raw || '').trim().replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(p)) p = `/${p}`;
  if (!p.startsWith('/')) return null;
  const win = /^\/[A-Za-z]:/.test(p);
  const fold = (x) => (/^\/[A-Za-z]:/.test(x) ? x.toLowerCase() : x);
  const candidates = [];
  const project = currentProject();
  if (project?.remote) candidates.push({ machineId: project.remote.machineId, root: project.remote.path, label: project.remote.machine || '' });
  if (win) for (const m of machines()) for (const r of m.roots) candidates.push({ machineId: m.id, root: r.path, label: m.name });
  for (const c of candidates) {
    const root = c.root.replace(/\/$/, '');
    if (fold(p) === fold(root) || fold(p).startsWith(`${fold(root)}/`)) return { ...c, rel: p.slice(root.length).replace(/^\//, '') };
  }
  return null;
}

function openReplyPath(path) {
  const t = remoteTarget(path);
  if (t && t.rel) openRemote(t.machineId, t.root, t.rel, t.label);
  else openPath(path, state.conv?.id || null);
}

ui.messages.addEventListener('click', (e) => {
  const modified = e.ctrlKey || e.metaKey || e.shiftKey;
  const pathLink = e.target.closest('.path-link');
  if (pathLink) {
    if (modified && pathLink.href) return;
    e.preventDefault();
    openReplyPath(pathLink.dataset.path);
    return;
  }
  const toolOpen = e.target.closest('.tool-open');
  if (toolOpen) { showClaudeCommand(toolOpen.dataset.tool); return; }
  const view = e.target.closest('a[data-view]');
  if (view && !modified) {
    e.preventDefault();
    const g = galleryOf(ui.messages, view);
    openViewer(view.href, view.dataset.view, g.list, g.index);
    return;
  }
  const upload = e.target.closest('a[data-upload]');
  if (upload && !modified) {
    e.preventDefault();
    openUpload(upload.dataset.upload, upload.dataset.name);
    return;
  }
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const { action, id } = btn.dataset;
  if (action === 'approve') decide(btn);
  else if (action === 'copy-code') copyCode(btn);
  else if (action === 'copy-msg') {
    loadFullText(byId().get(id)).then((msg) => copyText(textOf(msg), btn))
      .catch((err) => { if (err.name !== 'AbortError' && err.status !== 401) toast(err.message); });
  }
  else if (action === 'edit') { state.editing = id; render(); }
  else if (action === 'regenerate') regenerate(id);
  else if (action === 'branch') switchBranch(id, Number(btn.dataset.dir));
  else if (action === 'open-browser') openBrowser();
  else if (action === 'steer-now') steerCtrl.steerNow({ includeComposer: false });
  else if (action === 'withdraw-followup') steerCtrl.withdrawFollowup(id);
  else if (action === 'refill' || action === 'refill-followup') steerCtrl.refillFollowup(id, btn.dataset.text || '');
});
ui.messages.addEventListener('keydown', (e) => {
  const pathLink = e.key === 'Enter' && e.target.closest('.path-link');
  if (pathLink) { e.preventDefault(); openReplyPath(pathLink.dataset.path); }
});
// Quoting: select text in a message, then 引用 adds it to the composer as a Markdown quote.
document.body.append(quoteBtn);
quoteBtn.addEventListener('pointerdown', (e) => e.preventDefault());
quoteBtn.addEventListener('click', () => {
  if (!pendingQuote) return;
  appendToComposer(pendingQuote);
  document.getSelection()?.removeAllRanges();
  quoteBtn.hidden = true;
  pendingQuote = null;
});
let quoteRaf = null;
const schedulePlaceQuote = () => {
  if (quoteRaf) return;
  quoteRaf = requestAnimationFrame(() => { quoteRaf = null; placeQuoteBtn(); });
};
document.addEventListener('selectionchange', schedulePlaceQuote);
// With a mouse the button appears once the drag ends.
ui.messages.addEventListener('mousedown', (e) => { if (e.button === 0) { selecting = true; quoteBtn.hidden = true; } });
document.addEventListener('mouseup', () => { if (selecting) { selecting = false; schedulePlaceQuote(); } });
ui.scroller.addEventListener('scroll', () => { if (!quoteBtn.hidden) schedulePlaceQuote(); }, { passive: true });
// 补充 / 提问 while a reply runs.
ui.askMode.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]');
  if (!b) return;
  state.askMode = b.dataset.mode;
  updateChrome();
  ui.input.focus();
});
ui.askMode.addEventListener('keydown', (e) => {
  if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
  e.preventDefault();
  state.askMode = state.askMode === 'add' ? 'ask' : 'add';
  updateChrome();
  ui.askMode.querySelector(`[data-mode="${state.askMode}"]`)?.focus();
});
// Queued messages name the step they wait for and how long it has run: keep that current.
setInterval(() => {
  const m = isLive() ? runMessage() : null;
  if (m?.queued?.length) scheduleMessageRender(m);
}, 30000);
// A web image waiting for a tap (外链图片: 点击后显示), in replies and in the reader.
document.addEventListener('click', (e) => {
  const b = e.target.closest('.md-img-load');
  if (!b) return;
  revealed.add(b.dataset.url);
  b.replaceWith(mdImage({ url: b.dataset.url, alt: b.dataset.alt, block: b.dataset.block === '1', remote: true, src: b.dataset.alt }));
});
$('viewer-prev').addEventListener('click', () => stepViewer(-1));
$('viewer-next').addEventListener('click', () => stepViewer(1));
$('image-viewer').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft') { e.preventDefault(); stepViewer(-1); } else if (e.key === 'ArrowRight') { e.preventDefault(); stepViewer(1); }
});
{
  let x0 = null;
  const stage = $('image-viewer');
  stage.addEventListener('touchstart', (e) => { x0 = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
  stage.addEventListener('touchend', (e) => {
    if (x0 === null || gallery.list.length < 2) return;
    const dx = e.changedTouches[0].clientX - x0;
    x0 = null;
    if (Math.abs(dx) > 50) { stepViewer(dx < 0 ? 1 : -1); e.preventDefault(); }
  });
}
ui.projChip.addEventListener('click', () => openFiles());
ui.projectForm.addEventListener('submit', (e) => { e.preventDefault(); createProject(); });
ui.projectLoc.addEventListener('change', projectLocation);
$('project-cancel').addEventListener('click', () => ui.projectDialog.close());
ui.scroller.addEventListener('scroll', () => {
  const d = distanceFromBottom();
  state.stick = d < 80;
  if (state.stick) ui.jump.hidden = true;
  else if (d > 400) ui.jump.hidden = false;
}, { passive: true });
ui.jump.addEventListener('click', () => scrollToBottom(true));

ui.modelBtn.addEventListener('click', () => (ui.modelPop.hidden ? openModelPop() : closePops()));
ui.modelPop.addEventListener('click', (e) => {
  const rtOpt = e.target.closest('[data-runtime]');
  if (rtOpt) {
    if (!rtOpt.disabled) setRuntime(rtOpt.dataset.runtime);
    renderModelPop();
    ui.modelPop.querySelector(`[data-runtime="${CSS.escape(rtOpt.dataset.runtime)}"]`)?.focus();
    return;
  }
  const opt = e.target.closest('.model-opt');
  if (opt) {
    const sel = currentSel();
    setSelection(opt.dataset.model, sel.effort);
    renderModelPop();
    ui.modelPop.querySelector(`[data-model="${CSS.escape(opt.dataset.model)}"]`)?.focus();
    return;
  }
  const eff = e.target.closest('#effort-seg button');
  if (eff && !eff.disabled) {
    setSelection(currentSel().model, eff.dataset.effort || null);
    renderModelPop();
    ui.effortSeg.querySelector(`[data-effort="${eff.dataset.effort}"]`)?.focus();
  }
});
ui.modelPop.addEventListener('keydown', (e) => {
  if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
  const group = e.target.closest('[role="radiogroup"]');
  if (!group) return;
  const items = [...group.querySelectorAll('button:not(:disabled)')];
  const i = items.indexOf(e.target);
  if (i < 0) return;
  e.preventDefault();
  const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1;
  items[(i + step + items.length) % items.length].focus();
});
ui.modelMore.addEventListener('click', () => {
  const open = ui.modelListMore.hidden;
  ui.modelListMore.hidden = !open;
  ui.modelMore.setAttribute('aria-expanded', String(open));
  if (!narrow.matches) positionPop(ui.modelPop, ui.modelBtn);
});
ui.modelRefresh.addEventListener('click', async () => {
  ui.modelRefresh.disabled = true;
  ui.modelRefresh.textContent = '刷新中…';
  try {
    const data = await api('/api/models/refresh', { method: 'POST', body: { runtime: currentRuntime() || undefined } });
    applyModels(data);
    updateModelChrome();
    toast('模型列表已更新');
  } catch (err) {
    if (err.status !== 401) toast(err.message);
  } finally {
    ui.modelRefresh.disabled = false;
    ui.modelRefresh.textContent = '刷新列表';
  }
});
ui.popScrim.addEventListener('click', () => closePops());
ui.renameCancel.addEventListener('click', () => ui.renameDialog.close('cancel'));

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!ui.modelPop.hidden || !ui.menuPop.hidden) { closePops(true); return; }
    if (document.body.classList.contains('drawer-open')) { setDrawer(false); ui.menu.focus(); }
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'o' || e.key === 'O')) { e.preventDefault(); newChat(); }
});
narrow.addEventListener('change', () => { setDrawer(false); closePops(); });
window.addEventListener('resize', () => { if (popAnchor && !narrow.matches) positionPop(ui.modelPop.hidden ? ui.menuPop : ui.modelPop, popAnchor); });
window.addEventListener('hashchange', () => {
  const id = location.hash.slice(1);
  if (id && id !== state.conv?.id) openConversation(id);
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !ui.app.hidden) {
    refreshList();
    if (state.conv && isLive() && !state.es) reloadCurrent();
  }
});

(async function boot() {
  try {
    const { authenticated } = await api('/api/session');
    if (authenticated) await showApp();
    else showLogin();
  } catch (err) {
    ui.boot.textContent = `${err.message}。请刷新页面重试。`;
  }
}());
