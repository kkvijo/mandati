// Mandati Shield dashboard: tiny SPA (no framework). Routes map to page modules.
import { h, icon, toast, pill } from './ui.js';

export const AGENT = `http://${location.hostname}:4001`;

// ---------------------------------------------------------------- API
export async function api(path, { method = 'GET', body, base = '' } = {}) {
  const res = await fetch(base + path, {
    method, credentials: base ? 'omit' : 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (res.status === 401 && data?.code === 'auth_required') { showLogin(); throw new Error('საჭიროა შესვლა'); }
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

// ---------------------------------------------------------------- routes
const ROUTES = [
  { path: '/dashboard', title: 'მიმოხილვა', icon: 'dashboard', section: 'მთავარი', load: () => import('./pages/overview.js') },
  { path: '/agent', title: 'AI შოპინგ-აგენტი', icon: 'agent', section: 'მთავარი', load: () => import('./pages/agent.js') },
  { path: '/security/input', title: 'Input Firewall', icon: 'input', section: 'დაცვა', load: () => import('./pages/input.js') },
  { path: '/security/actions', title: 'Action Firewall', icon: 'action', section: 'დაცვა', load: () => import('./pages/actions.js') },
  { path: '/mandates', title: 'მანდატები', icon: 'mandate', section: 'დაცვა', load: () => import('./pages/mandates.js') },
  { path: '/approvals', title: 'დასტურები', icon: 'approval', section: 'გადახდები', load: () => import('./pages/approvals.js'), badge: 'approvals' },
  { path: '/payments', title: 'გადახდის არხები', icon: 'payment', section: 'გადახდები', load: () => import('./pages/payments.js') },
  { path: '/red-team', title: 'Red-Team', icon: 'redteam', section: 'ტესტირება', load: () => import('./pages/redteam.js') },
  { path: '/audit', title: 'Audit Log', icon: 'audit', section: 'ტესტირება', load: () => import('./pages/audit.js') },
];

function renderNav(active) {
  const nav = document.getElementById('nav');
  nav.replaceChildren();
  let section = null;
  for (const r of ROUTES) {
    if (r.section !== section) { section = r.section; nav.append(h('div', { class: 'nav-section' }, section)); }
    nav.append(h('a', { href: r.path, class: r.path === active ? 'active' : '', 'data-link': '', 'data-badge': r.badge || '' },
      icon(r.icon), r.title, r.badge ? h('span', { class: 'count hidden', id: `badge-${r.badge}` }, '0') : null));
  }
}

let current = null; // { route, mod, cleanup }
let navToken = 0;

async function navigate(path, push = true) {
  const route = ROUTES.find((r) => r.path === path) || ROUTES[0];
  if (push && location.pathname !== route.path) history.pushState({}, '', route.path);
  const token = ++navToken;
  current?.cleanup?.();
  renderNav(route.path);
  document.getElementById('pageTitle').textContent = route.title;
  document.title = `${route.title} · Mandati Shield`;
  document.getElementById('sidebar').classList.remove('open');
  const view = document.getElementById('view');
  view.replaceChildren(h('div', { class: 'skeleton', style: { height: '120px' } }));
  try {
    const mod = await route.load();
    if (token !== navToken) return;
    view.replaceChildren();
    const cleanup = await mod.render(view, { api, navigate, refreshTop });
    current = { route, mod, cleanup };
  } catch (e) {
    if (token !== navToken) return;
    view.replaceChildren(h('div', { class: 'notice bad' }, `გვერდი ვერ ჩაიტვირთა: ${e.message}`));
  }
}

document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-link]');
  if (!a || e.metaKey || e.ctrlKey) return;
  e.preventDefault();
  navigate(a.getAttribute('href'));
});
window.addEventListener('popstate', () => navigate(location.pathname, false));
document.getElementById('menuBtn').addEventListener('click', () => document.getElementById('sidebar').classList.toggle('open'));

// ---------------------------------------------------------------- topbar status
export async function refreshTop() {
  try {
    const [sys, info, chain, approvals] = await Promise.all([api('/api/system'), api('/api/info'), api('/api/audit/verify'), api('/api/approvals?status=PENDING')]);
    const states = sys.components.map((c) => c.state);
    const bad = states.filter((s) => s === 'unavailable' || s === 'degraded').length;
    const sim = states.filter((s) => s === 'simulated').length;
    const sp = document.getElementById('sysPill');
    sp.className = `pill ${bad ? 'warn' : 'connected'} hide-sm`;
    sp.replaceChildren(h('span', { class: `dot ${bad ? 'warn' : 'ok'}` }), `${states.length - bad - sim} აქტიური · ${sim} სიმულაცია · ${bad} მიუწვდომელი`);
    const tp = document.getElementById('tbcPill');
    tp.className = `pill ${info.tbcMode === 'mock' ? 'mock' : 'blue'} hide-sm`;
    tp.textContent = info.tbcMode === 'mock' ? 'TBC: MOCK' : 'TBC: SANDBOX';
    const cp = document.getElementById('chainPill');
    cp.className = `pill ${chain.ok ? 'connected' : 'fail'} hide-sm`;
    cp.textContent = chain.ok ? `audit ✓ ${chain.entries}` : `audit ✗ #${chain.brokenAt}`;
    const b = document.getElementById('badge-approvals');
    if (b) { b.textContent = approvals.length; b.classList.toggle('hidden', !approvals.length); }
  } catch { /* login overlay handles 401 */ }
}

// ---------------------------------------------------------------- auth
let loginShown = false;
function showLogin() {
  if (loginShown) return;
  loginShown = true;
  const input = h('input', { type: 'password', inputmode: 'numeric', autocomplete: 'off', placeholder: '••••••', style: { fontSize: '20px', letterSpacing: '.3em', textAlign: 'center' } });
  const err = h('div', { class: 'notice bad hidden' });
  const submit = async () => {
    try {
      await api('/api/auth/login', { method: 'POST', body: { pin: input.value } });
      overlay.remove(); loginShown = false;
      toast('შესვლა წარმატებულია', 'ok');
      renderUser();
      navigate(location.pathname, false);
    } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); input.select(); }
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  const overlay = h('div', { class: 'overlay' },
    h('div', { class: 'modal' },
      h('div', { class: 'row' }, h('div', { class: 'brand-logo' }, icon('shield', { stroke: '#fff' })), h('div', {}, h('h2', {}, 'Mandati Shield'), h('div', { class: 'muted small' }, 'მომხმარებლის შესვლა'))),
      h('p', { class: 'muted small', style: { margin: 0 } }, 'შეიყვანეთ Dashboard PIN. ის ჩანს ტერმინალში, სადაც გაუშვით npm run demo. AI აგენტმა PIN არ იცის, ამიტომ მანდატს ვერ შექმნის და HOLD-ს ვერ დაადასტურებს.'),
      input, err,
      h('button', { class: 'btn primary', onclick: submit }, 'შესვლა')));
  document.getElementById('overlayRoot').append(overlay);
  setTimeout(() => input.focus(), 50);
}

async function renderUser() {
  const box = document.getElementById('userBox');
  const me = await api('/api/auth/me').catch(() => ({ user: null }));
  box.replaceChildren();
  if (!me.user) return showLogin();
  box.append(
    h('div', { class: 'row', style: { gap: '8px' } },
      h('div', { style: { width: '30px', height: '30px', borderRadius: '50%', background: 'var(--violet2)', display: 'grid', placeItems: 'center', fontWeight: 700, fontSize: '12px' } }, 'DU'),
      h('div', { class: 'hide-sm' }, h('div', { style: { fontSize: '13px', fontWeight: 600 } }, 'Demo User'), h('div', { class: 'tiny dim' }, 'მანდატის მფლობელი'))),
    h('button', { class: 'btn ghost sm', title: 'გასვლა', onclick: async () => { await api('/api/auth/logout', { method: 'POST' }); location.reload(); } }, icon('logout')));
}

// ---------------------------------------------------------------- boot
renderUser().then(() => {
  navigate(location.pathname === '/' ? '/dashboard' : location.pathname, location.pathname === '/');
  refreshTop();
  setInterval(refreshTop, 5000);
});

export { pill };
