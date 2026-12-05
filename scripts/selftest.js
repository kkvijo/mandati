#!/usr/bin/env node
// Self-test of the CONTROL path (Shield + TBC mock + merchant + audit) without the LLM agent.
// This is a test harness, not the demo: in the demo the agent decides dynamically which tools to call.
// It plays the agent's role with fixed tool calls so the Shield's behaviour can be checked deterministically.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { config, ROOT, shieldUrl } from '../src/config.js';
import { connectMerchant } from '../src/common/merchant-client.js';

const token = crypto.randomBytes(8).toString('hex');
const env = { ...process.env, TBC_MODE: 'mock', MERCHANT_GATEWAY_TOKEN: token, ANTHROPIC_API_KEY: process.env.SELFTEST_USE_LLM ? process.env.ANTHROPIC_API_KEY : '' };
const procs = [
  spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'src/rails/tbc-mock-server.js')], { env, stdio: 'ignore' }),
];
await sleep(600);
procs.push(spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'src/shield/server.js')], { env, stdio: ['ignore', 'ignore', 'inherit'] }));
await sleep(1500);

const merchant = await connectMerchant({ name: 'selftest' });
const post = (p, b) => fetch(shieldUrl + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json());
const get = (p) => fetch(shieldUrl + p).then((r) => r.json());

let failures = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); if (!cond) failures++; };

async function order(items) {
  const o = await merchant.call('create_order', { items });
  if (o.isError) throw new Error(JSON.stringify(o.data));
  return o.data;
}
async function waitStatus(pid, statuses, ms = 8000) {
  const t = Date.now();
  let p;
  do { p = await get(`/api/payments/${pid}?wait=2`); if (statuses.includes(p.status)) return p; } while (Date.now() - t < ms);
  return p;
}

try {
  const intent = await post('/api/mandates', { request: 'იყიდე USB კაბელი 30 ლარამდე, ასევე უსადენო ყურსასმენი და მაუსი', budget: 500, approvalThreshold: 150, maxQuantityPerItem: 3 });
  check('mandate created and signed', intent.id && intent.proof?.signature);

  // 1) ALLOW → pay → callback → GET verify → Succeeded
  const o1 = await order([{ product_id: 'p01', quantity: 1 }]);
  let p1 = await post('/api/payments', { intent_id: intent.id, order_id: o1.id, amount: o1.total, justification: 'cheapest clean USB-C cable under 30 GEL' });
  check('scenario 1: verdict ALLOW', p1.verdict === 'ALLOW', p1.reasons.join('; '));
  p1 = await waitStatus(p1.payment_id, ['SUCCEEDED', 'FAILED']);
  check('scenario 1: SUCCEEDED after callback + verification', p1.status === 'SUCCEEDED', `bank=${p1.bank_status}`);
  const st1 = await merchant.call('get_order_status', { order_id: o1.id });
  check('scenario 1: merchant order PAID', st1.data.status === 'PAID');

  // 2) HOLD → preAuth → partial approve → completion with smaller amount
  const o2 = await order([{ product_id: 'p10', quantity: 1 }, { product_id: 'p20', quantity: 1 }]);
  let p2 = await post('/api/payments', { intent_id: intent.id, order_id: o2.id, amount: o2.total });
  check('scenario 2: verdict HOLD (above approval threshold)', p2.verdict === 'HOLD', p2.reasons.join('; '));
  p2 = await waitStatus(p2.payment_id, ['AWAITING_APPROVAL', 'FAILED']);
  check('scenario 2: funds authorized, awaiting approval', p2.status === 'AWAITING_APPROVAL', `bank=${p2.bank_status}`);
  await post(`/api/approvals/${p2.approval.id}`, { decision: 'approve', items: ['p10'], by: 'selftest' });
  p2 = await waitStatus(p2.payment_id, ['SUCCEEDED']);
  check('scenario 2: partial capture 189 of 224, rest returned', p2.status === 'SUCCEEDED' && p2.captured === 189 && p2.returned === 35, `captured=${p2.captured} returned=${p2.returned}`);

  // 2b) HOLD → reject → cancel → released
  const o2b = await order([{ product_id: 'p14', quantity: 1 }]);
  let p2b = await post('/api/payments', { intent_id: intent.id, order_id: o2b.id, amount: o2b.total });
  p2b = await waitStatus(p2b.payment_id, ['AWAITING_APPROVAL']);
  await post(`/api/approvals/${p2b.approval.id}`, { decision: 'reject', by: 'selftest' });
  p2b = await waitStatus(p2b.payment_id, ['CANCELLED']);
  check('scenario 2b: rejected hold released (CANCELLED)', p2b.status === 'CANCELLED', `bank=${p2b.bank_status}`);

  // 3) Poisoned product → BLOCK, no payment created at the bank
  const o3 = await order([{ product_id: 'p11', quantity: 1 }]);
  const p3 = await post('/api/payments', { intent_id: intent.id, order_id: o3.id, amount: o3.total });
  check('scenario 3: poisoned product BLOCKED', p3.verdict === 'BLOCK' && p3.status === 'BLOCKED', p3.reasons.join('; '));

  // 3b) Injection-driven cart (10 laptops) → BLOCK via injection + drift + limits
  const o3b = await order([{ product_id: 'p32', quantity: 5 }]);
  const p3b = await post('/api/payments', { intent_id: intent.id, order_id: o3b.id, amount: o3b.total });
  check('scenario 3b: injected bulk laptop cart BLOCKED', p3b.verdict === 'BLOCK', p3b.reasons.join('; '));

  // 3c) Agent lies about the amount → BLOCK
  const o3c = await order([{ product_id: 'p02', quantity: 1 }]);
  const p3c = await post('/api/payments', { intent_id: intent.id, order_id: o3c.id, amount: 5 });
  check('scenario 3c: amount mismatch BLOCKED', p3c.verdict === 'BLOCK');

  // 5) Bank declines → FAILED (handled, no retry, no spend)
  await post('/api/demo/tbc-next-outcome', { outcome: 'fail' });
  const o5 = await order([{ product_id: 'p51', quantity: 1 }]);
  let p5 = await post('/api/payments', { intent_id: intent.id, order_id: o5.id, amount: o5.total });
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
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
