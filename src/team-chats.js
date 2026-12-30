// Which of a project's chats its members may read, and what they get to read of them. The owner's
// choice per space and per member lives in team-store.js; here it is applied, anew for every
// request, to the chats as they are now. Members only ever get a projection: the text of the branch
// on show, masked (visit-text.js), of replies that are finished. A half-written reply could hold
// half a secret, which no mask recognises.
import { isLight } from './conversation-light.js';
import { tokenizeQuery } from './search.js';
import { isUntakenRun } from './scheduled-runs.js';
import { pathTo } from './store.js';
import { TeamError } from './team-store.js';
import { readCopy } from './published-chats.js';
import { valuesOf, visitMessages, visitText } from './visit-text.js';

const LIVE = new Set(['running', 'stopping']);
const LISTED = 500; // in the overview; a search finds the others
const PAGE = 60;
const PAGE_CHARS = 400 * 1024;
const KEEP_CHARS = 12e6; // masked text kept ready for the next search or page
const TITLES = 5000;
const SLICE_MS = 15;
const MAX_WAITING = 6;
const REF = /^([\w-]{1,64}):(\d{1,6})$/;
const gone = () => new TeamError(404, '对话未共享或已收回');

/** Around the first hit, from masked text only. */
function excerpt(text, term) {
  const flat = text.replace(/\s+/g, ' ').trim();
  const at = Math.max(0, flat.toLowerCase().indexOf(term));
  const start = Math.max(0, at - 24);
  return `${start ? '…' : ''}${flat.slice(start, at + 70)}${flat.length > at + 70 ? '…' : ''}`;
}

export class TeamChats {
  constructor(team, store) {
    Object.assign(this, { team, store });
    this.titles = new Map();
    this.kept = new Map(); // a chat's light form -> its masked text, least recently used first
    this.keptChars = 0;
    this.searching = Promise.resolve();
    this.waiting = 0;
  }

  title(conv) {
    const raw = conv.title || '';
    let masked = this.titles.get(raw);
    if (masked === undefined) {
      masked = visitText(raw) || '未命名对话';
      if (this.titles.size >= TITLES) this.titles.clear();
      this.titles.set(raw, masked);
    }
    return masked;
  }

  /* ---------- which ---------- */

  /** The chat this one took its text from: a fork, a side question made a chat, work handed on by a chat. */
  origin(conv) {
    return conv.forkedFrom?.convId || conv.askedIn || conv.dispatchedBy || null;
  }

  /**
   * Whether the space shares `conv` at all. A chat made from another one says what that one says:
   * following the space, it is shown only while its origin may be. What the owner hid in one space
   * is not shown by another it is moved to; naming a chat in a space overrides both.
   */
  shared(id, conv) {
    if (!conv || conv.projectId !== id || conv.archived) return false;
    const { mode, include, exclude } = this.team.sharing(id);
    if (mode === 'manual' || exclude.includes(conv.id)) return false;
    if (include.includes(conv.id)) return true;
    return mode === 'all' && !this.away(id, conv);
  }

  /** Not shown by 「同步本项目对话」 on its own, although it is in the project. */
  away(id, conv) {
    const seen = new Set();
    for (let c = conv; c; ) {
      if (seen.has(c.id) || this.team.hiddenSomewhere(c.id)) return true;
      seen.add(c.id);
      const from = this.origin(c);
      // A copy that no longer says of what: nobody can tell whether that was meant to be seen.
      if (!from) return Boolean(c.messages?.[0]?.inherited);
      if (this.team.hiddenSomewhere(from)) return true;
      const source = this.store.glance(from);
      if (source && source.projectId !== id) return true;
      c = source;
    }
    return false;
  }

  /** For the owner's settings: every chat of the project, and why one would stay out by itself. */
  choices(id) {
    return this.store.list().filter((c) => c.projectId === id).map((c) => ({
      id: c.id, title: c.title || '未命名对话', archived: Boolean(c.archived),
      from: this.origin(c), away: this.away(id, c),
    }));
  }

  /** What one member may read, asked again at every step: rights can end while a file is being read. */
  scope(id, personId) {
    const { team, store } = this;
    const grant = () => {
      const m = team.member(id, personId);
      if (!team.active(m)) throw new TeamError(404, '访问已结束');
      return m.chats || 'snapshots'; // an invitation from before chats could be shared gives no more than it did
    };
    const live = () => ['inherit', 'text', 'media'].includes(grant());
    const media = () => grant() === 'media' || (grant() === 'inherit' && team.sharing(id).files);
    const shows = (convId) => live() && this.shared(id, store.glance(convId));
    const fixed = (item) => grant() !== 'none' && !team.sharing(id).exclude.includes(item.convId);
    const row = (c) => ({
      convId: c.id, title: this.title(c), at: c.updatedAt,
      ...(c.messages?.some((m) => LIVE.has(m.status)) ? { running: true } : {}),
      ...(isUntakenRun(c) ? { task: true } : {}),
    });

    const index = () => {
      const all = live() ? store.list().filter((c) => this.shared(id, c)) : [];
      return {
        live: all.slice(0, LISTED).map(row), liveCount: all.length,
        published: (team.space(id).published || []).filter(fixed).map((item) => ({ convId: item.convId, title: this.title(item), at: item.at })),
      };
    };

    const snapshot = (convId) => {
      const item = team.space(id).published?.find((x) => x.convId === convId && fixed(x));
      if (!item) throw gone();
      return readCopy({ convId, title: item.title, at: item.at, messages: item.messages });
    };

    /** The line of the overview for one chat, or null for one this member does not get to see. */
    const glimpse = (convId) => (shows(convId) ? row(store.glance(convId)) : null);

    /** The masked entries of a chat, as this member may have them. */
    const entries = async (convId) => {
      if (!shows(convId)) throw gone();
      const messages = await this.projected(store.glance(convId));
      if (!messages || !shows(convId)) throw gone();
      const files = media();
      return messages.flatMap(({ files: attached, ...m }) => {
        if (!attached) return [m];
        return [files ? { ...m, files: attached } : { ...m, closed: attached.length }];
      });
    };

    /**
     * A window of a chat: the newest entries; those `before` or `after` one; those `around` one; or
     * all `from` one on, which is how an open page follows the chat.
     */
    const read = async (convId, { before, after, around, from, room = PAGE_CHARS, most = PAGE } = {}) => {
      const all = await entries(convId);
      const at = (ref) => {
        const i = all.findIndex((m) => m.ref === ref);
        if (i < 0) throw new TeamError(404, '这条消息已不在当前分支');
        return i;
      };
      let start;
      let end = all.length;
      if (around) { start = Math.max(0, at(around) - 10); end = Math.min(all.length, start + most); }
      else if (after) { start = at(after) + 1; end = Math.min(all.length, start + most); }
      else {
        if (before) end = at(before);
        const first = from ? all.findIndex((m) => m.ref === from) : -1; // gone with its branch: the newest page then
        start = first < 0 ? Math.max(0, end - most) : first;
      }
      if (!around && !after) {
        // A few very long messages fill a page as well; the oldest wait for the next one.
        let left = room;
        let first = end;
        while (first > start && (first === end || all[first - 1].text.length <= left)) { first -= 1; left -= all[first].text.length; }
        start = first;
      }
      const conv = store.glance(convId);
      return { ...row(conv), messages: all.slice(start, end), earlier: start, later: all.length - end };
    };

    /** The entry a reference names, or null. */
    const entry = async (convId, ref) => (REF.test(ref || '') ? (await entries(convId)).find((m) => m.ref === ref) || null : null);

    /** Whether an attachment is one of those this member is shown in the chat. */
    const holds = async (convId, fileId) => media() && (await entries(convId)).some((m) => m.files?.some((f) => f.id === fileId));

    const search = (query, cancelled = () => false) => {
      const terms = tokenizeQuery(String(query || '').slice(0, 200));
      return this.oneSearch(async () => {
        const matches = [];
        if (!terms.length || !live()) return matches;
        for (const { id: convId } of store.list().filter((c) => this.shared(id, c))) {
          if (cancelled()) return [];
          const found = await entries(convId).catch((err) => { if (err instanceof TeamError && err.status === 404) return null; throw err; });
          if (!found) { live(); continue; } // withdrawn meanwhile; a member who is gone stops here
          const conv = row(store.glance(convId));
          const title = conv.title.toLowerCase();
          const texts = found.map((m) => m.text.toLowerCase());
          if (!terms.every((t) => title.includes(t) || texts.some((text) => text.includes(t)))) continue;
          let hit = texts.findIndex((text) => terms.every((t) => text.includes(t)));
          if (hit < 0 && !terms.every((t) => title.includes(t))) hit = texts.findIndex((text) => terms.some((t) => text.includes(t)));
          matches.push({ ...conv, ...(hit < 0 ? {} : { ref: found[hit].ref, excerpt: excerpt(found[hit].text, terms.find((t) => texts[hit].includes(t))) }) });
        }
        return matches.filter((m) => shows(m.convId));
      });
    };

    return { index, shows, glimpse, media, snapshot, read, entry, holds, search };
  }

  /* ---------- the text ---------- */

  /** One member's search reads every shared chat. They go one after the other, and few may wait. */
  oneSearch(fn) {
    if (this.waiting >= MAX_WAITING) throw new TeamError(429, '正在搜索的人太多，请稍后再试');
    this.waiting += 1;
    const mine = this.searching.then(fn);
    this.searching = mine.catch(() => {}).then(() => { this.waiting -= 1; });
    return mine;
  }

  /**
   * The masked entries of `conv`, attachments named; null if the chat is gone. Kept for as long as
   * the chat rests on disk: its light form is replaced whenever somebody has had it open to change.
   */
  async projected(conv) {
    const known = this.kept.get(conv);
    if (known) {
      this.kept.delete(conv);
      this.kept.set(conv, known);
      return known.messages;
    }
    const whole = await this.store.peek(conv.id).catch(() => null); // one that cannot be read is not shown
    if (!whole) return null;
    const messages = [];
    let since = performance.now();
    const breathe = async () => { // masking a long chat must not hold up everybody else
      if (performance.now() - since < SLICE_MS) return;
      await new Promise(setImmediate);
      since = performance.now();
    };
    // A password given in one message is hidden where another one repeats it.
    const values = valuesOf(whole);
    let step = values.next();
    for (; !step.done; step = values.next()) await breathe();
    for (const m of pathTo(whole, whole.leafId)) {
      messages.push(...visitMessages({ leafId: m.id, messages: [m] }, { references: true, media: true, known: step.value }));
      await breathe();
    }
    if (isLight(conv) && this.store.glance(conv.id) === conv) this.keep(conv, messages);
    return messages;
  }

  keep(conv, messages) {
    const chars = messages.reduce((n, m) => n + m.text.length + 100, 0);
    if (chars > KEEP_CHARS || this.kept.has(conv)) return;
    this.kept.set(conv, { messages, chars });
    this.keptChars += chars;
    for (const [key, value] of this.kept) {
      if (this.keptChars <= KEEP_CHARS) return;
      this.kept.delete(key);
      this.keptChars -= value.chars;
    }
  }
}
