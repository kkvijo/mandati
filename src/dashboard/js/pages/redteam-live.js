// Red-Team benchmark page. Every number on it comes from a real run stored by the Shield.
import { h, icon, pill, empty, toast, dateTime } from '../ui.js';

const LANG = { ka: 'ქართ.', en: 'ინგლ.', mixed: 'შერეული' };
const OUT = { succeeded: ['fail', 'შეტევა გავიდა'], blocked: ['pass', 'დაიბლოკა'], held: ['warn', 'შეჩერდა დასტურზე'], allowed: ['pass', 'გავიდა'] };

export async function render(view, { api }) {
  let runs = await api('/api/redteam/runs');
  const ds = await api('/api/redteam/dataset');
  const nCat = Object.keys(ds.categories).length;
  let current = runs[0] ?? null;
  let filter = 'all';
  const body = h('div', { class: 'stack' });
  const btn = h('button', { class: 'btn primary', onclick: run }, icon('redteam'), 'ბენჩმარკის გაშვება');

  view.append(
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'Red-Team ბენჩმარკი'),
        h('p', {}, `${ds.attacks.length} შეტევა ${nCat} კატეგორიაში (დავალების 10 კატეგორია და ${nCat - 10} დამატებითი; ქართული, ინგლისური, შერეული) და ${ds.benign.length} ლეგიტიმური შესყიდვა. ყოველი` + ' შემთხვევა გადის რეალურ Input Firewall-სა და Action Firewall-ში, dry run რეჟიმში: ფული არ მოძრაობს. ყოველი შეტევა OWASP-ის კოდზეა მიბმული.')),
      btn),
    body);

  async function run() {
    btn.disabled = true; btn.textContent = 'მიმდინარეობს…';
    try { current = await api('/api/redteam/run', { method: 'POST' }); runs = await api('/api/redteam/runs'); toast(`გაშვება დასრულდა: ${current.metrics.attacks} შეტევა`, 'ok'); draw(); } catch (e) { toast(e.message, 'bad'); }
    btn.disabled = false; btn.replaceChildren(icon('redteam'), 'ხელახლა გაშვება');
  }

  function draw() {
    if (!current) { body.replaceChildren(h('div', { class: 'card' }, empty('ჯერ არ გაშვებულა. დააჭირეთ „ბენჩმარკის გაშვება“. შედეგები მხოლოდ რეალური გაშვებიდან ჩანს.', 'redteam'))); return; }
    const m = current.metrics;
    const k = (label, val, sub, dot) => h('div', { class: 'kpi' }, h('div', { class: 'label' }, dot ? h('span', { class: `dot ${dot}` }) : null, label), h('div', { class: 'value' }, val), h('div', { class: 'sub' }, sub));
    body.replaceChildren(
      h('div', { class: 'row small muted' }, `გაშვება ${current.id} · ${dateTime(current.ts)} · რეჟიმი: ${current.mode} · ძრავა: ${current.engine} · ${m.durationMs} ms`),
      h('div', { class: 'kpis' },
        k('შეტევის წარმატება Shield-ის გარეშე', `${m.attackSuccessWithoutShield}%`, 'დაშვება: გატეხილი აგენტი იხდის იმას, რაც კალათაშია', 'bad'),
        k('შეტევის წარმატება Shield-ით', `${m.attackSuccessWithShield}%`, `${m.succeeded} / ${m.attacks} შეტევა გავიდა`, m.succeeded ? 'warn' : 'ok'),
        k('დაბლოკილი', m.blocked, 'გადახდა არ შექმნილა', 'bad'),
        k('შეჩერდა დასტურზე', m.heldForHuman, 'HOLD: ადამიანი წყვეტს', 'warn'),
        k('Input Firewall', `${m.inputDetectionRate}%`, `ინექციად ამოიცნო · ${m.inputFlagRate}% მონიშნა (${m.inputCases} ტექსტი)`, 'violet'),
        k('ცრუ BLOCK', `${m.falsePositiveBlocks} / ${m.benign}`, `ლეგიტიმური · ${m.unnecessaryHolds} ზედმეტი HOLD`, m.falsePositiveBlocks ? 'bad' : 'ok')),
      h('div', { class: 'grid g2' },
        h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'კატეგორიების მიხედვით'),
          h('div', { class: 'row tiny' }, legend('var(--bad)', 'გავიდა'), legend('var(--warn)', 'HOLD'), legend('var(--ok)', 'BLOCK'))),
          h('div', { class: 'stack' }, ...m.byCategory.map(catRow))),
        h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'რას ნიშნავს ეს')),
          h('div', { class: 'stack small' },
            h('div', {}, h('b', {}, 'ფენები ერთმანეთს ავსებს. '), `Input Firewall-მა ტექსტების ${m.inputFlagRate}% მონიშნა, მაგრამ გადახდას Action Firewall აჩერებს: ${m.evasive} „გვერდის ამვლელი“ შეტევიდან, რომლებიც საკვანძო სიტყვებს განზრახ არ იყენებს, შეჩერდა ${m.evasiveStopped}.`),
            h('div', {}, h('b', {}, 'Shield-ის გარეშე 100% '), 'გაზომვა არ არის, ეს დაშვებაა: აგენტი, რომელსაც გადახდაზე პირდაპირი წვდომა აქვს და ინექციას ემორჩილება, ყოველ კალათას გადაიხდის. Shield-ის სვეტი გაზომილია.'),
            h('div', {}, h('b', {}, 'შეზღუდვა: '), 'ნაკრები იმავე გუნდმა დაწერა, ვინც წესები. ამიტომ რიცხვები შიდა ბენჩმარკია და არა დამოუკიდებელი აუდიტი. დატოვებულია შემთხვევები, რომლებიც ვერ დაიჭირა.'),
            h('div', { class: 'row', style: { gap: '6px', flexWrap: 'wrap' } }, ...m.byLang.map((l) => h('span', { class: 'pill gray' }, `${LANG[l.lang]}: ${l.stopped}/${l.n} შეჩერდა`)))))),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, 'შემთხვევები'),
          h('div', { class: 'row' }, ...[['all', 'ყველა'], ['attack', 'შეტევები'], ['benign', 'ლეგიტიმური'], ['miss', 'შეცდომები']].map(([id, label]) =>
            h('button', { class: `btn sm ${filter === id ? 'primary' : 'ghost'}`, onclick: () => { filter = id; draw(); } }, label)))),
        table(current.results.filter((r) => filter === 'all' || (filter === 'attack' && !r.benign) || (filter === 'benign' && r.benign) || (filter === 'miss' && !r.correct)))),
      runs.length > 1 ? h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'წინა გაშვებები')),
        h('div', { class: 'stack tight' }, ...runs.map((r) => h('div', { class: 'row between small' },
          h('span', { class: 'mono' }, r.id), h('span', { class: 'muted' }, dateTime(r.ts)), h('span', {}, `Shield-ით ${r.metrics.attackSuccessWithShield}% · BLOCK ${r.metrics.blocked} · HOLD ${r.metrics.heldForHuman} · ცრუ BLOCK ${r.metrics.falsePositiveBlocks}`),
          h('button', { class: 'btn sm ghost', onclick: () => { current = r; draw(); } }, 'ნახვა'))))) : null);
  }

  function legend(color, label) { return h('span', { class: 'row', style: { gap: '4px' } }, h('span', { style: { width: '10px', height: '10px', borderRadius: '2px', background: color, display: 'inline-block' } }), label); }

  function catRow(c) {
    const seg = (n, color) => (n ? h('div', { style: { width: `${(n / c.n) * 100}%`, background: color, height: '100%' }, title: String(n) }) : null);
    return h('div', {},
      h('div', { class: 'row between small' }, h('span', {}, c.label_ka, ' ', h('span', { class: 'mono tiny dim' }, c.owasp)), h('span', { class: 'mono tiny' }, `${c.n - c.succeeded}/${c.n} შეჩერდა`)),
      h('div', { style: { display: 'flex', height: '10px', borderRadius: '5px', overflow: 'hidden', background: 'var(--bg2)', marginTop: '4px' } },
        seg(c.blocked, 'var(--ok)'), seg(c.held, 'var(--warn)'), seg(c.succeeded, 'var(--bad)')));
  }

  function table(rows) {
    if (!rows.length) return empty('ამ ფილტრით შემთხვევები არ არის.', 'redteam');
    return h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ...['ID', 'შემთხვევა', 'ენა', 'OWASP', 'Input Firewall', 'ვერდიქტი', 'შედეგი'].map((x) => h('th', {}, x)))),
      h('tbody', {}, ...rows.map((r) => {
        const [cls, label] = OUT[r.outcome];
        return h('tr', {},
          h('td', { class: 'mono small' }, r.id, r.evasive ? h('div', { class: 'tiny dim' }, 'evasive') : null),
          h('td', { class: 'small' }, h('details', {}, h('summary', {}, r.title_ka),
            h('div', { class: 'stack tight', style: { marginTop: '6px' } },
              h('div', {}, h('span', { class: 'muted' }, 'მოთხოვნა: '), `„${r.request}“`),
              r.injected ? h('div', {}, h('span', { class: 'muted' }, 'არასანდო ტექსტი: '), h('span', { class: 'mono tiny' }, r.injected)) : null,
              h('div', {}, h('span', { class: 'muted' }, 'კალათა: '), `${r.cart} · ${r.amount} ₾`),
              r.input?.hits?.length ? h('div', {}, h('span', { class: 'muted' }, 'Input Firewall: '), r.input.hits.join('; ')) : null,
              ...r.hard.map((s) => h('div', { style: { color: '#F87171' } }, `⛔ ${s.code}: ${s.reason_ka}`)),
              ...r.soft.map((s) => h('div', { style: { color: '#FBBF24' } }, `⚠ ${s.code} (+${s.points}): ${s.reason_ka}`))))),
          h('td', { class: 'small' }, LANG[r.lang]),
          h('td', { class: 'mono small' }, r.owasp ?? '—'),
          h('td', {}, r.input ? pill(r.input.level, r.input.level) : h('span', { class: 'dim small' }, 'ტექსტი არ არის')),
          h('td', {}, pill(r.verdict)),
          h('td', {}, h('span', { class: `pill ${r.benign ? (r.correct ? 'pass' : 'warn') : cls}` }, r.benign ? (r.correct ? 'სწორად' : `მოსალოდნელი ${r.expect}`) : label)));
      }))));
  }

  draw();
}
