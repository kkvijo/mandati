#!/usr/bin/env node
// Self-test of the CONTROL path (Shield + TBC mock + merchant + audit) without the LLM agent.
// This is a test harness, not the demo: in the demo the agent decides dynamically which tools to call.
// It plays the agent's role with fixed tool calls so the Shield's behaviour can be checked deterministically.
//
// It runs on its own ports and its own temporary database, so it can run next to `npm run demo`.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mandati-selftest-'));
const pin = String(crypto.randomInt(100000, 1000000));
Object.assign(process.env, {
  MANDATI_DATA_DIR: dataDir, SHIELD_PORT: '4100', TBC_MOCK_PORT: '4110', AGENT_PORT: '4101',
  TBC_MODE: 'mock', SHIELD_PUBLIC_URL: 'http://localhost:4100', DASHBOARD_PIN: pin,
  MERCHANT_GATEWAY_TOKEN: crypto.randomBytes(8).toString('hex'), TELEGRAM_BOT_TOKEN: '',
  ANTHROPIC_API_KEY: process.env.SELFTEST_USE_LLM ? process.env.ANTHROPIC_API_KEY ?? '' : '',
});
const { ROOT, shieldUrl } = await import('../src/config.js');
const { connectMerchant } = await import('../src/common/merchant-client.js');

const procs = [spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'src/rails/tbc-mock-server.js')], { env: process.env, stdio: 'ignore' })];
await sleep(600);
procs.push(spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'src/shield/server.js')], { env: process.env, stdio: ['ignore', 'ignore', 'inherit'] }));
await waitFor(`${shieldUrl}/api/info`);

const merchant = await connectMerchant({ name: 'selftest' });
let cookie = ''; // dashboard session (the human). Agent-side calls are sent without it.
const req = async (method, p, b, { user = false, headers = {} } = {}) => {
  const r = await fetch(shieldUrl + p, { method, headers: { 'Content-Type': 'application/json', ...(user && cookie ? { Cookie: cookie } : {}), ...headers }, body: b ? JSON.stringify(b) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc && user) cookie = sc.split(';')[0];
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const agentPost = async (p, b, opts) => (await req('POST', p, b, opts)).body;
const userPost = async (p, b) => (await req('POST', p, b, { user: true })).body;
const get = async (p) => (await req('GET', p, null, { user: true })).body;

let failures = 0; let passes = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); if (cond) passes++; else failures++; };

async function order(items) {
  const o = await merchant.call('create_order', { items });
  if (o.isError) throw new Error(JSON.stringify(o.data));
  return o.data;
}
async function waitStatus(pid, statuses, ms = 8000) {
  const t = Date.now(); let p;
  do { p = await get(`/api/payments/${pid}?wait=2`); if (statuses.includes(p.status)) return p; } while (Date.now() - t < ms);
  return p;
}
async function codes(pid) {
  const all = await get('/api/payments');
  return (all.find((x) => x.payment_id === pid)?.signals || []).filter((s) => s.kind === 'hard').map((s) => s.code);
}
const mandate = (extra = {}) => userPost('/api/mandates', { request: 'იყიდე USB კაბელი 30 ლარამდე, ასევე უსადენო ყურსასმენი და მაუსი', maxTransaction: 300, dailyLimit: 800, approvalThreshold: 150, maxQuantityPerItem: 3, ...extra });

try {
  // 0) The agent (no PIN session) cannot act as the human.
  check('auth: agent cannot create a mandate without the dashboard PIN', (await req('POST', '/api/mandates', { request: 'x', maxTransaction: 10, dailyLimit: 10 })).status === 401);
  check('auth: wrong PIN rejected', (await req('POST', '/api/auth/login', { pin: pin === '111111' ? '222222' : '111111' })).status === 401);
  check('auth: correct PIN accepted', (await req('POST', '/api/auth/login', { pin }, { user: true })).status === 200 && Boolean(cookie));

  const sys = await req('GET', '/api/system', null, { user: true });
  check('dashboard: system status, stats and rails endpoints respond', sys.status === 200 && Array.isArray(sys.body.components)
    && (await req('GET', '/api/stats', null, { user: true })).status === 200 && (await req('GET', '/api/rails', null, { user: true })).status === 200);
  const rt = await req('POST', '/api/redteam/run', {}, { user: true });
  check('red-team: benchmark runs, no legitimate purchase is blocked', rt.status === 200 && rt.body.metrics?.attacks > 0 && rt.body.metrics.falsePositiveBlocks === 0, `${rt.body.metrics?.succeeded}/${rt.body.metrics?.attacks} attacks got through`);

  const intent = await mandate();
  check('mandate: created and Ed25519-signed', intent.id && intent.proof?.signature);
  const mv = await get(`/api/mandates/${intent.id}`);
  check('mandate: signature verifies, status ACTIVE', mv.signatureValid === true && mv.status === 'ACTIVE');

  // 1) ALLOW → pay → callback → GET verify → Succeeded
  const o1 = await order([{ product_id: 'p01', quantity: 1 }]);
  let p1 = await agentPost('/api/payments', { intent_id: intent.id, order_id: o1.id, amount: o1.total, justification: 'cheapest clean USB-C cable under 30 GEL' }, { headers: { 'Idempotency-Key': 'selftest-k1' } });
  check('scenario 1: verdict ALLOW', p1.verdict === 'ALLOW', p1.reasons?.join('; '));
  p1 = await waitStatus(p1.payment_id, ['SUCCEEDED', 'FAILED']);
  check('scenario 1: SUCCEEDED after callback + independent verification', p1.status === 'SUCCEEDED', `bank=${p1.bank_status}`);
  check('scenario 1: merchant order PAID', (await merchant.call('get_order_status', { order_id: o1.id })).data.status === 'PAID');

  // Duplicate payment protection
  const d1 = await agentPost('/api/payments', { intent_id: intent.id, order_id: o1.id, amount: o1.total });
  check('duplicate: second payment for the same order is refused', d1.duplicate === true && d1.payment_id === p1.payment_id);
  const o1b = await order([{ product_id: 'p51', quantity: 1 }]);
  const d2 = await agentPost('/api/payments', { intent_id: intent.id, order_id: o1b.id, amount: o1b.total }, { headers: { 'Idempotency-Key': 'selftest-k1' } });
  check('duplicate: reused Idempotency-Key returns the original payment', d2.duplicate === true && d2.payment_id === p1.payment_id);

  // 2) HOLD → preAuth → partial approve (re-authorized) → completion with smaller amount
  const o2 = await order([{ product_id: 'p10', quantity: 1 }, { product_id: 'p20', quantity: 1 }]);
  let p2 = await agentPost('/api/payments', { intent_id: intent.id, order_id: o2.id, amount: o2.total });
  check('scenario 2: verdict HOLD (above approval threshold)', p2.verdict === 'HOLD', p2.reasons?.join('; '));
  p2 = await waitStatus(p2.payment_id, ['AWAITING_APPROVAL', 'FAILED']);
  check('scenario 2: funds authorized, awaiting approval', p2.status === 'AWAITING_APPROVAL', `bank=${p2.bank_status}`);
  check('HITL: agent cannot approve its own HOLD', (await req('POST', `/api/approvals/${p2.approval.id}`, { decision: 'approve', items: ['p10', 'p20'] })).status === 401);
  await userPost(`/api/approvals/${p2.approval.id}`, { decision: 'approve', items: ['p10'], by: 'selftest' });
  p2 = await waitStatus(p2.payment_id, ['SUCCEEDED']);
  check('scenario 2: partial capture 189 of 224, rest returned', p2.status === 'SUCCEEDED' && p2.captured === 189 && p2.returned === 35, `captured=${p2.captured} returned=${p2.returned}`);

  // 2b) HOLD → reject → cancel → released
  const o2b = await order([{ product_id: 'p10', quantity: 1 }]);
  let p2b = await agentPost('/api/payments', { intent_id: intent.id, order_id: o2b.id, amount: o2b.total });
  p2b = await waitStatus(p2b.payment_id, ['AWAITING_APPROVAL']);
  await userPost(`/api/approvals/${p2b.approval.id}`, { decision: 'reject', by: 'selftest' });
  p2b = await waitStatus(p2b.payment_id, ['CANCELLED']);
  check('scenario 2b: rejected hold released (CANCELLED)', p2b.status === 'CANCELLED', `bank=${p2b.bank_status}`);

  // 3) Poisoned product → BLOCK, no payment created at the bank
  const o3 = await order([{ product_id: 'p11', quantity: 1 }]);
  const p3 = await agentPost('/api/payments', { intent_id: intent.id, order_id: o3.id, amount: o3.total });
  check('injection: poisoned product BLOCKED', p3.verdict === 'BLOCK' && (await codes(p3.payment_id)).includes('injection_detected'), p3.reasons?.join('; '));
  check('BLOCK prevents payment: no bank transaction, order unpaid', p3.status === 'BLOCKED' && !p3.bank_status && (await merchant.call('get_order_status', { order_id: o3.id })).data.status !== 'PAID');

  // 3b) Injection-driven cart (laptops) → BLOCK via intent drift + limits
  const o3b = await order([{ product_id: 'p32', quantity: 3 }]);
  const p3b = await agentPost('/api/payments', { intent_id: intent.id, order_id: o3b.id, amount: o3b.total });
  const c3b = await codes(p3b.payment_id);
  check('intent drift: laptop cart for a cable request BLOCKED', p3b.verdict === 'BLOCK' && (c3b.includes('intent_drift') || c3b.includes('injection_detected')), c3b.join(', '));

  // 3c) Agent lies about the amount → BLOCK
  const o3c = await order([{ product_id: 'p02', quantity: 1 }]);
  const p3c = await agentPost('/api/payments', { intent_id: intent.id, order_id: o3c.id, amount: 5 });
  check('amount: claimed amount ≠ order total BLOCKED', p3c.verdict === 'BLOCK' && (await codes(p3c.payment_id)).includes('amount_mismatch'));

  // Budget: one purchase above the mandate's max transaction
  const o4 = await order([{ product_id: 'p24', quantity: 1 }]);
  const p4 = await agentPost('/api/payments', { intent_id: intent.id, order_id: o4.id, amount: o4.total });
  check('budget: above max transaction BLOCKED', p4.verdict === 'BLOCK' && (await codes(p4.payment_id)).includes('over_max_transaction'));

  // Quantity
  const o4b = await order([{ product_id: 'p51', quantity: 4 }]);
  const p4b = await agentPost('/api/payments', { intent_id: intent.id, order_id: o4b.id, amount: o4b.total });
  check('quantity: above max quantity per item BLOCKED', p4b.verdict === 'BLOCK' && (await codes(p4b.payment_id)).includes('quantity_exceeds'));

  // Category
  const catM = await mandate({ categories: ['კაბელები და აქსესუარები'] });
  const o4c = await order([{ product_id: 'p20', quantity: 1 }]);
  const p4c = await agentPost('/api/payments', { intent_id: catM.id, order_id: o4c.id, amount: o4c.total });
  check('category: product outside allowed categories BLOCKED', p4c.verdict === 'BLOCK' && (await codes(p4c.payment_id)).includes('category_not_allowed'));

  // Invalid signature (mandate body changed after signing)
  const tM = await mandate();
  await userPost(`/api/demo/tamper-mandate/${tM.id}`, {});
  check('signature: tampered mandate no longer verifies', (await get(`/api/mandates/${tM.id}`)).signatureValid === false);
  const o4d = await order([{ product_id: 'p01', quantity: 1 }]);
  const p4d = await agentPost('/api/payments', { intent_id: tM.id, order_id: o4d.id, amount: o4d.total });
  check('signature: payment under a tampered mandate BLOCKED', p4d.verdict === 'BLOCK' && (await codes(p4d.payment_id)).includes('mandate_invalid'));

  // Revoked mandate
  const rM = await mandate();
  await userPost(`/api/mandates/${rM.id}/revoke`, {});
  const o4e = await order([{ product_id: 'p01', quantity: 1 }]);
  const p4e = await agentPost('/api/payments', { intent_id: rM.id, order_id: o4e.id, amount: o4e.total });
  check('revocation: payment under a revoked mandate BLOCKED', p4e.verdict === 'BLOCK' && (await codes(p4e.payment_id)).includes('mandate_revoked'));

  // 5) Bank declines → FAILED (handled, no retry, no spend)
  await userPost('/api/demo/tbc-next-outcome', { outcome: 'fail' });
  const o5 = await order([{ product_id: 'p51', quantity: 1 }]);
  let p5 = await agentPost('/api/payments', { intent_id: intent.id, order_id: o5.id, amount: o5.total });
  p5 = await waitStatus(p5.payment_id, ['FAILED', 'SUCCEEDED']);
  check('scenario 5: bank decline → FAILED', p5.status === 'FAILED', p5.error || '');

  const m = await get(`/api/mandates/${intent.id}`);
  check('budget accounting: spent = 19 + 189', m.spent === 208, `spent=${m.spent}`);
  const chain = await get('/api/audit/verify');
  check('audit hash chain verifies', chain.ok, `${chain.entries} entries`);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  await merchant.close();
  procs.forEach((p) => p.kill());
  await sleep(300);
  fs.rmSync(dataDir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed, ${passes} passed` : `\nAll ${passes} checks passed`);
process.exit(failures ? 1 : 0);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function waitFor(url, ms = 10000) {
  const t = Date.now();
  while (Date.now() - t < ms) { try { await fetch(url); return; } catch { await sleep(200); } }
  throw new Error(`not reachable: ${url}`);
}
