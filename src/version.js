// Single Source of Truth for MambaBot version metadata, structured CHANGELOG.md parsing,
// non-blocking remote update checks (ETag cached, graceful offline fallback), and two-state
// unread/available update status. Zero HTTP-layer imports.
import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJsonAtomic } from './fsutil.js';

const ROOT_DIR = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const PKG_PATH = join(ROOT_DIR, 'package.json');
const CHANGELOG_PATH = join(ROOT_DIR, 'CHANGELOG.md');
const COMMIT_PATH = join(ROOT_DIR, 'DEPLOYED_COMMIT');

const AUTO_CHECK_MS = 6 * 60 * 60 * 1000;
const MIN_FORCE_GAP_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;

function readPackageVersion(pkgPath = PKG_PATH) {
  try {
    const raw = JSON.parse(readFileSync(pkgPath, 'utf8'));
    return typeof raw?.version === 'string' && raw.version.trim() ? raw.version.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const APP_VERSION = readPackageVersion();

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/;

export function parseSemver(v) {
  const m = String(v || '').trim().match(SEMVER_RE);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
  };
}

/** Standard SemVer comparison: returns -1, 0, or 1 (null if either input is not SemVer). */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1;
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const x = pa.pre[i];
    const y = pb.pre[i];
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) {
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else if (nx !== null) return -1;
    else if (ny !== null) return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function parseBullet(raw) {
  const text = raw.trim();
  const m = text.match(/^\*\*(.+?)\*\*\s*[:：]\s*([\s\S]*)$/);
  if (!m) return { title: '', files: [], detail: text, subItems: [] };
  let title = m[1].trim();
  const files = [];
  const fileParen = title.match(/\s*\(([^()]*`[^`]+`[^()]*)\)\s*$/);
  if (fileParen) {
    for (const fm of fileParen[1].matchAll(/`([^`]+)`/g)) files.push(fm[1]);
    title = title.slice(0, fileParen.index).trim();
  }
  return { title, files, detail: m[2].trim(), subItems: [] };
}

/** Parses MambaBot CHANGELOG.md (supporting versioned, date-only & Unreleased headings + 2-level lists). */
export function parseChangelog(markdown) {
  const entries = [];
  let cur = null;
  let lastHighlight = null;
  for (const line of String(markdown || '').split(/\r?\n/)) {
    if (line.startsWith('## ')) {
      const h = line.slice(3).trim();
      let m = h.match(/^(\d{4}-\d{2}-\d{2})\s+-\s+v?(\d+\.\d+\.\d+(?:-[\w.]+)?):\s*(.+)$/);
      if (m) {
        cur = { version: m[2], tag: `v${m[2]}`, date: m[1], title: m[3].trim(), highlights: [] };
      } else if ((m = h.match(/^(\d{4}-\d{2}-\d{2})\s+-\s+(.+)$/))) {
        cur = { version: null, tag: m[1], date: m[1], title: m[2].trim(), highlights: [] };
      } else if ((m = h.match(/^Unreleased\s*-\s*(.+)$/i))) {
        cur = { version: null, tag: '历史更新', date: '', title: m[1].trim(), highlights: [] };
      } else {
        cur = { version: null, tag: '', date: '', title: h, highlights: [] };
      }
      entries.push(cur);
      lastHighlight = null;
      continue;
    }
    if (!cur) continue;
    const sub = line.match(/^\s{2,}[-*]\s+(.+)$/);
    if (sub && lastHighlight) {
      lastHighlight.subItems.push(sub[1].trim());
      continue;
    }
    const top = line.match(/^[-*]\s+(.+)$/);
    if (top) {
      lastHighlight = parseBullet(top[1]);
      cur.highlights.push(lastHighlight);
    }
  }
  return entries;
}

export class VersionService {
  constructor({
    dataDir,
    current = APP_VERSION,
    changelogPath = CHANGELOG_PATH,
    commitPath = COMMIT_PATH,
    enabled = true,
    repo = 'guangxiangdebizi/mambabot-oss',
    checkUrl = '',
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
    events = null,
  }) {
    this.dataDir = dataDir;
    this.cachePath = join(dataDir, 'version-check.json');
    this.current = current;
    this.changelogPath = changelogPath;
    this.commitPath = commitPath;
    this.enabled = enabled;
    this.repo = repo;
    this.checkUrl = checkUrl;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.events = events;
    this.hasPriorInstall = false;
    this.legacySeen = null;
    this.commit = '';
    this.cache = {
      etag: null, latestVersion: null, releaseUrl: null, publishedAt: null,
      summary: '', checkedAt: 0, checkState: enabled ? 'idle' : 'disabled',
      seenVersion: null, dismissedVersion: null,
    };
    this.clCache = null; // { sig, entries }
    this.inFlight = null;
    this.timer = null;
  }

  async load({ hasPriorInstall = false, legacySeen = null, legacyDismissed = null } = {}) {
    this.hasPriorInstall = Boolean(hasPriorInstall);
    this.legacySeen = legacySeen && parseSemver(legacySeen) ? legacySeen : null;
    const saved = await readJson(this.cachePath, null);
    if (saved && typeof saved === 'object') this.cache = { ...this.cache, ...saved };
    if (!this.cache.seenVersion || !parseSemver(this.cache.seenVersion)) {
      this.cache.seenVersion = this.legacySeen || (this.hasPriorInstall ? '0.16.0' : this.current);
    }
    if (!this.cache.dismissedVersion && legacyDismissed && parseSemver(legacyDismissed)) {
      this.cache.dismissedVersion = legacyDismissed;
    }
    if (!this.enabled) this.cache.checkState = 'disabled';
    this.commit = (await readFile(this.commitPath, 'utf8').catch(() => '')).trim().slice(0, 12);
    return this;
  }

  scheduleBackgroundCheck(delayMs = 15_000) {
    if (!this.enabled || !this.fetchImpl) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.now() - (this.cache.checkedAt || 0) >= AUTO_CHECK_MS) {
        this.check({ force: false }).catch(() => {});
      }
    }, delayMs);
    this.timer.unref?.();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  async readChangelog() {
    try {
      const st = await stat(this.changelogPath);
      const sig = `${st.size}:${Math.floor(st.mtimeMs)}`;
      if (this.clCache && this.clCache.sig === sig) return this.clCache.entries;
      const md = await readFile(this.changelogPath, 'utf8');
      const entries = parseChangelog(md);
      this.clCache = { sig, entries };
      return entries;
    } catch {
      return [];
    }
  }

  summary(overrides = {}) {
    const seenVersion = overrides?.seenVersion ?? this.cache.seenVersion ?? this.current;
    const dismissedVersion = overrides && 'dismissedVersion' in overrides
      ? overrides.dismissedVersion
      : (this.cache.dismissedVersion || null);
    const latest = this.cache.latestVersion || null;
    const cmpLatest = latest ? compareSemver(latest, this.current) : null;
    const updateAvailable = Boolean(cmpLatest !== null && cmpLatest > 0 && latest !== dismissedVersion);
    const cmpSeen = seenVersion ? compareSemver(this.current, seenVersion) : null;
    const justUpdated = Boolean(cmpSeen !== null && cmpSeen > 0);
    return {
      current: this.current,
      tag: `v${this.current}`,
      commit: this.commit || null,
      repo: this.repo,
      latest,
      updateAvailable,
      justUpdated,
      seenVersion: seenVersion || this.current,
      dismissedVersion: dismissedVersion || null,
      checkEnabled: this.enabled,
      checkState: this.enabled ? (this.cache.checkState || 'idle') : 'disabled',
      checkedAt: this.cache.checkedAt ? new Date(this.cache.checkedAt).toISOString() : null,
      releaseUrl: this.cache.releaseUrl || (this.repo ? `https://github.com/${this.repo}/releases` : null),
      publishedAt: this.cache.publishedAt || null,
      latestSummary: this.cache.summary || '',
    };
  }

  async ack({ seenVersion, dismissVersion } = {}) {
    let changed = false;
    if (seenVersion !== undefined) {
      const s = String(seenVersion || '').replace(/^v/, '').trim();
      if (!parseSemver(s)) throw Object.assign(new Error('无效的 seenVersion 版本号'), { status: 400 });
      this.cache.seenVersion = s;
      changed = true;
    }
    if (dismissVersion !== undefined) {
      if (dismissVersion === null || dismissVersion === '') {
        this.cache.dismissedVersion = null;
        changed = true;
      } else {
        const d = String(dismissVersion).replace(/^v/, '').trim();
        if (!parseSemver(d)) throw Object.assign(new Error('无效的 dismissVersion 版本号'), { status: 400 });
        this.cache.dismissedVersion = d;
        changed = true;
      }
    }
    if (changed) await writeJsonAtomic(this.cachePath, this.cache).catch(() => {});
    const view = this.summary();
    this.events?.emit('version', { version: view });
    return view;
  }

  async fetchJson(url, extraHeaders = {}) {
    const headers = { 'User-Agent': `MambaBot/${this.current}`, Accept: 'application/vnd.github+json', ...extraHeaders };
    const res = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    return res;
  }

  async fetchRemoteLatest() {
    if (this.checkUrl) {
      const res = await this.fetchJson(this.checkUrl, this.cache.etag ? { 'If-None-Match': this.cache.etag } : {});
      if (res.status === 304) return { unchanged: true };
      if (!res.ok) return { state: res.status === 403 || res.status === 429 ? 'rate_limited' : 'offline' };
      const j = await res.json();
      const v = String(j?.version || j?.tag_name || '').replace(/^v/, '').trim();
      if (!parseSemver(v)) return { state: 'offline' };
      return {
        latestVersion: v,
        releaseUrl: j.url || j.html_url || this.cache.releaseUrl,
        publishedAt: j.publishedAt || j.published_at || null,
        summary: String(j.summary || j.body || '').trim().slice(0, 360),
        etag: res.headers?.get?.('etag') || null,
      };
    }
    const base = `https://api.github.com/repos/${this.repo}`;
    const relRes = await this.fetchJson(`${base}/releases/latest`, this.cache.etag ? { 'If-None-Match': this.cache.etag } : {});
    if (relRes.status === 304) return { unchanged: true };
    if (relRes.status === 403 || relRes.status === 429) return { state: 'rate_limited' };
    if (relRes.ok) {
      const r = await relRes.json();
      const v = String(r?.tag_name || r?.name || '').replace(/^v/, '').trim();
      if (parseSemver(v)) {
        return {
          latestVersion: v,
          releaseUrl: r.html_url || `https://github.com/${this.repo}/releases/tag/v${v}`,
          publishedAt: r.published_at || null,
          summary: String(r.name || r.body || '').split('\n').slice(0, 3).join('\n').trim().slice(0, 360),
          etag: relRes.headers?.get?.('etag') || null,
        };
      }
    }
    if (relRes.status === 404) {
      const tagRes = await this.fetchJson(`${base}/tags?per_page=10`);
      if (tagRes.status === 403 || tagRes.status === 429) return { state: 'rate_limited' };
      if (tagRes.ok) {
        const tags = await tagRes.json();
        const best = (Array.isArray(tags) ? tags : [])
          .map((t) => String(t?.name || '').replace(/^v/, '').trim())
          .filter((v) => parseSemver(v))
          .sort((a, b) => compareSemver(b, a))[0];
        if (best) {
          return {
            latestVersion: best,
            releaseUrl: `https://github.com/${this.repo}/releases/tag/v${best}`,
            publishedAt: null,
            summary: '',
            etag: null,
          };
        }
      }
      const pkgRes = await this.fetchJson(`https://raw.githubusercontent.com/${this.repo}/main/package.json`);
      if (pkgRes.ok) {
        const pkg = await pkgRes.json();
        const v = String(pkg?.version || '').replace(/^v/, '').trim();
        if (parseSemver(v)) {
          return {
            latestVersion: v,
            releaseUrl: `https://github.com/${this.repo}`,
            publishedAt: null,
            summary: '',
            etag: null,
          };
        }
      }
    }
    return { state: 'offline' };
  }

  async check({ force = false, prefs } = {}) {
    if (!this.enabled || !this.fetchImpl) {
      this.cache.checkState = 'disabled';
      return this.summary(prefs);
    }
    const age = this.now() - (this.cache.checkedAt || 0);
    if (!force && age < AUTO_CHECK_MS && this.cache.checkState === 'ok') return this.summary(prefs);
    if (force && age < MIN_FORCE_GAP_MS && this.cache.checkedAt > 0 && this.cache.checkState === 'ok') {
      return { ...this.summary(prefs), throttled: true };
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        const res = await this.fetchRemoteLatest();
        if (res.unchanged) {
          this.cache.checkedAt = this.now();
          this.cache.checkState = 'ok';
        } else if (res.latestVersion) {
          this.cache = {
            ...this.cache,
            latestVersion: res.latestVersion,
            releaseUrl: res.releaseUrl || this.cache.releaseUrl,
            publishedAt: res.publishedAt ?? this.cache.publishedAt,
            summary: res.summary ?? this.cache.summary,
            etag: res.etag || this.cache.etag,
            checkedAt: this.now(),
            checkState: 'ok',
          };
        } else {
          this.cache.checkState = res.state || 'offline';
        }
      } catch {
        this.cache.checkState = 'offline';
      }
      await writeJsonAtomic(this.cachePath, this.cache).catch(() => {});
      const view = this.summary(prefs);
      this.events?.emit('version', { version: view });
      return view;
    })().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
}
