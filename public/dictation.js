// Puts what a speech recogniser hears into a text, no word twice. Recognisers differ: some go on
// revising one result, some (Chrome on Android) add a new one that repeats all before it, or
// report the same final one again. No DOM here; voice.js has the microphone.

const bare = (s) => s.replace(/[\s，。！？、,.!?]+/g, '').toLowerCase();

/** All that one round of listening has heard. `single`: a round of one utterance only. */
export function heard(results, single = false) {
  let before = '';
  let said = ''; // since the last result that did not repeat what came before it
  let sure = true;
  for (let i = 0; i < results.length; i += 1) {
    const { transcript: text, confidence } = results[i][0];
    if (!text.trim()) continue;
    // Repeating it all is a revision when there is only one utterance, or when the recogniser put
    // no confidence in what it called final. Otherwise somebody did say it twice.
    if (said && (single || !sure) && bare(text).startsWith(bare(said))) said = text;
    else { before += said; said = text; }
    sure = !(results[i].isFinal && confidence === 0);
  }
  return before + said;
}

/** A text being dictated into: what stands before and after the caret, and what goes between. */
export class Dictation {
  constructor(value, start, end = start) {
    Object.assign(this, { value, head: value.slice(0, start), tail: value.slice(end), text: '', used: 0 });
  }

  /** The recogniser starts over; what has been heard stays. */
  nextRound() {
    this.head += this.text;
    Object.assign(this, { text: '', used: 0, all: '' });
  }

  /** → where the caret goes; the text is in `value`. `now`: what the box holds at this moment. */
  hear(results, single, now) {
    if (now !== this.value) {
      // Edited or sent meanwhile. That stays as it is, and only what is heard from here on is
      // added: this round goes on repeating the words that are already in it, or already sent.
      Object.assign(this, { head: now, tail: '', used: (this.all || '').length });
    }
    this.all = heard(results, single);
    let text = this.all.slice(this.used);
    if (!this.head || /\s$/.test(this.head)) text = text.trimStart();
    else if (/[\w,.!?]$/.test(this.head) && /^\w/.test(text)) text = ` ${text}`; // two rounds of English
    this.text = text;
    this.value = this.head + text + this.tail;
    return this.head.length + text.length;
  }
}
