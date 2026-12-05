// Shield state: mandates, payments, approvals (SQLite). Owned by the Shield only.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from '../config.js';

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'shield.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS mandates (id TEXT PRIMARY KEY, body TEXT NOT NULL, spent REAL NOT NULL DEFAULT 0, created_at TEXT);
  CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY, intent_id TEXT, order_id TEXT, merchant_id TEXT,
    verdict TEXT, risk TEXT, score INTEGER, signals TEXT, status TEXT,
    rail TEXT, rail_ref TEXT, rail_status TEXT, amount REAL, captured REAL DEFAULT 0, returned REAL DEFAULT 0,
    items TEXT, approved_items TEXT, cart_mandate TEXT, payment_mandate TEXT, justification TEXT, error TEXT,
    created_at TEXT, updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY, payment_id TEXT, status TEXT, reasons TEXT, decided_items TEXT, decided_by TEXT,
    created_at TEXT, decided_at TEXT
  );
`);

const now = () => new Date().toISOString();
const id = (p) => `${p}_${crypto.randomBytes(5).toString('hex')}`;
const parse = (s) => (s ? JSON.parse(s) : null);

// --- mandates ---
export function saveMandate(m) {
  db.prepare('INSERT INTO mandates (id, body, spent, created_at) VALUES (?,?,0,?)').run(m.id, JSON.stringify(m), now());
}
export function getMandate(mid) {
  const r = db.prepare('SELECT * FROM mandates WHERE id = ?').get(mid);
  return r ? { mandate: parse(r.body), spent: r.spent } : null;
}
export function addSpent(mid, amount) {
  db.prepare('UPDATE mandates SET spent = spent + ? WHERE id = ?').run(amount, mid);
}

// --- payments ---
const PAY_COLS = ['intent_id', 'order_id', 'merchant_id', 'verdict', 'risk', 'score', 'signals', 'status', 'rail', 'rail_ref', 'rail_status', 'amount', 'captured', 'returned', 'items', 'approved_items', 'cart_mandate', 'payment_mandate', 'justification', 'error'];
const JSON_COLS = new Set(['signals', 'items', 'approved_items', 'cart_mandate', 'payment_mandate']);

export function createPayment(fields) {
  const pid = id('pay');
  const row = { id: pid, created_at: now(), updated_at: now() };
  for (const c of PAY_COLS) row[c] = JSON_COLS.has(c) ? JSON.stringify(fields[c] ?? null) : fields[c] ?? null;
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO payments (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c]));
  return getPayment(pid);
}

export function updatePayment(pid, fields) {
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(fields)) {
    if (!PAY_COLS.includes(k)) continue;
    sets.push(`${k} = ?`);
    vals.push(JSON_COLS.has(k) ? JSON.stringify(v) : v);
  }
  sets.push('updated_at = ?');
  vals.push(now(), pid);
  db.prepare(`UPDATE payments SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return getPayment(pid);
}

function rowToPayment(r) {
  if (!r) return null;
  const out = { ...r };
  for (const c of JSON_COLS) out[c] = parse(r[c]);
  return out;
}
export const getPayment = (pid) => rowToPayment(db.prepare('SELECT * FROM payments WHERE id = ?').get(pid));
export const getPaymentByRailRef = (ref) => rowToPayment(db.prepare('SELECT * FROM payments WHERE rail_ref = ?').get(ref));
export const listPayments = (limit = 50) => db.prepare('SELECT * FROM payments ORDER BY created_at DESC LIMIT ?').all(limit).map(rowToPayment);
export const listPaymentsInStatus = (statuses) =>
  db.prepare(`SELECT * FROM payments WHERE status IN (${statuses.map(() => '?').join(',')})`).all(...statuses).map(rowToPayment);

// --- approvals ---
export function createApproval(paymentId, reasons) {
  const aid = id('apr');
  db.prepare('INSERT INTO approvals (id, payment_id, status, reasons, created_at) VALUES (?,?,?,?,?)').run(aid, paymentId, 'PENDING', JSON.stringify(reasons), now());
  return getApproval(aid);
}
export function getApproval(aid) {
  const r = db.prepare('SELECT * FROM approvals WHERE id = ?').get(aid);
  return r ? { ...r, reasons: parse(r.reasons), decided_items: parse(r.decided_items) } : null;
}
export function getApprovalByPayment(pid) {
  const r = db.prepare('SELECT * FROM approvals WHERE payment_id = ? ORDER BY created_at DESC LIMIT 1').get(pid);
  return r ? getApproval(r.id) : null;
}
export function listApprovals(status) {
  const rows = status ? db.prepare('SELECT id FROM approvals WHERE status = ? ORDER BY created_at DESC').all(status) : db.prepare('SELECT id FROM approvals ORDER BY created_at DESC LIMIT 50').all();
  return rows.map((r) => getApproval(r.id));
}
/** Atomically move PENDING → decided. Returns null if it was already decided (double click / Telegram + web). */
export function decideApproval(aid, status, items, by) {
  const info = db.prepare('UPDATE approvals SET status = ?, decided_items = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = ?')
    .run(status, JSON.stringify(items ?? null), by, now(), aid, 'PENDING');
  return info.changes === 1 ? getApproval(aid) : null;
}
