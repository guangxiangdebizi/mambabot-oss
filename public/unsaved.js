/**
 * Long text typed into a sheet (a task's instructions, a to-do's note, a memory card) is not lost
 * by leaving it: every way out of a dialog that has some asks once. The sheets do not take part;
 * a form's own 保存 and 取消 are choices already made and are never questioned.
 */

const asOpened = new WeakMap(); // field -> its value before the owner changed it

const typedIn = (n) => n.matches?.('textarea, form:has(textarea) input') && !['checkbox', 'radio'].includes(n.type);

/** Fields on screen in `dialog` that hold something the owner typed and has not saved. */
export function unsavedIn(dialog) {
  return [...dialog.querySelectorAll('textarea, input')].filter((n) => asOpened.has(n)
    && n.value !== asOpened.get(n) && n.value.trim() && n.getClientRects().length);
}

/** @param confirm  (title, text, okText, danger) → true to leave */
export function guardUnsaved(doc, confirm) {
  let pressed = null;
  const leave = async (dialog, go) => {
    if (!(await confirm('放弃未保存的内容？', '刚才填写的内容还没有保存，离开后会丢失。', '放弃', true))) return;
    for (const n of unsavedIn(dialog)) asOpened.delete(n);
    go();
  };
  doc.addEventListener('focusin', (e) => { if (typedIn(e.target) && !asOpened.has(e.target)) asOpened.set(e.target, e.target.value); }, true);
  // Saved, or on its way: what is in the form now is the new starting point.
  const saved = (box) => { for (const n of box?.querySelectorAll('textarea, input') || []) if (asOpened.has(n)) asOpened.set(n, n.value); };
  doc.addEventListener('submit', (e) => saved(e.target), true);
  doc.addEventListener('pointerdown', (e) => { pressed = e.target; }, true);
  doc.addEventListener('click', (e) => {
    const onBackdrop = e.target.tagName === 'DIALOG';
    // Selecting text and letting go outside the sheet is not a tap on the backdrop.
    if (onBackdrop && e.detail && pressed !== e.target) { e.stopImmediatePropagation(); return; }
    const primary = e.target.closest?.('dialog .btn-primary[type="button"]');
    const exit = onBackdrop ? e.target : e.target.closest?.('dialog [data-close], dialog .nav-back');
    const dialog = exit?.closest('dialog');
    if (dialog && unsavedIn(dialog).length) {
      e.preventDefault();
      e.stopImmediatePropagation();
      const again = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY });
      leave(dialog, () => exit.dispatchEvent(again));
    } else if (primary) saved(primary.closest('form') || primary.closest('.sheet-body'));
  }, true);
  doc.addEventListener('cancel', (e) => {
    const dialog = e.target;
    if (dialog.tagName !== 'DIALOG' || !unsavedIn(dialog).length) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    leave(dialog, () => { if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close(); });
  }, true);
}
