// Solana DEVNET payment rail with the same interface as the TBC rail.
//
// How money moves: the user (token owner) has signed an SPL `approve` that makes the Shield a
// *delegate* with a capped allowance of the test token GELT. The Shield pays a merchant with
// `transferChecked` from the user's token account, signed as delegate. The chain itself refuses
// any transfer above the remaining allowance, even if the Shield's own server were compromised.
//
// Honest limits (shown in the dashboard and README):
// - Solana SPL has no pre-authorization. HOLD does NOT move or lock funds on-chain: the Shield
//   records the hold off-chain and transfers only the amount the human approves. There is no escrow.
// - Verification is independent of the Shield's own bookkeeping: getParsedTransaction is read
//   back from the RPC and the merchant's GELT balance change must equal the amount.
// - GELT is a devnet test token. It is not GEL and not a stablecoin.
import fs from 'node:fs';
import path from 'node:path';
import { LAMPORTS_PER_SOL, PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction } from '@solana/web3.js';
import { createTransferCheckedInstruction, createApproveCheckedInstruction, createRevokeInstruction, getAccount } from '@solana/spl-token';
import {
  SOL_DIR, RPC_URL, DECIMALS, MEMO_PROGRAM_ID, connection, explorerTx, explorerAddr, toUnits, fromUnits, loadKeypair, loadState,
} from './solana-common.js';

const LEDGER = path.join(SOL_DIR, 'ledger.json');

export class SolanaRail {
  name = 'solana';

  constructor() {
    this.state = loadState();
    this.shield = loadKeypair('shield');
    this.user = loadKeypair('user'); // MOCK custody, see solana-common.js
    this.conn = connection();
    this.ledger = (() => { try { return JSON.parse(fs.readFileSync(LEDGER, 'utf8')); } catch { return {}; } })();
  }

  get ready() { return Boolean(this.state?.mint && this.shield && this.user); }
  #save() { fs.mkdirSync(SOL_DIR, { recursive: true }); fs.writeFileSync(LEDGER, JSON.stringify(this.ledger, null, 2)); }
  #need() { if (!this.ready) throw new Error('Solana rail is not set up: run `npm run solana:setup`'); }

  /** The Shield chooses the payout account from its merchant registry; the agent never supplies it. */
  destinationFor(merchantId) { return this.state?.merchants?.[merchantId]?.ata ?? null; }

  async #transfer(fromAta, toAta, amount, signer, memo, { skipPreflight = false } = {}) {
    const mint = new PublicKey(this.state.mint);
    const tx = new Transaction()
      .add(createTransferCheckedInstruction(new PublicKey(fromAta), mint, new PublicKey(toAta), signer.publicKey, toUnits(amount), DECIMALS))
      .add(new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [], data: Buffer.from(memo.slice(0, 180), 'utf8') }));
    tx.feePayer = this.shield.publicKey;
    const signers = signer.publicKey.equals(this.shield.publicKey) ? [this.shield] : [this.shield, signer];
    if (!skipPreflight) return sendAndConfirmTransaction(this.conn, tx, signers, { commitment: 'confirmed' });
    // Used by the over-limit demo: the transaction is sent anyway so it fails ON-CHAIN with a signature.
    const { blockhash, lastValidBlockHeight } = await this.conn.getLatestBlockhash();
    tx.recentBlockhash = blockhash;
    tx.sign(...signers);
    const sig = await this.conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
    await this.conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed').catch(() => {});
    return sig;
  }

  async #payNow(ref, amount, merchantId, kind) {
    const dest = this.destinationFor(merchantId);
    if (!dest) throw new Error(`merchant ${merchantId} has no registered Solana payout account`);
    const rec = this.ledger[ref] ?? (this.ledger[ref] = { ref, merchantId, dest, amount, created: new Date().toISOString() });
    try {
      const sig = await this.#transfer(this.state.userAta, dest, amount, this.shield, `mandati:${ref}:${amount}GELT:${kind}`);
      Object.assign(rec, { sig, sent: amount, raw: 'Submitted' });
    } catch (e) {
      const sig = e.signature || e.transactionSignature || null;
      Object.assign(rec, { sig, raw: 'Failed', error: humanError(e) });
    }
    this.#save();
    return rec;
  }

  #view(rec) {
    return {
      railRef: rec.ref, rawStatus: rec.raw, amount: rec.amount,
      tx: rec.sig ? { signature: rec.sig, explorer: explorerTx(rec.sig), network: 'devnet', token: 'GELT', destination: rec.dest } : { network: 'devnet', destination: rec.dest },
      error: rec.error,
    };
  }

  // ---- shared PaymentRail interface ----
  async pay({ amount, reference, merchantId }) {
    this.#need();
    return this.#view(await this.#payNow(reference, amount, merchantId, 'pay'));
  }

  /** No on-chain pre-authorization exists for SPL tokens: the hold is recorded off-chain only. */
  async hold({ amount, reference, merchantId }) {
    this.#need();
    const dest = this.destinationFor(merchantId);
    if (!dest) throw new Error(`merchant ${merchantId} has no registered Solana payout account`);
    this.ledger[reference] = { ref: reference, merchantId, dest, amount, raw: 'HeldOffChain', created: new Date().toISOString() };
    this.#save();
    return this.#view(this.ledger[reference]);
  }

  async capture(ref, amount) {
    const rec = this.ledger[ref];
    if (!rec || rec.raw !== 'HeldOffChain') throw new Error(`nothing held for ${ref}`);
    rec.captureAmount = amount;
    return this.#view(await this.#payNow(ref, amount, rec.merchantId, 'capture'));
  }

  async cancel(ref) {
    const rec = this.ledger[ref];
    if (!rec) throw new Error(`unknown ${ref}`);
    if (rec.raw === 'HeldOffChain') { rec.raw = 'Released'; this.#save(); }
    return this.status(ref);
  }

  /** Refund = the merchant sends GELT back (merchant key is MOCK custody in this demo). */
  async refund(ref, amount) {
    const rec = this.ledger[ref];
    if (!rec?.sig) throw new Error('no settled transfer to refund');
    const merchantKp = loadKeypair(`merchant-${rec.merchantId}`);
    if (!merchantKp) throw new Error('merchant key unavailable');
    const sig = await this.#transfer(rec.dest, this.state.userAta, amount, merchantKp, `mandati:${ref}:refund:${amount}GELT`);
    (rec.refunds ??= []).push({ sig, amount, at: new Date().toISOString() });
    this.#save();
    return { railRef: ref, rawStatus: 'Refunded', tx: { signature: sig, explorer: explorerTx(sig) } };
  }

  /** Status is read back from the chain, never taken from our own ledger alone. */
  async status(ref) {
    const rec = this.ledger[ref];
    if (!rec) return { railRef: ref, rawStatus: 'Unknown', status: 'FAILED', error: 'unknown reference' };
    if (rec.raw === 'HeldOffChain') return { ...this.#view(rec), status: 'AUTHORIZED' };
    if (rec.raw === 'Released') return { ...this.#view(rec), status: 'REFUNDED', returnedAmount: rec.amount };
    if (!rec.sig) return { ...this.#view(rec), status: 'FAILED' };
    const v = await this.verify(rec);
    rec.raw = v.ok ? 'Confirmed' : v.pending ? 'Submitted' : 'Failed';
    if (!v.ok && !v.pending) rec.error = rec.error || v.reason;
    this.#save();
    return {
      ...this.#view(rec), status: v.ok ? 'SUCCEEDED' : v.pending ? 'PENDING' : 'FAILED',
      capturedAmount: v.ok ? v.received : undefined, verification: v, error: rec.error,
    };
  }

  /** Independent verification: the merchant's GELT balance must have grown by exactly the amount. */
  async verify(rec) {
    const tx = await this.conn.getParsedTransaction(rec.sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    if (!tx) return { ok: false, pending: true, reason: 'transaction not found yet' };
    if (tx.meta?.err) return { ok: false, reason: `on-chain error: ${JSON.stringify(tx.meta.err)}`, logs: (tx.meta.logMessages || []).slice(-3) };
    const bal = (arr) => arr?.find((b) => b.mint === this.state.mint && b.owner === this.state.merchants[rec.merchantId]?.owner);
    const pre = Number(bal(tx.meta.preTokenBalances)?.uiTokenAmount?.amount ?? 0);
    const post = Number(bal(tx.meta.postTokenBalances)?.uiTokenAmount?.amount ?? 0);
    const received = fromUnits(post - pre);
    const expected = rec.captureAmount ?? rec.amount;
    const ok = Math.abs(received - expected) < 0.005;
    return { ok, received, expected, slot: tx.slot, mint: this.state.mint, reason: ok ? 'merchant balance delta matches' : `merchant received ${received}, expected ${expected}` };
  }

  getStatus(ref) { return this.status(ref); }
  createPayment(p) { return this.pay(p); }
  preAuthorize(p) { return this.hold(p); }

  async overview() {
    this.#need();
    const acc = await getAccount(this.conn, new PublicKey(this.state.userAta));
    const sol = await this.conn.getBalance(this.shield.publicKey);
    return {
      network: 'devnet', rpc: RPC_URL, mint: this.state.mint, mintUrl: explorerAddr(this.state.mint),
      user: this.state.user, userAta: this.state.userAta, userAtaUrl: explorerAddr(this.state.userAta),
      shield: this.state.shield, shieldUrl: explorerAddr(this.state.shield), shieldSol: sol / LAMPORTS_PER_SOL,
      balance: fromUnits(acc.amount), delegate: acc.delegate?.toBase58() ?? null, allowance: fromUnits(acc.delegatedAmount),
      delegateIsShield: acc.delegate?.equals(this.shield.publicKey) ?? false,
      merchants: this.state.merchants,
      recent: Object.values(this.ledger).filter((r) => r.sig).slice(-8).reverse().map((r) => ({ ref: r.ref, amount: r.sent ?? r.amount, status: r.raw, explorer: explorerTx(r.sig), error: r.error })),
    };
  }

  /** User (owner) sets or replaces the Shield's spending cap. In production the user signs this in their wallet. */
  async approve(amount) {
    this.#need();
    const tx = new Transaction().add(createApproveCheckedInstruction(new PublicKey(this.state.userAta), new PublicKey(this.state.mint), this.shield.publicKey, this.user.publicKey, toUnits(amount), DECIMALS));
    tx.feePayer = this.shield.publicKey;
    return sendAndConfirmTransaction(this.conn, tx, [this.shield, this.user]);
  }

  async revoke() {
    this.#need();
    const tx = new Transaction().add(createRevokeInstruction(new PublicKey(this.state.userAta), this.user.publicKey));
    tx.feePayer = this.shield.publicKey;
    return sendAndConfirmTransaction(this.conn, tx, [this.shield, this.user]);
  }

  /** Demo: the Shield's key tries to move more than the allowance; the token program rejects it on-chain. */
  async overspend(amount) {
    this.#need();
    const dest = this.state.merchants['swift-tech']?.ata ?? Object.values(this.state.merchants)[0].ata;
    const sig = await this.#transfer(this.state.userAta, dest, amount, this.shield, `mandati:overspend-demo:${amount}GELT`, { skipPreflight: true });
    let err = null; let logs = [];
    for (let i = 0; i < 10 && !err; i++) {
      const tx = await this.conn.getParsedTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      if (tx) { err = tx.meta?.err ?? 'none'; logs = (tx.meta?.logMessages || []).slice(-4); break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    return { signature: sig, explorer: explorerTx(sig), failedOnChain: Boolean(err && err !== 'none'), error: err, logs };
  }

  async testConnection() {
    const v = await this.conn.getVersion();
    return { ok: true, rpc: RPC_URL, version: v['solana-core'], ready: this.ready };
  }

  info() {
    return {
      name: 'solana', network: 'devnet', ready: this.ready, simulated: false,
      detail: this.ready ? `Devnet · GELT ${this.state.mint.slice(0, 6)}… · Shield = delegate (ლიმიტით)` : 'გაუშვით npm run solana:setup',
      supports: { preAuth: false, partialCapture: true, refund: true, onChainSpendingCap: true },
    };
  }
}

function humanError(e) {
  const logs = (e.logs || e.transactionLogs || []).join(' ');
  if (/insufficient funds/i.test(logs) || /custom program error: 0x1\b/.test(String(e.message))) return 'on-chain: insufficient funds or allowance (spending cap reached)';
  if (/owner does not match/i.test(logs) || /0x4\b/.test(String(e.message))) return 'on-chain: signer is not owner or delegate (permission revoked?)';
  return String(e.message || e).split('\n')[0].slice(0, 200);
}

/** Registers the rail and its routes on the Shield (called from src/shield/server.js). */
export async function register({ app, rails, audit }) {
  const rail = new SolanaRail();
  rails.solana = rail;
  const guard = (fn) => async (req, res) => { try { res.json(await fn(req)); } catch (e) { res.status(400).json({ error: humanError(e) }); } };

  app.get('/api/solana', guard(() => rail.overview()));
  app.post('/api/solana/approve', guard(async (req) => {
    const amount = Number(req.body?.amount);
    if (!(amount > 0 && amount <= 5000)) throw new Error('allowance must be between 0 and 5000 GELT');
    const sig = await rail.approve(amount);
    audit('user', 'solana.allowance_set', { amount, signature: sig, explorer: explorerTx(sig) });
    return { ok: true, signature: sig, explorer: explorerTx(sig) };
  }));
  app.post('/api/solana/revoke', guard(async () => {
    const sig = await rail.revoke();
    audit('user', 'solana.allowance_revoked', { signature: sig, explorer: explorerTx(sig) });
    return { ok: true, signature: sig, explorer: explorerTx(sig) };
  }));
  app.post('/api/solana/demo/overspend', guard(async (req) => {
    const ov = await rail.overview();
    const amount = Number(req.body?.amount) || Math.round(ov.allowance + 500);
    const r = await rail.overspend(amount);
    audit('solana', 'solana.overspend_attempt', { amount, allowance: ov.allowance, ...r, note: 'Shield-ის გასაღებით ლიმიტზე მეტის გადარიცხვის მცდელობა (დემო)' });
    return { ...r, amount, allowance: ov.allowance };
  }));
}
