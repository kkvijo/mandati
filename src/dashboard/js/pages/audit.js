import { h, icon, pill, empty, dateTime } from '../ui.js';

export async function render(view, { api }) {
  let q = ''; let actor = ''; let entries = [];
  const listBox = h('div', { class: 'timeline' });
  const verify = h('div', {});
  const search = h('input', { type: 'search', placeholder: 'ძებნა: მოვლენა, ID, ტექსტი…', style: { minWidth: '260px' }, oninput: (e) => { q = e.target.value.toLowerCase(); draw(); } });
  const actorSel = h('select', { onchange: (e) => { actor = e.target.value; draw(); } },
    h('option', { value: '' }, 'ყველა მონაწილე'), ...['shield', 'agent', 'user', 'tbc', 'solana'].map((a) => h('option', { value: a }, a)));
  view.append(
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Audit Log'), h('p', {}, 'ყოველი ჩანაწერი შეიცავს წინა ჩანაწერის SHA-256 ჰეშს (hash chain). ეს მონაცემთა ბაზას შეუცვლელს არ ხდის, მაგრამ ჯაჭვში ჩაწერილი ჩანაწერის შეცვლას ან წაშლას აღმოსაჩენს ხდის: გადამოწმება ზუსტად დაასახელებს დარღვეულ ადგილს.')),
      h('a', { href: '/api/audit/export', class: 'btn' }, icon('download'), 'ექსპორტი JSON')),
    h('div', { class: 'card' }, h('div', { class: 'row between' }, h('div', { class: 'row' }, search, actorSel), verify)),
    h('div', { class: 'card' }, listBox));

  function draw() {
    const rows = entries.filter((e) => (!actor || e.actor === actor) && (!q || `${e.event} ${e.ref ?? ''} ${JSON.stringify(e.data)}`.toLowerCase().includes(q))).slice().reverse();
    listBox.replaceChildren(...(rows.length ? rows.slice(0, 300).map((e) => h('div', { class: 'tl' },
      h('div', { class: 'mono tiny dim' }, `#${e.seq}`, h('div', {}, dateTime(e.ts))),
      h('div', {},
        h('div', { class: 'row', style: { gap: '6px' } }, h('span', { class: `who ${e.actor}` }, e.actor), h('span', { class: 'ev' }, e.event), e.ref ? h('span', { class: 'mono tiny dim' }, e.ref) : null,
          e.data?.verdict ? pill(e.data.verdict) : null),
        h('details', {}, h('summary', {}, 'მონაცემები და ჰეში'), h('pre', { class: 'json' }, JSON.stringify(e.data, null, 2)), h('div', { class: 'hash' }, `prev ${e.prev_hash}`), h('div', { class: 'hash' }, `hash ${e.hash}`)))))
      : [empty('ჩანაწერები ვერ მოიძებნა.', 'audit')]));
  }

  async function load() {
    const [list, v] = await Promise.all([api('/api/audit?limit=2000'), api('/api/audit/verify')]);
    entries = list;
    verify.replaceChildren(v.ok ? h('span', { class: 'pill pass' }, `ჯაჭვი მთელია · ${v.entries} ჩანაწერი`) : h('span', { class: 'pill fail' }, `ჯაჭვი დარღვეულია ჩანაწერზე #${v.brokenAt}`));
    draw();
  }
  await load();
  const t = setInterval(() => load().catch(() => {}), 5000);
  return () => clearInterval(t);
}
