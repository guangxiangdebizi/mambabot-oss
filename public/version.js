// Client-side version state, SSE sync, unread-dot acknowledgement, and Settings "版本与更新" view.
// Renders structured release highlights directly from the server's CHANGELOG.md single source of truth.
import { icon } from './icons.js';
import { el } from './dom.js';
import { whenInZone as when } from './tasks.js';
import { trackEvent } from './behavior.js';

const SEEN_KEY = 'aw.seenVersion';

let versionState = null;
let changelogCache = null;
const listeners = new Set();

function readLocalSeen() {
  try { return localStorage.getItem(SEEN_KEY) || ''; } catch { return ''; }
}
function writeLocalSeen(v) {
  try { if (v) localStorage.setItem(SEEN_KEY, v); } catch { /* private mode */ }
}

export function getVersionState() { return versionState; }

export function hasVersionBadge(v = versionState) {
  if (!v) return false;
  if (v.updateAvailable) return true;
  if (v.justUpdated && readLocalSeen() !== v.current) return true;
  return false;
}

export function versionBadgeText(v = versionState) {
  if (!v) return '';
  if (v.updateAvailable && v.latest) return `新版本 v${v.latest}`;
  if (v.justUpdated && readLocalSeen() !== v.current) return `已更新 v${v.current}`;
  return '';
}

export function onVersionChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function setVersionState(next) {
  if (!next || typeof next !== 'object') return;
  versionState = { ...next };
  if (!versionState.justUpdated && versionState.current) writeLocalSeen(versionState.current);
  for (const fn of listeners) {
    try { fn(versionState); } catch { /* ignore */ }
  }
}

function renderHighlights(highlights = []) {
  const ul = el('ul', 'ver-highlights');
  for (const item of highlights) {
    const li = el('li', 'ver-hi');
    const head = el('div', 'ver-hi-head');
    if (item.title) head.append(el('strong', 'ver-hi-title', item.title));
    if (item.files?.length) {
      const files = el('span', 'ver-hi-files');
      for (const f of item.files.slice(0, 3)) files.append(el('code', 'ver-file-pill', f));
      head.append(files);
    }
    if (head.children.length) li.append(head);
    if (item.detail) li.append(el('p', 'ver-hi-detail', item.detail));
    if (item.subItems?.length) {
      const sub = el('ul', 'ver-sublist');
      for (const s of item.subItems) sub.append(el('li', '', s));
      li.append(sub);
    }
    ul.append(li);
  }
  return ul;
}

/** Builds the "版本与更新" + "运行环境" sections inside Settings › 版本与账户. */
export function versionSettingsSection(section, h) {
  const slot = el('div', 'ver-slot');
  let checking = false;
  let loaded = Boolean(changelogCache);

  const render = () => {
    const v = versionState || changelogCache?.version || null;
    const entries = changelogCache?.entries || [];
    const clis = changelogCache?.clis || [];
    const sec = section('版本与更新');

    const hero = el('div', 'ver-hero');
    const left = el('div', 'ver-hero-main');
    const logo = el('img', 'ver-logo');
    logo.src = '/icon.svg';
    logo.alt = '';
    logo.width = 34;
    logo.height = 34;

    const info = el('div', 'ver-hero-info');
    const titleRow = el('div', 'ver-title-row');
    titleRow.append(el('strong', 'ver-name', `MambaBot ${v?.tag || ''}`.trim()));
    if (v?.updateAvailable && v.latest) {
      titleRow.append(el('span', 'ver-pill warn', `发现新版本 v${v.latest}`));
    } else if (v?.checkState === 'ok') {
      titleRow.append(el('span', 'ver-pill ok', '已是最新版本'));
    } else if (v?.checkState === 'disabled') {
      titleRow.append(el('span', 'ver-pill muted', '离线模式'));
    } else if (v?.checkState === 'offline') {
      titleRow.append(el('span', 'ver-pill muted', '暂未联网检查'));
    }
    const metaParts = [];
    if (v?.commit) metaParts.push(`构建 ${v.commit.slice(0, 7)}`);
    if (v?.checkedAt) metaParts.push(`上次检查 ${when(v.checkedAt)}`);
    else if (v?.checkState === 'disabled') metaParts.push('已通过环境变量关闭联网更新检查');
    else metaParts.push('点击右侧可手动检查远端发布');
    info.append(titleRow, el('span', 'ver-meta', metaParts.join(' · ')));
    left.append(logo, info);

    const acts = el('div', 'ver-hero-acts');
    if (v?.checkEnabled !== false) {
      const checkBtn = el('button', 'btn btn-ghost btn-sm', checking ? '检查中…' : '检查更新');
      checkBtn.type = 'button';
      checkBtn.disabled = checking;
      checkBtn.addEventListener('click', async () => {
        checking = true;
        render();
        try {
          const res = await h.api('/api/version/check', { method: 'POST', body: {} });
          if (res?.version) setVersionState(res.version);
          if (res?.version?.checkState === 'offline') h.toast?.('当前无法连接更新源，请稍后再试');
          else if (res?.version?.checkState === 'rate_limited') h.toast?.('检查过于频繁，已保留上次结果');
          else if (res?.version?.updateAvailable) h.toast?.(`发现新版本 v${res.version.latest}`);
          else h.toast?.('当前已是最新版本');
        } catch (err) {
          if (err.status !== 401) h.toast?.(err.message);
        } finally {
          checking = false;
          render();
        }
      });
      acts.append(checkBtn);
    }
    if (v?.releaseUrl) {
      const gh = el('a', 'btn btn-ghost btn-sm');
      gh.href = v.releaseUrl;
      gh.target = '_blank';
      gh.rel = 'noopener noreferrer';
      gh.append(el('span', '', 'GitHub'), icon('arrow-up-right', 14));
      acts.append(gh);
    }
    hero.append(left, acts);
    sec.append(hero);

    // Conditional update banner when a newer remote version exists
    if (v?.updateAvailable && v.latest) {
      const banner = el('div', 'ver-update-banner');
      const bText = el('div', 'ver-update-text');
      bText.append(
        el('strong', '', `有可用更新：v${v.latest}`),
        el('p', '', v.latestSummary || '新版本已在仓库发布，可前往 GitHub 查看变更并拉取部署。'),
      );
      const bActs = el('div', 'ver-update-acts');
      if (v.releaseUrl) {
        const go = el('a', 'btn btn-primary btn-sm', '查看发布页');
        go.href = v.releaseUrl;
        go.target = '_blank';
        go.rel = 'noopener noreferrer';
        bActs.append(go);
      }
      const skip = el('button', 'link-btn', '忽略此版本');
      skip.type = 'button';
      skip.addEventListener('click', async () => {
        try {
          const res = await h.api('/api/version/ack', { method: 'POST', body: { dismissVersion: v.latest } });
          if (res?.version) setVersionState(res.version);
          h.toast?.(`已忽略 v${v.latest} 的更新提醒`);
        } catch (err) {
          if (err.status !== 401) h.toast?.(err.message);
        }
      });
      bActs.append(skip);
      banner.append(bText, bActs);
      sec.append(banner);
    }

    // Release notes from CHANGELOG.md (current expanded + past collapsed)
    const notesBox = el('div', 'ver-notes');
    if (!loaded) {
      notesBox.append(el('p', 'sheet-muted', '正在读取更新日志…'));
    } else if (!entries.length) {
      notesBox.append(el('p', 'sheet-muted', '暂未读取到更新日志。'));
    } else {
      const curIdx = v?.current ? entries.findIndex((e) => e.version === v.current) : -1;
      const primary = entries[curIdx >= 0 ? curIdx : 0];
      const others = entries.filter((e) => e !== primary);

      const curCard = el('div', 'ver-current');
      const curHead = el('div', 'ver-current-head');
      curHead.append(
        el('span', 'ver-current-tag', curIdx >= 0 ? `当前版本 · ${primary.tag}` : `最新记录 · ${primary.tag || '开发版'}`),
        primary.date ? el('span', 'sheet-meta', primary.date) : '',
      );
      curCard.append(curHead, el('p', 'ver-current-title', primary.title), renderHighlights(primary.highlights));
      notesBox.append(curCard);

      if (others.length) {
        const histLabel = el('p', 'ui-field-label ver-hist-label', `历史版本记录（${others.length}）`);
        const histList = el('div', 'ver-history');
        for (const entry of others.slice(0, 15)) {
          const det = el('details', 'ver-hist-item');
          const sum = el('summary', 'ver-hist-sum');
          sum.append(
            el('span', 'ver-hist-ver', entry.tag || '更新'),
            el('span', 'ver-hist-title', entry.title),
            entry.date ? el('span', 'ver-hist-date', entry.date) : '',
          );
          det.append(sum, renderHighlights(entry.highlights));
          histList.append(det);
        }
        notesBox.append(histLabel, histList);
      }
    }
    sec.append(notesBox);

    // Compact environment & CLI versions
    const envSec = section('运行环境');
    const dl = el('dl', 'kv');
    dl.append(el('dt', '', '站点地址'), el('dd', '', location.host));
    for (const c of clis) dl.append(el('dt', '', c.name), el('dd', '', c.version));
    envSec.append(dl);

    slot.replaceChildren(sec, envSec);
  };

  render();
  trackEvent('version_view', versionState?.current || 'about');
  (async () => {
    try {
      const data = await h.api('/api/version/changelog');
      changelogCache = data;
      loaded = true;
      if (data?.version) setVersionState(data.version);
      if (data?.version?.justUpdated) {
        writeLocalSeen(data.version.current);
        h.api('/api/version/ack', { method: 'POST', body: { seenVersion: data.version.current } })
          .then((r) => { if (r?.version) setVersionState(r.version); })
          .catch(() => {});
      }
      if (slot.isConnected) render();
    } catch {
      loaded = true;
      if (slot.isConnected) render();
    }
  })();

  const unsub = onVersionChange(() => { if (slot.isConnected) render(); });
  slot._cleanup = unsub;
  return slot;
}
