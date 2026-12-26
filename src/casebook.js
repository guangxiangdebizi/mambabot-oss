// The owner's past corrections, shown to an AI at the moment a similar message comes in (#74).
//
// Owners know the steps in between and assume the AI does. Standing rules alone did not carry them:
// measured on one owner's chats on 2026-12-26, a plan met what was meant in 10% of unseen cases
// with long rules, in 23% with short ones, and in 33% with those plus the four closest cases.
//
// The cases live in one file, one JSON object per line: {m1, before, missed, real, personal}.
// Whoever reviews the chats adds to it; without the file nothing is attached. Cases marked
// personal are never read here, because a message may go to another computer or another company.
import { readFileSync, statSync } from 'node:fs';

const CLOSEST = 4;
const [SHORTEST, LONGEST] = [6, 1500];
/** Also the sign by which a Claude Code hook with the same file knows that the cases are there. */
export const CASES_HEAD = '他以前这样纠正过 AI，下面几次和这条最像：看他当时真正要什么，别再犯；不像就忽略。';

const FILLER = /\s+|懂我意思吗|你?懂我意思|你?理解我(?:的)?意思吗?|我不知道/g;
const GO_ON = /^\s*(?:继续|好的?|ok|嗯+|可以|行|对|是的?|啥?进度(?:咋样)?了?|弄好了吗|发我看看)[吧啊呢吗。.!！?？~\s]*$/i;
// Instructions pasted for an AI to run, not something the owner says in passing.
const SCRIPTED = /^\s*(?:\/|你是(?!不是)|你负责|现在是一次|这是(?:一次|一个)|每周|每日|执行|验收|接手|续接|You are|<task-notification|<system)/;

const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

/** Neighbouring character pairs and how often each occurs: works for Chinese without a word list. */
function pairsOf(text) {
  const chars = Array.from(text.replace(FILLER, ''));
  const count = new Map();
  for (let i = 1; i < chars.length; i += 1) {
    const pair = chars[i - 1] + chars[i];
    count.set(pair, (count.get(pair) || 0) + 1);
  }
  return count;
}

export class Casebook {
  constructor(path) {
    Object.assign(this, { path, stamp: '', cases: [], weights: new Map() });
  }

  /** Read again whenever the file changed; a line that cannot be read is left out. */
  load() {
    let stamp = '';
    try {
      const { mtimeMs, size } = statSync(this.path);
      stamp = `${mtimeMs}:${size}`;
    } catch { /* no casebook on this server */ }
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    this.cases = [];
    for (const line of stamp ? readFileSync(this.path, 'utf8').split('\n') : []) {
      try {
        const c = JSON.parse(line);
        if (!c.m1 || !c.real || c.personal !== false) continue;
        this.cases.push({ ...c, pairs: pairsOf(`${c.m1} ${(c.before || []).slice(-1).join(' ')}`) });
      } catch { /* an empty or damaged line */ }
    }
    const seen = new Map();
    for (const c of this.cases) for (const pair of c.pairs.keys()) seen.set(pair, (seen.get(pair) || 0) + 1);
    this.weights = new Map([...seen].map(([pair, n]) => [pair, Math.log((this.cases.length + 1) / (n + 0.5)) ** 2]));
    for (const c of this.cases) c.size = Math.sqrt([...c.pairs].reduce((sum, [pair, n]) => sum + n * this.weights.get(pair), 0) + 1);
  }

  /** The cases that share most with this message, rare pairs weighing more. No model, a few milliseconds. */
  closest(text, before = '') {
    this.load();
    const asked = pairsOf(`${text} ${before}`);
    return this.cases
      .map((c) => ({ c, score: [...asked].reduce((sum, [pair, n]) => sum + (c.pairs.has(pair) ? Math.min(n, c.pairs.get(pair)) * this.weights.get(pair) : 0), 0) / c.size }))
      .filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, CLOSEST).map((x) => x.c);
  }

  /** @returns lines for the block added to the message; none when it is no request of the owner's own. */
  lines(text, before = '') {
    const said = text.trim();
    if (said.length < SHORTEST || said.length > LONGEST || GO_ON.test(said) || SCRIPTED.test(said)) return [];
    return this.closest(said, before.slice(0, 500))
      .map((c) => `- 他说「${clip(c.m1, 140)}」；AI 当成：${clip(c.missed, 260)}；他要的是：${clip(c.real, 260)}`);
  }
}
