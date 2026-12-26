// Rules the owner sets in one conversation reach every other one with its next message.
//
// The system prompt cannot carry them: Claude Code keeps the prompt a session began with, so on
// --resume a rebuilt one is ignored (seen with 2.1.354), and Codex and Antigravity threads keep
// theirs too. What changed since this conversation last heard is therefore added to the message
// itself, which also leaves the prompt cache intact. Each reply records when it was told
// (`rulesAt`) and which reply language it goes by (`replyLanguage`, reply-language.js, unless it is
// the default); a branch reads the marks from its own ancestors. The past corrections closest to
// the message travel the same way (casebook.js).
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathTo } from './store.js';
import { isRuleCard } from './memory-ops.js';
import { CASES_HEAD } from './casebook.js';
import { DEFAULT_LANGUAGE, languageChange, replyLanguage } from './reply-language.js';

const DETAILED = 6;
const DETAIL_CHARS = 600;
const BLOCK_CHARS = 6000;
// Wide on purpose: a needless hint costs one line, a missed rule costs the owner a repetition.
const RULE_CUE = /以后|下次|记(?:住|在|到|进|下|一下)|不要再|别再|不许|不准|一律|默认|必须|每次|说过|强调|规矩|规则|原则|logic|remember|always|never/i;
const CAPTURE = '这条消息可能立了或改了长期规矩。若是，本轮就用 memory_upsert 写进对应卡片（先 memory_search，有就改原卡），不用等所有者说“记住”；一次性的要求不记。';

const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
const mtime = (path) => { try { return statSync(path).mtimeMs; } catch { return 0; } };
const read = (path) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
const names = (dir) => { try { return readdirSync(dir); } catch { return []; } };
const textOf = (content) => (typeof content === 'string' ? content : content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));

/** Replies the AI got to see its message of. */
const reached = (m) => m.status !== 'error' || Boolean(m.sessionId || m.codexThreadId || m.geminiSessionId);
/** What carries marks in a reply, oldest first: itself and the messages added to it that arrived. */
const heard = (m) => [m, ...(m.parts || []).filter((p) => p.type === 'followup' && !p.undelivered)];
/** Compacting may have lost what a conversation was told. */
const compacted = (m) => (m.parts || []).some((p) => p.type === 'compact' && p.state !== 'failed');

function append(content, block) {
  return typeof content === 'string' ? `${content}\n\n${block}` : [...content, { type: 'text', text: block }];
}

/** What the owner typed last in this branch, a message added to a running reply included. */
function lastWords(path) {
  for (const m of [...path].reverse()) {
    const said = m.role === 'user' ? textOf(m.parts || []) : (m.parts || []).filter((p) => p.type === 'followup' && p.text).at(-1)?.text;
    if (said) return said;
  }
  return '';
}

/** Lines of the shared rule file that were added or dropped since `since` (its revisions stay on disk). */
function profileChanges(dir, since) {
  if (!dir || mtime(join(dir, 'head')) <= since) return [];
  const head = read(join(dir, 'head')).trim();
  const before = names(dir).filter((n) => /^[0-9a-f]{64}$/.test(n) && n !== head)
    .map((n) => ({ n, at: mtime(join(dir, n)) })).filter((r) => r.at <= since).sort((a, b) => b.at - a.at)[0];
  if (!before) return [];
  const lines = (n) => read(join(dir, n)).split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- '));
  const [now, old] = [lines(head), lines(before.n)];
  const added = now.filter((l) => !old.includes(l));
  const dropped = old.filter((l) => !now.includes(l) && !added.some((a) => a.slice(0, 12) === l.slice(0, 12)));
  return [
    ...added.map((l) => `- [总规矩] ${clip(l.slice(2), DETAIL_CHARS)}`),
    ...dropped.map((l) => `- [总规矩·已删除] ${clip(l.slice(2), 80)}`),
  ];
}

/** Preferences Claude Code wrote to its own memory directory, which other AIs never open. */
function nativeChanges(dir, since) {
  if (!dir) return [];
  const out = [];
  for (const name of names(dir)) {
    const path = join(dir, name);
    if (!name.endsWith('.md') || name === 'MEMORY.md' || mtime(path) <= since) continue;
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(read(path))?.[1] || '';
    if (/^mambabot_v1:/m.test(front)) continue; // a card of the shared memory, told as one (cardChanges)
    if (!/^\s*type:\s*(?:feedback|user)\s*$/m.test(front)) continue;
    const about = /^description:\s*(.+)$/m.exec(front)?.[1]?.replace(/^["']|["']$/g, '') || name;
    out.push(`- [Claude 记忆] ${clip(flat(about), 240)}（服务器 ${path}）`);
  }
  return out;
}

export class LiveRules {
  /**
   * @param brief     (projectId) => the catalogue new conversations get in their system prompt
   * @param language  () => prefs.replyLanguage
   * @param enabled   whether shared memory is told at all; the reply language always is
   */
  constructor({ hub, kernel, brief, casebook = null, enabled = () => true, language = () => undefined, profileDir = '', nativeDir = '', now = () => Date.now() }) {
    // projectNews: (projectId, since) => lines about the project itself, e.g. whom it is shared with now
    Object.assign(this, { hub, kernel, brief, casebook, enabled, language, profileDir, nativeDir, now, projectNews: () => [] });
  }

  cardChanges(since, projectId) {
    const cards = this.hub.list({ includeArchived: true })
      .filter((c) => isRuleCard(c, projectId) && Date.parse(c.updatedAt) > since)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    let detailed = 0;
    return cards.map((c) => {
      if (c.status === 'archived') return `- [已作废:${c.id}] ${c.title}${c.supersededBy ? `（改看 ${c.supersededBy}）` : ''}`;
      detailed += 1;
      return `- [${c.id}] ${c.title}${detailed <= DETAILED ? `：${clip(flat(c.body), DETAIL_CHARS)}` : ''}`;
    });
  }

  otherChanges(since, projectId) {
    const kernel = this.kernel?.state;
    const blocks = kernel?.enabled ? kernel.blocks.filter((b) => b.enabled && Date.parse(b.updatedAt) > since) : [];
    return [
      ...blocks.map((b) => `- [思维内核] ${b.title}：${clip(flat(b.body), DETAIL_CHARS)}`),
      ...this.projectNews(projectId, since), ...profileChanges(this.profileDir, since), ...nativeChanges(this.nativeDir, since),
    ];
  }

  /** The replies of this AI in the branch ending at `leafId`, oldest first. */
  own(conv, leafId, provider) {
    return conv.messages ? pathTo(conv, leafId).filter((m) => m.role === 'assistant' && (m.provider || 'claude') === provider) : [];
  }

  /** When the branch ending at `leafId` was last told; null: this AI has not spoken in it yet. */
  toldAt(conv, leafId, provider) {
    const mine = this.own(conv, leafId, provider);
    if (!mine.length) return null;
    for (const m of mine.reverse()) {
      if (compacted(m)) return 0; // told again
      const marks = heard(m).map((x) => x.rulesAt).filter(Boolean);
      if (reached(m) && marks.length) return Math.max(...marks);
    }
    return 0;
  }

  /** Past corrections closest to `text`, said after the message `beforeId`. */
  casesFor(text, conv, beforeId) {
    return this.casebook ? this.casebook.lines(text, lastWords(pathTo(conv, beforeId))) : [];
  }

  /**
   * What to say about the reply language to the AI of the branch ending at `leafId`, whose prompt
   * may name another than the one set now; '' for nothing. `holder` (the reply or added message it
   * goes with) gets the mark. Replies without one were told the default.
   */
  languageNews(conv, holder, leafId, provider, fresh = false) {
    const now = replyLanguage(this.language());
    const mine = this.own(conv, leafId, provider).filter(reached);
    const told = mine.flatMap((m) => heard(m).map((x) => x.replyLanguage)).filter(Boolean);
    const last = told.at(-1) || DEFAULT_LANGUAGE;
    if (now !== DEFAULT_LANGUAGE || last !== now) holder.replyLanguage = now;
    if (fresh || !mine.length) return '';
    const again = compacted(mine.at(-1)) && mine.some((m) => (m.replyLanguage || DEFAULT_LANGUAGE) !== now);
    return last !== now || again ? languageChange(now) : '';
  }

  /** `lines`: rules that changed; `hint`: what stands on its own below them; `cases`: past corrections. */
  block(lines, hint, cases = []) {
    if (!lines.length && !hint && !cases.length) return '';
    const kept = [];
    let room = BLOCK_CHARS;
    for (const line of lines) {
      if (line.length > room) break;
      kept.push(line);
      room -= line.length;
    }
    return [
      '<mambabot-rules>',
      '（MambaBot 自动附上，不是所有者打的字，不用复述。）',
      ...(lines.length ? ['下面的规矩在这个对话上次收到之后有更新。与对话里更早的说法、任务指令里的旧写法冲突时，以这里为准；所有者这条消息里说的优先级最高。需要全文用 memory_read。'] : []),
      ...kept,
      ...(kept.length < lines.length ? [`- 另有 ${lines.length - kept.length} 条更新，用 memory_list 查看`] : []),
      ...(hint ? [hint] : []),
      ...(cases.length ? [CASES_HEAD, ...cases] : []),
      '</mambabot-rules>',
    ].join('\n');
  }

  /** The message for a new turn, with whatever this branch has not been told yet. */
  attach(conv, msg, content, { provider = 'claude', fresh = false, projectId = null } = {}) {
    if (/^\s*\//.test(textOf(content))) return content; // a command goes as it is; the next message makes up for it
    const user = conv.messages.find((m) => m.id === msg.parentId);
    const language = this.languageNews(conv, msg, user?.parentId, provider, fresh);
    if (!this.enabled()) return language ? append(content, this.block([], language)) : content;
    const at = this.now();
    const told = fresh ? null : this.toldAt(conv, user?.parentId, provider);
    let lines = [];
    if (told) lines = [...this.cardChanges(told, projectId), ...this.otherChanges(told, projectId)];
    msg.rulesAt = at;
    const said = msg.scheduledTaskId ? '' : textOf(user?.parts || content);
    const hint = [language, RULE_CUE.test(said) ? CAPTURE : ''].filter(Boolean).join('\n');
    const cases = this.casesFor(said, conv, user?.parentId);
    if (cases.length) msg.cases = cases.length; // so that replies with and without them can be compared
    if (told === 0) {
      // Began before this existed, or was compacted: the whole catalogue, once.
      const began = Date.parse(conv.messages.find((m) => m.role === 'assistant')?.createdAt) || 0;
      const rest = this.block(this.otherChanges(began, projectId), hint, cases);
      const all = this.brief(projectId);
      const catalogue = [all && `<mambabot-rules>\n（MambaBot 自动附上当前全部规矩的目录，不是所有者打的字，不用复述。与对话里更早的说法冲突时以这里为准。）\n${all}\n</mambabot-rules>`, rest].filter(Boolean).join('\n\n');
      return catalogue ? append(content, catalogue) : content;
    }
    const block = this.block(lines, hint, cases);
    return block ? append(content, block) : content;
  }

  /** A message added to a reply that is still running. */
  attachFollowup(run, entry, content) {
    const language = this.languageNews(run.conv, entry, run.msg.id, run.msg.provider || 'claude');
    // A reply that began before this existed gets the catalogue with its next turn instead.
    if (!this.enabled() || !run.msg.rulesAt) return language ? append(content, this.block([], language)) : content;
    const at = this.now();
    const told = Math.max(...heard(run.msg).map((x) => x.rulesAt || 0));
    const said = textOf(content);
    const hint = [language, RULE_CUE.test(said) ? CAPTURE : ''].filter(Boolean).join('\n');
    const cases = this.casesFor(said, run.conv, run.msg.id);
    const block = this.block([...this.cardChanges(told, run.conv.projectId || null), ...this.otherChanges(told, run.conv.projectId || null)], hint, cases);
    entry.rulesAt = at;
    if (cases.length) entry.cases = cases.length;
    return block ? append(content, block) : content;
  }
}
