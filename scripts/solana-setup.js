#!/usr/bin/env node
// One-time Solana DEVNET setup for the demo. Idempotent: safe to run again.
//  1. keypairs: user (owner, MOCK custody), shield (delegate + fee payer), merchants
//  2. devnet SOL for the shield (fee payer) via airdrop
//  3. test token GELT (2 decimals; a TEST token, not GEL and not a stablecoin)
//  4. token accounts, 1000 GELT minted to the user
//  5. user signs SPL approve: the shield may spend at most ALLOWANCE GELT from the user's account
import { LAMPORTS_PER_SOL, PublicKey, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, createApproveCheckedInstruction, getAccount } from '@solana/spl-token';
import { connection, loadKeypair, loadState, saveState, toUnits, fromUnits, DECIMALS, RPC_URL, explorerAddr, explorerTx } from '../src/rails/solana-common.js';
import { merchants } from '../src/merchant/catalog.js';

const ALLOWANCE = Number(process.env.SOLANA_ALLOWANCE || 300);
const conn = connection();
console.log(`Solana RPC: ${RPC_URL}`);

const user = loadKeypair('user', { create: true });
const shield = loadKeypair('shield', { create: true });
const merchantKeys = Object.fromEntries(Object.keys(merchants).map((id) => [id, loadKeypair(`merchant-${id}`, { create: true })]));
console.log(`user (owner, MOCK custody): ${user.publicKey.toBase58()}`);
console.log(`shield (delegate, fee payer): ${shield.publicKey.toBase58()}`);

// 2. SOL for fees
let bal = await conn.getBalance(shield.publicKey);
if (bal < 0.2 * LAMPORTS_PER_SOL) {
  try {
    console.log('requesting devnet airdrop (1 SOL)…');
    const sig = await conn.requestAirdrop(shield.publicKey, LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig, 'confirmed');
    bal = await conn.getBalance(shield.publicKey);
  } catch (e) {
    console.error(`\nAirdrop failed (${e.message.split('\n')[0]}). Devnet faucets are rate-limited.`);
    console.error(`Get devnet SOL at https://faucet.solana.com for this address, then run this script again:\n  ${shield.publicKey.toBase58()}\n`);
    process.exit(1);
  }
}
console.log(`shield SOL: ${bal / LAMPORTS_PER_SOL}`);

// 3. GELT mint (mint authority = shield; it is a demo test token)
const state = loadState() || {};
if (!state.mint || !(await conn.getAccountInfo(new PublicKey(state.mint)))) {
  const mint = await createMint(conn, shield, shield.publicKey, null, DECIMALS);
  state.mint = mint.toBase58();
  console.log(`GELT mint created: ${state.mint}`);
}
const mint = new PublicKey(state.mint);

// 4. token accounts + balance
const userAta = await getOrCreateAssociatedTokenAccount(conn, shield, mint, user.publicKey);
state.merchants = {};
for (const [id, kp] of Object.entries(merchantKeys)) {
  const ata = await getOrCreateAssociatedTokenAccount(conn, shield, mint, kp.publicKey);
  state.merchants[id] = { owner: kp.publicKey.toBase58(), ata: ata.address.toBase58() };
}
if (userAta.amount < toUnits(500)) {
  await mintTo(conn, shield, mint, userAta.address, shield, toUnits(1000));
  console.log('minted 1000 GELT to the user');
}

// 5. spending permission: user (owner) approves the shield as delegate with a cap
const tx = new Transaction().add(createApproveCheckedInstruction(userAta.address, mint, shield.publicKey, user.publicKey, toUnits(ALLOWANCE), DECIMALS));
tx.feePayer = shield.publicKey;
const sig = await sendAndConfirmTransaction(conn, tx, [shield, user]);
const acc = await getAccount(conn, userAta.address);
Object.assign(state, { user: user.publicKey.toBase58(), userAta: userAta.address.toBase58(), shield: shield.publicKey.toBase58(), approveSig: sig, network: 'devnet', updatedAt: new Date().toISOString() });
saveState(state);

console.log(`\nspending permission: shield may spend ${fromUnits(acc.delegatedAmount)} GELT (approve tx ${explorerTx(sig)})`);
console.log(`user GELT balance: ${fromUnits(acc.amount)}`);
console.log(`user token account: ${explorerAddr(state.userAta)}`);
console.log('\nDone. Restart `npm run demo` to enable the Solana rail.');
