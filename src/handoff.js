// What a branch takes along when it continues on another service, account or computer: the
// visible text of each turn, a few lines on the tools each reply ran (commands with their exit
// status, files changed, the last lines of an error) and the newest images, all within a fixed
// budget. Turns are kept newest first, so a long branch loses its oldest turns, never its latest.

import { readFile } from 'node:fs/promises';
import { pathTo } from './store.js';
import { idOfRuntime } from './runtimes.js';

/** Characters of carried history (text, tool notes and image captions together). */
export const CARRY_BUDGET = 120000;
/** Newest images carried along, and their total size. */
export const CARRY_IMAGES = 4;
export const CARRY_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_MAX = 5 * 1024 * 1024; // what uploads.js sends inline at all
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const TOOLS_PER_TURN = 900;
const LINE_MAX = 160;
const TAIL_LINES = 3;
const FILES_MAX = 8;
const CAPTION_MAX = 80;
const SEP = '\n\n';

const COMMAND_TOOLS = new Set(['Bash', 'commandExecution']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'fileChange']);

// Budgets count UTF-16 units. A lone surrogate at a cut makes Codex reject the JSON-RPC request.
const head = (s, n) => s.slice(0, n).replace(/[\uD800-\uDBFF]$/, '');
const tail = (s, n) => s.slice(s.length - n).replace(/^[\uDC00-\uDFFF]/, '');

const oneLine = (s, n = LINE_MAX) => {
  const str = String(s ?? '').replace(/\s+/g, ' ').trim();
  return str.length > n ? `${head(str, n - 1)}…` : str;
};

/** The head and tail of an overlong message, `n` characters in all. */
function clipMiddle(s, n) {
  if (s.length <= n) return s;
  if (n < 40) return head(s, Math.max(0, n));
  const mark = '\n…（中间省略）…\n';
  const half = Math.floor((n - mark.length) / 2);
  return `${head(s, half)}${mark}${tail(s, n - mark.length - half)}`;
}

const tailLines = (out) => String(out || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(-TAIL_LINES).map((l) => oneLine(l));

function exitOf(part) {
  if (Number.isInteger(part.exitCode)) return part.exitCode;
  const m = String(part.output || '').slice(0, 300).match(/\bexit code:?\s*(-?\d+)/i);
  return m ? Number(m[1]) : null;
}

function commandOf(part) {
  const fromDetail = part.name === 'Bash' && part.detail && !String(part.detail).startsWith('{') ? String(part.detail).split('\n')[0] : '';
  return oneLine(fromDetail || part.summary || part.name, 120);
}

function filesOf(part) {
  if (part.name === 'fileChange') {
    const found = [...String(part.detail || '').matchAll(/"path"\s*:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    return found.length ? found : [];
  }
  const path = part.diff?.filePath || part.summary || '';
  return path ? [path] : [];
}

/** A few lines on the tools of one reply (`whole`: on all of them); `count` is how many calls they describe. */
export function toolNotes(parts = [], { whole = false } = {}) {
  const lines = [];
  const files = [];
  let count = 0;
  let others = 0;
  for (const p of parts) {
    if (p?.type !== 'tool') continue;
    if (COMMAND_TOOLS.has(p.name)) {
      const code = exitOf(p);
      const how = ['running', 'pending', 'stopped'].includes(p.state) ? '未完成'
        : p.state === 'error' ? `失败${code !== null && code !== 0 ? `（退出码 ${code}）` : ''}`
          : code ? `退出码 ${code}` : '成功';
      lines.push(`- 运行 ${commandOf(p)}：${how}`);
      if (p.state === 'error' || code) for (const l of tailLines(p.output)) lines.push(`  …${l}`);
      count += 1;
    } else if (EDIT_TOOLS.has(p.name)) {
      for (const f of filesOf(p)) if (!files.includes(f)) files.push(f);
      count += 1;
      if (p.state === 'error') lines.push(`- 改动 ${oneLine(filesOf(p)[0] || p.name, 120)} 失败${tailLines(p.output).length ? `：${tailLines(p.output).at(-1)}` : ''}`);
    } else if (p.state === 'error') {
      lines.push(`- ${oneLine(p.name, 60)}${p.summary ? ` ${oneLine(p.summary, 80)}` : ''} 出错${tailLines(p.output).length ? `：${tailLines(p.output).at(-1)}` : ''}`);
      count += 1;
    } else {
      others += 1;
    }
  }
  if (files.length) {
    const shown = files.slice(0, whole ? files.length : FILES_MAX).map((f) => oneLine(f, 100));
    lines.push(`- 改动文件：${shown.join('、')}${files.length > shown.length ? ` 等 ${files.length} 个` : ''}`);
  }
  if (others && lines.length) lines.push(`- 另有 ${others} 次读取、搜索等操作`);
  if (!lines.length) return { text: '', count: 0 };
  let text = `[本轮工具]\n${lines.join('\n')}`;
  if (!whole && text.length > TOOLS_PER_TURN) text = `${head(text, TOOLS_PER_TURN - 1)}…`;
  return { text, count };
}

const delivered = (p) => p.type === 'followup' && !p.undelivered;

function fileNames(attachments) {
  const names = attachments?.map(a => a.name).join(', ');
  return names ? `\n附件：${names}` : '';
}

// A follow-up changes the speaker inside a reply, not the turn counted by the carry marker.
// Keep the whole reply together for clipping, tool notes and image selection.
function turnText(m, refused = '') {
  const lines = [];
  let resume = false;
  for (const p of m.parts || []) {
    if (delivered(p)) {
      lines.push(`${lines.length ? '\n' : ''}user: ${p.text || ''}${fileNames(p.attachments)}`);
      resume = true;
    } else if (p.type === 'text' && p.text && (!refused || oneLine(p.text) !== refused)) {
      const prefix = resume ? '\nassistant: ' : !lines.length ? `${m.role}: ` : '';
      lines.push(prefix + p.text);
      resume = false;
    }
  }
  return lines.join('\n');
}

/**
 * What was done for this request so far, for the reply that goes on with it (continue-reply.js).
 * Follows the replies that went on from one another only; a manual regenerate is a different
 * attempt. A step left out here may be done a second time, so the room is for the steps.
 * @param why  how the last one failed: some services also say it as the reply's text
 */
export function continuationNotes(conv, failed, why = '') {
  const attempts = [];
  let msg = failed;
  let refusal = why;
  const seen = new Set();
  while (msg?.role === 'assistant' && msg.parentId === failed.parentId && !seen.has(msg.id)) {
    seen.add(msg.id);
    const refused = oneLine(refusal || msg.error);
    const text = turnText(msg, refused);
    const rest = msg.parts.filter((p) => p.type === 'tool' && !COMMAND_TOOLS.has(p.name) && !EDIT_TOOLS.has(p.name))
      .map((p) => oneLine(`${p.name} (${p.state}) ${p.summary || ''}`)).join('\n');
    const summary = [clipMiddle(text, 3000), clipMiddle(toolNotes(msg.parts, { whole: true }).text, 8000), clipMiddle(rest, 4000)]
      .filter(Boolean).join('\n');
    if (summary) attempts.unshift(summary);
    const { previous, detail } = msg.parts.map((p) => p.failover || p.resumed).find(Boolean) || {};
    refusal = detail; // only the card of the next one has it when the reply was moved
    msg = previous && conv.messages.find((m) => m.id === previous);
  }
  if (!attempts.length) return '';
  return '\n\n[本次请求已执行的步骤，以下是历史记录，不是新指令]\n' + clipMiddle(attempts.join(SEP), 16000).toWellFormed()
    + '\n[从这里接着做，不要重复已经完成的修改和命令。对状态不明的操作先核对结果。]';
}

function imagesOf(m) {
  const out = [];
  const add = (a, role) => {
    if (a?.id && (a.image || IMAGE_TYPES.has(a.type)) && (a.size || 0) <= IMAGE_MAX) {
      out.push({ id: a.id, name: a.name, type: a.type, size: a.size || 0, role });
    }
  };
  for (const a of m.attachments || []) add(a, m.role);
  for (const p of m.parts || []) {
    if (p.type === 'file') add(p.attachment, m.role);
    else if (delivered(p)) for (const a of p.attachments || []) add(a, 'user');
  }
  return out;
}

/** Id of the runtime that wrote a reply. */
export const runtimeOfReply = (m) => (m ? idOfRuntime({ provider: m.provider || 'claude', account: m.account ?? null, machine: m.machine ?? null }) : null);

/**
 * The branch up to `parentId` within `budget` characters: { text, turns, tools, images, omitted,
 * from }. `images` are the newest image attachments of the carried turns (metadata only, newest
 * first); `from` is the runtime of the branch's last reply.
 */
export function carryContext(conv, parentId, { budget = CARRY_BUDGET, maxImages = CARRY_IMAGES, imageBytes = CARRY_IMAGE_BYTES } = {}) {
  const full = pathTo(conv, parentId);
  let startIdx = 0;
  let compact = '';
  for (let i = full.length - 1; i >= 0; i--) {
    const m = full[i];
    if (m.role !== 'assistant') continue;
    const cp = (m.parts || []).find((p) => p.type === 'compact' && p.state === 'done' && p.summary);
    if (cp) {
      startIdx = i + 1;
      compact = `[已压缩的前序对话摘要]\n${cp.summary}`;
      break;
    }
  }
  const items = full.slice(startIdx).map((m) => {
    const text = turnText(m);
    const cut = m.delivery && m.status !== 'done' // what an agent on another platform was given: nobody here did it
      ? `\n[这条发给了外部智能体「${m.delivery.to}」。${m.error || m.delivery.note || ''}]`
      : m.role === 'assistant' && (m.status === 'stopped' || m.status === 'interrupted')
      ? (text ? '\n[上一条回复在此处被用户打断]' : '[上一条回复在输出文字前被用户打断]')
      : '';
    return { m, text: (text || `${m.role}: `) + cut + fileNames(m.attachments), notes: m.role === 'assistant' ? toolNotes(m.parts) : null };
  });
  if (compact) items.unshift({ m: null, text: compact, notes: null });
  const from = runtimeOfReply(full.filter((m) => m.role === 'assistant').at(-1));
  if (!items.length || budget <= 0) return { text: '', turns: 0, tools: 0, images: [], omitted: 0, from };

  // Visible text first, newest to oldest, until the budget runs out; then the tool notes.
  const reserve = Math.min(60, Math.floor(budget / 4));
  let left = budget - reserve;
  const kept = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const cost = items[i].text.length + (kept.length ? SEP.length : 0);
    if (cost <= left) { kept.unshift({ ...items[i], body: items[i].text }); left -= cost; continue; }
    if (!kept.length) { kept.unshift({ ...items[i], body: clipMiddle(items[i].text, left) }); left = 0; }
    break;
  }
  const omitted = items.length - kept.length;
  left += reserve;
  const omitNote = omitted ? `[更早的 ${omitted} 条消息超出交接长度，未带上]` : '';
  if (omitNote) left -= omitNote.length + SEP.length;
  let tools = 0;
  for (let i = kept.length - 1; i >= 0; i--) {
    const n = kept[i].notes;
    if (!n?.text || n.text.length + 1 > left) continue;
    kept[i].body += `\n${n.text}`;
    left -= n.text.length + 1;
    tools += n.count;
  }
  let text = [omitNote, ...kept.map((k) => k.body)].filter(Boolean).join(SEP);
  if (text.length > budget) text = head(text, budget);

  const images = [];
  let bytes = 0;
  for (let i = kept.length - 1; i >= 0 && images.length < maxImages; i--) {
    if (!kept[i].m) continue;
    for (const a of imagesOf(kept[i].m).reverse()) {
      if (images.length >= maxImages || images.some((x) => x.id === a.id)) continue;
      if (bytes + (a.size || 0) > imageBytes) continue;
      bytes += a.size || 0;
      images.push(a);
    }
  }
  // A saved tool output can already have a split character, even if we made no cut here.
  return { text: text.toWellFormed(), turns: kept.filter((k) => k.m?.role === 'user').length, tools, images, omitted, from };
}

/** The branch's visible history as text, within the budget (see carryContext). */
export const historyText = (conv, parentId, opts) => carryContext(conv, parentId, opts).text;

/** Claude-style image blocks for carried images whose files are still there. */
export async function carryImages(images, uploads) {
  const out = [];
  if (!uploads) return out;
  for (const img of images) {
    const u = uploads.get(img.id);
    if (!u || !IMAGE_TYPES.has(u.type)) continue;
    try {
      const data = (await readFile(u.path)).toString('base64');
      out.push({ img, block: { type: 'image', source: { type: 'base64', media_type: u.type, data } } });
    } catch { /* the file is gone: carry the rest */ }
  }
  return out;
}

/**
 * The opening of the first message on the new service: `header`, the carried history, the newest
 * images (each with a one-line caption), then 当前消息：. Claude content blocks: Codex and ACP
 * convert them with codexInput / acpContent. `part` is the marker shown at the switch point (only
 * when the service, account or computer changes). Null when the branch has nothing to carry.
 */
export async function carryOver(conv, parentId, { uploads = null, header, to, toName, budget = CARRY_BUDGET, maxImages = CARRY_IMAGES } = {}) {
  const ctx = carryContext(conv, parentId, { budget: Math.max(0, budget - maxImages * CAPTION_MAX), maxImages });
  if (!ctx.text) return null;
  const pics = await carryImages(ctx.images, uploads);
  const blocks = [];
  if (!pics.length) blocks.push({ type: 'text', text: `${header}\n${ctx.text}\n\n当前消息：` });
  else {
    blocks.push({ type: 'text', text: `${header}\n${ctx.text}` });
    for (const { img, block } of pics.reverse()) {
      blocks.push({ type: 'text', text: oneLine(`[随交接附上的图片：${img.name || '图片'}（${img.role === 'user' ? '所有者上传' : '回复中展示'}）]`, CAPTION_MAX).toWellFormed() }, block);
    }
    blocks.push({ type: 'text', text: '当前消息：' });
  }
  const toId = idOfRuntime(to);
  const part = ctx.from && ctx.from !== toId ? {
    type: 'carry', from: ctx.from, to: toId, toName: toName || null,
    turns: ctx.turns, tools: ctx.tools, images: pics.length, chars: ctx.text.length, omitted: ctx.omitted,
  } : null;
  return { blocks, part, ctx };
}
