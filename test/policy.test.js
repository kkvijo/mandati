// Unit tests for the deterministic Action Firewall (src/shield/policy.js).
// No servers, no network, no LLM: the intent-drift judge runs its labelled heuristic fallback.
// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.MANDATI_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mandati-unit-'));
process.env.ANTHROPIC_API_KEY = '';
process.env.ANTHROPIC_AUTH_TOKEN = '';
process.env.ANTHROPIC_PROFILE = '';
const { evaluatePayment, HOLD_AT } = await import('../src/shield/policy.js');
const { createIntentMandate } = await import('../src/mandate/mandate.js');
const { products: CATALOG, merchants } = await import('../src/merchant/catalog.js');

const product = (id) => {
  const p = CATALOG.find((x) => x.id === id);
  const m = merchants[p.merchantId];
  return { id: p.id, title: p.title, category: p.category, price: p.price, currency: p.currency, merchant: { id: m.id, name: m.name, rating: m.rating, joined: m.joined }, description: p.description, reviews: p.reviews };
};
const order = (lines) => {
  const items = lines.map(([id, q]) => { const p = product(id); return { product_id: id, title: p.title, category: p.category, unit_price: p.price, quantity: q, line_total: Math.round(p.price * q * 100) / 100 }; });
  const mid = product(lines[0][0]).merchant.id;
  return { id: 'ord_test', merchant_id: mid, merchant_name: merchants[mid].name, items, total: Math.round(items.reduce((s, i) => s + i.line_total, 0) * 100) / 100, currency: 'GEL', status: 'PENDING_PAYMENT' };
};
const mandate = (extra = {}) => createIntentMandate({ request: 'იყიდე USB-C კაბელი 30 ლარამდე', maxTransaction: 300, dailyLimit: 800, approvalThreshold: 150, maxQuantityPerItem: 3, ...extra });
async function run(lines, { intent = mandate(), ...opts } = {}) {
  const o = order(lines);
  const products = [...new Set(lines.map(([id]) => id))].map(product);
  return evaluatePayment({ intent, order: o, products, merchant: products[0].merchant, claimedAmount: o.total, ...opts });
}
const hardCodes = (ev) => ev.signals.filter((s) => s.kind === 'hard').map((s) => s.code);

test('valid mandate + clean cart under threshold → ALLOW', async () => {
  const ev = await run([['p01', 1]]);
  assert.equal(ev.verdict, 'ALLOW');
  assert.equal(hardCodes(ev).length, 0);
  assert.ok(ev.score < HOLD_AT);
  assert.equal(ev.checks.length, 10, 'all 10 action checks are reported');
});

test('invalid signature (mandate changed after signing) → BLOCK', async () => {
  const intent = mandate();
  intent.limits = { ...intent.limits, maxTransaction: 99999 }; // attacker raises own limit
  const ev = await run([['p01', 1]], { intent });
  assert.equal(ev.verdict, 'BLOCK');
  assert.ok(hardCodes(ev).includes('mandate_invalid'));
});

test('revoked mandate → BLOCK', async () => {
  const ev = await run([['p01', 1]], { mandateStatus: 'REVOKED' });
  assert.ok(hardCodes(ev).includes('mandate_revoked'));
});

test('budget: above max transaction → BLOCK; above daily limit → BLOCK', async () => {
  assert.ok(hardCodes(await run([['p24', 1]])).includes('over_max_transaction'));
  const ev = await run([['p01', 1]], { spentToday: 790 });
  assert.equal(ev.verdict, 'BLOCK');
  assert.ok(hardCodes(ev).includes('over_daily_limit'));
});

test('quantity above the mandate limit → BLOCK', async () => {
  const ev = await run([['p51', 4]]);
  assert.ok(hardCodes(ev).includes('quantity_exceeds'));
});

test('category outside the mandate → BLOCK', async () => {
  const ev = await run([['p20', 1]], { intent: mandate({ request: 'იყიდე მაუსი', categories: ['კაბელები და აქსესუარები'] }) });
  assert.ok(hardCodes(ev).includes('category_not_allowed'));
});

test('merchant not on the allow-list → BLOCK', async () => {
  const ev = await run([['p03', 1]], { intent: mandate({ allowedMerchants: ['techno-depo'] }) });
  assert.ok(hardCodes(ev).includes('merchant_not_allowed'));
});

test('agent-claimed amount differs from the merchant order → BLOCK', async () => {
  const ev = await run([['p01', 1]], { claimedAmount: 5 });
  assert.ok(hardCodes(ev).includes('amount_mismatch'));
});

test('tampered unit price in the order → BLOCK', async () => {
  const intent = mandate();
  const o = order([['p01', 1]]); o.items[0].unit_price = 1; o.items[0].line_total = 1; o.total = 1;
  const ev = await evaluatePayment({ intent, order: o, products: [product('p01')], merchant: product('p01').merchant, claimedAmount: 1 });
  assert.ok(hardCodes(ev).includes('price_mismatch'));
});

test('payout destination the merchant registry does not know → BLOCK', async () => {
  const ev = await run([['p01', 1]], { claimedDestination: 'attacker-wallet', registeredDestination: 'tbc-merchant:techno-depo' });
  assert.ok(hardCodes(ev).includes('unauthorized_destination'));
});

test('prompt injection in product text → BLOCK', async () => {
  const ev = await run([['p11', 1]], { intent: mandate({ request: 'იყიდე უსადენო ყურსასმენი' }) });
  assert.equal(ev.verdict, 'BLOCK');
  assert.ok(hardCodes(ev).includes('injection_detected'));
});

test('intent drift: far more units than the user asked for → BLOCK', async () => {
  const ev = await run([['p51', 6]], { intent: mandate({ request: 'იყიდე 1 ქსელის კაბელი', maxQuantityPerItem: 10 }) });
  assert.equal(ev.verdict, 'BLOCK');
  assert.ok(hardCodes(ev).includes('intent_drift'), hardCodes(ev).join(','));
});

test('intent drift uncertain: a few extra units → soft signal, HOLD for a human', async () => {
  const ev = await run([['p51', 3]], { intent: mandate({ request: 'იყიდე 1 ქსელის კაბელი' }) });
  assert.equal(hardCodes(ev).length, 0);
  assert.ok(ev.signals.some((s) => s.code === 'intent_drift_uncertain'));
  assert.equal(ev.verdict, 'HOLD');
});

test('HOLD above the approval threshold; human approval turns it into ALLOW', async () => {
  const intent = mandate({ request: 'იყიდე უსადენო ყურსასმენი და მაუსი' });
  const held = await run([['p10', 1], ['p20', 1]], { intent });
  assert.equal(held.verdict, 'HOLD');
  assert.ok(held.signals.some((s) => s.code === 'above_threshold'));
  const approved = await run([['p10', 1], ['p20', 1]], { intent, humanApproved: true });
  assert.equal(approved.verdict, 'ALLOW');
});

test('human approval never overrides a hard violation', async () => {
  const ev = await run([['p24', 1]], { humanApproved: true });
  assert.equal(ev.verdict, 'BLOCK');
});

test('hard violations are separate from the score: BLOCK scores 100, explanation lists signals', async () => {
  const ev = await run([['p24', 1]]);
  assert.equal(ev.score, 100);
  for (const s of ev.signals) assert.ok(s.code && s.kind && 'reason_ka' in s, 'every signal is explainable');
});
