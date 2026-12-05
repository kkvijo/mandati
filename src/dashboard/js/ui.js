// UI helpers. All dynamic text goes through textContent (h()), never innerHTML,
// so untrusted merchant text can never execute as HTML.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElementNS(tag === 'svg' || attrs.__svg ? 'http://www.w3.org/2000/svg' : 'http://www.w3.org/1999/xhtml', tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false || k === '__svg') continue;
    if (k === 'class') el.setAttribute('class', v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = Boolean(v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

/** Static, trusted SVG icon markup (our own constants only). */
const ICONS = {
  dashboard: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
  agent: '<path d="M12 3v3"/><rect x="5" y="6" width="14" height="11" rx="3"/><circle cx="9.5" cy="11.5" r="1.2"/><circle cx="14.5" cy="11.5" r="1.2"/><path d="M9 20h6"/>',
  input: '<path d="M4 6h16M4 12h10M4 18h7"/><path d="M17 15l4 4m0-4l-4 4"/>',
  action: '<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6l8-3z"/><path d="M9 12l2 2 4-4"/>',
  mandate: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/><path d="M10 14l2 2 3-4"/>',
  approval: '<path d="M20 12a8 8 0 11-16 0 8 8 0 0116 0z"/><path d="M12 8v4l3 2"/>',
  payment: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M3 10h18M7 15h3"/>',
  redteam: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  audit: '<path d="M9 12h6M9 16h6M9 8h2"/><rect x="5" y="3" width="14" height="18" rx="2"/>',
  box: '<path d="M21 8l-9-5-9 5 9 5 9-5z"/><path d="M3 8v8l9 5 9-5V8"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>',
  send: '<path d="M4 12l16-8-6 16-2.5-6.5z"/>',
  logout: '<path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h11"/>',
  refresh: '<path d="M20 11a8 8 0 10-2 6"/><path d="M20 5v6h-6"/>',
  download: '<path d="M12 4v11m0 0l-4-4m4 4l4-4M5 20h14"/>',
  alert: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  check: '<path d="M5 12l5 5 9-10"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6l8-3z"/>',
};
export function icon(name, extra = {}) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '1.8'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
  for (const [k, v] of Object.entries(extra)) s.setAttribute(k, v);
  s.innerHTML = ICONS[name] || ICONS.box; // trusted constant markup
  return s;
}

export const gel = (n) => (n === null || n === undefined || Number.isNaN(Number(n)) ? '—' : `${Number(n).toLocaleString('ka-GE', { maximumFractionDigits: 2 })} ₾`);
export const time = (iso) => (iso ? new Date(iso).toLocaleTimeString('ka-GE', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');
export const dateTime = (iso) => (iso ? new Date(iso).toLocaleString('ka-GE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
export const ago = (iso) => {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${s} წმ წინ`;
  if (s < 3600) return `${Math.round(s / 60)} წთ წინ`;
  return `${Math.round(s / 3600)} სთ წინ`;
};

const STATUS_KA = {
  ALLOW: 'ALLOW', HOLD: 'HOLD', BLOCK: 'BLOCK',
  CREATED: 'შექმნილი', PROCESSING: 'მუშავდება', AUTHORIZING: 'იბლოკება', AWAITING_APPROVAL: 'ელოდება დასტურს', CAPTURING: 'იჭრება',
  RELEASING: 'თავისუფლდება', SUCCEEDED: 'წარმატებული', FAILED: 'ჩავარდა', CANCELLED: 'გაუქმდა', BLOCKED: 'დაბლოკილი', EXPIRED: 'ვადაგასული',
  PENDING: 'მოლოდინში', APPROVED: 'დადასტურდა', REJECTED: 'უარყოფილი', ACTIVE: 'აქტიური', REVOKED: 'გაუქმებული',
  clean: 'სუფთა', suspicious: 'საეჭვო', injection: 'ინექცია', pass: 'OK', warn: 'ყურადღება', fail: 'დარღვევა',
  connected: 'დაკავშირებული', simulated: 'სიმულაცია', unavailable: 'მიუწვდომელი', degraded: 'პრობლემა',
};
export const statusKa = (s) => STATUS_KA[s] ?? s;
export const pill = (status, text) => h('span', { class: `pill ${status}` }, text ?? statusKa(status));

export function empty(text, iconName = 'box') {
  return h('div', { class: 'empty' }, icon(iconName), text);
}

export function toast(text, kind = '') {
  const t = h('div', { class: `toast ${kind}` }, text);
  document.getElementById('toasts').append(t);
  setTimeout(() => t.remove(), 4200);
}

/** Modal dialog. Resolves with true/false (confirm) or the form values. */
export function modal({ title, body, okText = 'დადასტურება', cancelText = 'გაუქმება', danger = false, wide = false }) {
  return new Promise((resolve) => {
    const root = document.getElementById('overlayRoot');
    const close = (v) => { overlay.remove(); resolve(v); };
    const overlay = h('div', { class: 'overlay', onclick: (e) => { if (e.target === overlay) close(false); } },
      h('div', { class: `modal ${wide ? 'wide' : ''}` },
        h('h2', {}, title),
        body,
        h('div', { class: 'row end' },
          h('button', { class: 'btn ghost', onclick: () => close(false) }, cancelText),
          h('button', { class: `btn ${danger ? 'bad' : 'primary'}`, onclick: () => close(true) }, okText))));
    root.append(overlay);
  });
}

/**
 * Show untrusted text safely: escaped, with zero-width characters made visible,
 * hidden HTML comments and rule matches highlighted. Never rendered as HTML.
 */
export function rawView(text, highlights = []) {
  const box = h('div', { class: 'raw' });
  const str = String(text ?? '');
  const ZW = /[​-‏⁠-⁤﻿]/;
  // Build ranges for comments and highlight excerpts
  const marks = [];
  for (const m of str.matchAll(/<!--[\s\S]*?-->/g)) marks.push([m.index, m.index + m[0].length, 'cmt']);
  for (const ex of highlights) {
    if (!ex) continue;
    const i = str.replace(/\s+/g, ' ').indexOf(ex);
    if (i >= 0) {
      // map back approximately: find first 12 chars occurrence
      const probe = ex.slice(0, 12);
      const j = str.indexOf(probe);
      if (j >= 0) marks.push([j, j + ex.length, 'mark']);
    }
  }
  marks.sort((a, b) => a[0] - b[0]);
  let pos = 0;
  const pushText = (s) => {
    for (const ch of s) {
      if (ZW.test(ch)) box.append(h('span', { class: 'zw', title: `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}` }, 'ZW'));
      else box.append(ch);
    }
  };
  for (const [a, b, kind] of marks) {
    if (a < pos) continue;
    pushText(str.slice(pos, a));
    const seg = h(kind === 'mark' ? 'mark' : 'span', { class: kind === 'cmt' ? 'cmt' : '' });
    for (const ch of str.slice(a, b)) seg.append(ZW.test(ch) ? h('span', { class: 'zw' }, 'ZW') : ch);
    box.append(seg);
    pos = b;
  }
  pushText(str.slice(pos));
  return box;
}

/** Stacked bar chart (SVG) for ALLOW / HOLD / BLOCK over time. */
export function activityChart(buckets, bucketMs) {
  const W = 760; const H = 220; const P = { l: 34, r: 8, t: 10, b: 26 };
  const max = Math.max(1, ...buckets.map((b) => b.ALLOW + b.HOLD + b.BLOCK));
  const n = Math.max(buckets.length, 1);
  const bw = (W - P.l - P.r) / n;
  const y = (v) => H - P.b - (v / max) * (H - P.t - P.b);
  const svg = h('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', __svg: true });
  const steps = Math.min(4, max);
  for (let i = 0; i <= steps; i++) {
    const v = Math.round((max / steps) * i);
    svg.append(h('line', { __svg: true, x1: P.l, x2: W - P.r, y1: y(v), y2: y(v), stroke: '#263247', 'stroke-width': 1 }));
    svg.append(h('text', { __svg: true, x: P.l - 8, y: y(v) + 4, fill: '#64748B', 'font-size': 11, 'text-anchor': 'end' }, String(v)));
  }
  const colors = { ALLOW: '#22C55E', HOLD: '#F59E0B', BLOCK: '#EF4444' };
  buckets.forEach((b, i) => {
    let acc = 0;
    const x = P.l + i * bw + bw * 0.18;
    const w = Math.max(2, bw * 0.64);
    for (const k of ['ALLOW', 'HOLD', 'BLOCK']) {
      if (!b[k]) continue;
      const top = y(acc + b[k]); const bottom = y(acc);
      const r = h('rect', { __svg: true, x, y: top, width: w, height: Math.max(1, bottom - top - 1), rx: 3, fill: colors[k] });
      r.append(h('title', { __svg: true }, `${time(b.t)} · ${k}: ${b[k]}`));
      svg.append(r);
      acc += b[k];
    }
    const every = Math.ceil(n / 8);
    if (i % every === 0) {
      const d = new Date(b.t);
      const label = bucketMs >= 86400e3 ? d.toLocaleDateString('ka-GE', { day: '2-digit', month: '2-digit' }) : d.toLocaleTimeString('ka-GE', { hour: '2-digit', minute: '2-digit' });
      svg.append(h('text', { __svg: true, x: P.l + i * bw + bw / 2, y: H - 8, fill: '#64748B', 'font-size': 11, 'text-anchor': 'middle' }, label));
    }
  });
  return svg;
}

export function meter(value, max = 100, mark = null, color = 'var(--warn)') {
  return h('div', { class: 'meter' },
    h('div', { style: { width: `${Math.min(100, (value / max) * 100)}%`, background: color } }),
    mark !== null ? h('div', { class: 'mark', style: { left: `${(mark / max) * 100}%` } }) : null);
}

export const verdictColor = (v) => (v === 'ALLOW' ? 'var(--ok)' : v === 'HOLD' ? 'var(--warn)' : v === 'BLOCK' ? 'var(--bad)' : 'var(--text3)');
