#!/usr/bin/env node
// MOCK of TBC E-Commerce (TPay). Simulates the same endpoints, fields, statuses and callbacks as the
// real API so TBCRail runs unchanged against it. Used when TBC sandbox credentials are unavailable.
//
// Simulated payer: in real TPay the customer opens approval_url and pays by card. Here a simulated
// payer "pays" ~1.2s after creation, with an outcome that can be forced for the failure demo:
//   POST /mock/next-outcome {"outcome":"fail"}   → the next payment is declined (status Failed)
//
// ASSUMPTION (not in TBC docs): full /cancel of a pre-authorization (WaitingConfirm) releases the hold
// and ends in status "Returned". The docs only say partial cancel is impossible before completion.
import express from 'express';
import crypto from 'node:crypto';
import { config } from '../config.js';

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

const PORT = config.ports.tbcMock;
const BASE = `http://localhost:${PORT}`;
const payments = new Map();
const tokens = new Set();
let nextOutcome = 'success';

const log = (...a) => console.log('[tbc-mock]', ...a);

function problem(res, status, title, detail) {
  return res.status(status).type('application/problem+json').json({ type: 'about:blank', title, status, detail, systemCode: 'MOCK' });
}

function auth(req, res, next) {
  if (!req.get('apikey')) return problem(res, 401, 'Unauthorized', 'apikey header is required');
  const t = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!tokens.has(t)) return problem(res, 401, 'Unauthorized', 'invalid or missing access token');
  next();
}

function view(p) {
  return {
    payId: p.payId, status: p.status, currency: 'GEL', amount: p.amount,
    confirmedAmount: p.confirmedAmount, returnedAmount: p.returnedAmount,
    links: [
      { uri: `${BASE}/checkout/${p.payId}`, method: 'REDIRECT', rel: 'approval_url' },
      { uri: `${BASE}/v1/tpay/payments/${p.payId}`, method: 'GET', rel: 'self' },
    ],
    transactionId: p.transactionId, preAuth: p.preAuth, paymentMethod: 5,
    merchantPaymentId: p.merchantPaymentId, httpStatusCode: 200, developerMessage: null, userMessage: null,
  };
}

async function sendCallback(p) {
  if (!p.callbackUrl) return;
  try {
    // Like TBC: the callback carries ONLY the payment id; the receiver must verify via GET.
    const r = await fetch(p.callbackUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ PaymentId: p.payId }) });
    log(`callback → ${p.callbackUrl} (${p.payId}, ${p.status}) HTTP ${r.status}`);
  } catch (e) {
    log(`callback failed for ${p.payId}: ${e.message}`);
  }
}

function settleLater(p, fn, ms) {
  setTimeout(async () => { fn(p); await sendCallback(p); }, ms);
}

app.post('/v1/tpay/access-token', (req, res) => {
  if (!req.get('apikey')) return problem(res, 400, 'Bad Request', 'apikey header is required');
  if (!req.body?.client_id || !req.body?.client_secret) return problem(res, 400, 'Bad Request', 'client_id and client_secret are required');
  const t = crypto.randomBytes(16).toString('hex');
  tokens.add(t);
  res.json({ access_token: t, token_type: 'Bearer', expires_in: 86400 });
});

app.post('/v1/tpay/payments', auth, (req, res) => {
  const b = req.body || {};
  if (!b.amount?.currency || !['GEL', 'USD', 'EUR'].includes(b.amount.currency)) return problem(res, 400, 'Bad Request', 'amount.currency is required (GEL, USD, EUR)');
  if (!b.returnurl) return problem(res, 400, 'Bad Request', 'returnurl is required');
  const total = Number(b.amount.total);
  if (!(total > 0)) return problem(res, 400, 'Bad Request', 'amount.total must be > 0');
  if (total > config.tbc.perTransactionLimit) return problem(res, 400, 'Bad Request', `amount exceeds per-transaction limit (${config.tbc.perTransactionLimit} GEL)`);
  if (b.description && b.description.length > 30) return problem(res, 400, 'Bad Request', 'description max length is 30');

  const p = {
    payId: `tpay-${crypto.randomBytes(6).toString('hex')}`,
    status: 'Created', amount: total, confirmedAmount: 0, returnedAmount: 0,
    preAuth: Boolean(b.preAuth), callbackUrl: b.callbackUrl, merchantPaymentId: b.merchantPaymentId,
    transactionId: crypto.randomBytes(8).toString('hex'),
  };
  payments.set(p.payId, p);
  const outcome = nextOutcome;
  nextOutcome = 'success';
  log(`created ${p.payId} ${total} GEL preAuth=${p.preAuth} (simulated payer outcome: ${outcome})`);

  // Simulated payer completes the checkout page.
  setTimeout(() => { p.status = 'Processing'; }, 400);
  settleLater(p, (x) => {
    if (outcome === 'fail') { x.status = 'Failed'; return; }
    if (x.preAuth) { x.status = 'WaitingConfirm'; } else { x.status = 'Succeeded'; x.confirmedAmount = x.amount; }
  }, 1200);

  res.json(view(p));
});

app.get('/v1/tpay/payments/:payId', auth, (req, res) => {
  const p = payments.get(req.params.payId);
  if (!p) return problem(res, 404, 'Not Found', 'payment not found');
  res.json(view(p));
});

app.post('/v1/tpay/payments/:payId/completion', auth, (req, res) => {
  const p = payments.get(req.params.payId);
  if (!p) return problem(res, 404, 'Not Found', 'payment not found');
  if (!p.preAuth || p.status !== 'WaitingConfirm') return problem(res, 400, 'Bad Request', `payment is not awaiting confirmation (status ${p.status})`);
  const amount = req.body?.amount !== undefined ? Number(req.body.amount) : p.amount;
  if (!(amount > 0) || amount > p.amount) return problem(res, 400, 'Bad Request', 'amount should not exceed transaction amount');
  p.status = 'PaymentCompletionProcessing';
  settleLater(p, (x) => {
    x.status = 'Succeeded';
    x.confirmedAmount = amount;
    x.returnedAmount = round(x.amount - amount); // per docs: the difference is returned to the customer automatically
  }, 500);
  log(`completion ${p.payId} amount=${amount}`);
  res.json({ httpStatusCode: 200, developerMessage: null, userMessage: null });
});

app.post('/v1/tpay/payments/:payId/cancel', auth, (req, res) => {
  const p = payments.get(req.params.payId);
  if (!p) return problem(res, 404, 'Not Found', 'payment not found');
  const requested = req.body?.amount !== undefined ? Number(req.body.amount) : undefined;
  if (p.status === 'WaitingConfirm') {
    if (requested !== undefined && requested < p.amount) return problem(res, 400, 'Bad Request', 'partial amount can not be canceled before payment completion');
    p.status = 'CancelPaymentProcessing';
    settleLater(p, (x) => { x.status = 'Returned'; x.returnedAmount = x.amount; }, 500); // ASSUMPTION, see header
  } else if (p.status === 'Succeeded' || p.status === 'PartialReturned') {
    const refundable = round(p.confirmedAmount - p.returnedAmount);
    const amount = requested ?? refundable;
    if (!(amount > 0) || amount > refundable) return problem(res, 400, 'Bad Request', 'amount should not exceed transaction amount');
    p.status = 'CancelPaymentProcessing';
    settleLater(p, (x) => {
      x.returnedAmount = round(x.returnedAmount + amount);
      x.status = x.returnedAmount >= x.confirmedAmount ? 'Returned' : 'PartialReturned';
    }, 500);
  } else {
    return problem(res, 400, 'Bad Request', `payment cannot be cancelled in status ${p.status}`);
  }
  log(`cancel ${p.payId} amount=${requested ?? 'full'}`);
  res.json({ httpStatusCode: 200, developerMessage: null, userMessage: null });
});

// --- MOCK-only controls (not part of TBC API) ---
app.post('/mock/next-outcome', (req, res) => {
  nextOutcome = req.body?.outcome === 'fail' ? 'fail' : 'success';
  log(`next payment outcome set to: ${nextOutcome}`);
  res.json({ nextOutcome });
});
app.get('/mock/state', (_req, res) => res.json({ nextOutcome, payments: [...payments.values()].map(view) }));
app.get('/checkout/:payId', (req, res) => {
  const p = payments.get(req.params.payId);
  res.type('html').send(`<!doctype html><meta charset="utf-8"><title>TBC mock checkout</title><body style="font-family:sans-serif;padding:40px"><h2>TBC TPay — MOCK checkout</h2><p>Payment ${req.params.payId}: <b>${p?.status ?? 'unknown'}</b></p><p>This is a local simulation, not a real bank page.</p></body>`);
});

const round = (n) => Math.round(n * 100) / 100;

app.listen(PORT, () => log(`TBC TPay MOCK listening on ${BASE}`));
