import { appendFile, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';

// Whether the lines to the owner's computers hold (设备监控 › 线路). Each line is looked at once a
// minute, page open or not, and what was seen is kept as stretches of time: { id, from, to, up,
// stage }. Uptime, number of drops, usual cause and both alerts are read from those stretches.
// Time nobody looked (MambaBot was not running) belongs to no stretch and counts as neither.
//
// Two alerts, because a line fails in two ways: it stays down, or it keeps coming back for a few
// minutes. The second never lasts long enough for the first, so it is judged by the share of the
// last hour the line was up.
//
// Watched: every connected computer, and what <configDir>/link-watch.json adds (see readExtra). A
// computer with more than one line (link-probe.js, `paths`) is there while one of them holds; each
// of them is watched as well, so that a lost second line is told while it is not needed yet.

const MIN = 60 * 1000;
export const DEFAULTS = {
  everyMs: MIN,
  confirmMs: 10 * 1000, // one failed look proves nothing: a second one after this long does
  downAlertMs: 5 * MIN,
  windowMs: 60 * MIN, // a line that comes and goes is judged over this long
  windowSeenMs: 45 * MIN, // of which at least this much must have been looked at
  flakyBelow: 0.8,
  flakyDrops: 3,
  steadyFrom: 0.95,
  waitMs: 3 * MIN, // how long a new reply waits for a line that was up just now
  recentMs: 5 * MIN,
  keepMs: 30 * 24 * 60 * MIN,
  saveMs: 5 * MIN,
};
const SILENT = 'handshakeTimeout'; // as link-probe.js calls it
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;

/** Extra lines: [{ id, name, ssh }] or [{ id, name, via, host, port, backup: true, everySec }]. */
export function readExtra(raw, log = console) {
  return (Array.isArray(raw) ? raw : []).flatMap((x) => {
    const ok = x && ID_RE.test(x.id) && (x.via ? ID_RE.test(x.via) && HOST_RE.test(x.host) : ID_RE.test(x.ssh));
    if (!ok) { log.warn?.('link-watch.json 里有一条线路写得不对，已跳过'); return []; }
    return [{
      id: x.id, name: String(x.name || x.id).slice(0, 40), backup: Boolean(x.backup), everyMs: x.everySec > 0 ? x.everySec * 1000 : null,
      ...(x.via ? { via: x.via, host: x.host, port: Number(x.port) || 22 } : { ssh: x.ssh }),
    }];
  });
}

/** What the stretches of one line say about the time between `from` and `to`. */
export function summarize(stretches, from, to) {
  const out = { seenMs: 0, upMs: 0, drops: 0, longestMs: 0, cause: '' };
  const causes = new Map();
  for (const s of stretches) {
    const ms = Math.min(s.to, to) - Math.max(s.from, from);
    if (ms < 0 || s.to < from) continue;
    out.seenMs += ms;
    if (s.up) { out.upMs += ms; continue; }
    if (s.from >= from) out.drops += 1;
    out.longestMs = Math.max(out.longestMs, ms);
    causes.set(s.detail, (causes.get(s.detail) || 0) + 1);
  }
  out.cause = [...causes].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  out.ratio = out.seenMs ? out.upMs / out.seenMs : null;
  return out;
}

export class LinkWatch {
  /** @param probe  (line) → { up, stage, detail }, see link-probe.js */
  constructor({ dataDir, configDir, hosts, probe, notifications = null, log = console, now = Date.now, timing = {} }) {
    Object.assign(this, { hosts, probe, notifications, log, now });
    this.t = { ...DEFAULTS, ...timing };
    this.extraFile = join(configDir, 'link-watch.json');
    this.logFile = join(dataDir, 'link-lines.jsonl'); // finished stretches, one per line
    this.stateFile = join(dataDir, 'link-lines.json'); // the current ones, and alerts already sent
    this.extra = [];
    this.paths = new Map(); // id of a computer with several lines → those lines
    this.stretches = new Map(); // id → stretches, oldest first; the last one is the current one
    this.state = new Map(); // id → { nextAt, failing, alert, downAlertAt }
    this.timer = null;
    this.savedAt = 0;
    this.dirty = false; // something changed that a restart must not forget
    this.writing = Promise.resolve();
  }

  async load() {
    this.extra = readExtra(await readJson(this.extraFile, []), this.log);
    const oldest = this.now() - this.t.keepMs;
    const lines = (await readFile(this.logFile, 'utf8').catch(() => '')).split('\n').filter(Boolean);
    const all = lines.flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
    const kept = all.filter((s) => s.to >= oldest);
    const saved = await readJson(this.stateFile, {});
    const open = Array.isArray(saved.open) ? saved.open.filter((s) => s?.id && s.to >= oldest) : [];
    for (const s of [...kept, ...open]) {
      const last = this.current(s.id);
      if (last?.from === s.from) last.to = Math.max(last.to, s.to); // written to both before a crash
      else this.list(s.id).push(s);
    }
    for (const [id, a] of Object.entries(saved.alerts || {})) Object.assign(this.of(id), a);
    if (kept.length < lines.length) {
      await writeFile(`${this.logFile}.tmp`, kept.map((s) => `${JSON.stringify(s)}\n`).join(''), { mode: 0o600 });
      await rename(`${this.logFile}.tmp`, this.logFile);
    }
    return this;
  }

  list(id) {
    if (!this.stretches.has(id)) this.stretches.set(id, []);
    return this.stretches.get(id);
  }

  of(id) {
    if (!this.state.has(id)) this.state.set(id, { nextAt: 0, failing: null, alert: null, downAlertAt: 0 });
    return this.state.get(id);
  }

  current(id) { return this.list(id).at(-1) || null; }

  lines() {
    const own = this.hosts.items.map((h) => ({ id: h.host, name: h.name, ssh: h.host, backup: false, everyMs: null }));
    return [...own.filter((l) => !this.extra.some((x) => x.id === l.id)), ...this.extra];
  }

  /** The lines a computer has, once a look has found more than one. */
  pathsOf(line, found) {
    if (!found) {
      if (this.current(line.id)?.up) this.paths.delete(line.id); // it has only one now
      return [];
    }
    const lines = found.map(({ port }, i) => ({ id: `${line.id}#${port}`, name: `${line.name} · ${i ? `备用线路${found.length > 2 ? ` ${i}` : ''}` : '主线路'}`, backup: true, of: line.id, everyMs: line.everyMs }));
    this.paths.set(line.id, lines);
    return lines;
  }

  start() {
    this.timer ||= setInterval(() => this.tick(), Math.min(5000, this.t.confirmMs));
    this.timer.unref?.();
    this.tick();
  }

  async close() {
    clearInterval(this.timer);
    this.timer = null;
    if (this.stretches.size) await this.save();
  }

  tick() {
    return Promise.all(this.lines().filter((l) => this.of(l.id).nextAt <= this.now() && !this.of(l.id).busy).map((l) => this.look(l)));
  }

  async look(line) {
    const st = this.of(line.id);
    st.busy = true;
    const every = line.everyMs || this.t.everyMs;
    try {
      const res = await this.probe(line).catch(() => ({ up: false, stage: 'unknown', detail: 'SSH 连接失败' }));
      const at = this.now();
      st.nextAt = at + every;
      this.settle(line, res, at);
      this.pathsOf(line, res.paths).forEach((path, i) => this.settle(path, res.paths[i], at));
      if (this.dirty || at - this.savedAt > this.t.saveMs) await this.save();
    } finally {
      st.busy = false;
    }
  }

  /** What a look at `line` showed goes into its record, and what follows from that is told. */
  settle(line, res, at) {
    const st = this.of(line.id);
    const cur = this.current(line.id);
    const known = cur && at - cur.to < 3 * (line.everyMs || this.t.everyMs) + this.t.confirmMs ? cur : null;
    if (res.up || known?.up === false) {
      st.failing = null;
      this.record(line, known, { up: res.up, stage: res.stage, detail: res.detail }, at, at);
    } else if (!st.failing) {
      st.failing = { at, stage: res.stage };
      st.nextAt = at + this.t.confirmMs;
      return;
    } else {
      this.record(line, known, { up: false, stage: res.stage, detail: res.detail }, st.failing.at, at);
      st.failing = null;
    }
    this.judge(line, at);
  }

  /** Extends the current stretch, or ends it and begins the next. */
  record(line, known, { up, stage, detail }, from, to) {
    // Down for the reason seen last: a line that is cut stays silent only until the server gives the dead connection up.
    if (known && known.up === up) { Object.assign(known, { to }, up ? {} : { stage, detail }); return; }
    const list = this.list(line.id);
    const last = list.at(-1);
    if (last) this.writing = this.writing.then(() => appendFile(this.logFile, `${JSON.stringify(last)}\n`, { mode: 0o600 })).catch((err) => this.log.warn?.('线路记录保存失败', err.message));
    if (known) this.log.info?.(`线路${up ? '恢复' : `断开（${detail}）`} ${line.id}${up ? `，断了 ${Math.round((from - known.from) / 1000)} 秒` : ''}`);
    list.push({ id: line.id, from, to, up, ...(up ? {} : { stage, detail }) });
    const oldest = to - this.t.keepMs;
    while (list[0].to < oldest) list.shift();
    this.dirty = true;
  }

  save() {
    this.savedAt = this.now();
    this.dirty = false;
    const alerts = Object.fromEntries([...this.state].filter(([, s]) => s.alert || s.downAlertAt).map(([id, s]) => [id, { alert: s.alert, downAlertAt: s.downAlertAt }]));
    const open = [...this.stretches.values()].map((l) => l.at(-1)).filter(Boolean);
    this.writing = this.writing.then(() => writeJsonAtomic(this.stateFile, { open, alerts })).catch((err) => this.log.warn?.('线路记录保存失败', err.message));
    return this.writing;
  }

  judge(line, at) {
    const st = this.of(line.id);
    const cur = this.current(line.id);
    const hour = summarize(this.list(line.id), at - this.t.windowMs, at);
    const seen = hour.seenMs >= this.t.windowSeenMs;
    const flaky = seen && hour.drops >= this.t.flakyDrops && hour.ratio < this.t.flakyBelow;
    if (st.alert === 'flaky') {
      if (seen && !hour.drops && hour.ratio >= this.t.steadyFrom) { st.alert = null; this.settled(line); }
      return;
    }
    if (flaky) { st.alert = 'flaky'; this.dirty = true; this.notify(line, 'flaky', cur, hour, at); return; }
    if (cur.up) { if (st.alert) this.settled(line); st.alert = null; return; }
    if (st.alert || at - cur.from < this.t.downAlertMs) return;
    st.alert = 'down';
    // A standby is down with the computer it goes through, or belongs to; that computer has its own notice.
    if (this.current(line.via || line.of)?.up === false) return;
    if (at - st.downAlertAt < this.t.windowMs) return;
    st.downAlertAt = at;
    this.dirty = true;
    this.notify(line, 'down', cur, hour, at);
  }

  /** The line is back: what was said about it is over. */
  settled(line) {
    this.notifications?.resolve?.(`link:${line.id}`).catch(() => {});
  }

  notify(line, kind, cur, hour, at) {
    const what = line.backup && !line.of ? '备用线路' : '线路';
    const mins = Math.round((at - cur.from) / MIN);
    // The line still takes connections and nobody answers at its end: the computer is stuck. A line that
    // was cut looks like this only until the server notices (ClientAliveInterval, docs/links.md).
    const stuck = cur.stage === SILENT && !line.via;
    const text = kind === 'flaky'
      ? { title: `${what}时断时续：${line.name}`, body: `最近 1 小时只连上 ${Math.round(hour.ratio * 100)}% 的时间，断了 ${hour.drops} 次，多为「${hour.cause}」。反复断开又恢复，通常是网络在切断连接${stuck ? '，也可能是电脑时不时卡住' : ''}，电脑没有关。` }
      : stuck && !line.of ? { title: `电脑没有应答：${line.name}`, body: `线路还通着，但电脑 ${mins} 分钟没有应答，多半是它自己卡住了：硬盘、内存或处理器忙不过来。缓过来后会自动接上。` }
      : { title: `${what}断开：${line.name}`, body: `${cur.detail}，已断 ${mins} 分钟。${line.of ? '电脑还连得上，但只剩另一条线路。' : line.backup ? '主线路出问题时将没有退路。' : '电脑可能关机、休眠或断网，连上后会自动恢复。'}` };
    // A laptop that is switched off is no emergency; a line that keeps breaking, or a lost standby, is.
    this.notifications?.dispatch({ kind: 'device_offline', subject: `link:${line.id}`, severity: kind === 'flaky' || line.backup ? 'high' : 'normal', ...text }).catch(() => {});
  }

  /** How long a new reply may wait for `host`: a while if its line was up just now, else not at all. */
  patience(host) {
    const at = this.now();
    const cur = this.current(host);
    if (!cur || at - cur.to > this.t.recentMs) return 0;
    return cur.up || at - cur.from < this.t.recentMs ? this.t.waitMs : 0;
  }

  view(days = 7) {
    const at = this.now();
    return this.lines().flatMap((line) => [line, ...(this.paths.get(line.id) || [])]).map((line) => {
      const cur = this.current(line.id);
      const known = cur && at - cur.to < 3 * (line.everyMs || this.t.everyMs) + this.t.confirmMs + MIN ? cur : null;
      const sum = summarize(this.list(line.id), at - days * 24 * 60 * MIN, at);
      return {
        id: line.id, name: line.name, backup: line.backup, days,
        online: known ? known.up : null, since: known ? new Date(known.from).toISOString() : null,
        detail: known?.up === false ? known.detail : '', flaky: this.of(line.id).alert === 'flaky',
        seenSec: Math.round(sum.seenMs / 1000), ratio: sum.ratio, drops: sum.drops, cause: sum.cause, longestSec: Math.round(sum.longestMs / 1000),
      };
    });
  }
}
