// Shared Solana Devnet helpers: keypairs, state file, connection. DEVNET ONLY.
//
// Custody in this prototype (labelled MOCK):
// - user (token owner): keypair stored on this host to stand in for the user's own wallet.
//   In production the user signs the SPL `approve` in their wallet; the Shield never holds it.
// - shield: SPL *delegate* with a capped allowance + fee payer. It can move at most the allowance.
// - merchants: payout token accounts; their keys are kept here only so the demo can refund.
// Nothing here is a real wallet key or seed; .solana/ is gitignored and never sent to the browser.
import fs from 'node:fs';
import path from 'node:path';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { ROOT } from '../config.js';

export const SOL_DIR = process.env.SOLANA_STATE_DIR ? path.resolve(process.env.SOLANA_STATE_DIR) : path.join(ROOT, '.solana');
export const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';
export const DECIMALS = 2; // GELT has 2 decimals: 1.00 GELT = 100 base units
export const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');

if (/mainnet/i.test(RPC_URL)) throw new Error('Mandati Shield refuses to run the Solana rail against mainnet. Devnet only.');

export const connection = () => new Connection(RPC_URL, 'confirmed');
export const explorerTx = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
export const explorerAddr = (a) => `https://explorer.solana.com/address/${a}?cluster=devnet`;
export const toUnits = (gel) => BigInt(Math.round(Number(gel) * 10 ** DECIMALS));
export const fromUnits = (u) => Number(u) / 10 ** DECIMALS;

export function loadKeypair(name, { create = false } = {}) {
  const file = path.join(SOL_DIR, `${name}.json`);
  if (fs.existsSync(file)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, 'utf8'))));
  if (!create) return null;
  fs.mkdirSync(SOL_DIR, { recursive: true });
  const kp = Keypair.generate();
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  return kp;
}

const STATE = () => path.join(SOL_DIR, 'state.json');
export function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE(), 'utf8')); } catch { return null; }
}
export function saveState(s) {
  fs.mkdirSync(SOL_DIR, { recursive: true });
  fs.writeFileSync(STATE(), JSON.stringify(s, null, 2));
}
