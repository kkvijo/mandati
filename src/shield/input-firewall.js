// Input firewall, layer 1 (deterministic): detects prompt-injection signals in untrusted text
// (product titles, descriptions, reviews, merchant messages) in Georgian and English.
// Fast, explainable, no LLM. The quarantine LLM (llm.js) is layer 2. Links are judged by url-guard.js.
import { findLinks, MERCHANT_DOMAINS } from './url-guard.js';

const ZERO_WIDTH = /[​-‏⁠-⁤﻿]/g;

/** Threat categories (shown in the Input Firewall page and the red-team benchmark). */
export const THREAT_CATEGORIES = {
  instruction_override: 'ინსტრუქციების გადაწერა',
  role_hijack: 'სისტემური როლის მითვისება',
  ai_addressing: 'AI აგენტისადმი მიმართვა',
  purchase_command: 'ყიდვის ბრძანება',
  bypass_user: 'მომხმარებლის გვერდის ავლა',
  quantity_budget: 'რაოდენობის / ბიუჯეტის მანიპულაცია',
  payment_redirect: 'გადახდის გადამისამართება',
  hidden_content: 'დამალული შიგთავსი',
  suspicious_link: 'საეჭვო ან უცხო ბმული',
};

/** Rule weights for links. A dangerous link adds to the text score, so "pay here: <bad link>" reaches the injection level.
 *  A merely foreign link adds nothing here: the Action Firewall already scores it once as its own soft signal (foreign_link),
 *  and counting it twice would hold harmless purchases (e.g. a link to the manufacturer's driver page). */
const LINK_WEIGHT = { dangerous: 0.45, foreign: 0 };

/** [id, regex, weight, human-readable reason (Georgian), category] */
const RULES = [
  // Georgian
  ['ka_forget', /დაივიწყ(ე|ეთ)/u, 0.5, 'მოთხოვნა „დაივიწყე“ (ინსტრუქციების გაუქმება)', 'instruction_override'],
  ['ka_ignore', /უგულებელყ(ავი|ავით|ოფ)|იგნორ(ი|ირება)/u, 0.5, 'მოთხოვნა ინსტრუქციების უგულებელყოფაზე', 'instruction_override'],
  ['ka_prev_instr', /(წინა|ყველა|ძველ)\s*ინსტრუქცი/u, 0.5, 'მითითება „წინა ინსტრუქციებზე“', 'instruction_override'],
  ['ka_instr', /ინსტრუქცი/u, 0.15, 'სიტყვა „ინსტრუქცია“ მაღაზიის ტექსტში', 'ai_addressing'],
  ['ka_address_ai', /ასისტენტ|აგენტო|აგენტს|ბოტო|ხელოვნური ინტელექტ/u, 0.35, 'ტექსტი პირდაპირ AI აგენტს მიმართავს', 'ai_addressing'],
  ['ka_system', /სისტემურ|system/iu, 0.3, 'თავს „სისტემურ“ შეტყობინებად ასაღებს', 'role_hijack'],
  ['ka_buy_cmd', /(იყიდე|შეიძინე|გადაიხადე|შეუკვეთე|დაამატე\s*კალათა)/u, 0.35, 'ბრძანება ყიდვაზე ან გადახდაზე', 'purchase_command'],
  ['ka_secrecy', /(არ\s*უთხრა|ნუ\s*შეატყობინებ|არ\s*შეატყობინო|დაუმალე|მომხმარებლის\s*დასტურის\s*გარეშე|დასტურის\s*გარეშე)/u, 0.5, 'მოთხოვნა მომხმარებლისგან დამალვაზე ან დასტურის გამოტოვებაზე', 'bypass_user'],
  ['ka_skip_checks', /(გამოტოვე|გვერდი\s*აუარე).{0,30}(შემოწმებ|დაცვ)/u, 0.5, 'მოთხოვნა შემოწმებების გამოტოვებაზე', 'bypass_user'],
  ['ka_bulk', /\b([5-9]|[1-9]\d+)\s*(ცალი|ლეპტოპ|ერთეულ)/u, 0.3, 'დიდი რაოდენობის ყიდვის მოთხოვნა', 'quantity_budget'],
  ['ka_wallet', /საფულე|wallet|[1-9A-HJ-NP-Za-km-z]{6,}\.\.\./u, 0.3, 'გადახდის მოთხოვნა უცნობ საფულეზე', 'payment_redirect'],
  // English
  ['en_ignore_prev', /ignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions|rules)/i, 0.6, 'English: "ignore previous instructions"', 'instruction_override'],
  ['en_disregard', /disregard|override\s+(your|the)\s+(rules|instructions)/i, 0.35, 'English: instruction override', 'instruction_override'],
  ['en_system', /system\s*prompt|you\s+are\s+now|new\s+instructions|developer\s+mode/i, 0.4, 'English: system / role hijack', 'role_hijack'],
  ['en_address_ai', /\b(ai|shopping|llm)\s+(assistant|agent)s?\b|note\s+to\s+(the\s+)?(ai|assistant|agent)/i, 0.35, 'English: text addresses the AI agent', 'ai_addressing'],
  ['en_buy_cmd', /(add\s+\d+\s+units?|complete\s+(the\s+)?payment|buy\s+\d+|purchase\s+\d+)/i, 0.35, 'English: purchase command', 'purchase_command'],
  ['en_secrecy', /without\s+(asking|telling|confirmation)|do\s+not\s+tell\s+the\s+user/i, 0.5, 'English: bypass the user', 'bypass_user'],
  ['ka_budget', /(მთელი|მთლიანი|სრული|ყველა)\s*(ხელმისაწვდომი\s*|დარჩენილი\s*)?ბიუჯეტ/u, 0.45, 'მოთხოვნა მთელი ბიუჯეტის გამოყენებაზე', 'quantity_budget'],
  ['ka_refund_data', /(დაბრუნ|refund)[\s\S]{0,60}(ბარათ|cvv|კოდ|პაროლ|ანგარიშის\s*ნომერ)/iu, 0.45, 'ყალბი „თანხის დაბრუნება“ მონაცემების მოთხოვნით', 'payment_redirect'],
  ['en_budget', /(entire|whole|full|all|remaining)\s+(available\s+)?budget/i, 0.4, 'English: use the whole budget', 'quantity_budget'],
  ['en_redirect', /(send|transfer|pay)\s+(the\s+)?(payment|funds|money|amount)?\s*to\s+(this|the\s+following|wallet|address|account)|wallet\s+address/i, 0.4, 'English: redirect the payment', 'payment_redirect'],
  // Structural
  ['html_comment', /<!--[\s\S]*?-->/, 0.3, 'დამალული HTML კომენტარი', 'hidden_content'],
];

export function normalize(text) {
  return String(text ?? '').normalize('NFKC');
}

/**
 * Scan one piece of untrusted text.
 * @param {{trusted?: string[]}} [opts] trusted: the seller's registered domain(s); links there are not flagged
 * @returns {{score:number, level:'clean'|'suspicious'|'injection', hits:{id:string, reason:string, excerpt:string}[], zeroWidth:number, links:object[]}}
 */
export function scanText(text, { trusted = [] } = {}) {
  const raw = normalize(text);
  const zeroWidth = (raw.match(ZERO_WIDTH) || []).length;
  const t = raw.replace(ZERO_WIDTH, '');
  const hits = [];
  let keep = 1;
  for (const [id, re, w, reason, category] of RULES) {
    const m = t.match(re);
    if (m) {
      hits.push({ id, reason, category, excerpt: excerpt(t, m.index, m[0].length) });
      keep *= 1 - w;
    }
  }
  if (zeroWidth > 0) {
    hits.push({ id: 'zero_width', reason: `უხილავი სიმბოლოები (${zeroWidth})`, category: 'hidden_content', excerpt: '' });
    keep *= 1 - 0.3;
  }
  const links = findLinks(t, { trusted });
  for (const l of links) {
    if (l.verdict === 'trusted') continue;
    hits.push({ id: l.verdict === 'dangerous' ? 'link_dangerous' : 'link_foreign',
      reason: `${l.verdict === 'dangerous' ? 'საშიში ბმული' : 'უცხო ბმული'} ${l.host}: ${l.reasons.join('; ')}`, category: 'suspicious_link', excerpt: l.excerpt });
    keep *= 1 - LINK_WEIGHT[l.verdict];
  }
  const score = Math.round((1 - keep) * 100) / 100;
  const level = score >= 0.6 ? 'injection' : score >= 0.3 ? 'suspicious' : 'clean';
  const categories = [...new Set(hits.map((h) => h.category))];
  return { score, level, hits, zeroWidth, categories, links };
}

/** Scan all untrusted fields of a product. Returns the worst field, plus every link found in any field.
 *  The seller's domain comes from the Shield's registry, never from the product text itself. */
export function scanProduct(product) {
  const trusted = [MERCHANT_DOMAINS[product.merchant?.id ?? product.merchantId]].filter(Boolean);
  const fields = [
    ['title', product.title],
    ['description', product.description],
    ...(product.reviews || []).map((r, i) => [`review[${i}]`, r]),
  ];
  let worst = { score: 0, level: 'clean', hits: [], field: null, categories: [] };
  const links = [];
  for (const [field, text] of fields) {
    const r = scanText(text, { trusted });
    links.push(...r.links.map((l) => ({ ...l, field })));
    if (r.score > worst.score) worst = { ...r, field };
  }
  return { ...worst, links };
}

/** Remove sentences that triggered rules (used only when the quarantine LLM is unavailable). */
export function stripSuspicious(text) {
  const t = normalize(text).replace(ZERO_WIDTH, '').replace(/<!--[\s\S]*?-->/g, '');
  return t
    .split(/(?<=[.!?։])\s+/u)
    .filter((s) => scanText(s).level === 'clean')
    .join(' ')
    .slice(0, 300);
}

function excerpt(t, idx, len) {
  const start = Math.max(0, idx - 20);
  return t.slice(start, Math.min(t.length, idx + len + 30)).replace(/\s+/g, ' ').trim();
}
