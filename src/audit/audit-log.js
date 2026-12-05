// Tamper-evident audit log: every entry stores the hash of the previous entry (hash chain).
// Changing or deleting any past entry breaks verification from that point on.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from '../config.js';
import { canonicalJson } from '../common/canonical.js';

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'audit.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL, actor TEXT NOT NULL, event TEXT NOT NULL,
    ref TEXT, data TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL
  );
`);

const GENESIS = '0'.repeat(64);
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function entryHash({ ts, actor, event, ref, data, prev_hash }) {
  return sha256(canonicalJson({ ts, actor, event, ref: ref ?? null, data, prev_hash }));
}

/**
 * Append an entry. actor: 'shield' | 'agent' | 'user' | 'tbc' | 'merchant' | 'solana'
 * @returns the stored entry
 */
export function audit(actor, event, data = {}, ref = null) {
  const last = db.prepare('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1').get();
  const entry = { ts: new Date().toISOString(), actor, event, ref, data, prev_hash: last?.hash ?? GENESIS };
  entry.hash = entryHash(entry);
  const info = db.prepare('INSERT INTO audit (ts, actor, event, ref, data, prev_hash, hash) VALUES (?,?,?,?,?,?,?)')
    .run(entry.ts, actor, event, ref, canonicalJson(data), entry.prev_hash, entry.hash);
  return { seq: Number(info.lastInsertRowid), ...entry };
}

export function listAudit({ since = 0, limit = 200, ref } = {}) {
  const rows = ref
    ? db.prepare('SELECT * FROM audit WHERE seq > ? AND ref = ? ORDER BY seq LIMIT ?').all(since, ref, limit)
    : db.prepare('SELECT * FROM audit WHERE seq > ? ORDER BY seq LIMIT ?').all(since, limit);
  return rows.map((r) => ({ ...r, data: JSON.parse(r.data) }));
}

/** Re-computes the whole chain. Returns { ok, entries, brokenAt? }. */
export function verifyChain() {
  const rows = db.prepare('SELECT * FROM audit ORDER BY seq').all();
  let prev = GENESIS;
  for (const r of rows) {
    const expected = entryHash({ ts: r.ts, actor: r.actor, event: r.event, ref: r.ref, data: JSON.parse(r.data), prev_hash: prev });
    if (r.prev_hash !== prev || r.hash !== expected) return { ok: false, entries: rows.length, brokenAt: r.seq };
    prev = r.hash;
  }
  return { ok: true, entries: rows.length, head: prev };
}
