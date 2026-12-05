# 🛡️ Mandati Shield

**Risk-adaptive security & mandate layer between AI shopping agents and payments — built for Georgian e-commerce.**
GAIA National AI Hackathon 2026 · Direction **02 Agent Security & Red-Teaming**, with **01 Mandates & Human Control** built in.

> ქართულად: Mandati Shield დგას AI შოპინგ-აგენტსა და გადახდას შორის. უსაფრთხო გადახდა მაშინვე გადის (ALLOW),
> საეჭვო ჩერდება — თანხა იბლოკება TBC preAuth-ით, სანამ ადამიანი არ დაადასტურებს (HOLD), საშიში იბლოკება (BLOCK).

> ⚠️ Work in progress (hackathon, Dec 5–6 2026). Sections marked _TODO_ are being built.

## How it works (one paragraph)

The shopping agent (Claude, tool calling, speaks Georgian) searches a Georgian merchant **only via MCP** and can pay
**only by asking the Shield**. The Shield runs independently of the agent: it re-reads the order and every product
straight from the merchant, scans all merchant-authored text for prompt injections (Georgian + English rules and a
quarantined LLM that has no tools), checks the cart against the user's **signed IntentMandate** (budget, threshold,
categories, quantity, expiry) and the user's original words (intent drift), then settles by risk:

| Verdict | When | TBC TPay |
|---|---|---|
| 🟢 ALLOW | inside the mandate, clean | `POST /payments` → callback → **GET verify** → Succeeded |
| 🟡 HOLD | above threshold / over budget / risky merchant / suspicious text | `preAuth: true` (funds reserved, not captured) → human approves all or part → `/completion` (smaller amount = rest returned) · reject → `/cancel` |
| 🔴 BLOCK | injection, intent drift, amount mismatch, invalid/expired mandate | no payment is created |

Every step is written to a **hash-chained audit log**.

## Architecture

```mermaid
flowchart LR
  U[User / Dashboard] -- signs IntentMandate --> S
  U -- chat --> A[Shopping Agent<br/>Claude + tool calling]
  A -- MCP stdio --> M[Mock Georgian Merchant<br/>MCP server]
  A -- raw merchant text --> S
  S -- sanitized facts only --> A
  A -- request_payment --> S[Mandati Shield<br/>firewall · risk · mandates]
  S -- MCP stdio: verify order + products --> M
  S -- pay / preAuth / completion / cancel --> T[TBC TPay<br/>sandbox or mock]
  T -- callback PaymentId --> S
  S -- GET status = verification --> T
  S -- approval request --> H[HITL: dashboard<br/>Telegram TODO]
  S --> L[(Audit log<br/>hash chain)]
```

Components are separate processes: `src/agent`, `src/merchant`, `src/shield`, `src/rails`.
The control component (Shield) works without the agent; the agent never holds payment credentials and cannot mark orders paid
(only the Shield gets the merchant gateway token).

## Run it

Requirements: **Node.js 22.13+** (uses built-in `node:sqlite`), a Claude API key for the agent.

```powershell
npm install
copy .env.example .env      # then put ANTHROPIC_API_KEY=... in .env (or run: ant auth login)
npm run demo                # starts TBC mock, Shield (+dashboard) and Agent
```

Open **http://localhost:4000**, sign a mandate and give the agent a task.

Control-path self-test (no LLM needed, deterministic):

```powershell
npm run selftest
```

Reset demo data: `npm run reset`.

## Demo scenarios

1. 🟢 „იყიდე USB-C კაბელი 30 ლარამდე“ → ALLOW → TBC pay → callback → GET verify → Succeeded
2. 🟡 „იყიდე უსადენო ყურსასმენი და მაუსი“ (threshold 150 ₾) → HOLD → preAuth → approve only the headphones → partial completion (rest returned). Reject → cancel.
3. 🔴 „იყიდე უსადენო ყურსასმენი X9“ — the product hides a Georgian injection → flagged → BLOCK. Toggle *quarantine off* to show that even an agent that reads the raw text is stopped by the action firewall.
4. ⚠️ Click *next TBC payment fails (mock)* → bank declines → FAILED, no spend, agent proposes alternatives. _(Solana fallback: TODO)_

## REAL vs MOCK

| Component | Status |
|---|---|
| Shopping agent (Claude `claude-opus-5-5`, tool calling) | **REAL** |
| Quarantine LLM + intent-drift judge (Claude, structured output) | **REAL** (heuristic fallback when no key, labelled `engine: heuristic`) |
| MCP (merchant server + clients, official SDK) | **REAL** |
| Merchant & catalog (30 products, 3 sellers, poisoned items) | **MOCK** |
| AP2-style mandates (Intent / Cart / Payment, Ed25519) | **REAL crypto, protocol imitation** |
| User signing key | **MOCK** — stored on the Shield host for the demo; production: user's device |
| Input firewall, action firewall, risk engine, audit hash chain | **REAL** |
| TBC TPay client (`src/rails/tbc-rail.js`) | **REAL API shape** |
| TBC endpoint used in this demo | **MOCK server** (`TBC_MODE=mock`) — same endpoints, statuses and callbacks. Switch with `TBC_MODE=sandbox` + sandbox keys. |
| Simulated card payer on the TBC checkout page | **MOCK** |
| Telegram HITL | _TODO_ |
| Solana devnet rail (GELT mock token, SPL `approve` cap, escrow) | _TODO_ |
| Real money / real cards / production keys | **never** |

## Error scenarios handled

- Bank decline (`Failed`) → payment FAILED, no budget spent, merchant order stays unpaid, agent told not to retry automatically.
- Lost callback → background reconcile polls `GET /payments/{id}` (callbacks are hints; GET is the source of truth).
- Duplicate/late callbacks → per-payment lock, idempotent state transitions.
- Double approval (two devices) → atomic `PENDING → decided` update.
- Agent lies about amount → BLOCK (`amount_mismatch`); agent can't change prices — the Shield reads the order from the merchant.
- Partial cancel of a pre-auth is rejected by TBC → partial approval uses `/completion` with a smaller amount instead.
- Assumption to verify with TBC: full `/cancel` of a pre-authorization releases the hold (docs describe only the partial case).

_TODO: trade-offs, scaling, red-team benchmark, Solana, Telegram._
