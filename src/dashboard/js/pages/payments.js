import { h, icon, pill, empty, gel, dateTime, toast, modal, statusKa } from '../ui.js';

export async function render(view, { api }) {
  const rails = h('div', { class: 'grid g2' });
  const table = h('div', { class: 'table-wrap' });
  view.append(
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'გადახდის არხები'), h('p', {}, 'აგენტი გადახდის პროვაიდერს პირდაპირ არასდროს უკავშირდება. გადახდას Shield იწყებს ავტორიზაციის შემდეგ. ორივე არხს ერთი ინტერფეისი აქვს: createPayment, preAuthorize, capture, cancel, getStatus, refund. callback მხოლოდ შეტყობინებაა: სტატუსს Shield ყოველთვის პროვაიდერის API-ით ამოწმებს.'))),
    rails,
    h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'გადახდები')), table));

  async function refund(p) {
    const left = (p.captured || 0) - (p.returned || 0);
    let amount = left;
    const ok = await modal({ title: 'თანხის დაბრუნება (refund)', okText: 'დაბრუნება', danger: true,
      body: h('div', { class: 'stack' }, h('p', { class: 'muted small', style: { margin: 0 } }, `ჩამოჭრილი ${gel(p.captured)}. დაბრუნებას შეზღუდვები აქვს: ნაწილობრივი გაუქმება შესაძლებელია ტრანზაქციის დღეს ერთხელ, ნაწილობრივი refund კი მოგვიანებითაც.`),
        h('label', { class: 'field' }, 'თანხა ₾', h('input', { type: 'number', value: left, oninput: (e) => { amount = Number(e.target.value); } }))) });
    if (!ok) return;
    try { await api(`/api/payments/${p.payment_id}/refund`, { method: 'POST', body: { amount } }); toast('დაბრუნების მოთხოვნა გაიგზავნა', 'ok'); load(); } catch (e) { toast(e.message, 'bad'); }
  }

  async function load() {
    const [rl, ps, info] = await Promise.all([api('/api/rails'), api('/api/payments'), api('/api/info')]);
    const tbc = rl.find((r) => r.name === 'tbc');
    const sol = rl.find((r) => r.name === 'solana');
    rails.replaceChildren(
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, 'TBC TPay (E-Commerce)'), info.tbcMode === 'mock' ? h('span', { class: 'pill mock' }, 'MOCK · რეალური TBC არ არის') : h('span', { class: 'pill blue' }, 'SANDBOX')),
        h('div', { class: 'kv' },
          h('dt', {}, 'რეჟიმი'), h('dd', {}, info.tbcMode === 'mock' ? 'ლოკალური mock სერვერი იმავე endpoint-ებით, სტატუსებით და callback-ით' : 'TBC sandbox (მხოლოდ სატესტო გასაღებები)'),
          h('dt', {}, 'Base URL'), h('dd', { class: 'mono' }, tbc?.baseUrl ?? '—'),
          h('dt', {}, 'preAuth / completion'), h('dd', {}, 'კი · ნაწილობრივი completion აბრუნებს დარჩენილ თანხას'),
          h('dt', {}, 'ნაწილობრივი cancel completion-მდე'), h('dd', {}, 'არა (TBC შეზღუდვა) → ვიყენებთ completion-ს უფრო მცირე თანხით'),
          h('dt', {}, 'ლიმიტი'), h('dd', {}, '1 500 ₾ ერთ ტრანზაქციაზე'),
          h('dt', {}, 'გადამოწმება'), h('dd', {}, 'callback (PaymentId) → GET /payments/{id}; ფონური შეჯერება ყოველ 4 წამში')),
        h('div', { class: 'row', style: { marginTop: '12px' } },
          h('button', { class: 'btn sm', onclick: async () => { try { const r = await api('/api/rails/tbc/test', { method: 'POST' }); toast(`კავშირი OK: access token მიღებულია (${r.baseUrl})`, 'ok'); } catch (e) { toast(`კავშირი ვერ დამყარდა: ${e.message}`, 'bad'); } } }, icon('refresh'), 'კავშირის შემოწმება'),
          info.tbcMode === 'mock' ? h('button', { class: 'btn sm', onclick: async () => { await api('/api/demo/tbc-next-outcome', { method: 'POST', body: { outcome: 'fail' } }); toast('შემდეგი გადახდა ჩავარდება (MOCK)', 'warn'); } }, 'შემდეგი გადახდა ჩავარდეს') : null),
        info.tbcMode === 'mock' ? h('div', { class: 'notice info', style: { marginTop: '12px' } }, 'Sandbox-ზე გადასასვლელად .env-ში ჩაწერეთ TBC_MODE=sandbox, TBC_API_KEY, TBC_CLIENT_ID, TBC_CLIENT_SECRET და SHIELD_PUBLIC_URL (callback-ისთვის). Sandbox-ში გადახდას თქვენ ადასტურებთ TBC-ის გვერდზე, სატესტო ბარათით.') : null),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, 'Solana Devnet'), sol ? h('span', { class: `pill ${sol.ready ? 'connected' : 'unavailable'}` }, sol.ready ? 'DEVNET' : 'არ არის მზად') : h('span', { class: 'pill unavailable' }, 'არ არის კონფიგურირებული')),
        sol ? h('div', { class: 'stack', id: 'solanaBox' }, h('div', { class: 'muted small' }, sol.detail || '')) :
          h('div', { class: 'stack' }, h('div', { class: 'muted small' }, 'Solana Devnet-ის არხი (სატესტო ტოკენი GELT, SPL approve ლიმიტი, Explorer ბმული) ემატება მე-3 ეტაპზე.'), h('div', { class: 'notice warn' }, 'მხოლოდ Devnet. Mainnet და რეალური სახსრები არ გამოიყენება. GELT სატესტო ტოკენია და არა ლარი ან stablecoin.'))));
    if (sol) (await import('./solana-panel.js').catch(() => null))?.renderSolana?.(rails.querySelector('#solanaBox'), { api });

    table.replaceChildren(ps.length ? h('table', {}, h('thead', {}, h('tr', {}, ...['დრო', 'კალათა', 'არხი', 'ვერდიქტი', 'სტატუსი', 'თანხა', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...ps.map((p) => h('tr', {},
        h('td', { class: 'small nowrap' }, dateTime(p.created_at)),
        h('td', { class: 'small' }, (p.items || []).map((i) => `${i.title} ×${i.quantity}`).join(', '), h('div', { class: 'tiny dim mono' }, p.payment_id)),
        h('td', {}, h('span', { class: `pill ${p.rail === 'tbc' ? (info.tbcMode === 'mock' ? 'mock' : 'blue') : 'violet'}` }, p.rail === 'tbc' && info.tbcMode === 'mock' ? 'TBC · MOCK' : p.rail.toUpperCase())),
        h('td', {}, pill(p.verdict)),
        h('td', {}, pill(p.status), h('div', { class: 'tiny dim mono' }, p.bank_status || ''), p.error ? h('div', { class: 'tiny', style: { color: '#F87171' } }, p.error) : null),
        h('td', { class: 'small nowrap' }, gel(p.amount), p.captured ? h('div', { class: 'tiny dim' }, `ჩამოჭრ. ${gel(p.captured)}`) : null, p.returned ? h('div', { class: 'tiny dim' }, `დაბრ. ${gel(p.returned)}`) : null),
        h('td', { class: 'nowrap' },
          p.payment_page && ['PROCESSING', 'AUTHORIZING'].includes(p.status) ? h('a', { href: p.payment_page, target: '_blank', rel: 'noopener', class: 'btn sm' }, 'გადახდის გვერდი ↗') : null,
          p.tx?.explorer ? h('a', { href: p.tx.explorer, target: '_blank', rel: 'noopener', class: 'btn sm' }, 'Explorer ↗') : null,
          p.status === 'SUCCEEDED' && p.rail === 'tbc' && (p.captured - (p.returned || 0)) > 0 ? h('button', { class: 'btn sm ghost', onclick: () => refund(p) }, 'Refund') : null)))))
      : empty('გადახდები ჯერ არ არის.', 'payment'));
  }
  await load();
  const t = setInterval(() => { if (!document.querySelector('.overlay')) load().catch(() => {}); }, 4000);
  return () => clearInterval(t);
}
export { statusKa };
