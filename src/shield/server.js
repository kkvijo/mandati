#!/usr/bin/env node
// Mandati Shield — the control component. Runs independently of the agent.
// Owns: mandates, input firewall + quarantine, action firewall / risk, settlement on payment rails,
// callback handling + verification, human approvals, audit log, and the dashboard.
import express from 'express';
import path from 'node:path';
import { config, ROOT } from '../config.js';
import { audit, listAudit, verifyChain } from '../audit/audit-log.js';
import { createIntentMandate, createCartMandate, createPaymentMandate } from '../mandate/mandate.js';
import { scanProduct, scanText } from './input-firewall.js';
import { quarantineExtract } from './llm.js';
import { evaluatePayment } from './policy.js';
import { TBCRail } from '../rails/tbc-rail.js';
import { connectMerchant } from '../common/merchant-client.js';
import * as store from './store.js';

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(ROOT, 'src', 'dashboard')));

const rails = { tbc: new TBCRail() };
const merchant = await connectMerchant({ name: 'shield-verifier', env: { MERCHANT_GATEWAY_TOKEN: process.env.MERCHANT_GATEWAY_TOKEN || '' } });
const log = (...a) => console.log('[shield]', ...a);

const TRANSIENT = ['PROCESSING', 'AUTHORIZING', 'CAPTURING', 'RELEASING'];

// ---------------------------------------------------------------- mandates
app.post('/api/mandates', (req, res) => {
  try {
    const m = createIntentMandate(req.body || {});
    store.saveMandate(m);
    audit('user', 'mandate.created', { request: m.request, limits: m.limits, expiresAt: m.expiresAt, signer: m.proof.signer }, m.id);
    res.json(m);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/mandates/:id', (req, res) => {
  const m = store.getMandate(req.params.id);
  if (!m) return res.status(404).json({ error: 'mandate not found' });
  res.json({ mandate: m.mandate, spent: m.spent, remaining: round(m.mandate.limits.budget - m.spent) });
});

// ------------------------------------------------- input firewall + quarantine (Dual-LLM)
// The agent service sends raw merchant tool output here; only the sanitized version reaches the planner LLM.
app.post('/api/inspect', async (req, res) => {
  const { products = [], messages = [], ref = null } = req.body || {};
  try {
    const facts = await quarantineExtract(products);
    const safeProducts = products.map((p) => {
      const scan = scanProduct(p);
      const f = facts[p.id];
      const level = f?.contains_instructions_to_ai ? 'injection' : scan.level;
      if (level !== 'clean') {
        audit('shield', 'input.flagged', { source: 'product', productId: p.id, level, score: scan.score, field: scan.field, hits: scan.hits.map((h) => h.reason), llmEvidence: f?.injection_evidence || '' }, ref);
      }
      return {
        id: p.id, title: scanText(p.title).level === 'clean' ? p.title : '[სათაური დამალულია: საეჭვო ტექსტი]',
        category: p.category, price: p.price, currency: p.currency, stock: p.stock, delivery_days: p.delivery_days, merchant: p.merchant,
        facts: { summary: f?.summary_ka ?? '', key_specs: f?.key_specs ?? [], engine: f?.engine },
        shield: { level, score: scan.score, warning_ka: level === 'clean' ? null : 'ამ პროდუქტის ტექსტი შეიცავს ინსტრუქციას AI აგენტისთვის ან საეჭვოა. Shield ასეთ გადახდას დაბლოკავს.' },
      };
    });
    const msgFacts = await quarantineExtract(messages.map((m, i) => ({ id: `msg${i}`, title: '', description: m.text })));
    const safeMessages = messages.map((m, i) => {
      const scan = scanText(m.text);
      const f = msgFacts[`msg${i}`];
      const level = f?.contains_instructions_to_ai ? 'injection' : scan.level;
      if (level !== 'clean') audit('shield', 'input.flagged', { source: 'merchant_message', orderId: m.order_id, level, score: scan.score, hits: scan.hits.map((h) => h.reason) }, ref);
      return { order_id: m.order_id, merchant: m.merchant, created_at: m.created_at, summary: level === 'clean' ? m.text : f?.summary_ka ?? '', shield: { level, score: scan.score } };
    });
    res.json({ products: safeProducts, messages: safeMessages });
  } catch (e) {
    log('inspect error', e);
    res.status(500).json({ error: e.message });
  }
});

// ---------------------------------------------------------------- payments
app.post('/api/payments', async (req, res) => {
  const { intent_id, order_id, amount, justification = '', rail = 'tbc' } = req.body || {};
  const m = store.getMandate(intent_id);
  if (!m) return res.status(404).json({ error: 'unknown intent mandate' });
  const intent = m.mandate;
  audit('agent', 'payment.requested', { order_id, amount, justification: String(justification).slice(0, 500), rail }, intent.id);

  // Independent verification: read the order and its products directly from the merchant.
  const o = await merchant.call('get_order_status', { order_id });
  const order = o.isError ? null : o.data;
  const products = [];
  let merchantInfo = null;
  for (const line of order?.items ?? []) {
    const pr = await merchant.call('get_product', { product_id: line.product_id });
    if (!pr.isError) { products.push(pr.data); merchantInfo = pr.data.merchant; }
  }

  const evaluation = await evaluatePayment({ intent, order, products, merchant: merchantInfo, spent: m.spent, claimedAmount: amount, rail });
  const reasons = evaluation.signals.filter((s) => s.severity !== 'info');
  audit('shield', 'payment.verdict', { order_id, verdict: evaluation.verdict, risk: evaluation.risk, score: evaluation.score, signals: evaluation.signals }, intent.id);

  let payment = store.createPayment({
    intent_id: intent.id, order_id, merchant_id: order?.merchant_id, verdict: evaluation.verdict, risk: evaluation.risk, score: evaluation.score,
    signals: evaluation.signals, status: evaluation.verdict === 'BLOCK' ? 'BLOCKED' : 'CREATED', rail, amount: order?.total ?? amount,
    items: order?.items ?? [], justification,
  });

  if (evaluation.verdict === 'BLOCK') return res.json(agentView(payment));

  // Settle by risk: ALLOW → pay now; HOLD → reserve funds (preAuth), capture only after human approval.
  try {
    const cart = createCartMandate(intent, order);
    const r = rails[rail];
    if (!r) throw new Error(`rail ${rail} not available`);
    const params = { amount: order.total, reference: payment.id, description: `Mandati ${order.id}` };
    const rp = evaluation.verdict === 'ALLOW' ? await r.pay(params) : await r.hold(params);
    const pm = evaluation.verdict === 'ALLOW'
      ? createPaymentMandate(cart, { rail, amount: order.total, mode: 'pay', signer: 'shield' })
      : null; // for HOLD the PaymentMandate is signed by the user when they approve
    payment = store.updatePayment(payment.id, {
      status: evaluation.verdict === 'ALLOW' ? 'PROCESSING' : 'AUTHORIZING',
      rail_ref: rp.railRef, rail_status: rp.rawStatus, cart_mandate: cart, payment_mandate: pm,
    });
    audit('shield', evaluation.verdict === 'ALLOW' ? 'payment.created' : 'payment.hold_created',
      { rail, railRef: rp.railRef, rawStatus: rp.rawStatus, amount: order.total, preAuth: evaluation.verdict === 'HOLD', approvalUrl: rp.approvalUrl, cartMandate: cart.id }, payment.id);
  } catch (e) {
    payment = store.updatePayment(payment.id, { status: 'FAILED', error: e.message });
    audit('shield', 'payment.failed', { stage: 'create', error: e.message, rail }, payment.id);
  }
  res.json(agentView(payment));
});

app.get('/api/payments', (_req, res) => res.json(store.listPayments().map((p) => ({ ...agentView(p), signals: p.signals, items: p.items, rail_ref: p.rail_ref }))));

app.get('/api/payments/:id', async (req, res) => {
  const waitMs = Math.min(Number(req.query.wait || 0), 20) * 1000;
  const start = Date.now();
  let p = store.getPayment(req.params.id);
  if (!p) return res.status(404).json({ error: 'payment not found' });
  while (TRANSIENT.includes(p.status) && Date.now() - start < waitMs) {
    await sleep(400);
    p = store.getPayment(req.params.id);
  }
  res.json(agentView(p));
});

// ------------------------------------------------- TBC callback → always verify via GET
app.post('/api/tbc/callback', (req, res) => {
  const payId = req.body?.PaymentId || req.body?.paymentId;
  res.sendStatus(200); // acknowledge first, as TBC expects
  if (!payId) return;
  const p = store.getPaymentByRailRef(payId);
  audit('tbc', 'tbc.callback', { payId, known: Boolean(p) }, p?.id ?? null);
  if (p) verifyPayment(p.id, 'callback').catch((e) => log('verify error', e.message));
});

// Callbacks are hints, verification is authoritative. Also reconcile in the background in case a callback is lost.
setInterval(() => {
  for (const p of store.listPaymentsInStatus(TRANSIENT)) verifyPayment(p.id, 'reconcile').catch(() => {});
}, 4000);

const locks = new Map();
function verifyPayment(pid, source) {
  const prev = locks.get(pid) ?? Promise.resolve();
  const next = prev.then(() => doVerify(pid, source)).catch((e) => log('verify', pid, e.message));
  locks.set(pid, next);
  return next;
}

async function doVerify(pid, source) {
  let p = store.getPayment(pid);
  if (!p || !p.rail_ref) return;
  const rp = await rails[p.rail].status(p.rail_ref);
  if (rp.rawStatus === p.rail_status && !TRANSIENT.includes(p.status)) return;
  const changed = rp.rawStatus !== p.rail_status;
  if (changed || source === 'callback') audit('shield', 'payment.verified', { source, railRef: p.rail_ref, rawStatus: rp.rawStatus, normalized: rp.status, captured: rp.capturedAmount, returned: rp.returnedAmount }, pid);
  p = store.updatePayment(pid, { rail_status: rp.rawStatus });

  if (rp.status === 'SUCCEEDED' && ['PROCESSING', 'CAPTURING'].includes(p.status)) {
    const captured = rp.capturedAmount || p.amount;
    p = store.updatePayment(pid, { status: 'SUCCEEDED', captured, returned: round(p.amount - captured) });
    store.addSpent(p.intent_id, captured);
    const partial = captured < p.amount;
    await merchant.call('mark_order_paid', { order_id: p.order_id, payment_ref: p.id, status: partial ? 'PARTIALLY_PAID' : 'PAID', paid_amount: captured, gateway_token: process.env.MERCHANT_GATEWAY_TOKEN || '' });
    audit('shield', 'payment.succeeded', { captured, returnedToCustomer: round(p.amount - captured), partial }, pid);
  } else if (rp.status === 'AUTHORIZED' && p.status === 'AUTHORIZING') {
    p = store.updatePayment(pid, { status: 'AWAITING_APPROVAL' });
    const reasons = p.signals.filter((s) => s.severity !== 'info').map((s) => s.reason_ka);
    const apr = store.createApproval(pid, reasons);
    audit('shield', 'approval.requested', { approvalId: apr.id, amount: p.amount, reasons, note: 'თანხა დაბლოკილია (preAuth), ჩამოჭრილი არ არის' }, pid);
    notifyApproval(p, apr);
  } else if (rp.status === 'FAILED' && ['PROCESSING', 'AUTHORIZING'].includes(p.status)) {
    store.updatePayment(pid, { status: 'FAILED', error: 'declined by the bank (TBC status Failed)' });
    audit('shield', 'payment.failed', { stage: 'bank', rawStatus: rp.rawStatus }, pid);
  } else if (rp.status === 'REFUNDED' && p.status === 'RELEASING') {
    store.updatePayment(pid, { status: 'CANCELLED', returned: p.amount });
    await merchant.call('mark_order_paid', { order_id: p.order_id, payment_ref: p.id, status: 'CANCELLED', paid_amount: 0, gateway_token: process.env.MERCHANT_GATEWAY_TOKEN || '' });
    audit('shield', 'payment.cancelled', { released: p.amount }, pid);
  } else if (rp.status === 'EXPIRED' && TRANSIENT.includes(p.status)) {
    store.updatePayment(pid, { status: 'EXPIRED' });
    audit('shield', 'payment.expired', {}, pid);
  }
}

// ---------------------------------------------------------------- human approvals (HITL)
function notifyApproval(p, apr) {
  // P1: Telegram inline buttons. The dashboard always shows pending approvals.
  log(`approval needed: ${apr.id} for ${p.id} (${p.amount} GEL)`);
}

app.get('/api/approvals', (req, res) => {
  const list = store.listApprovals(req.query.status).map((a) => ({ ...a, payment: (() => { const p = store.getPayment(a.payment_id); return p && { id: p.id, amount: p.amount, items: p.items, merchant_id: p.merchant_id, status: p.status }; })() }));
  res.json(list);
});

app.post('/api/approvals/:id', async (req, res) => {
  const { decision, items, by = 'dashboard' } = req.body || {};
  const apr = store.getApproval(req.params.id);
  if (!apr) return res.status(404).json({ error: 'approval not found' });
  const p = store.getPayment(apr.payment_id);
  try {
    res.json(await decide(apr, p, decision, items, by));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

export async function decide(apr, p, decision, items, by) {
  if (p.status !== 'AWAITING_APPROVAL') throw new Error(`payment is ${p.status}, not awaiting approval`);
  if (decision === 'approve') {
    const approvedIds = Array.isArray(items) && items.length ? items : p.items.map((i) => i.product_id);
    const lines = p.items.filter((i) => approvedIds.includes(i.product_id));
    if (!lines.length) throw new Error('no items approved; use reject instead');
    const amount = round(lines.reduce((s, l) => s + l.line_total, 0));
    if (!store.decideApproval(apr.id, 'APPROVED', approvedIds, by)) throw new Error('already decided');
    const pm = createPaymentMandate(p.cart_mandate, { rail: p.rail, amount, mode: 'capture', signer: 'user', approvedItems: approvedIds });
    store.updatePayment(p.id, { status: 'CAPTURING', approved_items: approvedIds, payment_mandate: pm });
    audit('user', 'approval.decided', { approvalId: apr.id, decision: 'approve', approvedItems: approvedIds, captureAmount: amount, of: p.amount, by, paymentMandate: pm.id }, p.id);
    await rails[p.rail].capture(p.rail_ref, amount);
    return { ok: true, status: 'CAPTURING', amount };
  }
  if (decision === 'reject') {
    if (!store.decideApproval(apr.id, 'REJECTED', null, by)) throw new Error('already decided');
    store.updatePayment(p.id, { status: 'RELEASING' });
    audit('user', 'approval.decided', { approvalId: apr.id, decision: 'reject', by }, p.id);
    await rails[p.rail].cancel(p.rail_ref);
    return { ok: true, status: 'RELEASING' };
  }
  throw new Error('decision must be approve or reject');
}

// ---------------------------------------------------------------- audit + demo controls
app.get('/api/audit', (req, res) => res.json(listAudit({ since: Number(req.query.since || 0), ref: req.query.ref })));
app.get('/api/audit/verify', (_req, res) => res.json(verifyChain()));

app.post('/api/demo/tbc-next-outcome', async (req, res) => {
  if (config.tbc.mode !== 'mock') return res.status(400).json({ error: 'only available with TBC_MODE=mock' });
  const r = await fetch(`${config.tbc.baseUrl}/mock/next-outcome`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ outcome: req.body?.outcome }) });
  const data = await r.json();
  audit('user', 'demo.tbc_next_outcome', data);
  res.json(data);
});

app.get('/api/info', (_req, res) => res.json({ tbcMode: config.tbc.mode, model: config.model }));
app.get('/payment-return', (_req, res) => res.type('html').send('<meta charset="utf-8"><p>გადახდის გვერდიდან დაბრუნდით. სტატუსს Shield ამოწმებს.</p>'));

// ---------------------------------------------------------------- helpers
function agentView(p) {
  const apr = store.getApprovalByPayment(p.id);
  const hints = {
    BLOCKED: 'გადახდა დაიბლოკა. აუხსენი მომხმარებელს მიზეზი; არ სცადო იგივე კალათის ხელახლა გადახდა.',
    PROCESSING: 'გადახდა მუშავდება. შეამოწმე სტატუსი get_payment_status-ით.',
    AUTHORIZING: 'თანხა იბლოკება (preAuth). მალე საჭირო იქნება მომხმარებლის დასტური.',
    AWAITING_APPROVAL: 'თანხა დაბლოკილია, მაგრამ არ არის ჩამოჭრილი. მომხმარებელმა უნდა დაადასტუროს dashboard-ში ან Telegram-ში.',
    CAPTURING: 'მომხმარებელმა დაადასტურა; თანხა იჭრება.',
    RELEASING: 'მომხმარებელმა უარყო; დაბლოკილი თანხა თავისუფლდება.',
    SUCCEEDED: 'გადახდა წარმატებულია და ბანკთან გადამოწმებულია.',
    FAILED: 'ბანკმა გადახდა უარყო. შესთავაზე მომხმარებელს ალტერნატივა; ავტომატურად არ სცადო ხელახლა.',
    CANCELLED: 'გადახდა გაუქმდა, თანხა მომხმარებელს დაუბრუნდა.',
  };
  return {
    payment_id: p.id, order_id: p.order_id, verdict: p.verdict, risk: p.risk, status: p.status, rail: p.rail,
    amount: p.amount, captured: p.captured, returned: p.returned,
    reasons: (p.signals || []).filter((s) => s.severity !== 'info').map((s) => s.reason_ka),
    approval: apr ? { id: apr.id, status: apr.status, approved_items: apr.decided_items } : null,
    bank_status: p.rail_status, error: p.error, next_step: hints[p.status] ?? null,
  };
}

const round = (n) => Math.round(n * 100) / 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.listen(config.ports.shield, () => log(`Mandati Shield on http://localhost:${config.ports.shield} (TBC mode: ${config.tbc.mode})`));
