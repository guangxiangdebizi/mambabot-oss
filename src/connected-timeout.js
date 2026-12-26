/**
 * A timeout for an answer from a CLI that may run on another computer. Time without a connection
 * to it does not count: nothing can be answered then, and a DurableChild (run-link.js) gives up by
 * itself when that lasts too long. Any other child has no `link` events and simply counts.
 */
export function connectedTimeout(child, ms, onTimeout) {
  let left = ms;
  let timer = null;
  let since = 0;
  const count = () => {
    if (timer) return;
    since = Date.now();
    timer = setTimeout(() => { stop(); onTimeout(); }, left);
  };
  const hold = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
    left = Math.max(0, left - (Date.now() - since));
  };
  const onLink = ({ state }) => (state === 'up' ? count() : hold());
  const stop = () => { hold(); child?.off?.('link', onLink); };
  child?.on?.('link', onLink);
  if (child?.state !== 'connecting' && child?.state !== 'down') count();
  return { clear: stop };
}
