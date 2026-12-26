// Answers an AI CLI waits for before it changes files, given once those files have a copy
// (turn-files.js). Until then they belong to the reply's checkpoint: if this server process ends
// in between, the next one gives them, and no CLI is left waiting (run-recovery.js).

export class HeldAnswers {
  /** @param files  () → TurnFiles, or null when nothing is kept */
  constructor(run, files) {
    Object.assign(this, { run, files });
    this.waiting = new Map(); // id of the CLI's request -> { id, paths, answer }
  }

  /**
   * Resolves with `answer` (plain data) as soon as every path has a copy or cannot have one; without
   * paths at once. Never, if the server lets go of the reply first: then the answer is not its to give.
   */
  after(id, paths, answer) {
    if (!paths.length) return answer;
    this.waiting.set(id, { id, paths, answer });
    return Promise.allSettled(paths.map((path) => this.files()?.before(this.run, path)))
      .then(() => (this.run.detached || !this.waiting.delete(id) ? new Promise(() => {}) : answer));
  }

  /** The CLI no longer waits for this one. */
  drop(id) { return this.waiting.delete(id); }

  toJSON() { return [...this.waiting.values()]; }
}
