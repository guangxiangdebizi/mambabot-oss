// A waiting message belongs to its chat, not to the browser tab or a live CLI.
// It disappears in the same save as the turn it becomes (routes-chat.js).
export function replyQueue({ store, room, start, notify, log = console }) {
  let draining, again = false, closed = false;

  async function saved(conv) {
    store.touch(conv);
    await store.saveNow(conv);
    notify(conv);
  }

  async function drain() {
    do {
      again = false;
      if (!room()) return;
      const waiting = store.list().filter((c) => c.pendingSend && !c.pendingSend.error)
        .sort((a, b) => a.pendingSend.at.localeCompare(b.pendingSend.at));
      for (const { id } of waiting) {
        if (closed || !room()) return;
        const conv = store.get(id);
        const job = conv?.pendingSend;
        if (!job || job.error) continue;
        try {
          await start(conv, job);
        } catch (err) {
          if (closed || conv.pendingSend !== job || store.get(id) !== conv) continue;
          if (err.capacity) { again = room(); break; }
          job.error = err.message || '未能开始回复';
          await saved(conv);
        }
      }
    } while (again && !closed);
  }

  function wake() {
    if (closed) return;
    if (draining) { again = true; return; }
    draining = Promise.resolve().then(drain).catch((e) => log.error('排队消息处理失败', e.message))
      .finally(() => { draining = null; if (again) wake(); });
  }

  return {
    wake,
    async put(conv, job) {
      const previous = conv.pendingSend;
      conv.pendingSend = job;
      try { await saved(conv); }
      catch (err) { if (conv.pendingSend === job) conv.pendingSend = previous; throw err; }
      wake();
    },
    async cancel(conv) {
      const previous = conv.pendingSend;
      delete conv.pendingSend;
      try { await saved(conv); }
      catch (err) { if (!conv.pendingSend && !conv.messages.some((m) => m.clientId === previous.clientId)) conv.pendingSend = previous; throw err; }
      wake();
    },
    async close() { closed = true; await draining; },
    get closed() { return closed; },
  };
}
