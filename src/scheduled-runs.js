// The chats scheduled tasks start, told apart from the owner's own. A task that runs every hour
// starts a chat every hour; the sidebar shows those as one row per task (public/sidebar-scheduled.js)
// for as long as nobody but the task has written in them. Once the owner takes a run over, it is a
// chat like any other and is listed with the rest.

const taskTurns = (conv) => (conv.messages || []).filter((m) => m.role === 'user');

/** A follow-up, sent while the run went on or queued for it, is the owner writing too. */
const hasFollowUp = (m) => Boolean(m.queued?.length) || (m.parts || []).some((p) => p.type === 'followup');

/**
 * The task a chat was started by: { id, name, at, taken }, or null for a chat of the owner's.
 * `at` is when the task last ran in it; `taken` is set once the owner wrote in it, forked it or
 * put it in a project (`conv.taken`). `nameOf` gives a task's present name: a renamed task is one
 * row, and a deleted one keeps the name it last ran under.
 */
export function scheduledTaskOf(conv, nameOf = null) {
  if (!conv.messages?.length) return null;
  const turns = taskTurns(conv);
  if (!turns[0]?.scheduledTask) return null;
  const last = turns.findLast((m) => m.scheduledTask);
  const { id, name } = last.scheduledTask;
  const taken = Boolean(conv.taken || conv.forkedFrom) || turns.some((m) => !m.scheduledTask) || conv.messages.some(hasFollowUp);
  return { id, name: nameOf?.(id) || name, at: last.createdAt, ...(taken ? { taken } : {}) };
}

/** A run nobody has followed up on. */
export function isUntakenRun(conv) {
  const task = scheduledTaskOf(conv);
  return Boolean(task && !task.taken);
}

/**
 * Untaken runs by task, the latest first: a map of task id -> runs. Pinned and archived runs, and
 * those of archived projects, are left out: each has its own place in the sidebar.
 */
export function runsByTask(convs, { archivedProjects = new Set() } = {}) {
  const byTask = new Map();
  for (const conv of convs) {
    if (conv.archived || Number.isFinite(conv.pin) || archivedProjects.has(conv.projectId)) continue;
    const task = scheduledTaskOf(conv);
    if (!task || task.taken) continue;
    if (!byTask.has(task.id)) byTask.set(task.id, []);
    byTask.get(task.id).push({ conv, at: task.at });
  }
  // By when the task ran, not by updatedAt: renaming an old run must not make it the latest.
  for (const [id, runs] of byTask) {
    byTask.set(id, runs.sort((a, b) => b.at.localeCompare(a.at) || b.conv.id.localeCompare(a.conv.id)));
  }
  return byTask;
}

/**
 * One row per task, the most recently run first. `summarize` turns a chat into its list entry;
 * `nameOf` knows the tasks that still exist.
 */
export function taskRows(byTask, summarize, nameOf = null) {
  return [...byTask.values()].map((runs) => {
    const views = runs.map((r) => summarize(r.conv));
    const [latest] = views;
    const { id, name, at } = latest.scheduledTask;
    return {
      id, name, at, ...(nameOf && !nameOf(id) ? { deleted: true } : {}), projectId: latest.projectId, latest, runs: views.length,
      unread: views.filter((c) => c.unread).length,
      // A run that waits for the owner counts whichever it is; a failure only until the next run.
      approvals: views.filter((c) => c.activityState === 'approval').length,
      running: views.some((c) => c.running), failed: latest.activityState === 'error',
    };
  }).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
}

/** A page of one task's runs; `before` is the cursor of the page above it. */
export function taskHistory(runs = [], { limit, before = '' }) {
  const [at, id] = before.split('|');
  const rest = before ? runs.filter((r) => r.at < at || (r.at === at && r.conv.id < id)) : runs;
  const page = rest.slice(0, limit);
  const last = page.at(-1);
  return { page: page.map((r) => r.conv), nextCursor: rest.length > limit ? `${last.at}|${last.conv.id}` : null };
}
