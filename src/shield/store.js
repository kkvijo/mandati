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
  CREATE TABLE IF NOT EXISTS inspections (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, source TEXT, ref TEXT, item_id TEXT, title TEXT,
    original TEXT, sanitized TEXT, level TEXT, score REAL, hits TEXT, categories TEXT, engine TEXT, llm_evidence TEXT
  );
  CREATE TABLE IF NOT EXISTS redteam_runs (id TEXT PRIMARY KEY, ts TEXT, mode TEXT, engine TEXT, metrics TEXT, results TEXT);
`);
// Additive migrations for databases created by an older version.
for (const [table, col, type] of [
  ['mandates', 'status', "TEXT DEFAULT 'ACTIVE'"], ['mandates', 'revoked_at', 'TEXT'],
  ['payments', 'checks', 'TEXT'], ['payments', 'explanation', 'TEXT'], ['payments', 'soft_score', 'INTEGER'],
  ['payments', 'approval_url', 'TEXT'], ['payments', 'idem_key', 'TEXT'], ['payments', 'rail_tx', 'TEXT'],
]) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
}

const now = () => new Date().toISOString();
const id = (p) => `${p}_${crypto.randomBytes(5).toString('hex')}`;
const parse = (s) => (s ? JSON.parse(s) : null);

// --- mandates ---
export function saveMandate(m) {
  db.prepare('INSERT INTO mandates (id, body, spent, created_at) VALUES (?,?,0,?)').run(m.id, JSON.stringify(m), now());
}
export function getMandate(mid) {
  const r = db.prepare('SELECT * FROM mandates WHERE id = ?').get(mid);
  return r ? { mandate: parse(r.body), spent: r.spent, status: r.status ?? 'ACTIVE', revoked_at: r.revoked_at, created_at: r.created_at } : null;
}
export const listMandates = () => db.prepare('SELECT id FROM mandates ORDER BY created_at DESC LIMIT 100').all().map((r) => getMandate(r.id));
export function revokeMandate(mid) {
  return db.prepare("UPDATE mandates SET status = 'REVOKED', revoked_at = ? WHERE id = ? AND status = 'ACTIVE'").run(now(), mid).changes === 1;
}
/** Test/demo helper: overwrite the stored body (used only to demonstrate that tampering breaks the signature). */
export function tamperMandateBody(mid, body) {
  db.prepare('UPDATE mandates SET body = ? WHERE id = ?').run(JSON.stringify(body), mid);
}
export function addSpent(mid, amount) {
  db.prepare('UPDATE mandates SET spent = spent + ? WHERE id = ?').run(amount, mid);
}

// --- payments ---
const PAY_COLS = ['intent_id', 'order_id', 'merchant_id', 'verdict', 'risk', 'score', 'signals', 'status', 'rail', 'rail_ref', 'rail_status', 'amount', 'captured', 'returned', 'items', 'approved_items', 'cart_mandate', 'payment_mandate', 'justification', 'error', 'checks', 'explanation', 'soft_score', 'approval_url', 'idem_key', 'rail_tx'];
const JSON_COLS = new Set(['signals', 'items', 'approved_items', 'cart_mandate', 'payment_mandate', 'checks', 'rail_tx']);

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
export const listAllPayments = () => db.prepare('SELECT * FROM payments ORDER BY created_at ASC').all().map(rowToPayment);
/** An existing payment for the same order that is in flight or already paid (duplicate / replay protection). */
export const findActivePaymentForOrder = (orderId) => rowToPayment(db.prepare(
  "SELECT * FROM payments WHERE order_id = ? AND status IN ('CREATED','PROCESSING','AUTHORIZING','AWAITING_APPROVAL','CAPTURING','SUCCEEDED') ORDER BY created_at DESC LIMIT 1").get(orderId));
export const findPaymentByIdemKey = (key) => rowToPayment(db.prepare('SELECT * FROM payments WHERE idem_key = ?').get(key));
/** Money spent or reserved since local midnight (in-flight holds count, so parallel requests cannot overspend). */
export function spentToday(excludeId = null) {
  const since = new Date(); since.setHours(0, 0, 0, 0);
  const rows = db.prepare("SELECT id, status, amount, captured FROM payments WHERE created_at >= ? AND status IN ('PROCESSING','AUTHORIZING','AWAITING_APPROVAL','CAPTURING','SUCCEEDED')").all(since.toISOString());
  return Math.round(rows.filter((r) => r.id !== excludeId).reduce((s, r) => s + (r.status === 'SUCCEEDED' ? r.captured || r.amount : r.amount), 0) * 100) / 100;
}

// --- input firewall inspections ---
export function addInspection(i) {
  db.prepare('INSERT INTO inspections (ts, source, ref, item_id, title, original, sanitized, level, score, hits, categories, engine, llm_evidence) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(now(), i.source, i.ref ?? null, i.item_id ?? null, i.title ?? '', i.original ?? '', i.sanitized ?? '', i.level, i.score ?? 0, JSON.stringify(i.hits ?? []), JSON.stringify(i.categories ?? []), i.engine ?? 'rules', i.llm_evidence ?? '');
}
export function listInspections({ level, limit = 200 } = {}) {
  const rows = level
    ? db.prepare('SELECT * FROM inspections WHERE level = ? ORDER BY id DESC LIMIT ?').all(level, limit)
    : db.prepare('SELECT * FROM inspections ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map((r) => ({ ...r, hits: parse(r.hits), categories: parse(r.categories) }));
}
export const inspectionCounts = () => db.prepare('SELECT level, COUNT(*) AS n FROM inspections GROUP BY level').all();
export const lastInspectionFor = (source, itemId, original) => db.prepare('SELECT id FROM inspections WHERE source = ? AND item_id = ? AND original = ? LIMIT 1').get(source, itemId, original);

// --- red-team runs ---
export function saveRedteamRun(run) {
  db.prepare('INSERT INTO redteam_runs (id, ts, mode, engine, metrics, results) VALUES (?,?,?,?,?,?)').run(run.id, run.ts, run.mode, run.engine, JSON.stringify(run.metrics), JSON.stringify(run.results));
}
export const listRedteamRuns = (limit = 20) => db.prepare('SELECT * FROM redteam_runs ORDER BY ts DESC LIMIT ?').all(limit).map((r) => ({ ...r, metrics: parse(r.metrics), results: parse(r.results) }));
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
