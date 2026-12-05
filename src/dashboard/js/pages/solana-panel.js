// Solana Devnet card on the payment-rails page. All values come from the chain via /api/solana.
import { h, icon, toast, modal } from '../ui.js';

let last = null; let lastAt = 0; let demo = null;
const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '—');
const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener', class: 'mono' }, text);

export async function renderSolana(box, { api }) {
  if (!box) return;
  if (last) draw(box, last, api);
  if (Date.now() - lastAt < 8000 && last) return; // the page polls every 4s; the chain does not need that
  try { last = await api('/api/solana'); lastAt = Date.now(); draw(box, last, api); } catch (e) {
    box.replaceChildren(h('div', { class: 'notice warn' }, icon('alert'), `Solana არხი არ არის მზად: ${e.message}. გაუშვით npm run solana:setup.`));
  }
}

function draw(box, s, api) {
  const refresh = () => { lastAt = 0; renderSolana(box, { api }); };
  box.replaceChildren(
    h('div', { class: 'kv' },
      h('dt', {}, 'ქსელი'), h('dd', {}, 'Solana Devnet (სატესტო)'),
      h('dt', {}, 'ტოკენი'), h('dd', {}, 'GELT · ', link(s.mintUrl, short(s.mint)), h('span', { class: 'tiny dim' }, ' · სატესტო ტოკენი, არა ლარი')),
      h('dt', {}, 'მფლობელი (user)'), h('dd', {}, link(s.userAtaUrl, short(s.user)), h('span', { class: 'tiny dim' }, ' · გასაღები ამ დემოში სერვერზეა (MOCK)')),
      h('dt', {}, 'ბალანსი'), h('dd', {}, h('b', {}, `${s.balance} GELT`)),
      h('dt', {}, 'Shield-ის უფლება'), h('dd', {}, s.delegateIsShield ? h('span', { class: 'pill pass' }, `delegate · დარჩა ${s.allowance} GELT`) : h('span', { class: 'pill fail' }, 'უფლება გაუქმებულია')),
      h('dt', {}, 'Shield (fee payer)'), h('dd', {}, link(s.shieldUrl, short(s.shield)), ` · ${s.shieldSol.toFixed(3)} SOL`)),
    h('div', { class: 'notice info' }, icon('shield'), 'ლიმიტს ბლოკჩეინი იცავს და არა Shield: SPL approve-ით Shield მხოლოდ delegate-ია. ლიმიტზე მეტ გადარიცხვას token program თავად უარყოფს, Shield-ის სერვერის გატეხვის შემთხვევაშიც კი. HOLD Solana-ზე თანხას ჯაჭვზე არ ბლოკავს (SPL-ს preAuth არ აქვს): გადაირიცხება მხოლოდ დადასტურებული თანხა. Escrow არ გამოიყენება.'),
    h('div', { class: 'row' },
      h('button', { class: 'btn sm', onclick: async () => {
        let amount = 300;
        const ok = await modal({ title: 'Shield-ის ხარჯვის ლიმიტი', okText: 'ხელმოწერა (approve)', body: h('div', { class: 'stack' },
          h('p', { class: 'muted small', style: { margin: 0 } }, 'მომხმარებელი (ტოკენის მფლობელი) ხელს აწერს SPL approve-ს: Shield-ს შეეძლება მაქსიმუმ ამდენის დახარჯვა. production-ში ამას საფულეში აწერთ ხელს.'),
          h('label', { class: 'field' }, 'ლიმიტი GELT', h('input', { type: 'number', value: amount, oninput: (e) => { amount = Number(e.target.value); } }))) });
        if (!ok) return;
        try { const r = await api('/api/solana/approve', { method: 'POST', body: { amount } }); toast('ლიმიტი დაყენდა on-chain', 'ok'); demo = { kind: 'approve', ...r }; refresh(); } catch (e) { toast(e.message, 'bad'); }
      } }, 'ლიმიტის შეცვლა'),
      h('button', { class: 'btn sm ghost', onclick: async () => {
        if (!(await modal({ title: 'უფლების გაუქმება', danger: true, okText: 'revoke', body: h('p', { class: 'muted' }, 'Shield დაკარგავს ხარჯვის უფლებას. ყოველი შემდეგი Solana გადახდა ჯაჭვზე ჩავარდება, სანამ ახალ ლიმიტს არ მოაწერთ ხელს.') }))) return;
        try { const r = await api('/api/solana/revoke', { method: 'POST' }); toast('უფლება გაუქმდა on-chain', 'warn'); demo = { kind: 'revoke', ...r }; refresh(); } catch (e) { toast(e.message, 'bad'); }
      } }, 'უფლების გაუქმება'),
      h('button', { class: 'btn sm bad', onclick: async () => {
        toast('Shield-ის გასაღებით ლიმიტზე მეტის გადარიცხვას ვცდილობ…', 'warn');
        try { demo = { kind: 'overspend', ...(await api('/api/solana/demo/overspend', { method: 'POST', body: {} })) }; refresh(); } catch (e) { toast(e.message, 'bad'); }
      } }, 'დემო: ლიმიტის გადაჭარბება')),
    demo ? demoBox(demo) : null,
    s.recent?.length ? h('div', { class: 'stack tight' }, h('div', { class: 'small muted' }, 'ბოლო ტრანზაქციები'),
      ...s.recent.map((r) => h('div', { class: 'row between small' }, h('span', { class: 'mono' }, r.ref), h('span', {}, `${r.amount} GELT · ${r.status}`), link(r.explorer, 'Explorer ↗')))) : null);
}

function demoBox(d) {
  if (d.kind === 'overspend') {
    return h('div', { class: `notice ${d.failedOnChain ? 'info' : 'bad'}` }, icon(d.failedOnChain ? 'shield' : 'alert'),
      h('div', {}, d.failedOnChain
        ? `ჯაჭვმა უარყო: Shield-მა სცადა ${d.amount} GELT-ის გადარიცხვა, ლიმიტი კი ${d.allowance} GELT-ია. ტრანზაქცია ჯაჭვზე ჩავარდა და ფული არ გადაირიცხა. `
        : `მოულოდნელი შედეგი: ${JSON.stringify(d.error)} `,
      h('a', { href: d.explorer, target: '_blank', rel: 'noopener' }, 'Explorer-ში ნახვა ↗'),
      d.logs?.length ? h('div', { class: 'tiny mono dim', style: { marginTop: '4px' } }, d.logs.join(' · ')) : null));
  }
  return h('div', { class: 'notice info' }, icon('check'), h('div', {}, `${d.kind === 'approve' ? 'approve' : 'revoke'} ტრანზაქცია: `, h('a', { href: d.explorer, target: '_blank', rel: 'noopener' }, 'Explorer ↗')));
}
