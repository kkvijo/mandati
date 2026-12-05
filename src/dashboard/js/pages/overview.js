import { h, icon, gel, time, pill, empty, activityChart, statusKa } from '../ui.js';

export async function render(view, { api }) {
  const head = h('div', { class: 'page-head' },
    h('div', {}, h('h1', {}, 'უსაფრთხოების მიმოხილვა'), h('p', {}, 'ყველა რიცხვი აპლიკაციის რეალური მონაცემებიდანაა: Shield-ის გადაწყვეტილებები, Input Firewall-ის შემოწმებები და გადახდის სტატუსები.')),
    h('a', { href: '/agent', 'data-link': '', class: 'btn primary' }, icon('agent'), 'დავალება აგენტს'));
  const kpis = h('div', { class: 'kpis' });
  const chartBox = h('div', { class: 'chart' });
  const events = h('div', { class: 'table-wrap' });
  const status = h('div', { class: 'status-list' });
  const value = h('div', { class: 'stack tight' });
  view.append(head, kpis,
    h('div', { class: 'grid g-main-side' },
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, 'ტრანზაქციების აქტივობა'),
          h('div', { class: 'legend' }, h('span', {}, h('span', { class: 'dot ok' }), 'ALLOW'), h('span', {}, h('span', { class: 'dot warn' }), 'HOLD'), h('span', {}, h('span', { class: 'dot bad' }), 'BLOCK'))),
        chartBox),
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'სისტემის სტატუსი'), h('span', { class: 'tiny dim' }, 'რეალური / სიმულაცია / მიუწვდომელი')), status)),
    h('div', { class: 'grid g-main-side' },
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'ბოლო უსაფრთხოების მოვლენები'), h('a', { href: '/security/actions', 'data-link': '', class: 'small' }, 'ყველა →')), events),
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'დაცული თანხა')), value)));

  async function load() {
    const [s, sys] = await Promise.all([api('/api/stats'), api('/api/system')]);
    const k = (label, val, sub, dot) => h('div', { class: 'kpi' }, h('div', { class: 'label' }, dot ? h('span', { class: `dot ${dot}` }) : null, label), h('div', { class: 'value' }, val), h('div', { class: 'sub' }, sub));
    kpis.replaceChildren(
      k('ტრანზაქციები', s.total, `${s.succeeded} წარმატებული`, 'violet'),
      k('ALLOW', s.allow, 'ავტომატურად გავიდა', 'ok'),
      k('HOLD', s.hold, `${s.pendingApprovals} ელოდება დასტურს`, 'warn'),
      k('BLOCK', s.block, 'გადახდა არ შექმნილა', 'bad'),
      k('ინექციები', s.injections.detectedContent, `${s.injections.suspiciousContent} საეჭვო · ${s.injections.blockedPayments} დაბლოკილი გადახდა`, 'bad'),
      k('შეფასებული თანხა', gel(s.value.evaluated), `${gel(s.value.blocked)} დაბლოკილი`, 'blue'));

    chartBox.replaceChildren(s.total ? activityChart(s.activity.buckets, s.activity.bucketMs) : empty('ჯერ ტრანზაქცია არ ყოფილა. მიეცით დავალება აგენტს.', 'dashboard'));

    status.replaceChildren(...sys.components.map((c) => h('div', { class: 'status-item' },
      h('span', { class: `dot ${c.state === 'connected' ? 'ok' : c.state === 'simulated' || c.state === 'degraded' ? 'warn' : 'bad'}`, style: { marginTop: '6px' } }),
      h('div', {}, h('div', { class: 'name' }, c.name), h('div', { class: 'det' }, c.detail)),
      pill(c.state))));

    events.replaceChildren(s.recent.length
      ? h('table', {}, h('thead', {}, h('tr', {}, ...['დრო', 'პროდუქტი', 'თანხა', 'არხი', 'ვერდიქტი', 'ახსნა'].map((t) => h('th', {}, t)))),
        h('tbody', {}, ...s.recent.map((p) => h('tr', {},
          h('td', { class: 'nowrap mono' }, time(p.created_at)),
          h('td', {}, (p.items || []).map((i) => `${i.title} ×${i.quantity}`).join(', ') || '—'),
          h('td', { class: 'nowrap' }, gel(p.amount)),
          h('td', {}, h('span', { class: `pill ${p.rail === 'tbc' ? 'mock' : 'violet'}` }, p.rail.toUpperCase())),
          h('td', {}, pill(p.verdict), h('div', { class: 'tiny dim', style: { marginTop: '4px' } }, statusKa(p.status))),
          h('td', { class: 'small muted' }, p.reasons?.[0] || p.explanation || '')))))
      : empty('მოვლენები ჯერ არ არის.', 'action'));

    const row = (label, v, color) => h('div', { class: 'row between', style: { padding: '6px 0', borderBottom: '1px solid rgba(38,50,71,.6)' } }, h('span', { class: 'muted' }, label), h('b', { style: { color } }, v));
    value.replaceChildren(
      row('შეფასებული (ყველა მოთხოვნა)', gel(s.value.evaluated)),
      row('ჩამოჭრილი (გადამოწმებული)', gel(s.value.captured), 'var(--ok)'),
      row('დაბლოკილი (არ გადახდილა)', gel(s.value.blocked), 'var(--bad)'),
      row('დაბრუნებული / გათავისუფლებული', gel(s.value.returned), 'var(--warn)'),
      h('p', { class: 'tiny dim', style: { margin: '6px 0 0' } }, 'TBC გადახდები ამ დემოში MOCK სერვერზე სრულდება, თუ TBC_MODE=sandbox არ არის ჩართული.'));
  }
  await load();
  const t = setInterval(() => load().catch(() => {}), 3000);
  return () => clearInterval(t);
}
