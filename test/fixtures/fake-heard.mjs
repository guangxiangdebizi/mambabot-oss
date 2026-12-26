// What the stand-in for Antigravity writes down of a recording (src/hearing.js). A test's recording
// is text that says what to do: say:<words> | silence | hang | limit | hold (answers once the file
// FAKE_HEARD_GATE is there). Real sound, from a browser, is told apart by its first bytes.
import { appendFileSync, existsSync } from 'node:fs';

const note = (line) => { if (process.env.FAKE_HEARD_LOG) appendFileSync(process.env.FAKE_HEARD_LOG, `${JSON.stringify({ ...line, pid: process.pid })}\n`); };
/** The CLI has started: how a test sees one that waits for its recording. */
export const heardStart = () => note({ started: true });

/** { text } to answer, { error } to fail with, or {} to never answer. */
export async function fakeHeard({ mimeType, data }, call = {}) {
  const { FAKE_HEARD_GATE: gate, FAKE_HEARD_ANSWER: given } = process.env;
  const bytes = Buffer.from(data, 'base64');
  const what = bytes.toString('utf8');
  note({ ...call, mimeType, bytes: bytes.length });
  if (/^(say:|silence|hang|limit|hold)/.test(what)) {
    if (what === 'hang') return {};
    if (what === 'limit') return { error: "You've hit your limit · resets 3pm" };
    if (what === 'hold') while (!existsSync(gate)) await new Promise((r) => setTimeout(r, 20));
    return { text: what === 'silence' ? 'NO_SPEECH' : what.replace(/^say:/, '') };
  }
  while (gate && !existsSync(gate)) await new Promise((r) => setTimeout(r, 20));
  const real = bytes.subarray(0, 4).toString('hex') === '1a45dfa3' || bytes.subarray(4, 8).toString() === 'ftyp';
  return { text: given || (real ? `听到了 ${mimeType}` : '这不是录音') };
}
