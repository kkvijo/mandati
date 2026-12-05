// AP2-style mandates (imitation of Google's Agent Payments Protocol concepts):
//   IntentMandate  – the user's request + limits, signed by the USER key
//   CartMandate    – the exact merchant-verified cart, signed by the SHIELD key, linked to the intent
//   PaymentMandate – the payment instruction for a rail, signed by SHIELD (auto, within limits)
//                    or by the USER key (human approval of a HOLD)
// Signatures: ed25519 over canonical JSON. Independent of the agent: the agent never holds a key.
//
// MOCK: in this demo the user's key is stored on the Shield host (data/keys/user.json) and used when the
// user acts in the dashboard / Telegram. In production it would live on the user's device (passkey / wallet).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from '../config.js';
import { canonicalJson } from '../common/canonical.js';

const KEY_DIR = path.join(DATA_DIR, 'keys');
fs.mkdirSync(KEY_DIR, { recursive: true });

function loadOrCreateKey(name) {
  const file = path.join(KEY_DIR, `${name}.json`);
  if (fs.existsSync(file)) {
    const { privateKey, publicKey } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { privateKey: crypto.createPrivateKey(privateKey), publicKey: crypto.createPublicKey(publicKey), publicPem: publicKey };
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const out = {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
  };
  fs.writeFileSync(file, JSON.stringify(out, null, 2), { mode: 0o600 });
  return { privateKey, publicKey, publicPem: out.publicKey };
}

const keys = { user: loadOrCreateKey('user'), shield: loadOrCreateKey('shield') };

const fingerprint = (pem) => crypto.createHash('sha256').update(pem).digest('hex').slice(0, 16);
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function sign(body, signer) {
  const sig = crypto.sign(null, Buffer.from(canonicalJson(body)), keys[signer].privateKey).toString('base64');
  return { ...body, proof: { alg: 'Ed25519', signer, keyId: fingerprint(keys[signer].publicPem), signature: sig } };
}

export function verifyMandate(mandate) {
  if (!mandate?.proof) return false;
  const { proof, ...body } = mandate;
  const key = keys[proof.signer];
  if (!key || proof.keyId !== fingerprint(key.publicPem)) return false;
  return crypto.verify(null, Buffer.from(canonicalJson(body)), key.publicKey, Buffer.from(proof.signature, 'base64'));
}

const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;

/**
 * maxTransaction: max amount of one purchase (older field name: budget). dailyLimit: max spent+reserved per day.
 * approvalThreshold: above this a human must approve (HOLD).
 */
export function createIntentMandate({
  request, maxTransaction, budget, dailyLimit, approvalThreshold, categories = [], allowedMerchants = [], maxQuantityPerItem = 3,
  expiresInHours = 24, userId = 'demo-user', currency = 'GEL', supersedes = null,
}) {
  if (!request || typeof request !== 'string') throw new Error('request (the user\'s words) is required');
  const maxTx = Number(maxTransaction ?? budget);
  if (!(maxTx > 0)) throw new Error('maxTransaction must be > 0');
  const daily = Number(dailyLimit ?? maxTx);
  if (daily < maxTx) throw new Error('dailyLimit must be ≥ maxTransaction');
  if (currency !== 'GEL') throw new Error('only GEL is supported in this demo');
  const issuedAt = new Date();
  return sign({
    type: 'IntentMandate', version: 'ap2-imitation/0.2', id: newId('im'),
    userId, request, supersedes,
    limits: {
      currency, maxTransaction: maxTx, dailyLimit: daily,
      approvalThreshold: Number(approvalThreshold ?? maxTx),
      categories: categories.filter(Boolean), allowedMerchants: allowedMerchants.filter(Boolean),
      maxQuantityPerItem: Number(maxQuantityPerItem),
    },
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(issuedAt.getTime() + Number(expiresInHours) * 3600e3).toISOString(),
  }, 'user');
}

export function createCartMandate(intent, order) {
  return sign({
    type: 'CartMandate', version: 'ap2-imitation/0.1', id: newId('cm'),
    intentId: intent.id, intentHash: sha256(canonicalJson(intent)),
    orderId: order.id, merchantId: order.merchant_id,
    items: order.items.map((i) => ({ product_id: i.product_id, title: i.title, quantity: i.quantity, unit_price: i.unit_price })),
    total: order.total, currency: 'GEL', createdAt: new Date().toISOString(),
  }, 'shield');
}

/** signer: 'shield' (auto-approved within the mandate) or 'user' (human approved a HOLD). */
export function createPaymentMandate(cart, { rail, amount, mode, signer, approvedItems }) {
  return sign({
    type: 'PaymentMandate', version: 'ap2-imitation/0.1', id: newId('pm'),
    cartId: cart.id, cartHash: sha256(canonicalJson(cart)),
    rail, mode, amount, currency: 'GEL', approvedItems: approvedItems ?? cart.items.map((i) => i.product_id),
    createdAt: new Date().toISOString(),
  }, signer);
}

export function isExpired(intent) {
  return Date.now() > Date.parse(intent.expiresAt);
}
