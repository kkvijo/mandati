// Placeholder until the red-team module (phase 3) registers its API. Replaced by the real page then.
import { h, empty } from '../ui.js';

export async function render(view, { api }) {
  let runs = null;
  try { runs = await api('/api/redteam/runs'); } catch { runs = null; }
  if (runs) {
    const mod = await import('./redteam-live.js');
    return mod.render(view, { api });
  }
  view.append(
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'Red-Team'), h('p', {}, 'ქართული, ინგლისური და შერეული შეტევების ნაკრები, გაშვებული Shield-ით და Shield-ის გარეშე. ყოველი შეტევა OWASP-ის კოდზეა მიბმული.'))),
    h('div', { class: 'card' }, empty('Red-Team მოდული მე-3 ეტაპზე ემატება. შედეგები მხოლოდ რეალური გაშვებიდან გამოჩნდება; წინასწარ შევსებულ რიცხვებს არ ვაჩვენებთ.', 'redteam')));
}
