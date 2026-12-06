// URL guard: finds links in untrusted text (product descriptions, reviews, merchant messages) and judges
// each one against the seller's domain from the Shield's own registry. Deterministic, offline, explainable.
//
// Verdicts per link:
//   trusted   - the seller's registered domain (or a subdomain of it)
//   foreign   - some other site; shown as a warning, a soft risk signal
//   dangerous - a lookalike domain, shortener, raw IP, punycode / non-Latin letters, a "user@host" trick,
//               a deliberately broken link (hxxp, [.]), or a payment / credential page on a foreign site
//
// Not covered (would need external services in production): reputation feeds such as Google Safe Browsing,
// domain age (WHOIS), TLS certificate checks, following redirects.

import { bazrobaDomain } from '../merchant/bazroba.js';

const SHORTENERS = new Set(['bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'is.gd', 'cutt.ly', 't.ly', 'rb.gy', 'ow.ly', 'shorturl.at', 'tiny.cc', 'buff.ly', 'rebrand.ly']);
const RISKY_TLDS = new Set(['top', 'xyz', 'click', 'zip', 'mov', 'tk', 'ml', 'ga', 'cf', 'gq', 'icu', 'rest', 'cam', 'monster', 'sbs', 'cfd']);
const TLDS = 'ge|com|net|org|io|info|biz|ru|ua|am|az|tr|eu|uk|de|ly|me|co|app|shop|store|site|online|link|ai|dev|example|test|top|xyz|click|zip|mov|tk|ml|ga|cf|gq|icu|rest|cam|monster|sbs|cfd';
const SENSITIVE_PATH = /(log-?in|sign-?in|verif|password|passw|card|cvv|wallet|refund|checkout|pay|account|bank|secure|confirm|ბარათ|გადახდ|პაროლ)/iu;

// Links with a scheme or www., or bare domains ending in a known TLD. Letters of any script are matched on
// purpose, so that look-alike hosts written with Cyrillic or Greek letters are caught, not skipped.
const URL_RE = new RegExp(
  String.raw`(?:h[tx]{2}ps?:\/\/|www\.)[^\s<>"'«»“”]+` +
  String.raw`|(?<![\p{L}\p{N}@.-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:${TLDS})(?![\p{L}\p{N}-])(?:[\/?#][^\s<>"'«»“”]*)?`,
  'giu');

/** Shield-side registry of each merchant's own website. MOCK: in production this comes from merchant onboarding (KYB), never from merchant-supplied product text. */
export const MERCHANT_DOMAINS = {
  'techno-depo': 'techno-depo.example',
  'office-plus': 'office-plus.example',
  'swift-tech': 'swift-tech.example',
  // Real test marketplace: its own site, taken from BAZROBA_API_URL in the Shield's config (not from product text).
  ...(bazrobaDomain() ? { bazroba: bazrobaDomain() } : {}),
};

/**
 * Find and judge every link in a piece of text.
 * @param {string} text
 * @param {{trusted?: string[]}} [opts] trusted: the seller's own domain(s)
 * @returns {{url:string, host:string, verdict:'trusted'|'foreign'|'dangerous', reasons:string[], excerpt:string}[]}
 */
export function findLinks(text, { trusted = [] } = {}) {
  const t = String(text ?? '');
  const out = [];
  // Undo common link obfuscation first, but remember it: obfuscating a link is itself a red flag.
  const deob = t.replace(/\[\.\]|\(\.\)|\{\.\}/g, '.').replace(/\bhxxp/gi, 'http');
  for (const m of deob.matchAll(URL_RE)) {
    const url = m[0].replace(/[.,;:!?)\]}»”'"]+$/u, '');
    if (!url.includes('.')) continue;
    const excerpt = deob.slice(Math.max(0, m.index - 20), m.index + url.length + 10).replace(/\s+/g, ' ').trim();
    out.push({ ...judge(url, trusted, !t.includes(url)), excerpt });
  }
  return dedupe(out);
}

function judge(url, trusted, obfuscated) {
  const reasons = [];
  let danger = false;
  const flag = (r) => { reasons.push(r); danger = true; };

  const noScheme = url.replace(/^h[tx]{2}ps?:\/\//i, '');
  const authority = noScheme.split(/[/?#]/)[0];
  const path = noScheme.slice(authority.length);
  const userinfo = authority.includes('@');
  const host = authority.split('@').pop().replace(/:\d+$/, '').replace(/\.$/, '').toLowerCase();
  const labels = host.split('.');
  const tld = labels[labels.length - 1];
  const trustedSet = trusted.filter(Boolean).map((d) => d.toLowerCase());

  if (obfuscated) flag('ბმული განზრახ დაშლილია (hxxp, [.]), რომ ფილტრებს აარიდოს თავი');
  if (userinfo) flag(`ხრიკი „სანდო@სხვა“: ბმული სინამდვილეში ხსნის ${host}-ს`);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) flag('დომენის ნაცვლად IP მისამართია');
  if (labels.some((l) => l.startsWith('xn--'))) flag('punycode დომენი: შესაძლოა ყალბი ასოებით იყოს დაწერილი');
  if (/[^\x00-\x7f]/.test(host)) flag('დომენში არალათინური ასოებია (მაგალითად კირილიცა): ყალბი, მსგავსი მისამართი');

  const isTrusted = !danger && trustedSet.some((d) => host === d || host.endsWith(`.${d}`));
  if (isTrusted) return { url, host, verdict: 'trusted', reasons: ['გამყიდველის რეგისტრირებული საიტი'] };

  if (SHORTENERS.has(host)) flag('მოკლე ბმული მალავს, სად მიდის სინამდვილეში');
  const look = lookalikeOf(host, [...trustedSet, ...Object.values(MERCHANT_DOMAINS)]);
  if (look) flag(`მსგავსი ყალბი დომენი: ბაძავს ${look}-ს`);
  if (SENSITIVE_PATH.test(path) || SENSITIVE_PATH.test(labels.slice(0, -1).join('.'))) flag('უცხო საიტზე გადახდის ან მონაცემების შეყვანის გვერდი');
  if (RISKY_TLDS.has(tld)) reasons.push(`დომენის ზონა .${tld} ხშირად გამოიყენება თაღლითობისთვის`);
  if (/^http:\/\//i.test(url)) reasons.push('დაუცველი კავშირი (http, არა https)');
  if (!danger) reasons.unshift('უცხო საიტი: გამყიდველის რეგისტრირებული დომენი არ არის');
  return { url, host, verdict: danger ? 'dangerous' : 'foreign', reasons };
}

/** A host that imitates a known domain: one or two letters changed, hyphens dropped, or the brand embedded in another domain. */
function lookalikeOf(host, known) {
  const base = (d) => d.split('.').slice(0, -1).join('.');
  const squash = (s) => s.replace(/[-_.]/g, '').replace(/0/g, 'o').replace(/1/g, 'l');
  for (const d of new Set(known)) {
    if (host === d || host.endsWith(`.${d}`)) continue;
    const brand = base(d);
    const hb = base(host);
    if (!brand) continue;
    const dist = levenshtein(squash(hb), squash(brand));
    if (squash(hb) === squash(brand) || dist <= 2) return d;
    if (host.includes(brand) || squash(host).includes(squash(brand))) return d;
  }
  return null;
}

function levenshtein(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 99;
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

function dedupe(links) {
  const seen = new Set();
  return links.filter((l) => (seen.has(l.url) ? false : seen.add(l.url)));
}
