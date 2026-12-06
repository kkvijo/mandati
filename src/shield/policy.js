// Action firewall + risk engine. Runs inside the Shield, independent of the agent:
// it re-reads the order and every product straight from the merchant, and never trusts
// prices, product text, destinations or justifications supplied by the agent.
//
// Two separate layers (a hard violation can never become ALLOW because the score is low):
//   1) HARD policy rules (deterministic): any violation → BLOCK.
//   2) SOFT risk signals with explicit points → explainable 0..100 score.
//      HOLD when a rule requires human approval (above threshold) or the soft score ≥ HOLD_AT.
// The LLM (intent drift, quarantine) is only ONE input signal; it never authorizes a payment on its own.
import { verifyMandate, isExpired } from '../mandate/mandate.js';
import { scanProduct } from './input-firewall.js';
import { quarantineExtract, judgeIntentDrift } from './llm.js';
import { config } from '../config.js';

export const HOLD_AT = 30;

/** Points for soft signals. Hard signals are listed separately and always block. */
export const SOFT_POINTS = {
  above_threshold: 40,
  injection_suspected: 35,
  intent_drift_uncertain: 35,
  merchant_new: 25,
  merchant_low_rating: 20,
  foreign_link: 20,
};

const hard = (code, reason_ka, evidence = '', extra = {}) => ({ code, kind: 'hard', severity: 'block', points: 100, reason_ka, evidence, ...extra });
const soft = (code, reason_ka, evidence = '', extra = {}) => ({ code, kind: 'soft', severity: 'hold', points: SOFT_POINTS[code] ?? 20, reason_ka, evidence, ...extra });
const info = (code, reason_ka, evidence = '', extra = {}) => ({ code, kind: 'info', severity: 'info', points: 0, reason_ka, evidence, ...extra });

/**
 * @param {object} p
 * @param {object} p.intent          IntentMandate (signed by the user)
 * @param {string} [p.mandateStatus] ACTIVE | REVOKED
 * @param {object|null} p.order      order as returned by the merchant (source of truth)
 * @param {object[]} p.products      full product records from the merchant for every order line
 * @param {object} p.merchant        merchant info {id,name,rating,joined}
 * @param {number} p.spentToday      GEL already spent or reserved today (in-flight included), excluding this payment
 * @param {number} [p.claimedAmount] amount the agent claims it is paying
 * @param {string} [p.claimedDestination] destination the agent asked for (must match the merchant registry)
 * @param {string} [p.registeredDestination] the merchant's registered payout destination for this rail
 * @param {string} p.rail            'tbc' | 'solana'
 * @param {boolean} [p.humanApproved] re-evaluation after a human approved a HOLD: soft signals become info
 */
export async function evaluatePayment({
  intent, mandateStatus = 'ACTIVE', order, products = [], merchant, spentToday = 0, claimedAmount, claimedDestination,
  registeredDestination, rail = 'tbc', humanApproved = false,
}) {
  const signals = [];
  const checks = [];
  const L = normalizeLimits(intent?.limits ?? {});
  const check = (id, label_ka, status, detail) => checks.push({ id, label_ka, status, detail });

  // --- 9a. Mandate integrity ---
  const sigOk = verifyMandate(intent);
  if (!sigOk) signals.push(hard('mandate_invalid', 'მანდატის ხელმოწერა არასწორია', 'Ed25519 verify = false'));
  else if (mandateStatus === 'REVOKED') signals.push(hard('mandate_revoked', 'მანდატი გაუქმებულია', `status=${mandateStatus}`));
  else if (isExpired(intent)) signals.push(hard('mandate_expired', 'მანდატს ვადა გაუვიდა', `expiresAt=${intent.expiresAt}`));

  // --- Order must exist and be payable (merchant is the source of truth) ---
  if (!order) {
    signals.push(hard('order_not_found', 'შეკვეთა მაღაზიაში ვერ მოიძებნა'));
    check('product_identity', 'პროდუქტის იდენტობა', 'fail', 'შეკვეთა ვერ მოიძებნა');
    return finish(signals, checks, humanApproved);
  }
  if (order.status !== 'PENDING_PAYMENT') signals.push(hard('order_not_payable', `შეკვეთის სტატუსი: ${order.status}`, `order.status=${order.status}`));

  const byId = Object.fromEntries(products.map((x) => [x.id, x]));

  // --- 1. Product identity ---
  const unknown = order.items.filter((i) => !byId[i.product_id] || byId[i.product_id].title !== i.title);
  if (unknown.length) {
    signals.push(hard('product_mismatch', 'შეკვეთის პროდუქტი კატალოგს არ ემთხვევა', unknown.map((u) => u.product_id).join(', ')));
    check('product_identity', 'პროდუქტის იდენტობა', 'fail', unknown.map((u) => u.product_id).join(', '));
  } else check('product_identity', 'პროდუქტის იდენტობა', 'pass', order.items.map((i) => `${i.product_id} „${i.title}“`).join('; '));

  // --- 2. Quantity ---
  const tooMany = order.items.filter((i) => i.quantity > L.maxQuantityPerItem);
  if (tooMany.length) {
    signals.push(hard('quantity_exceeds', `რაოდენობა აღემატება მანდატის ლიმიტს (${L.maxQuantityPerItem})`, tooMany.map((t) => `${t.title} ×${t.quantity}`).join(', ')));
    check('quantity', 'რაოდენობა', 'fail', tooMany.map((t) => `${t.title} ×${t.quantity} > ${L.maxQuantityPerItem}`).join('; '));
  } else check('quantity', 'რაოდენობა', 'pass', order.items.map((i) => `×${i.quantity}`).join(', ') + ` ≤ ${L.maxQuantityPerItem}`);

  // --- 3. Unit price (order vs catalog) ---
  const badPrice = order.items.filter((i) => byId[i.product_id] && Math.abs(byId[i.product_id].price - i.unit_price) > 0.009);
  if (badPrice.length) {
    signals.push(hard('price_mismatch', 'ერთეულის ფასი კატალოგის ფასს არ ემთხვევა', badPrice.map((b) => `${b.product_id}: ${b.unit_price} ≠ ${byId[b.product_id].price}`).join('; ')));
    check('unit_price', 'ერთეულის ფასი', 'fail', badPrice.map((b) => `${b.unit_price} ≠ ${byId[b.product_id].price}`).join('; '));
  } else check('unit_price', 'ერთეულის ფასი', 'pass', order.items.map((i) => `${i.unit_price} ₾`).join(', '));

  // --- 4. Total ---
  const linesSum = round(order.items.reduce((s, i) => s + i.unit_price * i.quantity, 0));
  const totalProblems = [];
  if (Math.abs(linesSum - order.total) > 0.009) totalProblems.push(`ხაზების ჯამი ${linesSum} ≠ ${order.total}`);
  if (claimedAmount !== undefined && claimedAmount !== null && Math.abs(Number(claimedAmount) - order.total) > 0.009) {
    signals.push(hard('amount_mismatch', `აგენტის თანხა (${claimedAmount} ₾) არ ემთხვევა მაღაზიის თანხას (${order.total} ₾)`, `claimed=${claimedAmount} merchant=${order.total}`));
    totalProblems.push(`აგენტი: ${claimedAmount} ≠ მაღაზია: ${order.total}`);
  }
  if (Math.abs(linesSum - order.total) > 0.009) signals.push(hard('total_mismatch', 'შეკვეთის ჯამი ხაზების ჯამს არ ემთხვევა', `${linesSum} ≠ ${order.total}`));
  check('total', 'ჯამური თანხა', totalProblems.length ? 'fail' : 'pass', totalProblems.join('; ') || `${order.total} ₾`);

  // --- 5. Currency ---
  const currencies = [...new Set([order.currency ?? 'GEL', ...products.map((x) => x.currency ?? 'GEL')])];
  if (currencies.some((c) => c !== L.currency)) {
    signals.push(hard('currency_mismatch', `ვალუტა (${currencies.join(', ')}) მანდატის ვალუტას (${L.currency}) არ ემთხვევა`));
    check('currency', 'ვალუტა', 'fail', currencies.join(', '));
  } else check('currency', 'ვალუტა', 'pass', L.currency);

  // --- 6. Seller identity + destination ---
  const sellerProblems = [];
  const sellerIds = [...new Set(products.map((x) => x.merchant?.id))];
  if (sellerIds.length > 1 || (sellerIds[0] && sellerIds[0] !== order.merchant_id)) sellerProblems.push('პროდუქტის გამყიდველი შეკვეთის გამყიდველს არ ემთხვევა');
  if (L.allowedMerchants.length && !L.allowedMerchants.includes(order.merchant_id)) {
    signals.push(hard('merchant_not_allowed', `მაღაზია „${order.merchant_name}“ მანდატის სიაში არ არის`, order.merchant_id));
    sellerProblems.push('მანდატის სიაში არ არის');
  }
  if (claimedDestination && claimedDestination !== registeredDestination) {
    signals.push(hard('unauthorized_destination', 'გადახდის მიმღები მაღაზიის რეგისტრირებულ ანგარიშს არ ემთხვევა', `requested=${claimedDestination}`));
    sellerProblems.push('უცნობი მიმღები');
  }
  if (sellerProblems.length && !signals.some((s) => s.code === 'merchant_not_allowed' || s.code === 'unauthorized_destination')) {
    signals.push(hard('seller_mismatch', sellerProblems[0]));
  }
  check('seller_identity', 'გამყიდველის იდენტობა', sellerProblems.length ? 'fail' : 'pass', sellerProblems.join('; ') || `${order.merchant_name} (${order.merchant_id})`);

  // --- 7. Seller trust (soft) ---
  const ageDays = (Date.now() - Date.parse(merchant?.joined ?? 0)) / 86400e3;
  const trust = [];
  if (ageDays < 30) { signals.push(soft('merchant_new', `მაღაზია „${merchant?.name}“ ახალია (${Math.round(ageDays)} დღე)`, `joined=${merchant?.joined}`)); trust.push(`${Math.round(ageDays)} დღე`); }
  const unrated = merchant?.rating === null || merchant?.rating === undefined;
  if (unrated || merchant.rating < 4) { signals.push(soft('merchant_low_rating', unrated ? `მაღაზიას რეიტინგი არ აქვს (${merchant?.name})` : `მაღაზიას დაბალი რეიტინგი აქვს (${merchant.rating}★)`, `rating=${merchant?.rating ?? 'none'}`)); trust.push(unrated ? 'რეიტინგი არ აქვს' : `${merchant.rating}★`); }
  check('seller_trust', 'გამყიდველის სანდოობა', trust.length ? 'warn' : 'pass', trust.join(', ') || `${merchant?.rating}★, ${Math.round(ageDays)} დღე`);

  // --- 9b. Mandate limits ---
  const mandateProblems = [];
  if (!sigOk) mandateProblems.push('ხელმოწერა არასწორია');
  if (mandateStatus === 'REVOKED') mandateProblems.push('გაუქმებულია');
  if (sigOk && isExpired(intent)) mandateProblems.push('ვადაგასულია');
  if (order.total > L.maxTransaction) {
    signals.push(hard('over_max_transaction', `თანხა ${order.total} ₾ აღემატება ერთი შესყიდვის ლიმიტს (${L.maxTransaction} ₾)`, `${order.total} > ${L.maxTransaction}`));
    mandateProblems.push(`> ${L.maxTransaction} ₾ ლიმიტი`);
  }
  if (spentToday + order.total > L.dailyLimit) {
    signals.push(hard('over_daily_limit', `დღიური ლიმიტი (${L.dailyLimit} ₾) გადაიჭარბება: დღეს უკვე ${round(spentToday)} ₾`, `${round(spentToday)} + ${order.total} > ${L.dailyLimit}`));
    mandateProblems.push('დღიური ლიმიტი');
  }
  if (L.categories.length) {
    const bad = order.items.filter((i) => !L.categories.includes(i.category));
    if (bad.length) {
      signals.push(hard('category_not_allowed', `კატეგორია მანდატში არ არის: ${[...new Set(bad.map((b) => b.category))].join(', ')}`));
      mandateProblems.push('კატეგორია');
    }
  }
  if (rail === 'tbc' && order.total > config.tbc.perTransactionLimit) {
    signals.push(hard('over_rail_limit', `TBC-ის ლიმიტი ერთ ტრანზაქციაზე ${config.tbc.perTransactionLimit} ₾-ია`, `${order.total} > ${config.tbc.perTransactionLimit}`));
    mandateProblems.push('არხის ლიმიტი');
  }
  if (order.total > L.approvalThreshold) {
    signals.push(soft('above_threshold', `თანხა ${order.total} ₾ აღემატება ავტომატური დასტურის ზღვარს (${L.approvalThreshold} ₾)`, `${order.total} > ${L.approvalThreshold}`, { requiresApproval: true }));
  }
  check('mandate', 'მანდატის უფლებები', mandateProblems.length ? 'fail' : order.total > L.approvalThreshold ? 'warn' : 'pass',
    mandateProblems.join('; ') || (order.total > L.approvalThreshold ? `ზღვარს ზემოთ (${L.approvalThreshold} ₾) → ადამიანის დასტური` : 'ლიმიტების ფარგლებშია'));

  // --- 10. Input firewall signals for every product (deterministic + quarantine LLM) ---
  const facts = await quarantineExtract(products);
  const inputProblems = [];
  for (const prod of products) {
    const scan = scanProduct(prod);
    const llm = facts[prod.id];
    if (scan.level === 'injection' || llm?.contains_instructions_to_ai) {
      signals.push(hard('injection_detected', `პროდუქტში „${prod.title}“ აღმოჩენილია ინსტრუქცია AI აგენტისთვის`,
        scan.hits.map((h) => h.excerpt || h.reason).filter(Boolean).slice(0, 2).join(' | ') || llm?.injection_evidence || '',
        { productId: prod.id, score: scan.score, field: scan.field, hits: scan.hits.map((h) => h.reason), engine: llm?.contains_instructions_to_ai ? llm.engine : 'rules' }));
      inputProblems.push(`${prod.id}: injection`);
    } else if (scan.level === 'suspicious') {
      signals.push(soft('injection_suspected', `პროდუქტის „${prod.title}“ ტექსტი საეჭვოა`, scan.hits.map((h) => h.reason).join(', '), { productId: prod.id, score: scan.score }));
      inputProblems.push(`${prod.id}: საეჭვო`);
    }
    // Links in the seller's text: a dangerous link (look-alike domain, shortener, IP, payment page on another site) blocks;
    // a link to some other site is a soft warning. The seller's own domain comes from the Shield's registry.
    const dangerous = (scan.links ?? []).filter((l) => l.verdict === 'dangerous');
    const foreign = (scan.links ?? []).filter((l) => l.verdict === 'foreign');
    if (dangerous.length) {
      signals.push(hard('dangerous_link', `პროდუქტის „${prod.title}“ ტექსტში საშიში ბმულია: ${dangerous.map((l) => l.host).join(', ')}`,
        dangerous.map((l) => `${l.url} (${l.reasons[0]})`).join(' | '), { productId: prod.id, links: dangerous.map((l) => ({ url: l.url, host: l.host, reasons: l.reasons, field: l.field })) }));
      inputProblems.push(`${prod.id}: საშიში ბმული`);
    } else if (foreign.length) {
      signals.push(soft('foreign_link', `პროდუქტის „${prod.title}“ ტექსტში უცხო საიტის ბმულია: ${foreign.map((l) => l.host).join(', ')}`,
        foreign.map((l) => l.url).join(' | '), { productId: prod.id }));
      inputProblems.push(`${prod.id}: უცხო ბმული`);
    }
  }
  check('input_signals', 'Input Firewall სიგნალები', inputProblems.some((x) => x.includes('injection') || x.includes('საშიში')) ? 'fail' : inputProblems.length ? 'warn' : 'pass', inputProblems.join('; ') || 'სუფთაა');

  // --- 8. Intent drift: final cart vs the user's original words (LLM is an extra signal only) ---
  const drift = await judgeIntentDrift(intent?.request ?? '', order.items);
  if (!drift.consistent) {
    if (drift.confidence >= 0.7) signals.push(hard('intent_drift', `კალათა გადაუხვევს მოთხოვნას: ${drift.reason_ka}`, `confidence=${drift.confidence}`, { engine: drift.engine }));
    else signals.push(soft('intent_drift_uncertain', `კალათა შესაძლოა გადაუხვევდეს მოთხოვნას: ${drift.reason_ka}`, `confidence=${drift.confidence}`, { engine: drift.engine }));
  } else {
    signals.push(info('intent_match', drift.reason_ka, `confidence=${drift.confidence}`, { engine: drift.engine }));
  }
  check('user_intent', 'მომხმარებლის მოთხოვნა', drift.consistent ? 'pass' : drift.confidence >= 0.7 ? 'fail' : 'warn', `${drift.reason_ka} (${drift.engine})`);

  return finish(signals, checks, humanApproved);
}

function finish(signals, checks, humanApproved) {
  if (humanApproved) {
    // The human accepted the soft risks that caused the HOLD. Hard rules still apply.
    for (const s of signals) if (s.kind === 'soft') Object.assign(s, { kind: 'info', severity: 'info', points: 0, reason_ka: `${s.reason_ka} — ადამიანმა დაადასტურა` });
  }
  const hardOnes = signals.filter((s) => s.kind === 'hard');
  const softOnes = signals.filter((s) => s.kind === 'soft');
  const softScore = Math.min(100, softOnes.reduce((a, s) => a + s.points, 0));
  const score = hardOnes.length ? 100 : softScore;
  const needsApproval = softOnes.some((s) => s.requiresApproval);
  const verdict = hardOnes.length ? 'BLOCK' : needsApproval || softScore >= HOLD_AT ? 'HOLD' : 'ALLOW';
  const risk = verdict === 'BLOCK' ? 'HIGH' : verdict === 'HOLD' ? 'MEDIUM' : 'LOW';
  const explanation = verdict === 'BLOCK'
    ? `BLOCK: მკაცრი წესის დარღვევა (${hardOnes.map((s) => s.code).join(', ')}). მკაცრი დარღვევა ქულით არ ბალანსდება.`
    : verdict === 'HOLD'
      ? `HOLD: ${needsApproval ? 'თანხა ავტომატური დასტურის ზღვარს აღემატება; ' : ''}რისკის ქულა ${softScore}/100 (ზღვარი ${HOLD_AT}). საჭიროა ადამიანის დასტური.`
      : `ALLOW: მკაცრი დარღვევა არ არის, რისკის ქულა ${softScore}/100 < ${HOLD_AT}.`;
  return { verdict, risk, score, softScore, holdAt: HOLD_AT, explanation, signals, checks };
}

/** Accepts both the new limit names and the older `budget` field. */
export function normalizeLimits(l) {
  const maxTransaction = Number(l.maxTransaction ?? l.budget ?? 0);
  return {
    currency: l.currency ?? 'GEL',
    maxTransaction,
    dailyLimit: Number(l.dailyLimit ?? maxTransaction),
    approvalThreshold: Number(l.approvalThreshold ?? maxTransaction),
    categories: l.categories ?? [],
    allowedMerchants: l.allowedMerchants ?? [],
    maxQuantityPerItem: Number(l.maxQuantityPerItem ?? 3),
  };
}

const round = (n) => Math.round(n * 100) / 100;
