// What the stand-ins for all three CLIs answer when they are asked to name a chat
// (src/title-text.js): its first message stands between <message-…> tags. The message chooses the
// behaviour: title-hold (answers once the file FAKE_TITLE_GATE is there) | title-hang | title-limit |
// title-none | title-prose | title-shell | (default) a title in the trimmings models like to add.
// FAKE_TITLE_HOLD holds them all; FAKE_TITLE_ANSWER is the title to give (scripts/e2e-prefs.mjs).
import { appendFileSync, existsSync } from 'node:fs';

const TAGGED = /<(message-[0-9a-f]{8})>\n([\s\S]*)\n<\/\1>/;

export const isTitlePrompt = (text) => TAGGED.test(text);

/** { text } to answer, { error } to fail with, { tool } to use one, or {} to never answer. `call` goes into the log. */
export async function fakeTitle(text, call = {}) {
  const [, tag, source] = TAGGED.exec(text);
  const { FAKE_TITLE_LOG: log, FAKE_TITLE_GATE: gate, FAKE_TITLE_HOLD: all, FAKE_TITLE_ANSWER: given } = process.env;
  if (log) appendFileSync(log, `${JSON.stringify({ ...call, tag, source, text })}\n`);
  if (all || source.includes('title-hold')) while (!existsSync(gate)) await new Promise((r) => setTimeout(r, 20));
  if (source.includes('title-hang')) return {};
  if (source.includes('title-limit')) return { error: "You've hit your limit · resets 3pm" };
  if (source.includes('title-shell')) return { tool: true };
  if (source.includes('title-none')) return { text: 'NO_TOPIC' };
  if (source.includes('title-prose')) return { text: 'Sure, here is what I would do:\n\n1. Look at the log\n2. Fix it' };
  return { text: `**「${given || `AI ${source.split('\n')[0].slice(0, 30)}`}」。**` };
}
