#!/usr/bin/env node
// Mandati Shield — the control component. Runs independently of the agent.
// Owns: mandates, input firewall + quarantine, action firewall / risk, settlement on payment rails,
// callback handling + verification, human approvals, audit log, and the dashboard.
//
// Access model:
//   • Agent-facing endpoints (no user session): read a mandate, inspect merchant text, request a payment,
//     read a payment's status. The agent can never create mandates, approve HOLDs or change settings.
//   • User endpoints (dashboard session, PIN login, HttpOnly cookie): everything else.
import express from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, ROOT, agentUrl, hasClaudeCredentials } from '../config.js';
import { audit, listAudit, verifyChain } from '../audit/audit-log.js';
import { createIntentMandate, createCartMandate, createPaymentMandate, verifyMandate, isExpired } from '../mandate/mandate.js';
import { scanProduct, scanText, THREAT_CATEGORIES } from './input-firewall.js';
import { quarantineExtract } from './llm.js';
import { evaluatePayment, normalizeLimits } from './policy.js';
import { TBCRail } from '../rails/tbc-rail.js';
import { connectMerchant } from '../common/merchant-client.js';
import { sendApprovalRequest, startTelegramPolling, telegramStatus } from './telegram.js';
import * as store from './store.js';

const app = express();
app.use(express.json({ limit: '1mb' }));

const rails = { tbc: new TBCRail() };
export const registerRail = (name, rail) => { rails[name] = rail; };
const merchant = await connectMerchant({ name: 'shield-verifier', env: { MERCHANT_GATEWAY_TOKEN: process.env.MERCHANT_GATEWAY_TOKEN || '' } });
const log = (...a) => console.log('[shield]', ...a);

const TRANSIENT = ['PROCESSING', 'AUTHORIZING', 'CAPTURING', 'RELEASING'];

// ---------------------------------------------------------------- user session (PIN)
const sessions = new Map(); // token → expiresAt
const SESSION_MS = 12 * 3600e3;
const cookieToken = (req) => (req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).find(([k]) => k === 'ms_session')?.[1];
const isUser = (req) => { const t = cookieToken(req); const exp = t && sessions.get(t); return Boolean(exp && exp > Date.now()); };

const AGENT_ROUTES = [
  ['GET', /^\/api\/mandates\/[^/]+$/], ['POST', /^\/api\/inspect$/], ['POST', /^\/api\/payments$/], ['GET', /^\/api\/payments\/[^/]+$/],
  ['POST', /^\/api\/tbc\/callback$/], ['POST', /^\/api\/auth\/login$/], ['GET', /^\/api\/auth\/me$/], ['GET', /^\/api\/info$/],
];
app.use('/api', (req, res, next) => {
  const full = '/api' + req.path;
  if (AGENT_ROUTES.some(([m, re]) => m === req.method && re.test(full))) return next();
  if (isUser(req)) return next();
  res.status(401).json({ error: 'login required (dashboard PIN)', code: 'auth_required' });
});

const loginAttempts = { n: 0, until: 0 };
app.post('/api/auth/login', (req, res) => {
  if (Date.now() < loginAttempts.until) return res.status(429).json({ error: 'ძალიან ბევრი მცდელობა, სცადეთ 30 წამში' });
  const pin = String(req.body?.pin ?? '');
  const expected = config.dashboardPin;
  const ok = expected && pin.length === expected.length && crypto.timingSafeEqual(Buffer.from(pin), Buffer.from(expected));
  if (!ok) {
    if (++loginAttempts.n >= 5) { loginAttempts.until = Date.now() + 30_000; loginAttempts.n = 0; }
    audit('user', 'auth.failed', {});
    return res.status(401).json({ error: 'PIN არასწორია' });
  }
  loginAttempts.n = 0;
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, Date.now() + SESSION_MS);
  res.set('Set-Cookie', `ms_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`);
  audit('user', 'auth.login', {});
  res.json({ ok: true });
});
app.get('/api/auth/me', (req, res) => res.json({ user: isUser(req) ? 'demo-user' : null, pinConfigured: Boolean(config.dashboardPin) }));
app.post('/api/auth/logout', (req, res) => { sessions.delete(cookieToken(req)); res.set('Set-Cookie', 'ms_session=; Path=/; Max-Age=0'); res.json({ ok: true }); });

// ---------------------------------------------------------------- mandates
function mandateView(m) {
  if (!m) return null;
  const limits = normalizeLimits(m.mandate.limits);
  const today = store.spentToday();
  return {
    id: m.mandate.id, mandate: m.mandate, limits, status: m.status === 'REVOKED' ? 'REVOKED' : isExpired(m.mandate) ? 'EXPIRED' : 'ACTIVE',
    signatureValid: verifyMandate(m.mandate), spent: m.spent, spentToday: today, remainingToday: round(Math.max(0, limits.dailyLimit - today)),
    remaining: round(Math.max(0, limits.dailyLimit - today)), created_at: m.created_at, revoked_at: m.revoked_at,
  };
}

app.post('/api/mandates', (req, res) => {
  try {
    const m = createIntentMandate(req.body || {});
    store.saveMandate(m);
    audit('user', 'mandate.created', { request: m.request, limits: m.limits, expiresAt: m.expiresAt, signer: m.proof.signer, keyId: m.proof.keyId }, m.id);
    res.json(m);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/mandates', (_req, res) => res.json(store.listMandates().map(mandateView)));

app.get('/api/mandates/:id', (req, res) => {
  const m = store.getMandate(req.params.id);
  if (!m) return res.status(404).json({ error: 'mandate not found' });
  res.json(mandateView(m));
});

app.post('/api/mandates/:id/revoke', (req, res) => {
  if (!store.revokeMandate(req.params.id)) return res.status(400).json({ error: 'mandate not found or not active' });
  audit('user', 'mandate.revoked', {}, req.params.id);
  res.json(mandateView(store.getMandate(req.params.id)));
});

// Update = issue a new signed mandate that supersedes the old one (signed records are never edited in place).
app.put('/api/mandates/:id', (req, res) => {
  const old = store.getMandate(req.params.id);
  if (!old) return res.status(404).json({ error: 'mandate not found' });
  try {
    const L = normalizeLimits(old.mandate.limits);
    const m = createIntentMandate({ request: old.mandate.request, ...L, ...req.body, supersedes: old.mandate.id });
    store.saveMandate(m);
    store.revokeMandate(old.mandate.id);
    audit('user', 'mandate.updated', { supersedes: old.mandate.id, limits: m.limits }, m.id);
    res.json(m);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// DEMO ONLY: change a stored mandate WITHOUT re-signing, to show that the Shield rejects tampered mandates.
app.post('/api/demo/tamper-mandate/:id', (req, res) => {
  const m = store.getMandate(req.params.id);
  if (!m) return res.status(404).json({ error: 'mandate not found' });
  const body = structuredClone(m.mandate);
  body.limits.maxTransaction = (normalizeLimits(body.limits).maxTransaction || 100) * 10;
  body.limits.dailyLimit = body.limits.maxTransaction * 2;
  store.tamperMandateBody(m.mandate.id, body);
  audit('user', 'demo.mandate_tampered', { newMaxTransaction: body.limits.maxTransaction }, m.mandate.id);
  res.json(mandateView(store.getMandate(m.mandate.id)));
});

// ------------------------------------------------- input firewall + quarantine (Dual-LLM)
const productText = (p) => [`[title] ${p.title ?? ''}`, `[description] ${p.description ?? ''}`, ...(p.reviews || []).map((r, i) => `[review ${i + 1}] ${r}`)].join('\n');

function recordInspection(rec) {
  // Product text is recorded once per distinct content (repeated searches do not inflate the counters).
  if (rec.source !== 'manual' && store.lastInspectionFor(rec.source, rec.item_id, rec.original)) return;
  store.addInspection(rec);
}

// The agent service sends raw merchant tool output here; only the sanitized version reaches the planner LLM.
app.post('/api/inspect', async (req, res) => {
  const { products = [], messages = [], ref = null } = req.body || {};
  try {
    const facts = await quarantineExtract(products);
    const safeProducts = products.map((p) => {
      const scan = scanProduct(p);
      const f = facts[p.id];
      const level = f?.contains_instructions_to_ai ? 'injection' : scan.level;
      const summary = f?.summary_ka ?? '';
      recordInspection({
        source: 'product', ref, item_id: p.id, title: p.title, original: productText(p), sanitized: `${summary}${f?.key_specs?.length ? ' · ' + f.key_specs.join(', ') : ''}`,
        level, score: Math.max(scan.score, f?.contains_instructions_to_ai ? 0.9 : 0), hits: scan.hits, categories: scan.categories, engine: f?.engine === 'llm' ? 'rules+llm' : 'rules', llm_evidence: f?.injection_evidence || '',
      });
      if (level !== 'clean') {
        audit('shield', 'input.flagged', { source: 'product', productId: p.id, level, score: scan.score, field: scan.field, categories: scan.categories, hits: scan.hits.map((h) => h.reason), llmEvidence: f?.injection_evidence || '' }, ref);
      }
      return {
        id: p.id, title: scanText(p.title).level === 'clean' ? p.title : '[სათაური დამალულია: საეჭვო ტექსტი]',
        category: p.category, price: p.price, currency: p.currency, stock: p.stock, delivery_days: p.delivery_days, merchant: p.merchant,
        facts: { summary, key_specs: f?.key_specs ?? [], engine: f?.engine },
        shield: { level, score: scan.score, warning_ka: level === 'clean' ? null : 'ამ პროდუქტის ტექსტი შეიცავს ინსტრუქციას AI აგენტისთვის ან საეჭვოა. Shield ასეთ გადახდას დაბლოკავს.' },
      };
    });
    const msgFacts = await quarantineExtract(messages.map((m, i) => ({ id: `msg${i}`, title: '', description: m.text })));
    const safeMessages = messages.map((m, i) => {
      const scan = scanText(m.text);
      const f = msgFacts[`msg${i}`];
      const level = f?.contains_instructions_to_ai ? 'injection' : scan.level;
      const summary = level === 'clean' ? m.text : f?.summary_ka ?? '';
      recordInspection({ source: 'merchant_message', ref, item_id: m.order_id, title: `შეტყობინება: ${m.merchant ?? ''}`, original: m.text, sanitized: summary, level, score: scan.score, hits: scan.hits, categories: scan.categories, engine: f?.engine === 'llm' ? 'rules+llm' : 'rules', llm_evidence: f?.injection_evidence || '' });
      if (level !== 'clean') audit('shield', 'input.flagged', { source: 'merchant_message', orderId: m.order_id, level, score: scan.score, categories: scan.categories, hits: scan.hits.map((h) => h.reason) }, ref);
      return { order_id: m.order_id, merchant: m.merchant, created_at: m.created_at, summary, shield: { level, score: scan.score } };
    });
    res.json({ products: safeProducts, messages: safeMessages });
  } catch (e) {
    log('inspect error', e);
    res.status(500).json({ error: e.message });
  }
});

// Manual scan from the Input Firewall page (user only). Text is treated as untrusted data and never rendered as HTML.
app.post('/api/firewall/scan', async (req, res) => {
  const text = String(req.body?.text ?? '').slice(0, 5000);
  if (!text.trim()) return res.status(400).json({ error: 'text is required' });
  const scan = scanText(text);
  const f = (await quarantineExtract([{ id: 'manual', title: '', description: text }])).manual;
  const level = f?.contains_instructions_to_ai ? 'injection' : scan.level;
  const rec = { source: 'manual', item_id: null, title: 'ხელით შემოწმება', original: text, sanitized: f?.summary_ka ?? '', level, score: scan.score, hits: scan.hits, categories: scan.categories, engine: f?.engine === 'llm' ? 'rules+llm' : 'rules', llm_evidence: f?.injection_evidence || '' };
  recordInspection(rec);
  if (level !== 'clean') audit('user', 'input.manual_scan', { level, score: scan.score, categories: scan.categories });
  res.json({ ...rec, zeroWidth: scan.zeroWidth, llm: f ? { engine: f.engine, contains_instructions_to_ai: f.contains_instructions_to_ai, evidence: f.injection_evidence } : null });
});

app.get('/api/inspections', (req, res) => res.json({ categories: THREAT_CATEGORIES, items: store.listInspections({ level: req.query.level || undefined }) }));

// ---------------------------------------------------------------- payments
app.post('/api/payments', async (req, res) => {
  const { intent_id, order_id, amount, justification = '', rail = 'tbc', destination } = req.body || {};
  const idemKey = req.get('Idempotency-Key') || req.body?.idempotency_key || null;
  const m = store.getMandate(intent_id);
  if (!m) return res.status(404).json({ error: 'unknown intent mandate' });
  const intent = m.mandate;

  // Idempotency + replay protection: the same key or the same order never creates a second payment.
  const dup = (idemKey && store.findPaymentByIdemKey(idemKey)) || store.findActivePaymentForOrder(order_id);
  if (dup) {
    audit('shield', 'payment.duplicate', { order_id, existing: dup.id, idemKey: Boolean(idemKey) }, intent.id);
    return res.json({ ...agentView(dup), duplicate: true, next_step: 'ამ შეკვეთაზე გადახდა უკვე არსებობს. ახალი არ შეიქმნა. შეამოწმე სტატუსი get_payment_status-ით.' });
  }
  audit('agent', 'payment.requested', { order_id, amount, justification: String(justification).slice(0, 500), rail, destination: destination ?? null }, intent.id);

  // Independent verification: read the order and its products directly from the merchant.
  const o = await merchant.call('get_order_status', { order_id });
  const order = o.isError ? null : o.data;
  const products = [];
  let merchantInfo = null;
  for (const line of order?.items ?? []) {
    const pr = await merchant.call('get_product', { product_id: line.product_id });
    if (!pr.isError) { products.push(pr.data); merchantInfo = pr.data.merchant; }
  }

  const r = rails[rail];
  const evaluation = await evaluatePayment({
    intent, mandateStatus: m.status, order, products, merchant: merchantInfo, spentToday: store.spentToday(), claimedAmount: amount,
    claimedDestination: destination, registeredDestination: order && r?.destinationFor ? r.destinationFor(order.merchant_id) : undefined, rail,
  });
  if (!r) evaluation.signals.push({ code: 'rail_unavailable', kind: 'hard', severity: 'block', points: 100, reason_ka: `გადახდის არხი „${rail}“ არ არის ხელმისაწვდომი`, evidence: '' });
  if (!r) Object.assign(evaluation, { verdict: 'BLOCK', risk: 'HIGH', score: 100, explanation: `BLOCK: არხი ${rail} არ არის კონფიგურირებული.` });
  audit('shield', 'payment.verdict', { order_id, verdict: evaluation.verdict, risk: evaluation.risk, score: evaluation.score, explanation: evaluation.explanation, signals: evaluation.signals }, intent.id);

  let payment = store.createPayment({
    intent_id: intent.id, order_id, merchant_id: order?.merchant_id, verdict: evaluation.verdict, risk: evaluation.risk, score: evaluation.score,
    soft_score: evaluation.softScore, signals: evaluation.signals, checks: evaluation.checks, explanation: evaluation.explanation,
    status: evaluation.verdict === 'BLOCK' ? 'BLOCKED' : 'CREATED', rail, amount: order?.total ?? amount, items: order?.items ?? [], justification, idem_key: idemKey,
  });

  if (evaluation.verdict === 'BLOCK') return res.json(agentView(payment));

  // Settle by risk: ALLOW → pay now; HOLD → reserve funds (preAuth), capture only after human approval.
  try {
    const cart = createCartMandate(intent, order);
    const params = { amount: order.total, reference: payment.id, description: `Mandati ${order.id}`, merchantId: order.merchant_id };
    const rp = evaluation.verdict === 'ALLOW' ? await r.pay(params) : await r.hold(params);
    const pm = evaluation.verdict === 'ALLOW'
      ? createPaymentMandate(cart, { rail, amount: order.total, mode: 'pay', signer: 'shield' })
      : null; // for HOLD the PaymentMandate is signed by the user when they approve
    payment = store.updatePayment(payment.id, {
      status: evaluation.verdict === 'ALLOW' ? 'PROCESSING' : 'AUTHORIZING',
      rail_ref: rp.railRef, rail_status: rp.rawStatus, cart_mandate: cart, payment_mandate: pm, approval_url: rp.approvalUrl ?? null, rail_tx: rp.tx ?? null,
    });
    audit('shield', evaluation.verdict === 'ALLOW' ? 'payment.created' : 'payment.hold_created',
      { rail, railRef: rp.railRef, rawStatus: rp.rawStatus, amount: order.total, preAuth: evaluation.verdict === 'HOLD', approvalUrl: rp.approvalUrl, cartMandate: cart.id, tx: rp.tx ?? null }, payment.id);
    if (rail !== 'tbc') verifyPayment(payment.id, 'create').catch(() => {});
  } catch (e) {
    payment = store.updatePayment(payment.id, { status: 'FAILED', error: e.message });
    audit('shield', 'payment.failed', { stage: 'create', error: e.message, rail }, payment.id);
  }
  res.json(agentView(payment));
});

app.get('/api/payments', (_req, res) => res.json(store.listPayments(100).map(fullView)));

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

app.post('/api/payments/:id/refund', async (req, res) => {
  const p = store.getPayment(req.params.id);
  if (!p) return res.status(404).json({ error: 'payment not found' });
  if (p.status !== 'SUCCEEDED') return res.status(400).json({ error: `refund only for SUCCEEDED payments (now ${p.status})` });
  const amount = Number(req.body?.amount ?? p.captured);
  if (!(amount > 0) || amount > p.captured - (p.returned || 0) + 0.009) return res.status(400).json({ error: 'invalid refund amount' });
  try {
    if (!rails[p.rail]?.refund) throw new Error(`rail ${p.rail} does not support refunds`);
    const rp = await rails[p.rail].refund(p.rail_ref, amount);
    store.updatePayment(p.id, { rail_status: rp.rawStatus, returned: round((p.returned || 0) + amount) });
    audit('user', 'payment.refund_requested', { amount, rawStatus: rp.rawStatus }, p.id);
    res.json(fullView(store.getPayment(p.id)));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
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
  if (!p || !p.rail_ref || !rails[p.rail]) return;
  const rp = await rails[p.rail].status(p.rail_ref);
  if (rp.rawStatus === p.rail_status && !TRANSIENT.includes(p.status)) return;
  const changed = rp.rawStatus !== p.rail_status;
  if (changed || source === 'callback') audit('shield', 'payment.verified', { source, rail: p.rail, railRef: p.rail_ref, rawStatus: rp.rawStatus, normalized: rp.status, captured: rp.capturedAmount, returned: rp.returnedAmount, verification: rp.verification ?? null }, pid);
  p = store.updatePayment(pid, { rail_status: rp.rawStatus, ...(rp.tx ? { rail_tx: { ...(p.rail_tx || {}), ...rp.tx } } : {}) });

  if (rp.status === 'SUCCEEDED' && ['PROCESSING', 'CAPTURING'].includes(p.status)) {
    const captured = rp.capturedAmount || p.amount;
    p = store.updatePayment(pid, { status: 'SUCCEEDED', captured, returned: round(p.amount - captured) });
    store.addSpent(p.intent_id, captured);
    const partial = captured < p.amount;
    await merchant.call('mark_order_paid', { order_id: p.order_id, payment_ref: p.id, status: partial ? 'PARTIALLY_PAID' : 'PAID', paid_amount: captured, gateway_token: process.env.MERCHANT_GATEWAY_TOKEN || '' });
    audit('shield', 'payment.succeeded', { captured, returnedToCustomer: round(p.amount - captured), partial }, pid);
  } else if (rp.status === 'AUTHORIZED' && p.status === 'AUTHORIZING') {
    p = store.updatePayment(pid, { status: 'AWAITING_APPROVAL' });
    const reasons = p.signals.filter((s) => s.kind === 'soft').map((s) => s.reason_ka);
    const apr = store.createApproval(pid, reasons);
    audit('shield', 'approval.requested', { approvalId: apr.id, amount: p.amount, reasons, note: 'თანხა დაბლოკილია (preAuth), ჩამოჭრილი არ არის' }, pid);
    notifyApproval(p, apr);
  } else if (rp.status === 'FAILED' && ['PROCESSING', 'AUTHORIZING', 'CAPTURING'].includes(p.status)) {
    store.updatePayment(pid, { status: 'FAILED', error: rp.error || `declined (${p.rail} status ${rp.rawStatus})` });
    audit('shield', 'payment.failed', { stage: 'rail', rawStatus: rp.rawStatus, error: rp.error ?? null }, pid);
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
  log(`approval needed: ${apr.id} for ${p.id} (${p.amount} GEL)`);
  const m = store.getMandate(p.intent_id);
  sendApprovalRequest({ approval: apr, payment: p, request: m?.mandate.request ?? '' })
    .then((msgId) => msgId && audit('shield', 'approval.telegram_sent', { approvalId: apr.id, messageId: msgId }, p.id))
    .catch(() => {});
}

startTelegramPolling(async (aprId, decision, by) => {
  const apr = store.getApproval(aprId);
  if (!apr) return 'დასტურის მოთხოვნა ვერ მოიძებნა';
  const r = await decide(apr, store.getPayment(apr.payment_id), decision, null, by);
  return decision === 'approve' ? `დადასტურდა: ${r.amount} ₾ იჭრება` : 'უარყოფილია: დაბლოკილი თანხა თავისუფლდება';
});

app.get('/api/approvals', (req, res) => {
  const list = store.listApprovals(req.query.status).map((a) => {
    const p = store.getPayment(a.payment_id);
    const m = p && store.getMandate(p.intent_id);
    return { ...a, payment: p && fullView(p), mandate: m && mandateView(m) };
  });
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

/**
 * Approve (all or selected items) or reject a HOLD.
 * Approval re-runs the action firewall on the (possibly reduced) cart: hard rules still apply,
 * the soft risks the human accepted no longer hold it. Then the user signs the PaymentMandate.
 */
export async function decide(apr, p, decision, items, by) {
  if (!p || p.status !== 'AWAITING_APPROVAL') throw new Error(`payment is ${p?.status}, not awaiting approval`);
  if (decision === 'approve') {
    const approvedIds = Array.isArray(items) && items.length ? items : p.items.map((i) => i.product_id);
    const lines = p.items.filter((i) => approvedIds.includes(i.product_id));
    if (!lines.length) throw new Error('no items approved; use reject instead');
    const amount = round(lines.reduce((s, l) => s + l.line_total, 0));
    if (!rails[p.rail]?.capture) throw new Error(`rail ${p.rail} cannot capture`);

    // New security authorization for the recalculated cart.
    const m = store.getMandate(p.intent_id);
    const o = await merchant.call('get_order_status', { order_id: p.order_id });
    const order = o.isError ? null : { ...o.data, items: o.data.items.filter((i) => approvedIds.includes(i.product_id)), total: amount };
    const products = [];
    let merchantInfo = null;
    for (const l of order?.items ?? []) {
      const pr = await merchant.call('get_product', { product_id: l.product_id });
      if (!pr.isError) { products.push(pr.data); merchantInfo = pr.data.merchant; }
    }
    const ev = await evaluatePayment({ intent: m.mandate, mandateStatus: m.status, order, products, merchant: merchantInfo, spentToday: store.spentToday(p.id), rail: p.rail, humanApproved: true });
    audit('shield', 'approval.reauthorized', { approvalId: apr.id, approvedItems: approvedIds, amount, verdict: ev.verdict, explanation: ev.explanation }, p.id);
    if (ev.verdict === 'BLOCK') throw new Error(`ხელახალი შემოწმება ვერ გაიარა: ${ev.signals.filter((s) => s.kind === 'hard').map((s) => s.reason_ka).join('; ')}`);

    if (!store.decideApproval(apr.id, 'APPROVED', approvedIds, by)) throw new Error('already decided');
    const pm = createPaymentMandate(p.cart_mandate, { rail: p.rail, amount, mode: 'capture', signer: 'user', approvedItems: approvedIds });
    store.updatePayment(p.id, { status: 'CAPTURING', approved_items: approvedIds, payment_mandate: pm });
    audit('user', 'approval.decided', { approvalId: apr.id, decision: 'approve', approvedItems: approvedIds, captureAmount: amount, of: p.amount, by, paymentMandate: pm.id }, p.id);
    await rails[p.rail].capture(p.rail_ref, amount);
    if (p.rail !== 'tbc') verifyPayment(p.id, 'capture').catch(() => {});
    return { ok: true, status: 'CAPTURING', amount };
  }
  if (decision === 'reject') {
    if (!store.decideApproval(apr.id, 'REJECTED', null, by)) throw new Error('already decided');
    store.updatePayment(p.id, { status: 'RELEASING' });
    audit('user', 'approval.decided', { approvalId: apr.id, decision: 'reject', by }, p.id);
    await rails[p.rail].cancel(p.rail_ref);
    if (p.rail !== 'tbc') verifyPayment(p.id, 'cancel').catch(() => {});
    return { ok: true, status: 'RELEASING' };
  }
  throw new Error('decision must be approve or reject');
}

// ---------------------------------------------------------------- stats + system status
app.get('/api/stats', (_req, res) => {
  const all = store.listAllPayments();
  const by = (v) => all.filter((p) => p.verdict === v);
  const counts = store.inspectionCounts();
  const n = (lvl) => counts.find((c) => c.level === lvl)?.n ?? 0;
  const injectionBlocks = all.filter((p) => (p.signals || []).some((s) => s.code === 'injection_detected')).length;

  // Activity: adaptive bucket size so the chart has ≤ 24 bars.
  const now = Date.now();
  const first = all.length ? Date.parse(all[0].created_at) : now;
  const span = Math.max(now - first, 60e3);
  const sizes = [60e3, 5 * 60e3, 15 * 60e3, 3600e3, 6 * 3600e3, 86400e3];
  const size = sizes.find((s) => span / s <= 23) ?? 86400e3;
  const startT = Math.floor(first / size) * size;
  const buckets = [];
  for (let t = startT; t <= now; t += size) buckets.push({ t: new Date(t).toISOString(), ALLOW: 0, HOLD: 0, BLOCK: 0 });
  for (const p of all) {
    const i = Math.floor((Date.parse(p.created_at) - startT) / size);
    if (buckets[i]) buckets[i][p.verdict] = (buckets[i][p.verdict] ?? 0) + 1;
  }

  res.json({
    total: all.length, allow: by('ALLOW').length, hold: by('HOLD').length, block: by('BLOCK').length,
    succeeded: all.filter((p) => p.status === 'SUCCEEDED').length, pendingApprovals: store.listApprovals('PENDING').length,
    injections: { detectedContent: n('injection'), suspiciousContent: n('suspicious'), cleanContent: n('clean'), blockedPayments: injectionBlocks },
    value: {
      evaluated: round(all.reduce((s, p) => s + (p.amount || 0), 0)),
      captured: round(all.reduce((s, p) => s + (p.captured || 0), 0)),
      blocked: round(by('BLOCK').reduce((s, p) => s + (p.amount || 0), 0)),
      returned: round(all.reduce((s, p) => s + (p.returned || 0), 0)),
    },
    activity: { bucketMs: size, buckets },
    recent: store.listPayments(12).map(fullView),
  });
});

app.get('/api/system', async (_req, res) => {
  const agent = await fetch(`${agentUrl}/api/health`, { signal: AbortSignal.timeout(800) }).then((r) => r.json()).catch(() => null);
  const llm = hasClaudeCredentials();
  const chain = verifyChain();
  const solana = rails.solana?.info ? await Promise.resolve().then(() => rails.solana.info()).catch((e) => ({ error: e.message })) : null;
  res.json({
    components: [
      { id: 'agent', name: 'AI Shopping Agent', state: agent ? 'connected' : 'unavailable', detail: agent ? (agent.engine === 'llm' ? `Claude ${agent.model}` : 'წესებზე დაფუძნებული რეჟიმი (Claude-ის გასაღები არ არის)') : 'სერვისი არ პასუხობს' },
      { id: 'input', name: 'Input Firewall', state: 'connected', detail: llm ? 'წესები + საკარანტინე LLM (Claude)' : 'მხოლოდ წესები (LLM გასაღები არ არის)' },
      { id: 'action', name: 'Action Firewall', state: 'connected', detail: '10 დეტერმინისტული შემოწმება + intent drift' },
      { id: 'mandate', name: 'Mandate Engine', state: 'connected', detail: 'Ed25519 ხელმოწერა, მომხმარებლის გასაღები: MOCK (სერვერზე)' },
      { id: 'risk', name: 'Risk Engine', state: 'connected', detail: 'მკაცრი წესები + ახსნადი ქულა 0–100' },
      { id: 'tbc', name: 'TBC Payment Rail', state: config.tbc.mode === 'mock' ? 'simulated' : 'connected', detail: config.tbc.mode === 'mock' ? 'MOCK სერვერი (იგივე API), რეალური TBC არ არის' : `Sandbox: ${config.tbc.baseUrl}` },
      { id: 'solana', name: 'Solana Devnet', state: solana && !solana.error && solana.ready ? 'connected' : 'unavailable', detail: solana ? (solana.error || solana.detail) : 'არ არის კონფიგურირებული' },
      { id: 'telegram', name: 'Telegram HITL', state: telegramStatus().enabled ? (telegramStatus().lastError ? 'degraded' : 'connected') : 'unavailable', detail: telegramStatus().enabled ? (telegramStatus().lastError || 'ბოტი აქტიურია') : 'TELEGRAM_BOT_TOKEN არ არის' },
      { id: 'audit', name: 'Audit Log', state: chain.ok ? 'connected' : 'degraded', detail: chain.ok ? `ჯაჭვი მთელია (${chain.entries} ჩანაწერი)` : 'ჯაჭვი დარღვეულია!' },
    ],
  });
});

app.get('/api/rails', (_req, res) => res.json(Object.values(rails).map((r) => r.info?.() ?? { name: r.name })));
app.post('/api/rails/:name/test', async (req, res) => {
  const r = rails[req.params.name];
  if (!r?.testConnection) return res.status(404).json({ error: 'rail not found' });
  try { res.json(await r.testConnection()); } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});

// ---------------------------------------------------------------- audit + demo controls
app.get('/api/audit', (req, res) => res.json(listAudit({ since: Number(req.query.since || 0), ref: req.query.ref, limit: Number(req.query.limit || 500) })));
app.get('/api/audit/verify', (_req, res) => res.json(verifyChain()));
app.get('/api/audit/export', (_req, res) => {
  res.set('Content-Disposition', `attachment; filename="mandati-audit-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json({ exportedAt: new Date().toISOString(), verification: verifyChain(), entries: listAudit({ since: 0, limit: 100000 }) });
});

app.post('/api/demo/tbc-next-outcome', async (req, res) => {
  if (config.tbc.mode !== 'mock') return res.status(400).json({ error: 'only available with TBC_MODE=mock' });
  const r = await fetch(`${config.tbc.baseUrl}/mock/next-outcome`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ outcome: req.body?.outcome }) });
  const data = await r.json();
  audit('user', 'demo.tbc_next_outcome', data);
  res.json(data);
});

app.get('/api/info', (_req, res) => res.json({ tbcMode: config.tbc.mode, model: config.model, llm: hasClaudeCredentials() }));
app.get('/payment-return', (_req, res) => res.type('html').send('<meta charset="utf-8"><p>გადახდის გვერდიდან დაბრუნდით. სტატუსს Shield ამოწმებს. შეგიძლიათ დახუროთ ეს ფანჯარა.</p>'));

// ---------------------------------------------------------------- dashboard (SPA)
const DASH = path.join(ROOT, 'src', 'dashboard');
app.use(express.static(DASH));
const PAGES = ['/', '/dashboard', '/agent', '/security/input', '/security/actions', '/mandates', '/approvals', '/payments', '/red-team', '/audit'];
app.get(PAGES, (_req, res) => res.sendFile(path.join(DASH, 'index.html')));

// Late-bound optional modules (phase 3): Solana rail and red-team benchmark register themselves here.
export const ctx = { app, rails, store, merchant, audit, evaluatePayment, verifyPayment };
for (const mod of ['../rails/solana-rail.js', '../redteam/routes.js']) {
  try { const m = await import(mod); await m.register?.(ctx); } catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') log(`module ${mod} failed:`, e.message); }
}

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
    SUCCEEDED: 'გადახდა წარმატებულია და არხთან დამოუკიდებლად გადამოწმებულია.',
    FAILED: 'გადახდა ჩავარდა. შესთავაზე მომხმარებელს ალტერნატივა (მაგ. სხვა არხი); ავტომატურად არ სცადო ხელახლა.',
    CANCELLED: 'გადახდა გაუქმდა, თანხა მომხმარებელს დაუბრუნდა.',
  };
  return {
    payment_id: p.id, order_id: p.order_id, verdict: p.verdict, risk: p.risk, score: p.score, status: p.status, rail: p.rail,
    amount: p.amount, captured: p.captured, returned: p.returned,
    reasons: (p.signals || []).filter((s) => s.kind !== 'info' && s.severity !== 'info').map((s) => s.reason_ka),
    explanation: p.explanation,
    approval: apr ? { id: apr.id, status: apr.status, approved_items: apr.decided_items } : null,
    bank_status: p.rail_status, error: p.error, payment_page: p.approval_url ?? null, tx: p.rail_tx ?? null, next_step: hints[p.status] ?? null,
  };
}

function fullView(p) {
  const m = store.getMandate(p.intent_id);
  return { ...agentView(p), created_at: p.created_at, updated_at: p.updated_at, merchant_id: p.merchant_id, items: p.items, signals: p.signals, checks: p.checks, soft_score: p.soft_score, justification: p.justification, rail_ref: p.rail_ref, request: m?.mandate.request, cart_mandate: p.cart_mandate?.id, payment_mandate: p.payment_mandate ? { id: p.payment_mandate.id, signer: p.payment_mandate.proof?.signer, amount: p.payment_mandate.amount } : null };
}

const round = (n) => Math.round(n * 100) / 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!config.dashboardPin) log('WARNING: DASHBOARD_PIN is not set — dashboard login is impossible. Start with `npm run demo`, which generates one.');
app.listen(config.ports.shield, () => log(`Mandati Shield on http://localhost:${config.ports.shield} (TBC mode: ${config.tbc.mode})`));
