import { h, icon, pill, empty, gel, dateTime, toast, modal, meter, statusKa } from '../ui.js';

export async function render(view, { api, refreshTop }) {
  const pending = h('div', { class: 'stack' });
  const history = h('div', { class: 'table-wrap' });
  const tg = h('div', {});
  const picks = new Map(); // approval id → Set(product ids)
  view.append(
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'დასტურების ცენტრი (Human-in-the-Loop)'), h('p', {}, 'HOLD-ის დროს თანხა დაბლოკილია TBC preAuth-ით, მაგრამ ჩამოჭრილი არ არის. შეგიძლიათ დაადასტუროთ მთლიანად ან მხოლოდ არჩეული ნივთები. დასტურის წინ Shield შემცირებულ კალათას ხელახლა ამოწმებს. დადასტურების შემდეგ ჩამოიჭრება მხოლოდ დადასტურებული თანხა, დანარჩენი ავტომატურად ბრუნდება.')), tg),
    h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'ელოდება თქვენს გადაწყვეტილებას')), pending),
    h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'ისტორია')), history));

  async function decide(a, decision, items) {
    const p = a.payment;
    if (decision === 'reject') {
      if (!(await modal({ title: 'უარყოფა', body: h('p', { class: 'muted' }, `დაბლოკილი ${gel(p.amount)} გათავისუფლდება (TBC cancel). გადახდა არ შესრულდება.`), okText: 'უარყოფა', danger: true }))) return;
    } else {
      const lines = p.items.filter((i) => items.includes(i.product_id));
      const sum = lines.reduce((s, l) => s + l.line_total, 0);
      if (!(await modal({ title: items.length === p.items.length ? 'სრული დადასტურება' : 'ნაწილობრივი დადასტურება',
        body: h('div', { class: 'stack' }, ...lines.map((l) => h('div', { class: 'row between' }, h('span', {}, `${l.title} ×${l.quantity}`), h('b', {}, gel(l.line_total)))),
          h('div', { class: 'divider' }), h('div', { class: 'row between' }, h('span', {}, 'ჩამოიჭრება'), h('b', {}, gel(sum))),
          sum < p.amount ? h('div', { class: 'row between' }, h('span', { class: 'muted' }, 'დაბრუნდება (TBC completion უფრო მცირე თანხით)'), h('span', {}, gel(p.amount - sum))) : null,
          h('div', { class: 'tiny dim' }, 'Shield ჯერ შემცირებულ კალათას ხელახლა შეამოწმებს. შემდეგ თქვენი გასაღებით ხელს მოაწერს PaymentMandate-ს.')),
        okText: 'დადასტურება და ხელმოწერა' }))) return;
    }
    try {
      const r = await api(`/api/approvals/${a.id}`, { method: 'POST', body: { decision, items, by: 'dashboard' } });
      toast(decision === 'approve' ? `დადასტურდა: ${gel(r.amount)} იჭრება` : 'უარყოფილია: თანხა თავისუფლდება', decision === 'approve' ? 'ok' : 'warn');
      load(); refreshTop();
    } catch (e) { toast(e.message, 'bad'); }
  }

  function card(a) {
    const p = a.payment; const m = a.mandate;
    if (!picks.has(a.id)) picks.set(a.id, new Set(p.items.map((i) => i.product_id)));
    const set = picks.get(a.id);
    const soft = (p.signals || []).filter((s) => s.kind === 'soft');
    return h('div', { class: 'card', style: { background: 'var(--bg2)', borderColor: 'rgba(245,158,11,.35)' } },
      h('div', { class: 'row between' }, h('div', { class: 'row' }, pill('HOLD'), h('span', { class: 'mono small' }, a.id), h('span', { class: 'tiny dim' }, dateTime(a.created_at))), h('span', { class: 'pill warn' }, `დაბლოკილია ${gel(p.amount)} · ჩამოჭრილი არ არის`)),
      h('div', { class: 'grid g2', style: { marginTop: '12px' } },
        h('div', { class: 'stack' },
          h('div', { class: 'small muted' }, `კალათა · მაღაზია: ${p.merchant_id}`),
          ...p.items.map((i) => h('label', { class: 'check', style: { justifyContent: 'space-between', padding: '8px 10px', border: '1px solid var(--border)', borderRadius: '8px', color: 'var(--text)' } },
            h('span', { class: 'row', style: { gap: '8px' } }, h('input', { type: 'checkbox', checked: set.has(i.product_id), onchange: (e) => { e.target.checked ? set.add(i.product_id) : set.delete(i.product_id); } }), `${i.title} ×${i.quantity}`),
            h('b', {}, gel(i.line_total)))),
          h('div', { class: 'row' },
            h('button', { class: 'btn ok', onclick: () => decide(a, 'approve', p.items.map((i) => i.product_id)) }, icon('check'), 'ყველას დადასტურება'),
            h('button', { class: 'btn', onclick: () => { if (!set.size) return toast('აირჩიეთ ერთი ნივთი მაინც', 'warn'); decide(a, 'approve', [...set]); } }, 'მხოლოდ მონიშნულის დადასტურება'),
            h('button', { class: 'btn bad', onclick: () => decide(a, 'reject') }, icon('x'), 'უარყოფა'))),
        h('div', { class: 'stack' },
          h('div', { class: 'kv' },
            h('dt', {}, 'მოთხოვნა'), h('dd', {}, `„${p.request ?? '—'}“`),
            h('dt', {}, 'აგენტის დასაბუთება'), h('dd', { class: 'small' }, p.justification || '—'),
            h('dt', {}, 'რეზერვაცია'), h('dd', {}, `${p.rail.toUpperCase()} preAuth · ${p.bank_status ?? '—'}`),
            h('dt', {}, 'მანდატი'), h('dd', { class: 'small' }, m ? `${m.id} · მაქს. ${gel(m.limits.maxTransaction)} · ზღვარი ${gel(m.limits.approvalThreshold)} · დღეს დარჩა ${gel(m.remainingToday)}` : '—')),
          h('div', {}, h('div', { class: 'row between small' }, h('span', { class: 'muted' }, 'რისკის ქულა'), h('span', { class: 'mono' }, `${p.soft_score ?? p.score}/100`)), h('div', { style: { marginTop: '6px' } }, meter(p.soft_score ?? p.score, 100, 30))),
          h('div', { class: 'stack tight' }, h('div', { class: 'small muted' }, 'HOLD-ის მიზეზები'), ...soft.map((s) => h('div', { class: 'small' }, `• ${s.reason_ka} `, h('span', { class: 'mono dim' }, `+${s.points}`)))))));
  }

  async function load() {
    const [all, sys] = await Promise.all([api('/api/approvals'), api('/api/system')]);
    const t = sys.components.find((c) => c.id === 'telegram');
    tg.replaceChildren(h('span', { class: `pill ${t.state}` }, `Telegram: ${t.state === 'connected' ? 'აქტიური' : 'არ არის კონფიგურირებული'}`));
    const open = all.filter((a) => a.status === 'PENDING' && a.payment?.status === 'AWAITING_APPROVAL');
    pending.replaceChildren(...(open.length ? open.map(card) : [empty('დასტურის მოლოდინში არაფერია. HOLD-ის შემთხვევაში აქ გამოჩნდება.', 'approval')]));
    const done = all.filter((a) => a.status !== 'PENDING');
    history.replaceChildren(done.length ? h('table', {}, h('thead', {}, h('tr', {}, ...['დრო', 'კალათა', 'გადაწყვეტილება', 'ვინ', 'გადახდა'].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...done.map((a) => h('tr', {},
        h('td', { class: 'small nowrap' }, dateTime(a.decided_at)),
        h('td', { class: 'small' }, (a.payment?.items || []).map((i) => `${a.decided_items?.includes(i.product_id) ? '✓' : '✗'} ${i.title}`).join(', ')),
        h('td', {}, pill(a.status)),
        h('td', { class: 'mono small' }, a.decided_by),
        h('td', { class: 'small' }, pill(a.payment?.status), a.payment?.captured ? h('div', { class: 'tiny dim' }, `ჩამოჭრილი ${gel(a.payment.captured)} · დაბრუნდა ${gel(a.payment.returned)}`) : null)))))
      : empty('ისტორია ცარიელია.', 'approval'));
  }
  await load();
  const iv = setInterval(() => { if (!document.querySelector('.overlay')) load().catch(() => {}); }, 3000);
  return () => clearInterval(iv);
}
export { statusKa };
