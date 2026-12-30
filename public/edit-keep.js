// An edit of a file that has not been saved survives the page: a reload, a crash, a phone that ends
// the tab while the owner looks something up in another app. One copy per editor, in this browser only,
// gone as soon as the edit is saved or given up. Which one this tab was busy with is kept for the
// tab alone, so that after a reload it can go on by itself; any other start only offers it.

const PREFIX = 'aw.edit.';
const MINE = 'aw.editing';

const read = (key) => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };

/** One file wherever it is: a project's on the server, or one in a folder of another computer. */
export const editId = ({ key, remote, path }) => (remote ? `${remote.machineId}:${remote.root}` : key) + `:${path}`;

export function keptEdits() {
  const out = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      const edit = key.startsWith(PREFIX) && read(key);
      if (typeof edit?.text === 'string' && edit.path) out.push(edit);
    }
  } catch { /* storage unavailable */ }
  return out.sort((a, b) => b.at - a.at);
}

const slot = (file) => file.slot ?? editId(file); // old edits used the file id
export const newSlot = () => globalThis.crypto?.randomUUID?.() ?? Date.now() + '-' + Math.random();
const current = () => { try { return sessionStorage.getItem(MINE); } catch { return null; } };

export function keptEdit(file) {
  const versions = keptEdits().filter(e => editId(e) === editId(file));
  return versions.find(e => slot(e) === current()) || versions[0];
}

/** `edit`: { key, remote, path, text, mtimeMs, size, format }, the last three as the file was when it was opened. */
export function keepEdit(edit) {
  const id = slot(edit);
  const value = JSON.stringify({ ...edit, at: Date.now() });
  // Storage.setItem is atomic. Never trade away a different file for a failed write.
  try { localStorage.setItem(PREFIX + id, value); } catch { return false; }
  try { sessionStorage.setItem(MINE, id); } catch { /* it is offered instead */ }
  return true;
}

export function dropEdit(file) {
  const id = slot(file);
  try {
    // A restored editor may refer to an earlier version of another tab's live edit.
    if (file.at && read(PREFIX + id)?.at !== file.at) return;
    localStorage.removeItem(PREFIX + id);
    if (sessionStorage.getItem(MINE) === id) sessionStorage.removeItem(MINE);
  } catch { /* storage unavailable */ }
}

/** The edit to go on with when the page starts: { edit, mine }, `mine` when it was this tab's. */
export function interruptedEdit() {
  const edits = keptEdits();
  let id = null;
  try { id = sessionStorage.getItem(MINE); } catch { /* storage unavailable */ }
  const mine = edits.find((e) => slot(e) === id);
  return mine ? { edit: mine, mine: true } : edits[0] ? { edit: edits[0], mine: false } : null;
}
