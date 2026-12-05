import { h, icon, pill, empty, gel, dateTime, toast, modal, meter } from '../ui.js';

const DEFAULTS = { request: 'მიყიდე ჩემთვის უკაბელო ყურსასმენი მაქსიმუმ 200 ლარად.', maxTransaction: 200, dailyLimit: 500, approvalThreshold: 150, maxQuantityPerItem: 2, categories: 'აუდიო, კაბელები და აქსესუარები, პერიფერია', allowedMerchants: '', expiresInHours: 24 };

export async function render(view, { api }) {
  const form = { ...DEFAULTS };
  const list = h('div', { class: 'stack' });
  const f = (key, label, type = 'number') => h('label', { class: 'field' }, label, h('input', { type, value: form[key], oninput: (e) => { form[key] = e.target.value; } }));
  view.append(
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'მანდატები'), h('p', {}, 'მანდატი განსაზღვრავს, რისი ყიდვა შეუძლია აგენტს. ის ხელმოწერილია Ed25519 გასაღებით, და Shield ხელმოწერას ყოველ გადახდამდე ამოწმებს. ხელმოწერილი ჩანაწერი არასდროს იცვლება: განახლებისას იქმნება ახალი ვერსია, ძველი კი უქმდება.'))),
    h('div', { class: 'notice warn' }, icon('alert'), 'პროტოტიპის შეზღუდვა: მომხმარებლის ხელმოწერის გასაღები ამ დემოში Shield-ის სერვერზე ინახება (MOCK). production-ში ის მომხმარებლის მოწყობილობაზე იქნება (passkey ან საფულე). დახურული გასაღები ბრაუზერში არასდროს იგზავნება.'),
    h('div', { class: 'grid g-side-main' },
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'ახალი მანდატი')),
        h('div', { class: 'stack' },
          h('label', { class: 'field' }, 'მომხმარებლის მოთხოვნა (intent drift-ის საზომი)', h('textarea', { rows: 2, value: form.request, oninput: (e) => { form.request = e.target.value; } })),
          h('div', { class: 'form-grid' }, f('maxTransaction', 'მაქს. შესყიდვა ₾'), f('dailyLimit', 'დღიური ლიმიტი ₾'), f('approvalThreshold', 'დასტური, თუ მეტია ₾'), f('maxQuantityPerItem', 'მაქს. რაოდენობა'), f('expiresInHours', 'ვადა (საათი)')),
          f('categories', 'დაშვებული კატეგორიები (მძიმით; ცარიელი = ყველა)', 'text'),
          f('allowedMerchants', 'დაშვებული მაღაზიები (ID, მძიმით; ცარიელი = ყველა)', 'text'),
          h('div', { class: 'tiny dim' }, 'ვალუტა: GEL · მომხმარებელი: Demo User'),
          h('button', { class: 'btn primary', onclick: create }, icon('mandate'), 'ხელმოწერა და შექმნა'))),
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'მანდატების სია')), list)));

  const split = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
  const body = (src) => ({ request: src.request, maxTransaction: Number(src.maxTransaction), dailyLimit: Number(src.dailyLimit), approvalThreshold: Number(src.approvalThreshold), maxQuantityPerItem: Number(src.maxQuantityPerItem), expiresInHours: Number(src.expiresInHours), categories: split(src.categories), allowedMerchants: split(src.allowedMerchants) });

  async function create() {
    try { const m = await api('/api/mandates', { method: 'POST', body: body(form) }); toast(`მანდატი ${m.id} ხელმოწერილია`, 'ok'); load(); } catch (e) { toast(e.message, 'bad'); }
  }

  async function edit(m) {
    const v = { request: m.mandate.request, ...m.limits, categories: m.limits.categories.join(', '), allowedMerchants: m.limits.allowedMerchants.join(', '), expiresInHours: 24 };
    const inp = (k, l, t = 'number') => h('label', { class: 'field' }, l, h('input', { type: t, value: v[k], oninput: (e) => { v[k] = e.target.value; } }));
    const ok = await modal({ title: 'მანდატის განახლება (ახალი ვერსია)', wide: true, okText: 'ხელახლა ხელმოწერა',
      body: h('div', { class: 'stack' }, h('p', { class: 'muted small', style: { margin: 0 } }, 'ძველი მანდატი გაუქმდება და შეიქმნება ახალი, ხელახლა ხელმოწერილი ვერსია.'),
        h('div', { class: 'form-grid' }, inp('maxTransaction', 'მაქს. შესყიდვა ₾'), inp('dailyLimit', 'დღიური ₾'), inp('approvalThreshold', 'დასტურის ზღვარი ₾'), inp('maxQuantityPerItem', 'მაქს. რაოდენობა'), inp('expiresInHours', 'ვადა (სთ)')),
        inp('categories', 'კატეგორიები', 'text')) });
    if (!ok) return;
    try { const n = await api(`/api/mandates/${m.id}`, { method: 'PUT', body: body(v) }); toast(`ახალი ვერსია: ${n.id}`, 'ok'); load(); } catch (e) { toast(e.message, 'bad'); }
  }

  async function revoke(m) {
    if (!(await modal({ title: 'მანდატის გაუქმება', body: h('p', { class: 'muted' }, `${m.id} გაუქმდება. აგენტი ამ მანდატით ვეღარაფერს იყიდის.`), okText: 'გაუქმება', danger: true }))) return;
    try { await api(`/api/mandates/${m.id}/revoke`, { method: 'POST' }); toast('მანდატი გაუქმდა', 'ok'); load(); } catch (e) { toast(e.message, 'bad'); }
  }

  async function tamper(m) {
    if (!(await modal({ title: 'დემო: მანდატის გაყალბება', body: h('p', { class: 'muted' }, 'შენახული მანდატის ლიმიტი ათჯერ გაიზრდება ხელახალი ხელმოწერის გარეშე. ასე ჩანს, რომ Shield ასეთ მანდატს უარყოფს (ხელმოწერა ✗ → BLOCK).'), okText: 'გაყალბება', danger: true }))) return;
    try { await api(`/api/demo/tamper-mandate/${m.id}`, { method: 'POST' }); toast('მანდატი შეიცვალა ხელმოწერის გარეშე: ხელმოწერა აღარ ემთხვევა', 'warn'); load(); } catch (e) { toast(e.message, 'bad'); }
  }

  async function load() {
    const ms = await api('/api/mandates');
    list.replaceChildren(...(ms.length ? ms.map((m) => h('div', { class: 'card', style: { background: 'var(--bg2)' } },
      h('div', { class: 'row between' }, h('div', { class: 'row' }, h('span', { class: 'mono' }, m.id), pill(m.status), h('span', { class: `pill ${m.signatureValid ? 'pass' : 'fail'}` }, m.signatureValid ? 'Ed25519 ხელმოწერა ✓' : 'ხელმოწერა არასწორია ✗')),
        h('div', { class: 'row' },
          m.status === 'ACTIVE' ? h('button', { class: 'btn sm', onclick: () => edit(m) }, 'განახლება') : null,
          m.status === 'ACTIVE' ? h('button', { class: 'btn sm bad', onclick: () => revoke(m) }, 'გაუქმება') : null,
          m.status === 'ACTIVE' && m.signatureValid ? h('button', { class: 'btn sm ghost', title: 'დემო', onclick: () => tamper(m) }, 'გაყალბება (დემო)') : null)),
      h('div', { style: { margin: '8px 0' } }, `„${m.mandate.request}“`),
      h('div', { class: 'kv' },
        h('dt', {}, 'ერთი შესყიდვა'), h('dd', {}, `მაქს. ${gel(m.limits.maxTransaction)} · ${gel(m.limits.approvalThreshold)}-ზე მეტი → ადამიანის დასტური`),
        h('dt', {}, 'დღიური ლიმიტი'), h('dd', {}, h('div', {}, `${gel(m.spentToday)} / ${gel(m.limits.dailyLimit)} (დარჩა ${gel(m.remainingToday)})`), h('div', { style: { marginTop: '4px', maxWidth: '320px' } }, meter(m.spentToday, m.limits.dailyLimit, null, 'var(--violet)'))),
        h('dt', {}, 'რაოდენობა'), h('dd', {}, `მაქს. ${m.limits.maxQuantityPerItem} ცალი თითო პროდუქტზე`),
        h('dt', {}, 'კატეგორიები'), h('dd', {}, m.limits.categories.length ? m.limits.categories.join(', ') : 'ყველა'),
        h('dt', {}, 'მაღაზიები'), h('dd', {}, m.limits.allowedMerchants.length ? m.limits.allowedMerchants.join(', ') : 'ყველა'),
        h('dt', {}, 'ვადა'), h('dd', {}, `${dateTime(m.mandate.expiresAt)}${m.mandate.supersedes ? ` · ცვლის ${m.mandate.supersedes}` : ''}`),
        h('dt', {}, 'ხელმომწერი'), h('dd', { class: 'mono' }, `${m.mandate.proof.signer} · key ${m.mandate.proof.keyId}`))))
      : [empty('მანდატი ჯერ არ არის.', 'mandate')]));
  }
  await load();
  const t = setInterval(() => load().catch(() => {}), 6000);
  return () => clearInterval(t);
}
