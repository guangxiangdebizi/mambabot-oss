// Traditional bottom-left Account & Profile menu (#account-btn + #account-pop).
// Always occupies 1 crisp row at the sidebar footer across every preset (simple / standard / pro),
// giving instant access to Identity, Usage Dashboard, Settings, Inline Theme, Version & Updates,
// and calm Safe Sign-Out — completely decoupled from productivity tools (工作台).
import { icon } from './icons.js';
import { el } from './dom.js';
import { getVersionState, hasVersionBadge, onVersionChange, versionBadgeText } from './version.js';
import { getCachedUsageGlance, onUsageCacheChange } from './usage.js';

const $ = (id) => document.getElementById(id);
const THEMES = [['system', '自动'], ['light', '浅色'], ['dark', '深色']];
const NARROW = window.matchMedia('(max-width: 767px)');

let h = null;
let open = false;

function activeIdentity() {
  const runtimes = h?.runtimes?.() || [];
  const defId = h?.defaultRuntime?.();
  const rt = runtimes.find((r) => r.id === defId) || runtimes[0] || null;
  const detail = rt?.detail || '';
  const email = detail.split('·').map((s) => s.trim()).find((s) => s.includes('@')) || '';
  const plan = detail.split('·').map((s) => s.trim()).find((s) => s && !s.includes('@') && !s.startsWith('在这台') && !s.startsWith('没有共享')) || '';
  const displayName = email ? email.split('@')[0] : (rt?.name || '个人账户');
  const initial = displayName ? displayName[0].toUpperCase() : '';
  return {
    rt,
    email,
    plan,
    displayName,
    initial: /^[A-Z0-9\u4e00-\u9fa5]$/.test(initial) ? initial : '',
    serviceName: rt?.short || rt?.name || 'MambaBot',
  };
}

export function renderAccountTrigger() {
  const btn = $('account-btn');
  if (!btn || !h) return;
  const id = activeIdentity();
  const ver = getVersionState();
  const badge = hasVersionBadge(ver);
  const badgeTxt = versionBadgeText(ver);
  const glance = id.rt ? getCachedUsageGlance(id.rt.id) : null;

  const avatar = $('account-avatar');
  if (avatar) {
    avatar.replaceChildren();
    if (id.initial) avatar.append(el('span', 'acct-initial', id.initial));
    else avatar.append(icon('user', 17));
    if (badge) {
      const dot = el('span', `acct-dot${ver?.updateAvailable ? ' warn' : ''}`);
      dot.setAttribute('aria-hidden', 'true');
      avatar.append(dot);
    }
  }

  const titleEl = $('account-title');
  if (titleEl) titleEl.textContent = id.displayName;

  const subEl = $('account-sub');
  if (subEl) {
    if (badgeTxt) {
      subEl.textContent = badgeTxt;
      subEl.dataset.tone = ver?.updateAvailable ? 'warn' : 'accent';
    } else if (glance && glance.usedPercent >= 85) {
      subEl.textContent = `${id.serviceName} · 额度${glance.label}`;
      subEl.dataset.tone = 'warn';
    } else {
      const parts = [id.plan || id.serviceName, ver?.tag].filter(Boolean);
      subEl.textContent = parts.join(' · ') || '账户、额度与设置';
      delete subEl.dataset.tone;
    }
  }
}

export function closeAccountMenu() {
  const pop = $('account-pop');
  const scrim = $('pop-scrim');
  const btn = $('account-btn');
  if (!open && (!pop || pop.hidden)) return;
  open = false;
  if (pop) pop.hidden = true;
  if (scrim && $('model-pop')?.hidden && $('menu-pop')?.hidden) scrim.hidden = true;
  btn?.setAttribute('aria-expanded', 'false');
}

function menuRow(iconName, label, { badge = '', badgeTone = '', danger = false, run }) {
  const b = el('button', `acct-item${danger ? ' danger' : ''}`);
  b.type = 'button';
  b.setAttribute('role', 'menuitem');
  b.append(icon(iconName, 17), el('span', 'acct-item-label', label));
  if (badge) b.append(el('span', `acct-item-badge${badgeTone ? ` ${badgeTone}` : ''}`, badge));
  b.addEventListener('click', () => {
    closeAccountMenu();
    h.closeDrawer?.();
    run();
  });
  return b;
}

function inlineThemeRow() {
  const wrap = el('div', 'acct-theme-row');
  wrap.append(el('span', 'acct-theme-label', '外观主题'));
  const seg = el('div', 'seg acct-theme-seg');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', '外观主题');
  const cur = h.getTheme?.() || 'system';
  for (const [val, label] of THEMES) {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.theme = val;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(val === cur));
    b.addEventListener('click', () => {
      h.setTheme?.(val);
      for (const x of seg.children) x.setAttribute('aria-checked', String(x.dataset.theme === val));
    });
    seg.append(b);
  }
  wrap.append(seg);
  return wrap;
}

function buildMenu() {
  const pop = $('account-pop');
  const id = activeIdentity();
  const ver = getVersionState();
  const glance = id.rt ? getCachedUsageGlance(id.rt.id) : null;
  const verBadge = versionBadgeText(ver) || (ver?.tag || '');
  const verTone = ver?.updateAvailable ? 'warn' : (hasVersionBadge(ver) ? 'accent' : '');

  const head = el('div', 'acct-pop-head');
  head.append(
    el('strong', 'acct-pop-name', id.email || id.displayName),
    el('span', 'acct-pop-meta', [id.serviceName, id.plan, location.host].filter(Boolean).join(' · ')),
  );

  const g1 = el('div', 'acct-group');
  g1.append(
    menuRow('gauge', '额度与用量', {
      badge: glance?.label || '',
      badgeTone: glance?.level === 'out' ? 'danger' : (glance?.level === 'warn' ? 'warn' : ''),
      run: () => h.openUsage?.(),
    }),
    menuRow('settings', '设置', { run: () => h.openSettings?.() }),
    menuRow('sliders', '外观与布局', { run: () => h.openSettings?.('appearance') }),
  );

  const g2 = el('div', 'acct-group');
  g2.append(inlineThemeRow());

  const g3 = el('div', 'acct-group');
  g3.append(
    menuRow('info', '版本与更新', {
      badge: verBadge,
      badgeTone: verTone,
      run: () => h.openSettings?.('about'),
    }),
  );

  const g4 = el('div', 'acct-group acct-group-foot');
  g4.append(
    menuRow('logout', '退出当前设备登录', {
      danger: true,
      run: async () => {
        if (!(await h.confirmLogout?.('退出登录？', '退出后需要重新输入登录密钥；你的对话、待办和界面配置都会安全保留在服务器上。', '退出登录', true))) return;
        await h.logout?.();
      },
    }),
  );

  pop.replaceChildren(head, g1, g2, g3, g4);
}

export function toggleAccountMenu() {
  if (open) { closeAccountMenu(); return; }
  const pop = $('account-pop');
  const btn = $('account-btn');
  const scrim = $('pop-scrim');
  if (!pop || !btn) return;
  h.closeOtherPopovers?.();
  if (NARROW.matches) h.closeDrawer?.();
  buildMenu();
  pop.hidden = false;
  if (scrim) scrim.hidden = false;
  open = true;
  btn.setAttribute('aria-expanded', 'true');

  if (!NARROW.matches) {
    const r = btn.getBoundingClientRect();
    const w = pop.offsetWidth || 264;
    const hPop = pop.offsetHeight || 320;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
    const top = Math.max(8, r.top - hPop - 8);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
    pop.style.bottom = 'auto';
  } else {
    pop.style.left = '';
    pop.style.top = '';
    pop.style.bottom = '';
  }
  pop.querySelector('[role="menuitem"]')?.focus();
}

export function initAccountMenu(hooks) {
  h = hooks;
  const btn = $('account-btn');
  const pop = $('account-pop');
  btn?.addEventListener('click', (e) => { e.stopPropagation(); toggleAccountMenu(); });
  $('pop-scrim')?.addEventListener('click', closeAccountMenu);
  pop?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeAccountMenu(); btn?.focus(); return; }
    if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    const items = [...pop.querySelectorAll('[role="menuitem"]')];
    const i = items.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
  });
  onVersionChange(renderAccountTrigger);
  onUsageCacheChange(renderAccountTrigger);
  renderAccountTrigger();
}
