// The same draft open in two tabs. The last one to save wins, and the other tab shows that version
// too, unless it has something unsaved itself: then its own text stays under the caret, and the
// other version is set aside above the composer, to be read, taken or thrown away. The two are
// never merged on their own: that would mix two instructions.
import { el } from './dom.js';
import { joinTexts } from './drafts.js';

/** What `theirs` has that `mine` has not, or null when nothing would be lost. */
export function setAside(mine, theirs) {
  const text = theirs?.text?.trim() || '';
  const have = new Set((mine.files || []).map((a) => a.id).filter(Boolean));
  const files = (theirs?.files || []).filter((a) => a.id && !have.has(a.id));
  const extra = text && !mine.text.includes(text) ? theirs.text : '';
  return extra || files.length ? { text: extra, files } : null;
}

/**
 * @param key     () → the draft that is shown
 * @param files   () → its files here
 * @param stored  (key) → { text, files } as saved last, by whichever tab
 * @param load    shows the saved version in the composer
 * @param attach  (file) → adds an uploaded file to the composer
 */
export function createDraftTabs({ input, composer, key, files, stored, load, attach }) {
  const aside = new Map(); // draft key → versions set aside, the newest last
  let clean = input.value; // as last loaded or saved
  let composing = false;
  let missed = false;

  const mine = () => ({ text: input.value, files: files() });
  // An empty box has nothing to lose: it was sent, or emptied on purpose.
  const unsaved = () => composing || Boolean(input.value && input.value !== clean);

  function drop(k, version) {
    const left = (aside.get(k) || []).filter((v) => v !== version);
    if (left.length) aside.set(k, left); else aside.delete(k);
  }

  function take(k, version) {
    if (input.readOnly) return; // being translated
    if (version.text) {
      input.value = joinTexts(input.value, version.text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    for (const f of version.files) attach(f);
    drop(k, version);
    const rest = setAside(mine(), version); // more files than a message can carry
    if (rest) aside.set(k, [...(aside.get(k) || []), rest]);
    show();
    input.focus();
  }

  function copy(k, version) {
    const box = el('div', 'draft-aside-one');
    if (version.text) {
      const text = el('textarea', 'draft-aside-text');
      text.readOnly = true;
      text.rows = Math.min(5, version.text.split('\n').length + 1);
      text.setAttribute('aria-label', '另一个标签页里的文字（只读）');
      text.value = version.text;
      box.append(text);
    }
    if (version.files.length) box.append(el('p', 'draft-aside-files', `附件：${version.files.map((f) => f.name).join('、')}`));
    const button = (label, run) => { const b = el('button', 'link-btn', label); b.type = 'button'; b.addEventListener('click', run); return b; };
    const actions = el('div', 'draft-aside-actions');
    actions.append(button('加到输入框', () => take(k, version)), button('丢弃', () => { drop(k, version); show(); }));
    box.append(actions);
    return box;
  }

  let node = null;
  function show() {
    const k = key();
    const versions = aside.get(k);
    const open = node?.open && node.dataset.key === k;
    node?.remove();
    node = null;
    if (!versions?.length) return;
    node = el('details', 'draft-aside');
    node.dataset.key = k;
    node.open = Boolean(open);
    node.append(el('summary', '', `另一个标签页也改了这份草稿${versions.length > 1 ? `（${versions.length} 份）` : ''}`), ...versions.map((v) => copy(k, v)));
    composer.before(node);
  }

  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => {
    composing = false;
    // Nothing came of it, so there was nothing to protect.
    if (missed && !unsaved()) { drop(key(), (aside.get(key()) || []).find((v) => v.current)); load(); show(); }
    missed = false;
  });

  return {
    /** Another tab saved the drafts `keys`. */
    changed(keys) {
      const k = key();
      if (!keys.has(k)) return;
      if (!unsaved()) { load(); return; }
      missed = true;
      // While that tab goes on writing, its newest version takes the place of the one before.
      drop(k, (aside.get(k) || []).find((v) => v.current));
      const version = setAside(mine(), stored(k));
      if (version) aside.set(k, [...(aside.get(k) || []), { ...version, current: true }]);
      show();
    },
    /** The composer was loaded or saved: this is what the draft is now, in every tab. */
    settled() {
      clean = input.value;
      missed = false;
      for (const v of aside.get(key()) || []) v.current = false;
      if (node ? node.dataset.key !== key() : aside.has(key())) show();
    },
    forget() { aside.clear(); show(); },
  };
}
