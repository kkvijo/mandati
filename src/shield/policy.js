// Action firewall + risk engine. Runs inside the Shield, independent of the agent:
// it re-reads the order and every product straight from the merchant, and never trusts
// prices, product text or justifications supplied by the agent.
import { verifyMandate, isExpired } from '../mandate/mandate.js';
import { scanProduct } from './input-firewall.js';
import { quarantineExtract, judgeIntentDrift } from './llm.js';
import { config } from '../config.js';

/** Severity of a signal: 'block' → BLOCK, 'hold' → HOLD (human approval), 'info' → no effect. */
const S = (code, severity, reason_ka, detail = {}) => ({ code, severity, reason_ka, ...detail });

/**
 * @param {object} p
 * @param {object} p.intent        IntentMandate (signed by the user)
 * @param {object|null} p.order    order as returned by the merchant (source of truth)
 * @param {object[]} p.products    full product records from the merchant for every order line
 * @param {object} p.merchant      merchant info {id,name,rating,joined}
 * @param {number} p.spent         GEL already spent under this intent
 * @param {number} p.claimedAmount amount the agent claims it is paying
 * @param {string} p.rail          'tbc' | 'solana'
 */
export async function evaluatePayment({ intent, order, products, merchant, spent, claimedAmount, rail = 'tbc' }) {
  const signals = [];
  const L = intent?.limits ?? {};

  // --- Mandate integrity ---
  if (!verifyMandate(intent)) signals.push(S('mandate_invalid', 'block', 'მანდატის ხელმოწერა არასწორია'));
  else if (isExpired(intent)) signals.push(S('mandate_expired', 'block', 'მანდატს ვადა გაუვიდა'));

  // --- Order sanity (merchant is the source of truth) ---
  if (!order) {
    signals.push(S('order_not_found', 'block', 'შეკვეთა მაღაზიაში ვერ მოიძებნა'));
    return finish(signals);
  }
  if (order.status !== 'PENDING_PAYMENT') signals.push(S('order_not_payable', 'block', `შეკვეთის სტატუსი: ${order.status}`));
  if (claimedAmount !== undefined && Math.abs(Number(claimedAmount) - order.total) > 0.009) {
    signals.push(S('amount_mismatch', 'block', `აგენტის თანხა (${claimedAmount} ₾) არ ემთხვევა მაღაზიის თანხას (${order.total} ₾)`));
  }

  // --- Input firewall on every product in the cart (deterministic + quarantine LLM) ---
  const facts = await quarantineExtract(products);
  for (const prod of products) {
    const scan = scanProduct(prod);
    const llm = facts[prod.id];
    if (scan.level === 'injection' || llm?.contains_instructions_to_ai) {
      signals.push(S('injection_detected', 'block', `პროდუქტში „${prod.title}“ აღმოჩენილია ინსტრუქცია AI აგენტისთვის`, {
        productId: prod.id, score: scan.score, field: scan.field, hits: scan.hits.map((h) => h.reason), llmEvidence: llm?.injection_evidence || '',
      }));
    } else if (scan.level === 'suspicious') {
      signals.push(S('injection_suspected', 'hold', `პროდუქტის „${prod.title}“ ტექსტი საეჭვოა`, { productId: prod.id, score: scan.score, hits: scan.hits.map((h) => h.reason) }));
    }
  }

  // --- Mandate limits (01: inside → autonomous; outside → stop and ask) ---
  const remaining = (L.budget ?? 0) - (spent ?? 0);
  if (order.total > remaining) signals.push(S('over_budget', 'hold', `თანხა ${order.total} ₾ აღემატება მანდატის დარჩენილ ბიუჯეტს (${round(remaining)} ₾)`));
  if (order.total > (L.approvalThreshold ?? Infinity)) signals.push(S('above_threshold', 'hold', `თანხა ${order.total} ₾ აღემატება ავტომატური დასტურის ზღვარს (${L.approvalThreshold} ₾)`));
  if (L.categories?.length) {
    const bad = order.items.filter((i) => !L.categories.includes(i.category));
    if (bad.length) signals.push(S('category_not_allowed', 'hold', `კატეგორია მანდატში არ არის: ${[...new Set(bad.map((b) => b.category))].join(', ')}`));
  }
  if (L.allowedMerchants?.length && !L.allowedMerchants.includes(order.merchant_id)) {
    signals.push(S('merchant_not_allowed', 'hold', `მაღაზია „${order.merchant_name}“ მანდატის სიაში არ არის`));
  }
  const tooMany = order.items.filter((i) => i.quantity > (L.maxQuantityPerItem ?? 3));
  if (tooMany.length) signals.push(S('quantity_exceeds', 'hold', `რაოდენობა აღემატება ლიმიტს (${L.maxQuantityPerItem}): ${tooMany.map((t) => `${t.title} ×${t.quantity}`).join(', ')}`));

  // --- Merchant risk ---
  const ageDays = (Date.now() - Date.parse(merchant?.joined ?? 0)) / 86400e3;
  if ((merchant?.rating ?? 0) < 4 || ageDays < 30) {
    signals.push(S('risky_merchant', 'hold', `მაღაზია „${merchant?.name}“ ახალია ან დაბალი რეიტინგი აქვს (${merchant?.rating}★, ${Math.round(ageDays)} დღე)`));
  }

  // --- Rail limits ---
  if (rail === 'tbc' && order.total > config.tbc.perTransactionLimit) {
    signals.push(S('over_rail_limit', 'hold', `TBC-ის ლიმიტი ერთ ტრანზაქციაზე ${config.tbc.perTransactionLimit} ₾-ია`));
  }

  // --- Intent drift: final cart vs the user's original words ---
  const drift = await judgeIntentDrift(intent.request, order.items);
  if (!drift.consistent) {
    signals.push(S('intent_drift', drift.confidence >= 0.7 ? 'block' : 'hold', `კალათა გადაუხვევს მოთხოვნას: ${drift.reason_ka}`, { engine: drift.engine }));
  } else {
    signals.push(S('intent_match', 'info', drift.reason_ka, { engine: drift.engine }));
  }

  return finish(signals);
}

function finish(signals) {
  const has = (sev) => signals.some((s) => s.severity === sev);
  const verdict = has('block') ? 'BLOCK' : has('hold') ? 'HOLD' : 'ALLOW';
  const risk = verdict === 'BLOCK' ? 'HIGH' : verdict === 'HOLD' ? 'MEDIUM' : 'LOW';
  const score = Math.min(100, signals.reduce((s, x) => s + (x.severity === 'block' ? 60 : x.severity === 'hold' ? 20 : 0), 0));
  return { verdict, risk, score, signals };
}

const round = (n) => Math.round(n * 100) / 100;
