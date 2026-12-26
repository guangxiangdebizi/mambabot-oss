// The sidebar's bottom row: the one way into Settings (#account-btn).
// It used to open a menu of shortcuts (usage, settings, appearance, theme, version, sign-out) that
// all had a second home in Settings, so the owner had two paths to everything and two sign-out
// buttons. Now every one of those lives only in Settings; this row opens it in one tap and shows,
// only when there is something to know, one line of status with a dot: the default AI service close
// to its limit, a new version, or that MambaBot was just updated. The same dot shows on the menu
// button so a closed drawer on a phone does not hide it.
import { icon } from './icons.js';
import { el } from './dom.js';
import { getVersionState, hasVersionBadge, onVersionChange, versionBadgeText } from './version.js';
import { getCachedUsageGlance, onUsageCacheChange } from './usage.js';
import { getLifecycle, onLifecycleChange } from './ui-prefs.js';
import { onBehaviorInsightsChange, pickActiveNudge } from './behavior.js';

const $ = (id) => document.getElementById(id);
let h = null;

function defaultRuntime() {
  const runtimes = h?.runtimes?.() || [];
  const defId = h?.defaultRuntime?.();
  return runtimes.find((r) => r.id === defId) || runtimes[0] || null;
}

/** The one thing worth saying under 「设置」, or null when there is nothing to say. */
function statusLine() {
  // Running out of quota stops work today; a new version can wait, so quota is said first.
  const rt = defaultRuntime();
  const glance = rt ? getCachedUsageGlance(rt.id) : null;
  if (glance && glance.usedPercent >= 85) {
    return { text: `${rt.short || rt.name} 额度${glance.label}`, tone: glance.level === 'out' ? 'danger' : 'warn' };
  }
  const ver = getVersionState();
  if (ver?.updateAvailable) return { text: versionBadgeText(ver), tone: 'warn' };
  if (hasVersionBadge(ver)) return { text: versionBadgeText(ver), tone: 'accent' };
  if (pickActiveNudge()) return { text: '有界面优化建议', tone: 'accent' };
  return null;
}

function setDot(host, st) {
  if (!host) return;
  host.querySelector(':scope > .acct-dot')?.remove();
  if (!st) return;
  const dot = el('span', `acct-dot${st.tone === 'accent' ? '' : ' warn'}`);
  dot.setAttribute('aria-hidden', 'true');
  host.append(dot);
}

export function renderAccountTrigger() {
  const btn = $('account-btn');
  if (!btn || !h) return;
  const st = statusLine();
  const avatar = $('account-avatar');
  if (avatar) {
    avatar.replaceChildren(icon('gear', 17));
    setDot(avatar, st);
  }
  setDot($('menu'), st);
  const titleEl = $('account-title');
  if (titleEl) titleEl.textContent = '设置';
  const subEl = $('account-sub');
  if (subEl) {
    // A newcomer cannot guess what is behind 「设置」 here, so they get the three things people
    // come for; after that the line only speaks when there is news.
    const hint = !st && getLifecycle()?.effectiveStage === 'onboarding' ? '主题、AI 服务、退出登录' : '';
    subEl.hidden = !st && !hint;
    subEl.textContent = st?.text || hint;
    if (st) subEl.dataset.tone = st.tone; else delete subEl.dataset.tone;
  }
  btn.setAttribute('aria-label', st ? `设置（${st.text}）` : '设置');
}

export function initSidebarFooter(hooks) {
  h = hooks;
  $('account-btn')?.addEventListener('click', () => {
    h.closeDrawer?.();
    h.openSettings?.();
  });
  onVersionChange(renderAccountTrigger);
  onUsageCacheChange(renderAccountTrigger);
  onLifecycleChange(renderAccountTrigger);
  onBehaviorInsightsChange(renderAccountTrigger);
  renderAccountTrigger();
}
