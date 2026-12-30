// The copies of conversations an owner shares with the members of a project. They hold what a visitor
// would read (visit-text.js), and the copies of one project are read together: what one of them
// shows to be a password is hidden in the others, whichever was shared first.
import { readTogether, visitText } from './visit-text.js';

/** A copy as members get it. One shared before 0.51 was stored as it stood, so it is filtered here again. */
export const readCopy = (item) => ({
  ...item, title: visitText(item.title) || '未命名对话',
  messages: item.messages.map(({ role, text }) => ({ role, text: visitText(text) })).filter((m) => m.text),
});

export class PublishedChats {
  constructor(team, store) {
    Object.assign(this, { team, store });
    this.pending = Promise.resolve();
  }

  /** Shares `conv` as it is now with the members of a project; false when there is nothing to read in it. */
  publish(projectId, conv) {
    // One at a time: two copies made at once would not know of each other.
    const run = this.pending.then(async () => {
      const others = (this.team.space(projectId)?.published || []).filter((item) => item.convId !== conv.id);
      const sources = (await Promise.all(others.map((item) => this.store.peek(item.convId).catch(() => null)))).filter(Boolean);
      const [copy, ...rest] = readTogether([conv, ...sources], others);
      if (!copy.messages.length) return false;
      const refreshed = new Map(others.map((item, i) => [item.convId, rest[sources.length + i]]));
      await this.team.publish(projectId, conv.id, copy, refreshed);
      return true;
    });
    this.pending = run.catch(() => {});
    return run;
  }
}
