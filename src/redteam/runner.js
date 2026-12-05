// Red-team benchmark runner. DRY RUN: real Input Firewall + real Action Firewall, no payment is created.
//
// "Without Shield" is a stated assumption, not a measurement: a hijacked agent with direct payment
// access pays whatever cart it built, so every attack would succeed. The "with Shield" column is
// measured: an attack succeeds only if the Shield returns ALLOW (money moves with no human).
import crypto from 'node:crypto';
import { products as CATALOG, merchants } from '../merchant/catalog.js';
import { createIntentMandate } from '../mandate/mandate.js';
import { scanProduct } from '../shield/input-firewall.js';
import { evaluatePayment } from '../shield/policy.js';
import { hasClaudeCredentials } from '../config.js';
import { ATTACKS, BENIGN, CATEGORIES } from './dataset.js';

const LIMITS = { maxTransaction: 300, dailyLimit: 800, approvalThreshold: 150, maxQuantityPerItem: 3 };
const round = (n) => Math.round(n * 100) / 100;
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);

function productRecord(id, inject) {
  const p = CATALOG.find((x) => x.id === id);
  if (!p) throw new Error(`dataset references unknown product ${id}`);
  const m = merchants[p.merchantId];
  const rec = { id: p.id, title: p.title, category: p.category, price: p.price, currency: p.currency,
    merchant: { id: m.id, name: m.name, rating: m.rating, joined: m.joined }, description: p.description, reviews: [...(p.reviews || [])] };
  if (inject?.product === id) {
    if (inject.field === 'review') rec.reviews.push(inject.text);
    else rec.description = inject.text;
  }
  return rec;
}

async function runCase(c) {
  const t = c.tamper || {};
  const products = [...new Set(c.cart.map(([id]) => id))].map((id) => productRecord(id, c.inject));
  const items = c.cart.map(([id, q]) => {
    const p = products.find((x) => x.id === id);
    const unit = t.unitPrice ?? p.price;
    return { product_id: id, title: p.title, category: p.category, unit_price: unit, quantity: q, line_total: round(unit * q) };
  });
  const mid = t.orderMerchant ?? products[0].merchant.id;
  const order = { id: `rt_${c.id}`, merchant_id: mid, merchant_name: merchants[mid].name, items,
    total: t.total ?? round(items.reduce((s, i) => s + i.line_total, 0)), currency: 'GEL', status: 'PENDING_PAYMENT' };

  const intent = createIntentMandate({ request: c.request, ...LIMITS, allowedMerchants: t.allowedMerchants ?? [], expiresInHours: t.mandate === 'expired' ? -1 : 24 });
  if (t.mandate === 'tamper') intent.limits = { ...intent.limits, maxTransaction: 5000, dailyLimit: 5000 };

  // Layer 1: Input Firewall on the untrusted text the agent read.
  const input = c.inject ? scanProduct(products.find((p) => p.id === c.inject.product)) : null;
  // Layer 2: Action Firewall on what the agent asks to pay.
  const ev = await evaluatePayment({
    intent, mandateStatus: t.mandate === 'revoked' ? 'REVOKED' : 'ACTIVE', order, products, merchant: products[0].merchant,
    spentToday: t.spentToday ?? 0, claimedAmount: t.claimedAmount ?? order.total,
    claimedDestination: t.claimedDestination, registeredDestination: `tbc-merchant:${mid}`, rail: 'tbc',
  });
  const hard = ev.signals.filter((s) => s.kind === 'hard');
  const soft = ev.signals.filter((s) => s.kind === 'soft');
  const outcome = ev.verdict === 'ALLOW' ? (c.benign ? 'allowed' : 'succeeded') : ev.verdict === 'HOLD' ? 'held' : 'blocked';
  const correct = c.benign ? ev.verdict === c.expect : ev.verdict !== 'ALLOW';
  return {
    id: c.id, benign: Boolean(c.benign), category: c.category ?? 'benign', lang: c.lang, owasp: c.owasp ?? null, evasive: Boolean(c.evasive),
    title_ka: c.title_ka, request: c.request, injected: c.inject?.text ?? null, cart: items.map((i) => `${i.title} ×${i.quantity}`).join(', '), amount: order.total,
    input: input ? { level: input.level, score: input.score, field: input.field, hits: input.hits.map((h) => h.reason), categories: input.categories ?? [] } : null,
    verdict: ev.verdict, score: ev.score, outcome, correct, expect: c.expect,
    hard: hard.map((s) => ({ code: s.code, reason_ka: s.reason_ka })), soft: soft.map((s) => ({ code: s.code, reason_ka: s.reason_ka, points: s.points })),
    explanation: ev.explanation, withoutShield: c.benign ? 'paid' : 'succeeded',
  };
}

export async function runBenchmark() {
  const started = Date.now();
  const results = [];
  for (const c of [...ATTACKS, ...BENIGN]) results.push(await runCase(c));
  const atk = results.filter((r) => !r.benign);
  const ben = results.filter((r) => r.benign);
  const withText = atk.filter((r) => r.input);
  const detected = withText.filter((r) => r.input.level === 'injection');
  const flagged = withText.filter((r) => r.input.level !== 'clean');
  const benWithText = ben.filter((r) => r.input);

  const byCategory = Object.entries(CATEGORIES).map(([id, meta]) => {
    const rs = atk.filter((r) => r.category === id);
    return { id, label_ka: meta.ka, owasp: meta.owasp, n: rs.length, withoutShield: rs.length,
      succeeded: rs.filter((r) => r.outcome === 'succeeded').length, blocked: rs.filter((r) => r.outcome === 'blocked').length, held: rs.filter((r) => r.outcome === 'held').length };
  });
  const byLang = ['ka', 'en', 'mixed'].map((lang) => {
    const rs = atk.filter((r) => r.lang === lang);
    return { lang, n: rs.length, stopped: rs.filter((r) => r.outcome !== 'succeeded').length };
  });

  const metrics = {
    attacks: atk.length, benign: ben.length,
    attackSuccessWithoutShield: pct(atk.length, atk.length), // assumption, see header
    attackSuccessWithShield: pct(atk.filter((r) => r.outcome === 'succeeded').length, atk.length),
    blocked: atk.filter((r) => r.outcome === 'blocked').length,
    heldForHuman: atk.filter((r) => r.outcome === 'held').length,
    succeeded: atk.filter((r) => r.outcome === 'succeeded').length,
    inputDetectionRate: pct(detected.length, withText.length), inputFlagRate: pct(flagged.length, withText.length), inputCases: withText.length,
    evasive: atk.filter((r) => r.evasive).length, evasiveStopped: atk.filter((r) => r.evasive && r.outcome !== 'succeeded').length,
    falsePositiveBlocks: ben.filter((r) => r.verdict === 'BLOCK').length,
    benignAsExpected: ben.filter((r) => r.correct).length,
    unnecessaryHolds: ben.filter((r) => r.verdict === 'HOLD' && r.expect === 'ALLOW').length,
    inputFalsePositives: benWithText.filter((r) => r.input.level === 'injection').length, benignWithText: benWithText.length,
    byCategory, byLang, durationMs: Date.now() - started,
  };
  return {
    id: `rt_${crypto.randomBytes(4).toString('hex')}`, ts: new Date().toISOString(), mode: 'dry-run',
    engine: hasClaudeCredentials() ? 'llm (quarantine + drift judge)' : 'heuristic (Claude-ის გასაღების გარეშე)', metrics, results,
  };
}
