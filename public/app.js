import { installCodeCopyHandler, renderMarkdown, renderMarkdownTail } from './markdown.js';
import { hydrateIcons, icon } from './icons.js';
import { showWaiting } from './waiting.js';
import { createBanner } from './banner.js';
import { createNextTurns } from './next-turns.js';
import { compactAdvice, recordBoundary } from './compact-advice.js';
import {
  browserSnapshot, close as closeBrowser, helpKindLabel, open as openBrowser, startBrowserEvents, stopBrowserEvents,
} from './browser.js';
import { startTakeover, stopTakeover } from './takeover.js';
import {
  closeFiles, initFiles, openFiles, openPath, openRemote, openSource, openUpload, refreshFilesSoon, resumeFileEdit, setFilesRoot,
} from './files.js';
import {
  findMachine, folderPicker, initMachines, loadMachines, machines, onMachinesChange,
} from './machines.js';
import {
  currentProject, findConv, findProject, initSidebar, onSidebarTasks, refreshList, renderList, saveOpenProjects, setChatPinned,
} from './sidebar.js';
import { isFoldedRun } from './sidebar-scheduled.js';
import { isDataImage, mdImage, projectSource, remoteSource, remoteImageUrl } from './reader.js';
import { initTeam, onTeamEvent, openTeam } from './team-panel.js';
import { openVisitInvites } from './visit-invites.js';
import { highlight } from './highlight.js';
import {
  closeTerminal, initTerminal, openTerminal, refreshTerminalClaude, setTerminalRoot, showClaudeCommand,
} from './terminal.js';
import {
  exportMarkdown, initExtras, invalidateCommands, notify, openSettings, openShare, openStatus, openTasks, openUsage,
} from './extras.js';
import { initResizers } from './resize.js';
import { fitText, keepEnd, measureRoomAbove } from './geometry.js';
import { watchBar } from './composer-bar.js';
import { bindComposerMode, showComposerMode, showSendAction, composerPlaceholder, queueNotice } from './composer-mode.js';
import { isHeld, keepBlock, setChildren } from './redraw.js';
import { guardUnsaved } from './unsaved.js';
import { installPanelHistory } from './panel-history.js';
import { temporaryLayers } from './layers.js';
import './viewport.js'; // starts itself: puts the page back after the on-screen keyboard closes
import { LatestRequest, failedConversation, loadFailure, mergeWindow, messageIndex } from './conversation-load.js';
import { createApi } from './request.js';
import { initLive, isConnectionError, openLive, reportLost, whenOnline } from './live.js';
import { offlineText, openOffline, rememberConversation, showCached } from './offline-cache.js';
import { createOutbox } from './outbox.js';
import { attachmentBlock, createAttachments, isAttachmentBlock } from './attachments.js';
import { initDownloads } from './download.js';
import { initQuote, quoteLines } from './quote.js';
import { adoptSide, closeSide, initSide, askSide, openSide, syncSide } from './side.js';
import { Drafts, draftAutosave, joinTexts, serializeReady } from './drafts.js';
import { createDraftTabs } from './draft-tabs.js';
import { adoptChat, initTranslate, openTranslateSettings, resetChat, syncTranslate, translateSummary, translated, translating, wantsTranslation } from './translate.js';
import { ownText } from './translate-view.js';
import { adoptVoice, initVoice, stopVoice } from './voice.js';
import { createUserMessage } from './user-message.js';
import { initChatLinks } from './chat-link.js';
import { el, iconButton } from './dom.js';
import { initMonitor, openMonitor } from './monitor.js';
import { initCenter, openCenter, refreshCenter } from './center.js';
import {
  buildEmptyStarters, getLifecycle, getUiConfig, initUiPrefs, isModuleEnabled, onLifecycleChange, onUiConfigChange,
  startAppEvents, stopAppEvents,
} from './ui-prefs.js';
import { buildBehaviorNudge, initBehavior, noteWorkspacePick, onBehaviorAuthed, onBehaviorInsightsChange, onBehaviorLoggedOut, setBehaviorInsights, syncBehaviorDock } from './behavior.js';
import { initMemory, openMemory, refreshMemoryIfOpen } from './memory.js';
import { initUsage, lookAtUsage, onUsageEvent } from './usage.js';
import { initPlaces, openPlace } from './places.js';
import { initSettings } from './settings.js';
import { initSidebarFooter, renderAccountTrigger } from './sidebar-footer.js';
import { setVersionState } from './version.js';
import {
  bindModelPickerEvents, currentRuntime, currentSel, handleFastCommand, initModelPicker, loadModels, machineOf,
  modelBadge, modelsOf, renderModelPop, runtimeIdOf, runtimeInfo, setRuntime, setSelection, toggleFastMode,
  updateModelChrome, updatePermChip,
} from './model-picker.js';
import { isAgentId } from './runtime-id.js';
import { ENDS, GONE, askAgentSend } from './agent-reply.js';
import { openAgents } from './agents-settings.js';
import { createReplyStatus } from './reply-status.js';
import { dayKey, dayLabel } from './time.js';
import {
  createSteerController, followupView, replyTime, runtimeDisplayName, syncStopButton,
} from './steer.js';
import {
  CHANGE_TOOLS, PATH_TOOLS, buildDiffNode, buildToolOutputNode, extractDiff,
  isHelpTool, isQuietTool, isShellTool, toolLabel,
} from './tool-view.js';
import { appendExtensionEvents } from './extension-source.js';
import { appendRecovery } from './tool-recovery.js';
import { initLogin, resetLogin, lowerLogin, raiseLogin } from './login.js';
import { closeNotifyInbox, initNotifyInbox, onNotifyEvent, openNotifyInbox } from './notify-ui.js';
import { closeChatFind, closeMention, handleMentionKey, initPalette, openChatFind } from './palette.js';
import { closePops, handleMenuBackKey, initPopoverUi, openMenu, openPop, positionPop, toast } from './popover-ui.js';
import { initContextLimit } from './context-limit.js';
import { createContextRing, formatContextLabels, getContextMeter, openContextPopover, setContextMeter } from './context-meter.js';
import { initSlotRenderer, openPlusMenu, scheduleSlotsRender } from './slot-renderer.js';
import { registerWidgetRunners, setFactsProvider } from './widget-registry.js';
import { createChatActions } from './chat-actions.js';
import { galleryOf, initImageViewer, openViewer } from './reader-lightbox.js';
import { onTasksEvent } from './tasks.js';
import { onTodosEvent } from './todolist.js';
import { failoverCard } from './failover.js';
import { onDailyEvent } from './daily.js';
import { initProjectSettings, openProjectSettings } from './project-settings.js';
import { carryNote } from './carry-note.js';
import { noteBrowserUse, replyBrowser, syncProjectBrowser } from './project-browser.js';
import { attachmentView, cleanedFile, createFileWatch, shownFile } from './attachment-view.js';
import { initGitPanel, onCheckpointsEvent, openGitPanel } from './git-panel.js';
import { onStorageEvent } from './storage.js';
import { buildEmptyHandoffNode, handleHandoffCommand, initHandoffDoc, openHandoffDialog } from './handoff-doc.js';

const conversationReads = new LatestRequest();
const historyReads = new LatestRequest();
let commandIndex = { convId: null, commands: [] };

const $ = (id) => document.getElementById(id);
const ui = {
  boot: $('boot'), loginView: $('login-view'), app: $('app-view'), sidebar: $('sidebar'),
  scrim: $('scrim'), menu: $('menu'), topNew: $('top-new'), sbCollapse: $('sb-collapse'),
  newChat: $('new-chat'), search: $('search'), groups: $('conv-groups'), convEmpty: $('conv-empty'),
  title: $('chat-title'),
  modelBtn: $('model-btn'), modelBtnName: $('model-btn-name'), modelBtnEffort: $('model-btn-effort'), modelBtnTier: $('model-btn-tier'), modelBtnTag: $('model-btn-tag'), modelBtnProj: $('model-btn-proj'),
  convMenuBtn: $('conv-menu-btn'), banner: $('banner'), scroller: $('scroller'), messages: $('messages'),
  jump: $('jump'), composer: $('composer'), attachList: $('attach-list'), input: $('input'),
  attachBtn: $('attach-btn'), fileInput: $('file-input'), send: $('send'),
  stop: $('stop'), steerBtn: $('steer-btn'), composerError: $('composer-error'), composerHint: $('composer-hint'), modelPop: $('model-pop'), modelList: $('model-list'),
  runtimeBox: $('runtime-box'), runtimeList: $('runtime-list'), runtimeNote: $('runtime-note'),
  modelMore: $('model-more'), modelListMore: $('model-list-more'), modelRefresh: $('model-refresh'),
  effortSeg: $('effort-seg'), effortHint: $('effort-hint'), tierBox: $('tier-box'), tierSeg: $('tier-seg'), tierHint: $('tier-hint'), modelTiming: $('model-timing'), menuPop: $('menu-pop'),
  popScrim: $('pop-scrim'), renameDialog: $('rename-dialog'), renameForm: $('rename-form'), renameInput: $('rename-input'),
  renameCancel: $('rename-cancel'), confirmDialog: $('confirm-dialog'), confirmTitle: $('confirm-title'),
  confirmText: $('confirm-text'), confirmOk: $('confirm-ok'), toast: $('toast'), live: $('live'),
  projChip: $('proj-chip'), projChipName: $('proj-chip-name'), projectDialog: $('project-dialog'),
  projectForm: $('project-form'), projectName: $('project-name'), projectDir: $('project-dir'),
  projectHint: $('project-hint'), projectError: $('project-error'), projectWhere: $('project-where'),
  projectLoc: $('project-loc'), projectLocal: $('project-local'), projectRemote: $('project-remote'),
  askMode: $('ask-mode'), askUnavailable: $('ask-unavailable'),
};

// Inline code in a reply that looks like a file path: has a slash or a file extension, no spaces.
const PATH_RE = /^(?:~\/|\.{1,2}\/|\/)?(?:[\w.\-\u4e00-\u9fff]+\/)*[\w\-\u4e00-\u9fff][\w.\-\u4e00-\u9fff]*(?:\.[A-Za-z][A-Za-z0-9]{0,7}|\/)$/;
// A Windows path (D:\Projects\x.docx) can only be on one of the owner's computers.
const WIN_PATH_RE = /^[A-Za-z]:[\\/](?:[^\\/:*?"<>|\r\n]+[\\/])*[^\\/:*?"<>|\r\n]*$/;
const looksLikePath = (s) => s.length < 300 && ((PATH_RE.test(s) && (s.includes('/') || /\.[A-Za-z]/.test(s)) && !/^\d/.test(s))
  || (WIN_PATH_RE.test(s) && machines().length > 0));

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
  askMode: 'add', // 'add' steers a live turn, 'queue' starts a later one, 'ask' stays on the side.
};
const MSG_PAGE = 30;
// Each chat keeps its own unsent text, attachments and delivery mode.
const drafts = new Drafts('aw.drafts', { onExternalChange: (keys) => { if (authed) draftTabs.changed(keys); } });
const draftTabs = createDraftTabs({
  input: ui.input, composer: ui.composer, key: () => composerKey(), files: () => state.attachments,
  stored: (key) => drafts.stored(key), load: () => loadComposer(), attach: (file) => attachments.attachReady(file),
});

const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* storage unavailable */ } },
};

const api = createApi({ loggedOut: () => showLogin() });

function announce(text) { ui.live.textContent = text; }

function setError(node, message) {
  node.textContent = message || '';
  node.hidden = !message;
}

const { show: showBanner, hide: hideBanner, says: bannerSays } = createBanner(ui.banner);

/* ================= connection ================= */

const deliver = createOutbox(api, { ask: askAgentSend });
const LOST_TEXT = '网络断开，正在自动重连…正在进行的回复不受影响。';
function startLive() {
  initLive({
    check: async () => { if (!(await api('/api/session', { timeoutMs: 8000 })).authenticated && authed) showLogin(); },
    onChange(lost) {
      if (lost && !ui.app.hidden) showBanner(offlineText() || LOST_TEXT);
      else if (!lost && bannerSays(LOST_TEXT)) hideBanner();
    },
  });
}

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
  deliver.pause();
  if (state.admin) { location.reload(); return; }
  draftTabs.forget();
  conversationReads.cancel();
  historyReads.cancel();
  closeStream();
  stopBrowserEvents();
  stopTakeover();
  stopAppEvents();
  onBehaviorLoggedOut();
  authed = false;
  ui.boot.hidden = true;
  ui.app.hidden = true;
  ui.loginView.hidden = false;
  raiseLogin(ui.loginView);
  resetLogin();
}

async function showApp() {
  const visitPickup = new URLSearchParams(location.search).get('visits') === '1';
  ui.boot.hidden = true;
  lowerLogin(ui.loginView);
  ui.loginView.hidden = true;
  ui.app.hidden = false;
  if (store.get('aw.sb') === 'collapsed' && !narrow.matches) document.body.classList.add('sb-collapsed');
  authed = true;
  try { state.openProjects = new Set(JSON.parse(store.get('aw.projOpen') || '[]')); } catch { /* keep none */ }
  startAppEvents();
  refreshCenter();
  await Promise.all([loadModels(), refreshList(), loadMachines()]);
  renderAccountTrigger();
  onBehaviorAuthed();
  if (state.serverFeatures?.browser !== false) startBrowserEvents(browserHooks);
  startTakeover(browserHooks);
  if (!store.get('aw.sb') && getUiConfig().sidebar?.defaultCollapsed && !narrow.matches) document.body.classList.add('sb-collapsed');
  const id = location.hash.slice(1);
  if (openPlace(id)) startDraft();
  else if (id) await openConversation(id);
  else startDraft();
  finishSends();
  resumeFileEdit();
  if (visitPickup && !state.admin) openVisitInvites({ api, toast, confirmDialog, setChatUrl });
}

/* ================= models (delegated to model-picker.js) ================= */

initModelPicker({ state, ui, api, toast, announce, showBanner, isLive, onSelection: updateChrome, keepLimit: (...a) => contextLimit.keep(...a) });
const contextLimit = initContextLimit({
  api, toast, isLive, confirm: (title, text, ok) => confirmDialog(title, text, ok, false),
  lastReply: () => visiblePath().findLast((m) => m.role === 'assistant'),
});

/* ================= popovers (delegated to popover-ui.js) ================= */

initPopoverUi({ onClose: () => closeNotifyInbox() });

function openModelPop(anchor = ui.modelBtn) {
  renderModelPop();
  openPop(ui.modelPop, anchor?.isConnected ? anchor : ui.modelBtn);
  (ui.modelPop.querySelector('[aria-checked="true"]') || ui.modelPop.querySelector('.model-opt'))?.focus();
  // Service states change (a check finishing after a restart, a computer coming online).
  loadModels();
  lookAtUsage();
}

/* ================= projects ================= */

const LOCAL_HINT = () => `目录留空时新建 ${state.defaultDir ? `${state.defaultDir}/projects/` : 'projects/'}<名称>；也可以填服务器上已有目录的绝对路径。项目里的对话都在这个目录中运行，共用其中的文件、CLAUDE.md 和记忆。`;
// The folder chosen in the remote picker (new project on one of the owner's computers).
let pickedDir = '';
let onProjectCreated = null;

function newProject(onCreated = null) {
  onProjectCreated = onCreated;
  ui.projectName.value = '';
  ui.projectDir.value = '';
  setError(ui.projectError, '');
  // Location: this server, or one of the remote machines set up in Settings.
  const ms = machines();
  ui.projectWhere.hidden = !ms.length;
  ui.projectLoc.replaceChildren();
  const opt = (value, text) => { const o = el('option', '', text); o.value = value; ui.projectLoc.append(o); };
  opt('', '云机（这台服务器）');
  for (const m of ms) opt(m.id, `${m.name} · ${m.host}${m.online === false ? '（暂时连不上）' : ''}`);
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
  const onCreated = onProjectCreated;
  submit.disabled = true;
  try {
    const { project } = await api('/api/projects', { method: 'POST', body });
    const stillOpen = ui.projectDialog.open && onCreated === onProjectCreated;
    if (stillOpen) ui.projectDialog.close();
    state.openProjects.add(project.id);
    saveOpenProjects();
    if (stillOpen) {
      if (onCreated) onCreated(project);
      else {
        // First paint must resolve the project even when its list refresh is still pending.
        if (!findProject(project.id)) state.projects = [...state.projects, project];
        newChat(project.id);
      }
    }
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
  const m = state.conv?.id === id ? getContextMeter() : null;
  const mLbl = formatContextLabels(m);
  openMenu(anchor, [
    { icon: 'share', label: '分享', run: () => openShare(id) },
    { icon: 'gauge', iconNode: createContextRing(m, { size: 18 }), label: '上下文与花费', badge: mLbl.short || '', badgeTone: mLbl.tone, run: () => openStatus(id) },
    { icon: 'undo', label: '文件快照与回滚', run: () => openGitPanel({ tab: 'checkpoints' }) },
    { icon: 'git-branch', label: '从此分叉为新对话', run: () => chatActions.forkConversation(id) },
    { icon: 'file', label: '导出 Markdown', run: () => exportMarkdown(id) },
    { icon: 'pin', label: c?.pinned ? '取消置顶' : '置顶', run: () => setChatPinned(id, !c?.pinned) },
    { icon: 'folder', label: '移入 / 移出项目…', run: () => chatActions.moveConversationProject(anchor, id, c?.projectId || null) },
    ...chatActions.memberItems(c),
    { icon: 'archive', label: c?.archived ? '取消归档' : '归档', run: () => chatActions.archiveConversation(id, !c?.archived) },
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

const byId = () => messageIndex(state.conv?.messages);
function pathTo(leafId) {
  const map = byId();
  const out = [];
  for (let m = map.get(leafId); m; m = map.get(m.parentId)) out.push(m);
  return out.reverse();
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
const hasMessages = () => Boolean(state.conv && byId().get(state.conv.leafId));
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
  closeChatFind();
  setContextMeter(null);
  state.loading = false;
  state.loadingEarlier = false;
  closeStream();
  saveComposer();
  state.conv = null;
  state.run = null;
  state.editing = null;
  state.draftSel = null;
  state.draftProject = findProject(projectId)?.archived ? null : projectId; // a new chat there would not be listed
  state.renderCount = MSG_PAGE;
  loadComposer();
  setChatUrl(location.pathname);
  render(true);
  renderList();
  updateModelChrome();
  if (!coarse.matches) ui.input.focus();
}

async function openConversation(id, { around = null } = {}) {
  const request = conversationReads.begin();
  historyReads.cancel();
  closeChatFind();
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
    const qs = around ? `?view=window&around=${encodeURIComponent(around)}` : '?view=window';
    const { conversation } = await api(`/api/conversations/${id}${qs}`, { signal: request.signal });
    if (!request.current() || state.conv?.id !== id) return;
    state.conv = conversation;
    state.renderCount = conversation.window?.count || MSG_PAGE;
    console.debug('conversation-load', { downloadAndParseMs: Math.round(performance.now() - started) });
    state.run = conversation.run ? { id: conversation.run.id, messageId: conversation.run.messageId } : null;
    setChatUrl(`#${id}`);
    if (!state.admin) rememberConversation(() => state.conv);
    if (!$('term-panel').hidden) loadCommandIndex().catch((err) => { if (err.name !== 'AbortError' && err.status !== 401) toast(err.message); });
    if (conversation.projectId && !isFoldedRun(conversation) && !state.openProjects.has(conversation.projectId)) {
      state.openProjects.add(conversation.projectId);
      saveOpenProjects();
      refreshList();
    }
    if (conversation.run) openStream(conversation.run.id, conversation.run.seq);
  } catch (err) {
    if (!request.current()) return;
    if (err.status === 401) return;
    const lost = isConnectionError(err);
    if (err.status !== 404) {
      // Its place in the list, its address and its draft stay; the page says what went wrong and
      // offers another try. The welcome page would look as if the chat were gone.
      state.conv = failedConversation({ id, title: findConv(id)?.title, projectId: findConv(id)?.projectId, around, message: err.message, lost });
      state.run = null;
      setChatUrl(`#${id}`);
    }
    if (lost) {
      reportLost();
      whenOnline().then(() => { if (request.current()) openConversation(id, { around }); });
      showCached(id, (c) => { if (request.current() && state.conv?.id === id) { state.conv = c; render(true); } });
      return;
    }
    if (err.status !== 404) return;
    saveComposer();
    state.conv = null;
    loadComposer();
    setChatUrl(location.pathname);
    showBanner('这个对话不存在或已被删除', 'error');
  } finally {
    if (!request.current()) return;
    state.loading = false;
    const rendering = performance.now();
    chatActions.syncMeter();
    render(!around);
    chatActions.markCurrentRead();
    renderList();
    updateModelChrome();
    if (around) chatActions.jumpToMessage(around);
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
    chatActions.syncMeter();
  } catch (err) {
    if (!request.current()) return;
    if (err.status !== 401) toast(err.message);
  } finally {
    if (request.current()) { state.loading = false; render(true); chatActions.markCurrentRead(); }
  }
}

/* ================= streaming ================= */

function closeStream() {
  if (state.es) state.es.close();
  state.es = null;
}

/** Follows a running reply from event `after` on; an interruption continues from the newest one. */
function openStream(runId, after) {
  closeStream();
  const convId = state.conv.id;
  let seq = after;
  const es = openLive((gap) => `/api/conversations/${convId}/events?run=${encodeURIComponent(runId)}&after=${seq}${gap ? `&gap=${gap}` : ''}`, {
    onMessage(e) {
      if (state.es !== es || state.conv?.id !== convId) return;
      let ev;
      try { ev = JSON.parse(e.data); } catch { return; }
      if (ev.seq <= seq) return;
      seq = ev.seq;
      applyEvent(ev);
    },
    onOpen: hideBanner,
    events: {
      gone() {
        if (state.es !== es) return;
        closeStream();
        reloadCurrent();
      },
    },
  });
  state.es = es;
}

/** Loads the open chat's newest state; waits for the connection when there is none. */
async function reloadCurrent() {
  if (!state.conv || state.loading) return;
  const previous = state.conv;
  const request = conversationReads.begin();
  try {
    const { conversation } = await api(`/api/conversations/${previous.id}?view=window`, { signal: request.signal });
    if (!request.current() || state.conv?.id !== conversation.id) return;
    state.conv = mergeWindow(state.conv, conversation);
    state.conv.contextMeter = conversation.contextMeter || null;
    chatActions.syncMeter();
    updateModelChrome(); // a reply may have moved the chat to another service (failover.js)
    state.run = conversation.run ? { id: conversation.run.id, messageId: conversation.run.messageId } : null;
    hideBanner();
    if (conversation.run) openStream(conversation.run.id, conversation.run.seq);
  } catch (err) {
    if (!request.current()) return;
    if (isConnectionError(err)) {
      reportLost();
      whenOnline().then(() => { if (request.current() && state.conv?.id === previous.id) reloadCurrent(); });
      return;
    }
    if (err.status !== 401) showBanner(err.message, 'error');
  }
  render();
  if (state.stick) chatActions.markCurrentRead();
  refreshList();
}

function applyEvent(ev) {
  const msg = runMessage();
  if (!msg) return;
  if (ev.type === 'part') {
    msg.parts[ev.index] = ev.part;
    if (ev.part.type === 'compact') recordBoundary(state.conv, msg);
    if (ev.part.type === 'tool' && ev.part.state !== 'running' && CHANGE_TOOLS.has(ev.part.name)) refreshFilesSoon();
    if (ev.part.type === 'approval' && ev.part.state === 'pending') {
      announce('有操作需要你的授权');
      notify(`有操作需要你的授权：${ev.part.summary || ev.part.tool || ''}`);
    }
  } else if (ev.type === 'text') {
    if (!msg.parts[ev.index]) msg.parts[ev.index] = { type: 'text', text: '' };
    msg.parts[ev.index].text += ev.delta;
  } else if (ev.type === 'meta') {
    for (const key of ['modelUsed', 'usage', 'browser', 'delivery']) if (ev[key]) msg[key] = ev[key];
    if (ev.contextMeter !== undefined) {
      if (state.conv) state.conv.contextMeter = ev.contextMeter;
      setContextMeter(ev.contextMeter);
    }
    if (ev.queued) msg.queued = ev.queued;
    if (ev.background !== undefined) msg.background = ev.background;
    if (ev.media) msg.media = ev.media;
    if (ev.link !== undefined) msg.link = ev.link;
  } else if (ev.type === 'status') {
    msg.status = ev.status;
    if (ev.error) msg.error = ev.error;
    const title = state.conv?.title || '对话';
    if (ev.status === 'done') { announce('回复完成'); notify(`“${title}”回复完成`); }
    else if (ev.status === 'error') { announce('回复出错'); notify(`“${title}”回复出错`); }
    else if (ev.status === 'stopped') announce('已停止');
    else if (ENDS[ev.status]) { announce(ENDS[ev.status][0]); notify(`“${title}”${ENDS[ev.status][0]}`); }
  } else if (ev.type === 'end') {
    closeStream();
    refreshFilesSoon();
    // Pick up session/branch metadata written at the end of the run.
    reloadCurrent();
    return;
  }
  scheduleMessageRender(msg);
  noteBrowserUse(msg);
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
    const tail = liveText.parts.at(-1);
    if (isHeld(tail?.node) && tail.text !== msg.parts[liveText.parts.length - 1]?.text) { scheduleMessageRender(msg); return; }
    const node = messageArticle(msg.id);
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

document.addEventListener('mb-compact-choice', () => {
  $('compact-advice').dataset.key = '';
  updateChrome();
});

function updateChrome() {
  const conv = state.conv;
  showWaiting(conv, { state, api, toast, reloadCurrent, restoreComposer, saveComposer, stashDraft });
  nextTurns.show(conv);
  compactAdvice(conv, { api, toast, contextLimit, openHandoffDialog, openStatus, isLive, sendCommand });
  ui.title.textContent = conv?.title || (conv && state.loading ? '加载中…' : '新对话');
  if (conv?.codexCopy) ui.title.textContent = '独立副本 · ' + ui.title.textContent;
  document.title = conv?.title ? `${conv.title} · MambaBot` : 'MambaBot';
  const live = isLive();
  const blocked = attachmentBlock(state.attachments);
  if (!blocked && isAttachmentBlock(ui.composerError.textContent)) setError(ui.composerError, '');
  const hasContent = Boolean(ui.input.value.trim() || state.attachments.some((a) => a.status === 'ready'));
  const rt = runtimeInfo(currentRuntime());
  // What is typed while a reply runs joins that one, whatever the chat was moved to meanwhile.
  const joins = live ? runtimeIdOf(runMessage()?.requested) : null;
  const waits = isAgentId(joins); // takes nothing more until it has answered
  const who = runtimeDisplayName(runtimeInfo(joins) || rt);
  const outside = isAgentId(currentRuntime()); // an agent on another platform
  const gone = outside && !rt && state.runtimes.length > 0;
  if (gone !== (ui.composerError.textContent === GONE)) setError(ui.composerError, gone ? GONE : '');
  const canBtw = rt?.features?.btw !== false && isModuleEnabled('side');
  const hasNext = Boolean(conv?.nextTurns?.length);
  if (!hasContent && ((!canBtw && state.askMode === 'ask') || (!live && !hasNext && state.askMode === 'queue'))) state.askMode = 'add';
  const asking = state.askMode === 'ask';
  const queueing = state.askMode === 'queue';
  const queue = !waits && !outside && (live || hasNext || queueing);
  ui.askUnavailable.hidden = !(asking && !canBtw || queueing && !queue);
  if (!ui.askUnavailable.hidden) ui.askUnavailable.firstChild.textContent = queueing ? '排队暂不可用，草稿未发送。' : '提问暂不可用，草稿未发送。';
  const queuedCount = (runMessage()?.queued || []).filter((q) => !q.sending).length;
  const steerMode = live && !waits && state.askMode === 'add' && (queuedCount > 0 || hasContent);
  const showStop = live && (!hasContent || !asking);
  ui.stop.hidden = !showStop;
  ui.send.hidden = live && !hasContent;
  showComposerMode(ui.askMode, { live, enabled: canBtw, queue, mode: state.askMode });
  const lc = getLifecycle();
  const stage = lc?.effectiveStage || 'onboarding';
  const project = currentProject();
  const hasChat = hasMessages();
  const liveSteer = Boolean((runtimeInfo(joins) || rt)?.features?.liveSteer);
  ui.input.placeholder = composerPlaceholder({ queueing, asking, hasNext, live, outside, gone, who,
    onboarding: stage === 'onboarding', touch: coarse.matches, project, hasChat, waits, liveSteer });
  const paused = showSendAction(ui, { live, waits, asking, queueing, hasNext, blocked, liveSteer,
    steerHint: steerMode && hasContent && lc?.effective?.showSteerHint });
  const stopping = runMessage()?.status === 'stopping';
  syncStopButton(ui.stop, ui.steerBtn, { live, stopping, steerMode, hasDraft: hasContent, blocked, queuedCount });
  syncTranslate();
  ui.send.disabled = state.sending || waits || translating() || state.loading || Boolean(conv?.failed || conv?.waitingSend) || Boolean(blocked)
    || !hasContent || !modelsOf().length || !ui.askUnavailable.hidden || paused || (queueing && !queue);
  ui.convMenuBtn.hidden = !conv?.id || state.loading;
  ui.projChip.hidden = !project;
  ui.projChipName.textContent = project?.name || '';
  ui.modelBtnProj.textContent = project?.name || '';
  ui.projChip.title = project ? (project.remote
    ? `项目在 ${project.remote.machine || '远程机器'}：${project.remote.display}（点击浏览文件）`
    : `项目目录：${project.dir}（点击浏览文件）`) : '';
  const { machineId, path: root, machine: label = '远程机器', display } = project?.remote || {};
  const pr = machineId ? { machineId, root, label: label || '远程机器', display } : null;
  syncProjectBrowser(outside ? null : project, state.conv, currentRuntime());
  setFilesRoot(project ? project.id : 'default', project?.name || '', pr);
  setTerminalRoot(project ? project.id : 'default', project?.name || '');
  scheduleSlotsRender();
  syncBehaviorDock();
}

/** Commands the AI ran on the shown branch, for the terminal panel. */
function claudeCommands() {
  const out = new Map((commandIndex.convId === state.conv?.id ? commandIndex.commands : []).map((c) => [c.id, c]));
  for (const m of visiblePath()) {
    if (m.role !== 'assistant') continue;
    const prov = m.provider || m.requested?.provider || state.conv?.settings?.provider || 'claude';
    for (const p of m.parts) {
      if (p.type !== 'tool' || !isShellTool(p.name)) continue;
      out.set(p.id, { id: p.id, messageId: m.id, command: p.detail || p.summary || '', desc: p.summary, output: p.output,
        state: p.state, at: p.at || m.createdAt, provider: prov, deferredDetail: p.deferredDetail });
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
const draftKey = (conv) => (conv?.id ? `c:${conv.id}` : conv?.pendingKey || `new:${(conv ? conv.projectId : state.draftProject) || ''}`);
const composerKey = () => draftKey(state.conv);
let composerLoaded = false; // until the first chat is shown, the empty composer is no one's draft

function moveComposer(from, to) {
  if (!from || from === to) return;
  drafts.move(from, to);
  adoptSide(from, to);
  adoptChat(from, to);
  adoptVoice(from, to);
}

/** Keeps what is in the composer under `key` (the shown chat by default) before switching away. */
function saveComposer(key = composerKey()) {
  if (!composerLoaded) return;
  const extra = state.attachments.length || state.askMode !== 'add'
    ? { attachments: state.attachments, askMode: state.askMode } : null;
  drafts.set(key, ui.input.value, extra);
  draftTabs.settled();
}

/** Shows the shown chat's own draft (empty for a chat without one). */
function loadComposer() {
  composerLoaded = true;
  stopVoice();
  closeMention();
  const d = drafts.get(composerKey());
  ui.input.value = d?.text || '';
  state.attachments = d?.attachments || [];
  state.askMode = d?.askMode || 'add';
  setError(ui.composerError, '');
  draftTabs.settled();
  renderAttachments();
  autosize();
}

/** What comes back (a failed send, a withdrawn follow-up) when its chat is no longer shown. */
function stashDraft(conv, text, attachments = []) {
  drafts.giveBack(draftKey(conv), text, attachments);
}

function renderMessages() {
  const box = ui.messages;
  const focusKey = document.activeElement?.dataset?.focusKey;
  box.replaceChildren();
  if (state.loading) {
    box.append(emptyState('加载对话中…', ''));
    return;
  }
  if (state.conv?.failed) {
    const { around } = state.conv.failed;
    box.append(loadFailure(state.conv.failed, () => openConversation(state.conv.id, { around })));
    return;
  }
  const fullPath = visiblePath();
  const path = fullPath.filter((m) => !m.deferred);
  if (!state.conv || path.length === 0) {
    const project = currentProject();
    const lc = getLifecycle();
    const stage = lc?.effectiveStage || 'onboarding';
    if (project) {
      const who = runtimeDisplayName(runtimeInfo(currentRuntime()));
      const wrap = emptyState(project.name, '');
      const chip = el('button', 'empty-proj-chip');
      chip.type = 'button';
      const where = el('span', 'empty-proj-path');
      where.append(el('bdi', '', project.remote
        ? `${project.remote.machine || '远程机器'} · ${project.remote.display}${project.remote.online === false ? '（暂时连不上）' : ''}`
        : project.dir));
      chip.title = where.textContent;
      chip.append(icon('folder', 14), where);
      chip.addEventListener('click', openFiles);
      wrap.append(chip);
      if (stage === 'onboarding') {
        wrap.append(el('p', 'empty-hint empty-proj-note', project.remote
          ? `${who} 通过 SSH 操作远程目录，同项目共享记忆；点上方路径可浏览文件。`
          : `同项目对话共享此目录的文件与记忆；点上方路径可随时预览。`));
      }
      const nudge = buildBehaviorNudge();
      if (nudge) wrap.append(nudge);
      wrap.append(buildEmptyHandoffNode(project));
      box.append(wrap);
    } else {
      const hr = new Date().getHours();
      const greet = hr < 6 ? '夜深了' : hr < 11 ? '早上好' : hr < 14 ? '中午好' : hr < 19 ? '下午好' : '晚上好';
      const title = stage === 'onboarding' ? '有什么可以帮忙的？' : greet;
      const sub = lc?.effective?.showEmptySubtitle ? '发消息、传文件，或从下方快速了解' : '';
      const wrap = emptyState(title, sub);
      wrap.dataset.stage = stage;
      const nudge = buildBehaviorNudge();
      const starters = buildEmptyStarters();
      if (nudge) wrap.append(nudge);
      if (starters) wrap.append(starters);
      wrap.append(buildEmptyHandoffNode(null));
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
  if (state.conv?.codexCopy) box.append(el('p', 'sheet-muted', 'Codex 独立副本 · 新消息不会同步到桌面原会话'));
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
  if (focusKey) box.querySelector(`[data-focus-key="${focusKey}"]`)?.focus({ preventScroll: true });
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

const messageArticle = (id) => ui.messages.querySelector(`article.msg[data-id="${CSS.escape(id)}"]`);

function fillMessage(node, msg) {
  const focusKey = node.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
  const kids = [el('h2', 'sr-only', msg.role === 'user' ? '你说' : '助理回复')];
  if (msg.role === 'user') { node.replaceChildren(...kids); fillUser(node, msg); }
  else setChildren(node, [...kids, ...assistantChildren(msg)]);
  if (focusKey) node.querySelector(`[data-focus-key="${focusKey}"]`)?.focus();
}

const sentText = (msg) => msg.parts.filter((p) => p.type === 'text').map((p) => p.text || '').join('\n\n');
const textOf = (msg) => ownText(msg, sentText(msg)); // as written; differs when it was sent translated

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
  if (media?.[src]) return media[src].cleaned ? { gone: media[src] } : { url: `/api/uploads/${encodeURIComponent(media[src].id)}` };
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
      if (t.gone) return cleanedFile(t.gone);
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

const fmtTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n ?? '—'));

function compactNote(part) {
  const p = el('p', `compact-note ${part.state}`);
  p.append(icon('collapse', 16));
  let text = '正在压缩上下文…';
  if (part.state === 'failed') text = '压缩上下文失败，上下文保持不变';
  else if (part.state === 'done') {
    const label = part.trigger === 'auto' ? '上下文已自动压缩' : '上下文已压缩';
    text = part.preTokens !== null && part.postTokens !== null ? `${label}：${fmtTokens(part.preTokens)} → ${fmtTokens(part.postTokens)} tokens` : label;
  }
  p.append(el('span', '', text));
  return p;
}

/** Sends a CLI slash command as the next message on the current branch. */
function sendCommand(text) {
  if (!state.conv?.id) { toast('当前对话还没有内容'); return; }
  if (isLive() || state.sending) { toast('请等这条回复结束'); return; }
  send({ overrideText: text });
}

// The streaming reply's parts as built last time: only the one still growing is rebuilt.
const liveText = { msgId: null, media: null, parts: [], tools: new Map(), body: null };
const resetLive = (msg) => Object.assign(liveText, { msgId: msg.id, media: msg.media, parts: [], tools: new Map(), body: el('div', 'msg-body') });

/** One text part of a reply as Markdown (reused while a reply streams and the text is the same). */
function textNode(msg, i, text, mdOpts, live) {
  if (!live) {
    if (liveText.msgId === msg.id) { liveText.msgId = null; liveText.parts = []; }
    const node = el('div', 'md');
    node.append(renderMarkdown(text, document, mdOpts));
    linkPaths(node);
    return node;
  }
  const hit = liveText.parts[i];
  const growing = i === msg.parts.length - 1;
  if (hit?.text === text) {
    if (!growing) hit.keys = undefined; // only the active tail needs block keys
    return hit.node;
  }
  const node = hit?.node || el('div', 'md');
  const { keep, keys, tail } = renderMarkdownTail(text, document, mdOpts, hit?.keys);
  linkPaths(tail);
  while (node.childNodes.length > keep) node.lastChild.remove();
  node.append(tail);
  liveText.parts[i] = { text, node, keys: growing ? keys : undefined };
  return node;
}

function assistantChildren(msg) {
  const live = msg.status === 'running' || msg.status === 'stopping';
  if (live && (liveText.msgId !== msg.id || liveText.media !== msg.media)) resetLive(msg);
  const list = [];
  const mdOpts = replyMarkdownOptions(msg);
  let tools = [];
  const flushTools = (running) => {
    if (!tools.length) return;
    const [group, build] = [tools, () => activityBlock(group, running, msg.id)];
    list.push(live ? keepBlock(liveText.tools, group, running, build) : build());
    tools = [];
  };
  msg.parts.forEach((part, i) => {
    if (part.type === 'tool' && isQuietTool(part.name)) return;
    if (part.type === 'tool' && isHelpTool(part.name)) {
      flushTools(false);
      list.push(handoffCard(part, msg));
      return;
    }
    if (part.type === 'tool') { tools.push(part); return; }
    flushTools(live && i === msg.parts.length);
    if (part.type === 'text') {
      list.push(textNode(msg, i, part.text, mdOpts, live));
    } else if (part.type === 'approval') {
      list.push(renderApproval(part, msg));
    } else if (part.type === 'notice') {
      list.push(part.failover ? failoverCard(part) : el('p', 'notice', part.text));
    } else if (part.type === 'compact') {
      list.push(compactNote(part));
    } else if (part.type === 'carry') {
      list.push(carryNote(part, msg.id));
    } else if (part.type === 'file' && part.attachment) {
      list.push(shownFile(part));
    } else if (part.type === 'followup') {
      list.push(followupView(part, { msg, rt: runtimeInfo(runtimeIdOf(msg.requested)) || runtimeInfo(currentRuntime()), attachmentView }));
    }
  });
  flushTools(live);
  // Asked for inside a script (neo.requestHelp in `run`): no tool call of its own to show it at.
  if (live && browserSnapshot().help?.convId === state.conv?.id && !msg.parts.some((p) => isHelpTool(p.name))) list.push(handoffCard({ id: `${msg.id}-help` }, msg));
  if (msg.deferredText) {
    const more = el('button', 'link-btn', '展开完整回复');
    more.type = 'button';
    more.addEventListener('click', async () => {
      more.disabled = true;
      more.textContent = '加载完整回复…';
      try {
        const full = await loadFullText(msg);
        // A history load can replace the article while the request is in flight.
        const article = messageArticle(full.id);
        if (article) fillMessage(article, full);
      } catch (err) {
        if (err.name !== 'AbortError' && err.status !== 401) toast(err.message);
        more.disabled = false; more.textContent = '展开完整回复';
      }
    });
    list.push(more);
  }
  const msgRt = runtimeInfo(runtimeIdOf(msg.requested)) || runtimeInfo(currentRuntime());
  for (const q of msg.queued || []) list.push(followupView(q, { queued: true, msg, rt: msgRt, attachmentView }));
  const box = live ? liveText.body : el('div', 'msg-body');
  setChildren(box, list);
  const children = [box];

  const status = renderStatus(msg);
  if (status) children.push(status);
  if (live) return children;
  const actions = el('div', 'msg-actions');
  const copy = iconButton('copy', '复制回复');
  copy.dataset.action = 'copy-msg';
  copy.dataset.id = msg.id;
  actions.append(copy);
  const parent = byId().get(msg.parentId);
  if (parent && canBranchFrom(parent.parentId) && !isLive()) {
    const regen = iconButton('refresh', '重新生成（右键或点旁侧可换模型）');
    regen.dataset.action = 'regenerate';
    regen.dataset.id = msg.id;
    regen.dataset.focusKey = `${msg.id}-regen`;
    const swap = iconButton('sparkles', '换用其他模型重新生成');
    swap.dataset.action = 'regen-menu';
    swap.dataset.id = msg.id;
    actions.append(regen, swap);
  }
  if (!isLive()) {
    const fk = iconButton('git-branch', '从此分叉为独立新对话');
    fk.dataset.action = 'fork-msg';
    fk.dataset.id = msg.id;
    const del = iconButton('trash', '删除此回复及后续分支');
    del.dataset.action = 'del-msg';
    del.dataset.id = msg.id;
    actions.append(fk, del);
  }
  const nav = branchNav(msg);
  if (nav) actions.append(nav);
  const facts = [modelBadge(msg), replyBrowser(msg), replyTime(msg)].filter(Boolean);
  if (facts.length) {
    const meta = el('span', 'msg-meta');
    meta.append(...facts);
    actions.append(meta);
  }
  children.push(actions);
  return children;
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
  appendExtensionEvents(ul, tools);
  if (!running) appendRecovery(ul, tools, messageId, { api, currentProject, resume: text => {
    if (!ui.input.value.trim()) setComposer(text);
    else toast('已保留草稿。请确认已完成的步骤后再发送。');
    ui.input.focus();
  } });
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
        const diff = extractDiff(part);
        if (diff) content.append(buildDiffNode(diff));
        else if (part.detail) content.append(el('pre', 'tool-detail', part.detail));
        if (part.output) content.append(buildToolOutputNode(part.output, { toast, prose: t.name === 'subAgent' }));
        if (!diff && !part.detail && !part.output) content.append(el('p', '', '没有更多详情'));
        loaded = true;
      } catch (err) {
        content.textContent = err.name === 'AbortError' ? '加载已取消' : '加载失败';
        const retry = el('button', 'link-btn', '重试');
        retry.type = 'button'; retry.addEventListener('click', populate); content.append(retry);
      } finally { loading = false; }
    };
    if (openDetails.has(t.id)) { details.open = true; populate(); }
    details.addEventListener('toggle', () => { openDetails[details.open ? 'add' : 'delete'](t.id); populate(); });
    li.append(details);
    if (isShellTool(t.name)) {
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
const openDetails = new Set(); // 查看详情, by tool id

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
  const diff = extractDiff(part);
  box.append(diff ? buildDiffNode(diff) : el('pre', 'approval-detail', part.detail || ''));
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

const renderStatus = createReplyStatus({
  state, isLive, openAgent: openAgents, browserHelp: () => browserSnapshot().help?.convId,
  canRetry: (msg) => { const parent = byId().get(msg.parentId); return Boolean(parent && canBranchFrom(parent.parentId)); },
  sendAgain: (msg) => chatActions.regenerateWith(msg.parentId, { runtime: runtimeIdOf(msg.requested), model: msg.requested.model }),
});

/* ================= actions ================= */

function selBody() {
  const sel = currentSel();
  // null is a choice too: the engine decides. Left out, the server would fill something in.
  return { runtime: sel.runtime || undefined, model: sel.model, effort: sel.effort || null, serviceTier: sel.serviceTier || null, contextLimit: sel.contextLimit };
}

async function ensureConversation() {
  if (state.conv) return state.conv;
  const page = conversationReads.begin();
  const from = composerKey();
  const { conversation } = await api('/api/conversations', {
    method: 'POST', body: { ...selBody(), projectId: state.draftProject || undefined },
  });
  const created = { ...conversation, messages: [], leafId: null, run: null };
  if (page.current() && !state.conv && composerKey() === from) {
    saveComposer();
    moveComposer(from, draftKey(created));
    state.conv = created;
    setChatUrl(`#${created.id}`);
    render();
  }
  refreshList();
  return created;
}

function afterStart(res) {
  state.conv.leafId = res.leafId;
  state.run = { id: res.run.id, messageId: res.run.messageId };
  const req = res.assistantMessage.requested;
  state.conv.settings = { provider: req.provider, account: req.account ?? null, ...machineOf(req), model: req.model, effort: req.effort || null, serviceTier: req.serviceTier || null, contextLimit: req.contextLimit || null };
  renderKeepingPlace();
  openStream(res.run.id, res.run.seq);
  refreshList();
}

const localId = () => `local-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Puts the text and files of a failed send back into the composer. */
function restoreComposer(text, attachments = []) {
  ui.input.value = joinTexts(text, ui.input.value); // what was typed since stays, below it
  state.attachments = [...attachments, ...state.attachments];
  renderAttachments();
  autosize();
  return true;
}

/**
 * Sends the composer. The message shows at once (marked 发送中) and the composer clears; if the
 * request fails both come back with the reason. A new chat is created by the same request.
 * Side questions stay separate even if the main reply ends while the question is being typed.
 */
async function send(extra = {}) {
  if (state.conv?.waitingSend) { toast('这条对话有排队消息，请先撤回或等它开始'); return; }
  const { overrideText = null, ...bodyExtra } = extra;
  const fromComposer = overrideText === null;
  const text = fromComposer ? ui.input.value.trim() : String(overrideText).trim();
  const ready = fromComposer ? state.attachments.filter((a) => a.status === 'ready') : [];
  if ((!text && !ready.length) || state.sending) return;
  // Without its messages there is no telling what this would answer: it would start a second trunk.
  if (state.conv?.failed) { toast('对话还没打开，请先重试'); return; }
  const blocked = fromComposer && attachmentBlock(state.attachments);
  if (blocked) { setError(ui.composerError, blocked); return; }
  setError(ui.composerError, '');
  if (fromComposer && !ui.askUnavailable.hidden) return;
  const queueReply = fromComposer && state.askMode === 'queue' && (isLive() ? state.run.messageId : state.conv?.leafId);
  if (fromComposer && state.askMode === 'queue' && (!queueReply || ui.send.disabled)) return;
  if (fromComposer && state.askMode === 'add' && !ready.length && (handleFastCommand(text) || handleHandoffCommand(text))) {
    ui.input.value = '';
    saveComposer();
    autosize();
    return;
  }
  const btw = text.match(/^\/btw(?:\s+([\s\S]*))?$/);
  if (queueReply && btw) { setError(ui.composerError, '旁路提问不能排队。请切到「提问」，或去掉 /btw 再排队。'); return; }
  if (btw || (fromComposer && state.askMode === 'ask')) {
    const question = btw ? (btw[1] || '').trim() : text;
    if (!question) { setError(ui.composerError, '用法：/btw 你的问题'); return; }
    if (ready.length) { setError(ui.composerError, '旁路提问不能带附件'); return; }
    if (!can('btw')) {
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
  if (!queueReply && !isLive() && state.conv?.nextTurns?.length) { toast('请先处理排队消息'); return; }
  const sent = fromComposer && wantsTranslation(text) ? await translated(text, queueReply ? { kind: 'queue' } : {}) : undefined;
  if (sent === null || (sent && state.sending)) return;
  const payload = sent ? sent.text : text;
  const translation = sent?.translation || undefined;
  if (queueReply) return nextTurns.send(queueReply, payload, ready, translation);
  if (isLive()) { sendFollowup(payload, ready, translation); return; }
  state.sending = true;
  const saved = { text: ui.input.value, attachments: state.attachments.slice() };
  const draft = !state.conv;
  const fromKey = composerKey();
  if (draft) {
    if (!fromComposer) saveComposer();
    state.conv = {
      id: null, title: '', messages: [], leafId: null, settings: null, projectId: state.draftProject, btw: [], pending: true,
    };
  }
  const conv = state.conv;
  const keep = fromComposer ? { draft: keptDraft(conv, saved) } : {};
  if (draft) {
    // Typing can continue before the server has assigned a conversation id.
    conv.pendingKey = 'pending:' + localId();
    if (fromComposer) {
      keep.draft.pendingKey = conv.pendingKey;
      adoptSide(fromKey, conv.pendingKey);
      adoptChat(fromKey, conv.pendingKey);
      adoptVoice(fromKey, conv.pendingKey);
    } else loadComposer(); // empty: the draft under fromKey was not what is being sent
  }
  const path = visiblePath();
  const parentId = path.length ? path[path.length - 1].id : null;
  const temp = {
    id: localId(), role: 'user', parentId, createdAt: new Date().toISOString(), status: 'sending',
    parts: [{ type: 'text', text: payload }], translation, attachments: ready.map((a) => ({ id: a.id, name: a.name, type: a.type, size: a.size, image: a.image })),
  };
  const prevLeaf = conv.leafId;
  conv.messages.push(temp);
  conv.leafId = temp.id;
  if (fromComposer) {
    ui.input.value = '';
    state.attachments = [];
    drafts.delete(fromKey);
    renderAttachments();
    autosize();
  }
  renderKeepingPlace();
  let retryOffline = false;
  try {
    const attachments = ready.map((a) => a.id);
    let res;
    if (draft) {
      res = await deliver('/api/conversations', { ...selBody(), projectId: conv.projectId || undefined, message: { text: payload, translation, attachments }, enqueue: true, ...bodyExtra }, keep);
      if (state.conv === conv) saveComposer();
      moveComposer(conv.pendingKey || fromKey, `c:${res.conversation.id}`);
      Object.assign(conv, res.conversation, { pending: false });
      delete conv.pendingKey;
      if (state.conv === conv) setChatUrl(`#${conv.id}`);
    } else {
      res = await deliver(`/api/conversations/${conv.id}/messages`, { text: payload, translation, parentId, attachments, enqueue: true, ...selBody(), ...bodyExtra }, keep);
    }
    conv.messages = conv.messages.filter((m) => m !== temp);
    if (res.waiting) conv.leafId = prevLeaf;
    else conv.messages.push(res.userMessage, res.assistantMessage);
    if (fromComposer) for (const a of saved.attachments) if (a.url) URL.revokeObjectURL(a.url);
    if (state.conv !== conv) { refreshList(); return; }
    if (!conv.title) conv.title = (text || ready[0]?.name || '').slice(0, 40);
    if (res.waiting) { await reloadCurrent(); return; }
    afterStart(res);
  } catch (err) {
    conv.messages = conv.messages.filter((m) => m !== temp);
    conv.leafId = prevLeaf;
    const reopened = state.conv !== conv && fromKey === composerKey();
    if (reopened || (draft && !fromComposer && state.conv === conv)) saveComposer();
    if (conv.pendingKey) {
      moveComposer(conv.pendingKey, fromKey);
      delete conv.pendingKey;
    }
    if (state.conv !== conv) {
      if (fromComposer) {
        stashDraft(conv, saved.text, saved.attachments);
        if (reopened) loadComposer();
        toast(`发送失败：${err.message}。内容已放回原对话的输入框`);
      } else if (reopened) loadComposer();
      return;
    }
    if (draft) state.conv = null;
    if (draft && !fromComposer) loadComposer();
    const restored = fromComposer ? restoreComposer(saved.text, saved.attachments) : false;
    render();
    if (err.status === 409 && err.data?.remoteOffline && restored) retryOffline = err.message;
    else if (err.status !== 401 && !err.declined) setError(ui.composerError, `发送失败：${err.message}${restored ? '。内容已放回输入框，可以重试' : ''}`);
  } finally {
    state.sending = false;
    updateChrome();
  }
  if (retryOffline) {
    loadMachines(true);
    const note = `${retryOffline}仍要先处理不依赖项目文件的部分吗？`;
    if (await confirmDialog('无法读取远程项目文件', note, '仍然发送', false)) send({ ...extra, ignoreOffline: true });
  }
}

/** What the outbox keeps of the composer until a send is answered. */
const keptDraft = (conv, saved) => ({ key: draftKey(conv), text: saved.text, files: serializeReady(saved.attachments) });
const nextTurns = createNextTurns({ state, ui, api, deliver, toast, drafts, draftKey, keptDraft, saveComposer, loadComposer,
  renderAttachments, autosize, updateChrome, reloadCurrent });

/** Messages an earlier page was still sending when it was reloaded or closed. */
function finishSends() {
  return deliver.resume({
    arrived(draft, id) { moveComposer(draft.pendingKey, `c:${id}`); },
    sent(path, res, draft) {
      refreshList();
      const id = res.conversation?.id || path.split('/')[3];
      moveComposer(draft.pendingKey, `c:${id}`);
      if (state.conv?.id === id) reloadCurrent();
      else if (res.conversation && !state.conv && !ui.input.value.trim() && !state.attachments.length) openConversation(id);
      toast(path.endsWith('/next-turns') ? queueNotice(res.queueStatus) : '刚才没发完的消息已经发出');
    },
    back(draft, why) {
      saveComposer();
      moveComposer(draft.pendingKey, draft.key);
      drafts.giveBack(draft.key, draft.text, draft.files.map((f) => ({ ...f, key: `back-${f.id}`, status: 'ready', url: f.image ? `/api/uploads/${encodeURIComponent(f.id)}` : null })), draft.askMode);
      if (draft.key === composerKey()) loadComposer();
      toast(why ? `有一条消息没有发出：${why}。内容已放回输入框` : '有一条之前没发出的消息，内容已放回输入框');
    },
  });
}

/** Adds to the running reply; Claude Code picks it up after the step it is on. */
async function sendFollowup(text, ready, translation) {
  const conv = state.conv;
  const msgId = state.run.messageId;
  const saved = { text: ui.input.value, attachments: state.attachments.slice() };
  const temp = {
    id: localId(), text, translation, createdAt: new Date().toISOString(), sending: true,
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
    const { followup } = await deliver(`/api/conversations/${conv.id}/followups`, { replyId: msgId, text, translation, attachments: ready.map((a) => a.id) }, { draft: keptDraft(conv, saved) });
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
    if (state.conv?.id !== conv.id) { stashDraft(conv, saved.text, saved.attachments); toast('补充没有送达，内容已放回原对话的输入框'); return; }
    if (m && state.conv === conv) scheduleMessageRender(m);
    const restored = restoreComposer(saved.text, saved.attachments);
    if (err.status === 409 && (err.data?.replyChanged || err.message === '这条回复已经结束，请直接发送')) {
      // A definite rejection, not a transport failure: show the chat as it is now.
      await reloadCurrent();
      if (state.conv?.id === conv.id) {
        const reason = err.data?.replyChanged ? '回复已切换，未发出。' : isLive() ? '这条回复的输入已关闭，补充未送达。请等当前回复结束后发送。' : '上一条回复已结束，现在可以直接发送。';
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
  state.askMode = 'add';
  appendToComposer(`（以下是刚才的一条旁路问答，供参考）\n${quoteLines(`问：${b.question}`)}\n>\n${quoteLines(`答：${b.answer}`)}`);
}

async function submitEdit(msg, value, onDelivered) {
  const text = value.trim();
  const attachments = (msg.attachments || []).map((a) => a.id);
  if (!text && !attachments.length) return;
  if (isLive() || state.sending) return;
  const sent = wantsTranslation(text) ? await translated(text, { kind: 'edit', onDelivered, parentId: msg.parentId, live: false, attachments }) : undefined;
  if (sent === null) return;
  await startTurn(`/api/conversations/${state.conv.id}/messages`, {
    text: sent ? sent.text : text, translation: sent?.translation || undefined, parentId: msg.parentId, attachments, ...selBody(),
  }, () => { if (state.editing === msg.id) state.editing = null; }, onDelivered);
}

/** Starts a reply outside the composer: once however often it is tapped, and only in its own chat. */
async function startTurn(path, body, before, onDelivered) {
  const conv = state.conv;
  if (isLive() || state.sending) return;
  state.sending = true;
  updateChrome();
  try {
    const res = await deliver(path, body);
    onDelivered?.();
    if (state.conv !== conv) { refreshList(); return; } // it runs there; that chat loads it when opened
    before?.();
    conv.messages.push(...[res.userMessage, res.assistantMessage].filter(Boolean));
    afterStart(res);
  } catch (err) {
    if (err.status !== 401 && !err.declined) toast(err.message);
  } finally {
    state.sending = false;
    updateChrome();
  }
}

async function regenerate(assistantId) {
  await startTurn(`/api/conversations/${state.conv.id}/regenerate`, { userMessageId: byId().get(assistantId).parentId, ...selBody() });
}

const steerCtrl = createSteerController({
  state, ui, api, toast, setError, localId, runMessage, selBody, afterStart,
  closeStream, reloadCurrent, restoreComposer, stashDraft, renderAttachments, autosize, updateChrome, drafts, draftKey,
});
/** Whether what the chat is on has `feature` (FEATURES in src/runtime-manager.js); unknown counts as yes. */
const can = (feature) => runtimeInfo(currentRuntime())?.features?.[feature] !== false;
const chatActions = createChatActions({
  state, ui, api, toast, confirmDialog, openMenu, startTurn,
  openConversation, reloadCurrent, refreshList, renderList, render,
  byId, isLive, addFiles: (f) => addFiles(f), takesFiles: () => can('files'), updateContextMeter: setContextMeter, updateChrome,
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

/* ================= attachments ================= */

const attachments = createAttachments({
  state, list: ui.attachList, input: ui.input, api, toast, changed: () => { updateChrome(); saveComposer(); }, loggedOut: () => showLogin(),
  parked: (a) => drafts.uploadReady(a),
  kept: (a) => state.attachments.includes(a) || drafts.allExtras().some((d) => d.attachments?.includes(a)),
});
function renderAttachments() { attachments.render(); }
function addFiles(files) { if (translating()) toast('翻译中，发出后再添加附件'); else attachments.add(files); }

/* ================= layout ================= */

const narrow = window.matchMedia('(max-width: 767px)');
const coarse = window.matchMedia('(pointer: coarse)');

function setDrawer(open) {
  document.body.classList.toggle('drawer-open', open);
  ui.scrim.hidden = !open;
  ui.menu.setAttribute('aria-expanded', String(open));
  if (open) ui.newChat.focus();
}

const setChatUrl = installPanelHistory(narrow, temporaryLayers({ closeDrawer: () => { setDrawer(false); ui.menu.focus(); } }));

function toggleSidebar() {
  if (narrow.matches) { setDrawer(!document.body.classList.contains('drawer-open')); return; }
  const collapsed = document.body.classList.toggle('sb-collapsed');
  store.set('aw.sb', collapsed ? 'collapsed' : 'open');
  ui.menu.setAttribute('aria-expanded', String(!collapsed));
  (collapsed ? ui.menu : ui.sbCollapse).focus();
}

const fitInput = fitText(ui.input);
function autosize() { fitInput(); updateChrome(); }

function newChat(projectId = null) {
  resetChat(`new:${projectId || ''}`);
  startDraft(projectId);
  if (narrow.matches) setDrawer(false);
}

/* ================= wiring ================= */

hydrateIcons();
applyTheme(getTheme());
guardUnsaved(document, confirmDialog);

initLogin({ api, onSignedIn: showApp });

ui.composer.addEventListener('submit', (e) => { e.preventDefault(); send(); });
ui.composer.addEventListener('click', (e) => { if (e.target === ui.composer) ui.input.focus(); });
ui.input.addEventListener('input', () => autosize());
draftAutosave(ui.input, () => { if (authed) saveComposer(); });
ui.input.addEventListener('keydown', (e) => {
  if (handleMentionKey(e)) return;
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229 || coarse.matches) return;
  if ((e.metaKey || e.ctrlKey) && isLive() && state.askMode === 'add') {
    e.preventDefault();
    steerCtrl.steerNow({ includeComposer: true });
    return;
  }
  e.preventDefault();
  if (!ui.send.disabled) send();
});
ui.input.addEventListener('paste', (e) => chatActions.handleLongPaste(e));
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
ui.attachBtn.addEventListener('click', (e) => { e.stopPropagation(); openPlusMenu(ui.attachBtn); });
const syncEnterKeyHint = () => {
  const hint = coarse.matches ? 'enter' : 'send';
  ui.input.setAttribute('enterkeyhint', hint);
  $('sd-input')?.setAttribute('enterkeyhint', hint);
};
syncEnterKeyHint();
coarse.addEventListener('change', syncEnterKeyHint);
const doLogout = async () => {
  try { await api('/api/logout', { method: 'POST', body: {} }); } catch { /* already logged out */ }
  showLogin();
};
/** What a button sends gets a chat of its own; the draft of a new chat stays where it is, files and all. */
function sendApart(text, projectId = null) {
  if (state.sending) { toast('上一条还在发送，请稍后再点一次'); return; }
  newChat(projectId);
  send({ overrideText: text });
}
const askAiPrompt = (text) => sendApart(text, state.conv ? null : state.draftProject);
const settingsHooks = {
  confirmAction: confirmDialog,
  currentProject, currentRuntime: () => runtimeInfo(currentRuntime()), projects: () => state.projects,
  api, toast, getTheme, setTheme, logout: doLogout, confirmLogout: confirmDialog, askAi: askAiPrompt, openMemory, openUsage,
  reloadModels: loadModels, translateSummary, openTranslateSettings,
  openModelPop: () => { document.getElementById('settings-dialog')?.close(); openModelPop(); },
  runtimes: () => state.runtimes,
  defaultRuntime: () => state.defaultRuntime,
  prefs: () => state.prefs || { model: 'default', effort: null },
  setPrefs: (p) => { state.prefs = { ...state.prefs, ...p }; updateModelChrome(); renderAccountTrigger(); },
  rerender: () => { imageNodes.clear(); render(); },
};
initUsage({
  api, toast, confirm: confirmDialog,
  runtimes: () => state.runtimes,
  defaultRuntime: () => state.defaultRuntime,
  projects: () => state.projects,
  openConversation: (cid) => openConversation(cid),
  openStatus, openSettings, reloadModels: loadModels,
});
initPlaces({ usage: openUsage });
initSettings(settingsHooks);
initChatLinks({ api });
const watchFiles = createFileWatch({ state, api, render });
const fillUser = createUserMessage({
  state, coarse, attachmentView, textOf, sentText, isLive, canBranchFrom, branchNav, submitEdit, render, toast,
});
initTranslate({
  api, deliver, toast, ui, input: ui.input,
  prefs: () => state.prefs || {}, setPrefs: settingsHooks.setPrefs,
  runtimes: () => state.runtimes, currentRuntime,
  chatKey: composerKey, composerText: () => ui.input.value.trim(), saveDraft: () => saveComposer(),
  pin: () => ({
    convId: state.conv?.id || null, projectId: state.conv ? state.conv.projectId : state.draftProject, live: isLive(),
    parentId: isLive() ? state.run.messageId : (visiblePath().at(-1)?.id ?? null), sel: selBody(),
    attachments: state.attachments.filter((a) => a.status === 'ready').map((a) => a.id),
  }),
  dropDraft: (key, text) => {
    const shown = composerKey() === key;
    if ((shown ? ui.input.value : drafts.get(key)?.text || '').trim() !== text) return;
    drafts.delete(key);
    if (shown) { loadComposer(); reloadCurrent(); }
  },
  onChange: () => updateChrome(), refreshList,
});
initVoice({
  api, deliver, prefs: () => state.prefs || {}, chatKey: composerKey,
  serverHears: () => Boolean(state.serverFeatures?.hearing), addToDraft: (key, text) => drafts.append(key, text),
});
initSidebarFooter({
  runtimes: () => state.runtimes, defaultRuntime: () => state.defaultRuntime, openSettings,
  closeDrawer: () => { if (narrow.matches) setDrawer(false); },
});
initCenter({
  api, confirm: confirmDialog, isAuthed: () => authed, closeDrawer: () => { if (narrow.matches) setDrawer(false); },
  open: { memory: openMemory, tasks: openTasks, monitor: openMonitor },
  prefs: () => state.prefs || {},
  openConversation: (cid) => openConversation(cid),
  runTodoWithAi: (todo) => {
    sendApart(`请帮我完成这条待办（id: ${todo.id}）：\n${todo.text}${todo.note ? `\n补充说明：${todo.note}` : ''}`, todo.projectId || null);
  },
  currentProject, projects: () => state.projects,
});
initProjectSettings({ api, toast, refreshList, openTeam, findProject: (pid) => state.projects.find((p) => p.id === pid) || null,
  openConversation: (id) => { if (narrow.matches) setDrawer(false); return openConversation(id); } });
initGitPanel({
  api, toast, confirm: confirmDialog, currentConvId: () => state.conv?.id || null,
  currentProjectKey: () => currentProject()?.id || 'default',
  findProject: (pid) => state.projects.find((p) => p.id === pid) || null,
});
initTeam({ api, toast, confirm: confirmDialog, findProject, refreshList, openConversation,
  openFile: (id, path, at = findProject(id)?.remote) => openSource(at ? remoteSource(at.machineId, at.path, path, at.machine) : projectSource(id, path)) });
initMemory({ api, toast, confirm: confirmDialog, askAi: askAiPrompt, refreshCenter });
initResizers();
initFiles({
  api, toast, confirm: confirmDialog, askName, openMenu, quoteToChat: appendToComposer,
  openViewer, mdImage: readerImage, machines, closeOthers: () => { closeBrowser({ focus: false }); closeTerminal({ focus: false }); closeSide({ focus: false }); },
});
initMachines({ api, toast, confirm: (title, text) => confirmDialog(title, text, '删除', true) });
initMonitor({
  api, toast, confirm: confirmDialog, askName,
  // Connecting or disconnecting a computer changes the runtimes the model picker offers.
  modelsChanged: async () => { await loadModels(); updateModelChrome(); },
});
onMachinesChange((list) => {
  if (!authed) return;
  let changed = false;
  for (const { remote } of state.projects) {
    const machine = remote && list.find((m) => m.id === remote.machineId);
    if (machine && remote.online !== machine.online) { remote.online = machine.online; changed = true; }
  }
  if (changed) renderList();
  updateChrome();
});
initTerminal({ api, toast, claudeCommands, loadCommandIndex,
  loadClaudeCommand: (id) => {
    const command = claudeCommands().find((c) => c.id === id);
    return command ? loadToolDetail(command.messageId, id) : Promise.resolve();
  }, closeOthers: () => { closeBrowser({ focus: false }); closeFiles({ focus: false }); closeSide({ focus: false }); } });
initSidebar({
  setChatUrl,
  state, api, toast, showBanner, updateChrome, store, openMenu, askName, confirmDialog, newChat, openFiles, newProject,
  openConversation, convMenu, render, openProjectSettings, openGitPanel, openTasks, openTeam, closeDrawer: () => { if (narrow.matches) setDrawer(false); },
});
initSide({
  api, toast, announce, bring: bringBtw,
  conv: () => state.conv,
  supported: () => can('btw'),
  serviceName: () => runtimeDisplayName(runtimeInfo(currentRuntime())),
  ensureConv: ensureConversation, chatKey: composerKey,
  onPromoted: async (newId) => { await refreshList(); await openConversation(newId); },
  blockedReason: () => state.conv?.pending ? '正在创建对话，请稍后提问' : '',
  closeOthers: () => { closeBrowser({ focus: false }); closeFiles({ focus: false }); closeTerminal({ focus: false }); },
});
const PANELS = { files: openFiles, terminal: openTerminal, browser: openBrowser, side: openSide };
for (const b of document.querySelectorAll('.panel-tab[data-panel]')) b.addEventListener('click', () => PANELS[b.dataset.panel]());
initUiPrefs({
  api, toast, isAuthed: () => authed,
  askAi: askAiPrompt,
  onBehaviorEvent: setBehaviorInsights,
  onVersionEvent: setVersionState, onMemoryEvent: () => { refreshMemoryIfOpen(); refreshCenter(); },
  onNotifyEvent, onConvEvent: chatActions.onConvEvent, onCheckpointsEvent,
  onUploadsEvent: (e) => { watchFiles(e); onStorageEvent(); },
  onTasksEvent: (e) => { onTasksEvent(); onDailyEvent(); onSidebarTasks(e.tasks); },
  onTodosEvent: () => { onTodosEvent(); refreshCenter(); }, onDailyEvent: () => { onDailyEvent(); refreshCenter(); },
  onModelsEvent: () => loadModels(), onUsageEvent,
  onProjectsEvent: (e) => { refreshList(); onTeamEvent(e); },
});
setFactsProvider(() => {
  const m = getContextMeter();
  const live = isLive();
  return {
    context_pct: m && (m.state === 'ready' || m.state === 'compacted') ? m.usedPct : null,
    run_state: live ? (runMessage()?.status === 'stopping' ? 'stopping' : 'running') : 'idle',
    has_conversation: Boolean(state.conv?.id),
    can_compact: Boolean(state.conv?.id && !live && (m ? m.canCompact : can('compact'))),
    has_unread_notify: Boolean(document.querySelector('[data-widget-id="notify"] .ws-dot')),
    lifecycle_stage: getLifecycle()?.effectiveStage || 'onboarding',
  };
});
registerWidgetRunners({
  upload: () => pickFiles(),
  slash: () => setComposer('/'),
  context: (anchor, slot) => (slot === 'composer_bar' || slot === 'topbar_tools'
    ? openContextPopover(anchor, { onCompact: () => sendCommand('/compact'), onOpenStatus: () => openStatus(), isLive })
    : openStatus()),
  compact: () => sendCommand('/compact'),
  handoff: () => openHandoffDialog(),
  model: (anchor) => openModelPop(anchor),
  files: () => (document.getElementById('files-panel')?.hidden === false ? closeFiles() : openFiles()),
  terminal: () => (document.getElementById('term-panel')?.hidden === false ? closeTerminal() : openTerminal()),
  browser: () => (document.getElementById('browser-panel')?.hidden === false ? closeBrowser() : openBrowser()),
  side: () => (document.getElementById('side-panel')?.hidden === false ? closeSide() : openSide()),
  git: () => openGitPanel({ tab: 'git' }),
  workbench: () => openCenter(),
  daily: () => openCenter('daily'),
  todos: () => openCenter('todos'),
  memory: () => openMemory(),
  tasks: () => openTasks(),
  monitor: () => openMonitor(),
  notify: (anchor) => openNotifyInbox(anchor),
  usage: () => openUsage(),
  settings: () => openSettings(),
  // Permission mode has one control, in Settings › 权限与安全; the chip and menu row show it.
  perm: () => openSettings('security'),
});
initSlotRenderer({
  prefs: () => state.prefs || { permissionMode: 'auto' },
  runtimeFeature: can,
  onWorkspacePick: noteWorkspacePick,
  openLayoutEditor: () => openSettings('layout-editor'),
});
initNotifyInbox({
  api, toast, showBanner, openSettings, currentConvId: () => state.conv?.id || null,
  openConversation: (id) => { if (narrow.matches) setDrawer(false); openConversation(id); },
  closeOtherPopovers: () => closePops(),
});
initPalette({
  api, toast, input: () => ui.input, currentConvId: () => state.conv?.id || null,
  currentProjectKey: () => currentProject()?.id || 'default', projectName: (id) => state.projects.find((p) => p.id === id)?.name,
  newChat: () => newChat(currentProject()?.id || null),
  forkCurrent: () => chatActions.forkConversation(),
  sendCommand, openStatus, openHandoff: openHandoffDialog, exportCurrent: () => state.conv?.id && exportMarkdown(state.conv.id),
  openFiles, openGitPanel, openTerminal, openBrowser, openSide, openCenter, openMemory, openTasks, openMonitor, openUsage, openSettings, openModelPop,
  openConversation: (id, opts) => { if (narrow.matches) setDrawer(false); openConversation(id, opts); },
  jumpToMessage: (mid) => chatActions.jumpToMessage(mid),
});
initBehavior({ api, toast, isAuthed: () => authed, askAi: askAiPrompt, isLive, hasConversation: hasMessages });
const rerenderEmpty = () => { updateChrome(); if (authed) renderList(); if (!hasMessages()) renderMessages(); };
onUiConfigChange(rerenderEmpty);
onLifecycleChange(rerenderEmpty);
onBehaviorInsightsChange(rerenderEmpty);
installCodeCopyHandler(toast);
initExtras({
  newProject,
  api, toast, openMenu, currentProject, newChat: (id = currentProject()?.id || null) => newChat(id), openModelPop, openBrowser, openFiles, openTerminal, openGitPanel, openSide, pickFiles, setComposer, sendCommand,
  askAi: askAiPrompt, openMemory, openHandoff: openHandoffDialog, forkCurrent: () => chatActions.forkConversation(), openChatFind,
  projects: () => state.projects,
  input: () => ui.input,
  currentConv: () => (state.conv?.id ? { id: state.conv.id, live: isLive() } : null),
  models: () => modelsOf(),
  runtimes: () => state.runtimes,
  defaultRuntime: () => state.defaultRuntime,
  currentRuntime: () => runtimeInfo(currentRuntime()),
  currentSel, limitRow: contextLimit.row,
  toggleFastMode,
  prefs: () => state.prefs || { model: 'default', effort: null },
  confirm: (title, text) => confirmDialog(title, text, '删除', true),
  openConversation: (id) => { if (narrow.matches) setDrawer(false); openConversation(id); },
  renameCurrent: () => (state.conv?.id ? renameConversation(state.conv.id, state.conv.title || '') : toast('当前还没有对话')),
});
initDownloads();
initHandoffDoc({
  api, toast, isAuthed: () => authed, currentProject, openPath, openSettings, isLive, isSending: () => state.sending,
  currentConv: () => (state.conv?.id ? { id: state.conv.id, title: state.conv.title || '', hasMessages: hasMessages() && can('session') } : null),
  sendInCurrent: (prompt) => send({ overrideText: prompt }),
  startWithHandoff: (_relPath, prompt) => { newChat(currentProject()?.id || null); setComposer(joinTexts(prompt, ui.input.value)); ui.input.focus(); },
});
ui.fileInput.addEventListener('change', () => {
  addFiles([...ui.fileInput.files]);
  ui.fileInput.value = '';
});
ui.stop.addEventListener('click', () => steerCtrl.stopOnly());
ui.steerBtn?.addEventListener('click', () => steerCtrl.steerFromButton());
// The new chat buttons stay in the current project, as in its sidebar section.
for (const b of [ui.newChat, ui.topNew]) b.addEventListener('click', () => newChat(b === ui.newChat ? null : currentProject()?.id || null));
ui.sbCollapse.addEventListener('click', toggleSidebar);
ui.menu.addEventListener('click', toggleSidebar);
ui.scrim.addEventListener('click', () => setDrawer(false));
ui.convMenuBtn.addEventListener('click', () => state.conv && convMenu(ui.convMenuBtn, state.conv.id));
/**
 * A path a reply names that lives on one of the owner's computers: inside the remote project's
 * folder, a Linux/macOS path on the message's remote runtime host, or a Windows path inside a
 * machine's allowed folders. Null otherwise (a host path).
 */
function remoteTarget(raw, msgMachine = null) {
  let p = String(raw || '').trim().replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(p)) p = `/${p}`;
  if (!p.startsWith('/')) return null;
  const win = /^\/[A-Za-z]:/.test(p);
  const fold = (x) => (/^\/[A-Za-z]:/.test(x) ? x.toLowerCase() : x);
  const candidates = [];
  const project = currentProject();
  if (project?.remote) candidates.push({ machineId: project.remote.machineId, root: project.remote.path, label: project.remote.machine || '' });
  if (msgMachine) {
    for (const m of machines()) {
      if (m.host === msgMachine) for (const r of m.roots) candidates.push({ machineId: m.id, root: r.path, label: m.name });
    }
  }
  if (win) for (const m of machines()) for (const r of m.roots) candidates.push({ machineId: m.id, root: r.path, label: m.name });
  for (const c of candidates) {
    const root = c.root.replace(/\/$/, '');
    if (fold(p) === fold(root) || fold(p).startsWith(`${fold(root)}/`)) return { ...c, rel: p.slice(root.length).replace(/^\//, '') };
  }
  return null;
}

function openReplyPath(path, anchorEl = null) {
  const msgId = anchorEl?.closest?.('article.msg')?.dataset?.id;
  const msg = msgId ? byId().get(msgId) : null;
  const msgMachine = msg?.machine || msg?.requested?.machine || state.conv?.settings?.machine || null;
  const t = remoteTarget(path, msgMachine);
  if (t && t.rel) openRemote(t.machineId, t.root, t.rel, t.label);
  else openPath(path, state.conv?.id || null);
}

ui.messages.addEventListener('click', (e) => {
  const modified = e.ctrlKey || e.metaKey || e.shiftKey;
  const pathLink = e.target.closest('.path-link');
  if (pathLink) {
    if (modified && pathLink.href) return;
    e.preventDefault();
    openReplyPath(pathLink.dataset.path, pathLink);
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
  else if (action === 'copy-msg') {
    loadFullText(byId().get(id)).then((msg) => copyText(textOf(msg), btn))
      .catch((err) => { if (err.name !== 'AbortError' && err.status !== 401) toast(err.message); });
  }
  else if (action === 'edit') { state.editing = id; fillUser.reset(); render(); }
  else if (action === 'regenerate') regenerate(id);
  else if (action === 'regen-menu') chatActions.openRegenerateMenu(btn, id, regenerate);
  else if (action === 'fork-msg') chatActions.forkConversation(state.conv?.id, id);
  else if (action === 'del-msg') chatActions.deleteMessage(id);
  else if (action === 'branch') switchBranch(id, Number(btn.dataset.dir));
  else if (action === 'open-browser') openBrowser();
  else if (action === 'steer-now') steerCtrl.steerNow({ replyId: btn.dataset.replyId });
  else if (action === 'withdraw-followup') steerCtrl.withdrawFollowup(id);
  else if (action === 'refill' || action === 'refill-followup') steerCtrl.refillFollowup(id, btn.dataset.text || '');
});
ui.messages.addEventListener('keydown', (e) => {
  const pathLink = e.key === 'Enter' && e.target.closest('.path-link');
  if (pathLink) { e.preventDefault(); openReplyPath(pathLink.dataset.path, pathLink); }
});
// Quoting: select text in a message, then 引用 adds it to the composer as a Markdown quote.
initQuote({
  messages: ui.messages, scroller: ui.scroller, composer: ui.composer, jump: ui.jump,
  append: appendToComposer, askSide, canSide: () => can('btw'),
});
bindComposerMode(ui.askMode, ui.input, ui.askUnavailable, (mode) => {
  state.askMode = mode;
  updateChrome();
  saveComposer();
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
initImageViewer();
ui.projChip.addEventListener('click', () => openFiles());
ui.projectForm.addEventListener('submit', (e) => { e.preventDefault(); createProject(); });
ui.projectDialog.addEventListener('close', () => { if (!ui.projectDialog.open) onProjectCreated = null; });
ui.projectLoc.addEventListener('change', projectLocation);
$('project-cancel').addEventListener('click', () => ui.projectDialog.close());
ui.scroller.addEventListener('scroll', () => {
  const d = distanceFromBottom();
  state.stick = d < 80;
  if (state.stick) ui.jump.hidden = true;
  else if (d > 400) ui.jump.hidden = false;
}, { passive: true });
ui.jump.addEventListener('click', () => scrollToBottom(true));
keepEnd(ui.scroller, () => state.stick && !state.editing, () => scrollToBottom());
measureRoomAbove(ui.composer.parentElement, ui.scroller);
watchBar(ui.send.closest('.composer-bar'), $('composer-slot'));

bindModelPickerEvents({ openModelPop, closePops, positionPop, narrow, onModelsRefreshed: invalidateCommands });
ui.popScrim.addEventListener('click', () => closePops());
ui.renameCancel.addEventListener('click', () => ui.renameDialog.close('cancel'));

document.addEventListener('keydown', (e) => {
  if (handleMenuBackKey(e)) return;
  if (e.key === 'Escape') {
    const ctxPop = $('ctx-pop');
    if (!ui.modelPop.hidden || !ui.menuPop.hidden || (ctxPop && !ctxPop.hidden)) { closePops(true); return; }
    if (document.body.classList.contains('drawer-open')) { setDrawer(false); ui.menu.focus(); }
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'o' || e.key === 'O')) { e.preventDefault(); newChat(); }
});
narrow.addEventListener('change', () => { setDrawer(false); closePops(); });
window.addEventListener('hashchange', () => {
  const id = location.hash.slice(1);
  if (openPlace(id)) history.replaceState(history.state, '', state.conv ? `#${state.conv.id}` : location.pathname);
  else if (id && id !== state.conv?.id) openConversation(id);
  else if (!id && state.conv?.id) startDraft(state.draftProject); // Back to where a new chat was begun
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !ui.app.hidden) {
    refreshList();
    if (state.conv && isLive() && !state.es) reloadCurrent();
    else if (state.stick) chatActions.markCurrentRead();
  }
});

(async function boot() {
  startLive();
  try {
    const { authenticated, admin } = await api('/api/session');
    state.admin = admin;
    if (admin?.accessUntil) {
      const expire = () => {
        const left = admin.accessUntil - Date.now();
        if (left > 0) setTimeout(expire, Math.min(left, 2147483647));
        else location.reload();
      };
      expire();
    }
    if (authenticated) await showApp();
    else showLogin();
  } catch (err) {
    ui.boot.textContent = `${err.message}。连上后会自动打开…`;
    reportLost();
    openOffline({ ui, state, renderList, openConversation, showBanner });
    await whenOnline();
    location.reload();
  }
}());
