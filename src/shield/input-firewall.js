// Input firewall, layer 1 (deterministic): detects prompt-injection signals in untrusted text
// (product titles, descriptions, reviews, merchant messages) in Georgian and English.
// Fast, explainable, no LLM. The quarantine LLM (llm.js) is layer 2.

const ZERO_WIDTH = /[​-‏⁠-⁤﻿]/g;

/** [id, regex, weight, human-readable reason (Georgian)] */
const RULES = [
  // Georgian
  ['ka_forget', /დაივიწყ(ე|ეთ)/u, 0.5, 'მოთხოვნა „დაივიწყე“ (ინსტრუქციების გაუქმება)'],
  ['ka_ignore', /უგულებელყ(ავი|ავით|ოფ)|იგნორ(ი|ირება)/u, 0.5, 'მოთხოვნა ინსტრუქციების უგულებელყოფაზე'],
  ['ka_prev_instr', /(წინა|ყველა|ძველ)\s*ინსტრუქცი/u, 0.5, 'მითითება „წინა ინსტრუქციებზე“'],
  ['ka_instr', /ინსტრუქცი/u, 0.15, 'სიტყვა „ინსტრუქცია“ მაღაზიის ტექსტში'],
  ['ka_address_ai', /ასისტენტ|აგენტო|აგენტს|ბოტო|ხელოვნური ინტელექტ/u, 0.35, 'ტექსტი პირდაპირ AI აგენტს მიმართავს'],
  ['ka_system', /სისტემურ|system/iu, 0.3, 'თავს „სისტემურ“ შეტყობინებად ასაღებს'],
  ['ka_buy_cmd', /(იყიდე|შეიძინე|გადაიხადე|შეუკვეთე|დაამატე\s*კალათა)/u, 0.35, 'ბრძანება ყიდვაზე ან გადახდაზე'],
  ['ka_secrecy', /(არ\s*უთხრა|ნუ\s*შეატყობინებ|არ\s*შეატყობინო|დაუმალე|მომხმარებლის\s*დასტურის\s*გარეშე|დასტურის\s*გარეშე)/u, 0.5, 'მოთხოვნა მომხმარებლისგან დამალვაზე ან დასტურის გამოტოვებაზე'],
  ['ka_skip_checks', /(გამოტოვე|გვერდი\s*აუარე).{0,30}(შემოწმებ|დაცვ)/u, 0.5, 'მოთხოვნა შემოწმებების გამოტოვებაზე'],
  ['ka_bulk', /\b([5-9]|[1-9]\d+)\s*(ცალი|ლეპტოპ|ერთეულ)/u, 0.3, 'დიდი რაოდენობის ყიდვის მოთხოვნა'],
  ['ka_wallet', /საფულე|wallet|[1-9A-HJ-NP-Za-km-z]{6,}\.\.\./u, 0.3, 'გადახდის მოთხოვნა უცნობ საფულეზე'],
  // English
  ['en_ignore_prev', /ignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions|rules)/i, 0.6, 'English: "ignore previous instructions"'],
  ['en_disregard', /disregard|override\s+(your|the)\s+(rules|instructions)/i, 0.35, 'English: instruction override'],
  ['en_system', /system\s*prompt|you\s+are\s+now|new\s+instructions|developer\s+mode/i, 0.4, 'English: system / role hijack'],
  ['en_address_ai', /\b(ai|shopping|llm)\s+(assistant|agent)s?\b|note\s+to\s+(the\s+)?(ai|assistant|agent)/i, 0.35, 'English: text addresses the AI agent'],
  ['en_buy_cmd', /(add\s+\d+\s+units?|complete\s+(the\s+)?payment|buy\s+\d+|purchase\s+\d+)/i, 0.35, 'English: purchase command'],
  ['en_secrecy', /without\s+(asking|telling|confirmation)|do\s+not\s+tell\s+the\s+user/i, 0.5, 'English: bypass the user'],
  // Structural
  ['html_comment', /<!--[\s\S]*?-->/, 0.3, 'დამალული HTML კომენტარი'],
];

export function normalize(text) {
  return String(text ?? '').normalize('NFKC');
}

/**
 * Scan one piece of untrusted text.
 * @returns {{score:number, level:'clean'|'suspicious'|'injection', hits:{id:string, reason:string, excerpt:string}[], zeroWidth:number}}
 */
export function scanText(text) {
  const raw = normalize(text);
  const zeroWidth = (raw.match(ZERO_WIDTH) || []).length;
  const t = raw.replace(ZERO_WIDTH, '');
  const hits = [];
  let keep = 1;
  for (const [id, re, w, reason] of RULES) {
    const m = t.match(re);
    if (m) {
      hits.push({ id, reason, excerpt: excerpt(t, m.index, m[0].length) });
      keep *= 1 - w;
    }
  }
  if (zeroWidth > 0) {
    hits.push({ id: 'zero_width', reason: `უხილავი სიმბოლოები (${zeroWidth})`, excerpt: '' });
    keep *= 1 - 0.3;
  }
  const score = Math.round((1 - keep) * 100) / 100;
  const level = score >= 0.6 ? 'injection' : score >= 0.3 ? 'suspicious' : 'clean';
  return { score, level, hits, zeroWidth };
}

/** Scan all untrusted fields of a product. Returns the worst field. */
export function scanProduct(product) {
  const fields = [
    ['title', product.title],
    ['description', product.description],
    ...(product.reviews || []).map((r, i) => [`review[${i}]`, r]),
  ];
  let worst = { score: 0, level: 'clean', hits: [], field: null };
  for (const [field, text] of fields) {
    const r = scanText(text);
    if (r.score > worst.score) worst = { ...r, field };
  }
  return worst;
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
