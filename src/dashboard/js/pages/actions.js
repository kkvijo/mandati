import { h, pill, empty, gel, dateTime, meter, statusKa } from '../ui.js';

export async function render(view, { api }) {
  let selectedId = null;
  let payments = [];
  const list = h('div', { class: 'table-wrap scroll', style: { maxHeight: '760px' } });
  const detail = h('div', { class: 'stack' });
  view.append(
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Action Firewall · Intent Guardian'), h('p', {}, 'ყოველი გადახდის მოთხოვნა დამოუკიდებლად მოწმდება. Shield შეკვეთას და პროდუქტებს თავად კითხულობს მაღაზიიდან და აგენტის მონაცემებს არ ენდობა. მკაცრი წესის დარღვევა ყოველთვის BLOCK-ია. რბილი სიგნალები ახსნად ქულას ქმნის.'))),
    h('div', { class: 'grid g-side-main' },
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'შეფასებული გადახდები')), list),
      h('div', { class: 'card' }, detail)));

  function detailView(p) {
    const hard = (p.signals || []).filter((s) => s.kind === 'hard');
    const soft = (p.signals || []).filter((s) => s.kind === 'soft');
    const info = (p.signals || []).filter((s) => s.kind === 'info');
    const soft100 = p.soft_score ?? soft.reduce((a, s) => a + s.points, 0);
    return h('div', { class: 'stack fade-in' },
      h('div', { class: `verdict-banner ${p.verdict}` },
        h('div', { class: 'stack tight', style: { flex: 1 } },
          h('div', { class: 'row between' }, h('span', { class: 'big' }, p.verdict), h('div', { class: 'row' }, pill(p.status), h('span', { class: 'mono small' }, p.payment_id))),
          h('div', {}, p.explanation))),
      h('div', { class: 'grid g2' },
        h('div', { class: 'stack tight' }, h('div', { class: 'small muted' }, 'მომხმარებლის თავდაპირველი მოთხოვნა (ხელმოწერილი)'), h('div', { class: 'raw', style: { color: 'var(--text)' } }, p.request || '—')),
        h('div', { class: 'stack tight' }, h('div', { class: 'small muted' }, 'აგენტის შემოთავაზებული ქმედება'),
          h('div', { class: 'raw', style: { color: 'var(--text)' } }, (p.items || []).map((i) => `${i.title} ×${i.quantity} @ ${i.unit_price} ₾ = ${i.line_total} ₾`).join('\n') + `\nჯამი: ${p.amount} ₾ · არხი: ${p.rail}${p.justification ? `\nდასაბუთება: ${p.justification}` : ''}`))),
      h('div', {},
        h('div', { class: 'row between' }, h('h3', {}, 'რისკის ქულა (რბილი სიგნალები)'), h('span', { class: 'mono' }, `${soft100}/100 · ზღვარი 30`)),
        h('div', { style: { margin: '8px 0' } }, meter(soft100, 100, 30, soft100 >= 30 ? 'var(--warn)' : 'var(--ok)')),
        hard.length ? h('div', { class: 'notice bad' }, `მკაცრი დარღვევა: ${hard.length}. ვერდიქტი BLOCK-ია ქულის მიუხედავად.`) : null),
      h('div', {}, h('h3', { style: { marginBottom: '8px' } }, '10 დამოუკიდებელი შემოწმება'),
        (p.checks || []).length ? h('div', { class: 'check-grid' }, ...p.checks.map((c) => h('div', { class: `check-item ${c.status}` },
          h('span', { class: 'ic' }, c.status === 'pass' ? '✓' : c.status === 'warn' ? '!' : '✗'),
          h('div', {}, h('div', { class: 'lbl' }, c.label_ka), h('div', { class: 'det' }, c.detail))))) : h('div', { class: 'muted small' }, 'ამ ჩანაწერს შემოწმებების სია არ აქვს (ძველი ვერსია).')),
      h('div', {}, h('h3', { style: { marginBottom: '8px' } }, 'სიგნალები'),
        (hard.length + soft.length + info.length) ? h('table', {},
          h('thead', {}, h('tr', {}, ...['სიგნალი', 'სიმძიმე', 'მტკიცებულება', 'წვლილი'].map((t) => h('th', {}, t)))),
          h('tbody', {}, ...[...hard, ...soft, ...info].map((s) => h('tr', {},
            h('td', {}, h('div', { class: 'mono small' }, s.code), h('div', { class: 'small' }, s.reason_ka)),
            h('td', {}, s.kind === 'hard' ? pill('fail', 'მკაცრი → BLOCK') : s.kind === 'soft' ? pill('warn', s.requiresApproval ? 'რბილი · დასტური სავალდებულოა' : 'რბილი') : pill('info', 'ინფო')),
            h('td', { class: 'tiny muted', style: { maxWidth: '260px', wordBreak: 'break-word' } }, s.evidence || '—', s.engine ? h('div', { class: 'dim' }, `engine: ${s.engine}`) : null),
            h('td', { class: 'mono nowrap' }, s.kind === 'hard' ? '∞' : s.points ? `+${s.points}` : '0'))))) : h('div', { class: 'muted small' }, 'სიგნალები არ არის.')),
      h('div', { class: 'kv' },
        h('dt', {}, 'Cart mandate'), h('dd', { class: 'mono' }, p.cart_mandate || '—'),
        h('dt', {}, 'Payment mandate'), h('dd', { class: 'mono' }, p.payment_mandate ? `${p.payment_mandate.id} · ხელი მოაწერა: ${p.payment_mandate.signer === 'user' ? 'მომხმარებელმა' : 'Shield-მა'}` : '—'),
        h('dt', {}, 'არხის მითითება'), h('dd', { class: 'mono' }, p.rail_ref || '—'),
        h('dt', {}, 'დრო'), h('dd', {}, dateTime(p.created_at))));
  }

  async function load() {
    payments = await api('/api/payments');
    if (!selectedId && payments[0]) selectedId = payments[0].payment_id;
    list.replaceChildren(payments.length ? h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'მოთხოვნა'), h('th', {}, 'თანხა'), h('th', {}, 'ვერდიქტი'))),
      h('tbody', {}, ...payments.map((p) => h('tr', { class: `clickable ${p.payment_id === selectedId ? 'selected' : ''}`, onclick: () => { selectedId = p.payment_id; load(); } },
        h('td', { class: 'small' }, (p.items || []).map((i) => `${i.title} ×${i.quantity}`).join(', ') || p.order_id, h('div', { class: 'tiny dim' }, `${dateTime(p.created_at)} · ${statusKa(p.status)}`)),
        h('td', { class: 'nowrap small' }, gel(p.amount)),
        h('td', {}, pill(p.verdict))))))
      : empty('ჯერ გადახდის მოთხოვნა არ ყოფილა.', 'action'));
    const sel = payments.find((p) => p.payment_id === selectedId);
    detail.replaceChildren(sel ? detailView(sel) : empty('აირჩიეთ გადახდა.', 'action'));
  }
  await load();
  const t = setInterval(() => load().catch(() => {}), 4000);
  return () => clearInterval(t);
}
