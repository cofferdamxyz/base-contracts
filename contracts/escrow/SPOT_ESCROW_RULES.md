# Cofferdam Spot Escrow — Rules & Settlement Model

> Contract: [`CofferdamSpotEscrow.sol`](./CofferdamSpotEscrow.sol) · Factory: [`EscrowFactory.sol`](./EscrowFactory.sol)

Spot escrow is Cofferdam's settlement layer for **temporary / gig work** in any
sector — vacancy fills, contractors, one-off assignments. The worker is **not** an
employee: they have no payroll, no HR protections, and often travel a long way for
a single job (a drive across the state, a flight to a remote site, a boat or
helicopter offshore).

This document explains the rules, the real-life scenarios they map to, how
Cofferdam settles each one, and **why a trust + witness model protects both the
company and the worker** far better than the blind-trust arrangements that are
common in the market today.

---

## 1. Why a trust + witness model (instead of blind trust)

In a typical spot-work arrangement today, settlement relies on **blind trust** in
one direction or the other:

- **Worker-trusts-company:** the worker shows up, does the job, and *hopes* the
  company pays afterwards. If the company stalls or vanishes, the worker eats the
  loss — they already spent the day (and the travel) on the job.
- **Company-trusts-worker:** the company pays up front and *hopes* the worker
  shows up and performs. If the worker no-shows, the money is gone.
- **Platform-trusts-itself:** a centralized platform holds the money and decides
  unilaterally who is right, with no transparency and a strong incentive to favor
  whichever side pays its fees.

Each of these places **unverifiable trust** in a single party's goodwill. Cofferdam
replaces that with **verifiable on-chain state plus an attested witness**:

1. **Funds are locked first.** The company funds escrow before the worker is sent
   to site. The worker can verify on-chain that the money exists and is committed —
   they are not working on a promise.
2. **A witness attests reality.** Check-in and check-out are recorded by an on-site
   **witness** (supervisor). Payment is released against an *attestation that the
   work actually happened*, not against either party's say-so.
3. **A neutral arbiter is the backstop.** When the witness fails or the parties
   disagree, either side escalates to a neutral **arbiter** who splits the funds
   based on evidence. No party is both referee and player.

> **The trust is in the model, not the counterparty.** Money is provably escrowed,
> work is provably attested, and disputes are provably neutral.

### The honest tension we designed around

The witness is **appointed by the company** (HR/recruiter). That is realistic —
the supervisor on site works for the operator, not the gig worker.
Left unchecked, this would let a company **starve a worker by inaction**: simply
never check them out and reclaim the funds.

Cofferdam neutralizes that asymmetry with two rules (detailed below): the
**worker can claim after a check-out timeout**, and **either party can escalate to
the arbiter**. The company keeps operational control of the witness; the worker
keeps an enforceable guarantee of payment.

---

## 2. Roles

| Role | Who | Powers |
|------|-----|--------|
| **Funder** | Company finance | Funds escrow; cancels/refunds before check-in |
| **Recruiter** | Company HR | Awards the worker; assigns/replaces the witness |
| **Witness** | On-site supervisor (company-appointed) | Attests check-in and check-out |
| **Worker** | The gig worker | Receives the escrow's token on check-out; can claim on timeout; can dispute |
| **Arbiter** | Neutral mediator / platform multisig | Resolves disputes by splitting funds |

The arbiter is never the funder, the recruiter, the witness or the awarded worker
(checked at construction, in `setWitness` and in `awardWorker`), and the worker is
never the funder, the recruiter or the witness.

---

## 3. Lifecycle

```
Created ──fund──▶ Funded ──awardWorker──▶ Funded ──checkIn──▶ Active ──checkOut──▶ Released
   │                │                                  │
   │cancel          │refund / reclaimNoShow            │claimAfterCheckoutTimeout
   ▼                ▼                                  ▼
Cancelled      Refunded / Void                     Released

        Funded or Active ──raiseDispute──▶ Disputed ──resolveDispute──────▶ Released
                                              │
                                              │claimAfterDisputeTimeout (arbiter silent)
                                              ▼
                                          Released
```

**Happy path:** `fund → awardWorker → setWitness? → checkIn → checkOut`. Check-out
auto-releases the full amount to the worker. (Funding happens first, then the worker
is awarded — in real life these are near-simultaneous.) When `amount` is set, `fund()`
must deposit exactly that; when `jobStartTime` is set, the check-in window (Rule C)
counts from the start time instead of creation.

---

## 4. The rules — real-life examples & settlement

### Rule A — Check-out auto-release (the normal case)

- **On-chain:** `checkOut()` (witness only, `Active`) transfers `fundedAmount` → worker.
- **Scenario:** A rope-access technician flies out, does the inspection, and the
  rig supervisor checks them out at end of shift.
- **Settlement:** Worker is paid in full, instantly, the moment the work is attested.
- **Why fair:** Payment is tied to an attestation that the job happened — neither
  party waits on the other's goodwill.

### Rule B — Refund + kill fee (company cancels before check-in)

- **On-chain:** `refund()` (funder only, `Funded`, within the check-in window).
  Pays the awarded worker `killFeeBps` of the amount; remainder returns to the funder.
  With nobody awarded yet, no kill fee is owed and the full amount returns to the
  funder (since 2026-10-15; before that the unpaid fee stayed in the contract).
- **Default:** `killFeeBps = 1000` (**10%**); allowed range **5%–25%** (500–2500 bps, enforced on-chain — see §5).
- **Scenario:** The company cancels the job the night before. The worker had already
  **turned down other offers** and may have started travelling.
- **Settlement:** Worker keeps a **cancellation fee** for the lost booking; company
  recovers the rest.
- **Why fair:** Mirrors staffing-platform practice (Instawork pays the worker up to
  4 hours; Indeed Flex 4–6 hours when the *client* cancels late). A funded booking
  is a commitment, not a free option.

### Rule C — Reclaim no-show (worker never checks in)

- **On-chain:** `reclaimNoShow()` (funder only, `Funded`, **after** `checkInTimeout`).
  Returns the **full** amount to the funder — **no kill fee**.
- **Scenario:** The worker simply never shows up by the deadline.
- **Settlement:** Company recovers everything; the worker who failed to show gets nothing.
- **Why fair:** Protects the company. A worker who no-shows has not incurred the
  costs the kill fee is meant to compensate (Instawork: no-show = no pay).

### Rule D — Worker claim after check-out timeout (witness inaction)

- **On-chain:** `claimAfterCheckoutTimeout()` (permissionless, `Active`, **after**
  `checkOutTimeout`). Releases the full amount to the **worker**.
- **Scenario:** The worker checked in and did the job, but the company's supervisor
  never calls `checkOut()` — lost, gone home, or deliberately stalling.
- **Settlement:** After the timeout, the **worker** claims the funds themselves.
- **Why fair:** This is the keystone anti-wage-theft rule. Because the witness is
  company-appointed, the **risk of witness inaction must sit with the company**, not
  the worker who showed up. Funds can only ever go to the predetermined worker, so
  the call is safe to leave permissionless.

### Rule E — Dispute → arbiter resolution (disagreement)

- **On-chain:** `raiseDispute(reason)` (funder, awarded worker, worker, or witness;
  `Funded` with an awarded worker, or `Active`) → `Disputed`. Then
  `resolveDispute(workerAmount)` (arbiter only) splits: `workerAmount` → worker,
  remainder → funder. A dispute needs a worker party: before an award the funder
  has Rules B and C, and a dispute could only have frozen the funds (since 2026-10-15).
- **Scenarios:**
  - Worker checked in but the witness disputes completion ("you left early").
  - Worker was sent home mid-shift and wants pay for showing up + partial work.
  - On-site conditions differed materially from what was agreed.
  - Company claims the worker checked in but did no real work.
- **Settlement:** A **neutral arbiter** weighs evidence and assigns any split from
  0% to 100% to the worker.
- **Why fair:** Either side can escalate, and the decision-maker has no stake.
  Mirrors Upwork (mediation → binding arbitration by a neutral third party) and
  Freelancer.com (milestone dispute → arbitration).

### Rule F — Cancel before funding

- **On-chain:** `cancel()` (funder only, `Created`). No funds are locked yet.
- **Scenario:** The company creates an escrow then calls off the role before funding it.
- **Settlement:** Nothing to move; escrow is closed.
- **Why fair:** No commitment has been made on-chain, so no compensation is owed.

### Rule G — Worker claim after dispute timeout (arbiter inaction)

- **On-chain:** `claimAfterDisputeTimeout()` (permissionless, `Disputed`, **after**
  `disputeWindow`). Releases the full amount to the **worker**. Disabled when
  `disputeWindow == 0`.
- **Scenario:** A dispute was raised but the neutral arbiter never resolves it —
  unavailable, unresponsive, or stalling — and the funds would otherwise sit locked
  forever.
- **Settlement:** Once the dispute window lapses, the **worker** claims the full amount.
- **Why fair:** Like witness inaction (Rule D), the risk of **arbiter silence sits
  with the system, not the worker who showed up**. A bounded window stops `Disputed`
  becoming a permanent freeze. Funds can only ever go to the predetermined worker, so
  the call is safe to leave permissionless.

---

## 5. Setting the kill fee fairly (5%–25%, default 10%)

The kill fee compensates a worker who **turned down other offers** when a company
cancels late. It must be large enough to deter casual cancellation, yet small
enough to remain a fair *decline-fee* rather than a penalty — so it is bounded
on-chain to **5%–25%**, with **10% recommended as the default**.

### What a fair amount looks like in USDC

Spot assignments vary widely by sector. Representative freelance/contractor rates:

| Sector band | Typical rate | ~1-day assignment | Source |
|-------------|--------------|-------------------|--------|
| Entry (QA, support, basic labor) | $10–$25/hr | ~$120–$200 | Harvest / Hubstaff 2024 |
| US average freelancer | ~$48/hr | ~$380 | FreelancerMap / BLS OES 2024 |
| Skilled (software dev) | ~$55/hr | ~$440 | Upwork Skills Index Q4 2024 |
| Premium (finance, healthcare, energy) | $100–$111/hr | ~$800–$900 | FreelancerMap 2025 |

So a single-assignment escrow typically holds **~$150–$1,000 USDC**, centred around
**$300–$500**. Applying the band to a representative **$400** assignment:

| Kill fee | Worker receives | When it fits |
|----------|-----------------|--------------|
| **5%** | $20 | long/large contracts or early-cancel windows — low opportunity cost relative to job size |
| **10%** (default) | $40 | most spot work — balanced |
| **15%** | $60 | short, skill-scarce roles |
| **25%** | $100 | offshore / hard-to-rebook slots where the worker declined a full rotation |

For comparison, staffing platforms express late-cancel pay as **hours of pay**
(Instawork up to 4h; Indeed Flex 4–6h). On a single 8-hour shift that is a large
fraction, but as a share of a multi-day or higher-value assignment it lands inside
the 5%–25% band. Cofferdam expresses the fee as a **percentage of the escrowed
amount**, so it scales correctly with job size instead of a fixed hour count.

### Why expose it as a choosable setting

The kill fee is set **per offer at creation**, and the worker sees it before
accepting. This turns worker protection into a **market signal**:

- A worker comparing two otherwise-equal offers prefers the one with the higher
  kill fee (more downside protection if the company backs out).
- Companies that need **reliable fulfilment** — they cannot afford an offshore slot
  going unfilled — raise their kill fee to attract and retain better workers.
- Companies running low-stakes, easily-rebooked work can stay near the 5% floor.

The result is healthy competition on **fairness**, not a race to the bottom: the
floor stops predatory offers, the ceiling stops the fee becoming a punitive
lock-in, and the market discovers the right level per sector. This is the opposite
of the blind-trust status quo, where cancellation terms are opaque or nonexistent.

---

## 6. Why it protects **both** sides

**Worker protections**
- Funds are provably locked **before** they travel — they never work on a promise.
- Late company cancellation pays a **kill fee** (Rule B).
- Witness inaction can't trap their pay — they **claim on timeout** (Rule D).
- They can **escalate to a neutral arbiter** at any active point (Rule E).
- If the arbiter then **goes silent**, they **claim after the dispute window** (Rule G).
- The **agreed pay can be locked at creation** (`amount`), so the payout is guaranteed on-chain before they accept.

**Company protections**
- A **no-show worker** lets the company recover everything (Rule C).
- The company keeps **operational control of the witness** (its own supervisor
  attests on site, and HR can rotate the witness via `setWitness`).
- The company can **dispute poor or non-existent work** (Rule E).
- Pre-funding cancellation is free (Rule F).

**Both**
- Every payout is tied to **verifiable on-chain state** (funded amount, timeouts,
  attestations) rather than a trusted intermediary's discretion.
- The **arbiter** is the neutral backstop, not a party with a financial stake.

---

## 7. Creation parameters

A spot escrow is created by calling `EscrowFactory.createSpotEscrow(token, policy, salt)`
(only `authorize`d callers, only in a token on the factory's allowlist). Inputs come in three layers.

### 7.1 `SpotEscrowPolicy` (12 fields)

| Field | Type | Meaning | Range / default | Demo control |
|-------|------|---------|-----------------|--------------|
| `funder` | `address` | Company Finance wallet (funds, can refund/reclaim) | non-zero | signed-in Finance wallet |
| `recruiter` | `address` | HR — awards worker, assigns/replaces witness | required non-zero | signed-in HR wallet |
| `workerNullifier` | `bytes32` | Unchecked: stored and emitted in `SpotEscrowCreated`, never read. Pass zero: a nullifier here would publish a person's identifier beside the job (workspace decision 0059). Leaves the policy with the clearance build (decisions 0083, 0103) | `0x0` | `0x0` |
| `checkInTimeout` | `uint32` (s) | Window for the worker to check in (Rule C) | — | **selectable** 1h / 6h / 24h / 3d (default 1h) |
| `checkOutTimeout` | `uint32` (s) | After this, a checked-in worker can self-claim (Rule D) | — | **selectable** 2m / 1h / 8h / 24h (default 2m demo) |
| `witness` | `address` | On-site supervisor (company-appointed; replaceable) | required non-zero | HR (fallback) |
| `arbiter` | `address` | Neutral dispute resolver | required non-zero | platform wallet |
| `killFeeBps` | `uint16` | Funder-cancellation fee paid to the worker (Rule B) | **500–2500 (5%–25%)**, default 1000 (10%) | **selectable** 5 / 10 / 15 / 25% |
| `amount` | `uint256` | **Agreed pay.** If non-zero, `fund()` must deposit exactly this — the worker gets an on-chain guarantee of the payout before accepting. `0` = unspecified (any amount). | `0` or an exact amount in the token's base units | demo amount (1 USDC) |
| `termsHash` | `bytes32` | Hash/pointer to the off-chain terms the worker accepted — binds the escrow to the agreement and gives the arbiter evidence. `0x0` = none. | any 32 bytes | demo terms hash |
| `jobStartTime` | `uint64` (unix s) | Scheduled start; the check-in window (Rule C) counts from here instead of creation. `0` = effective at creation. | `0` or future timestamp | `0` (at creation) |
| `disputeWindow` | `uint32` (s) | Bounds how long the arbiter has; after it the worker can claim a stuck dispute (Rule G). `0` = no deadline (arbiter must resolve). | `0` or seconds | **selectable** off / 2m / 24h / 7d (default 2m demo) |

### 7.2 CREATE2 salt

| Input | Type | Meaning |
|-------|------|---------|
| `salt` | `bytes32` | Deterministic address seed; pre-compute the escrow address with `predictSpotEscrowAddress(token, policy, salt)` before deploying. Demo uses `recruiterId:workerId:timestamp`. |

### 7.3 The token and the factory

| Input | Where | Meaning |
|-------|-------|---------|
| `token` | `createSpotEscrow`'s first argument, immutable in the escrow | The escrow's one ERC-20, from the factory's `allowedTokens`, which only the factory's owner changes (USDC and BRS; pBRL on Base Sepolia). Amounts are in its base units. Part of the CREATE2 address and of the runtime code hash. |
| authorization | factory `authorizedCallers` | Only authorized callers (HR / backend) may create escrows. |

> **On the funded amount:** when `amount` is set in the policy, `fund()` must deposit
> exactly that — the payout is fixed on-chain before the worker accepts. When `amount`
> is `0`, the funded amount is whatever the funder approves and deposits in `fund()`.

### 7.4 Future candidates (not yet in the policy)

`amount`, `termsHash`, `jobStartTime`, and `disputeWindow` are now **shipped** (see
§7.1). Remaining ideas that would require a further contract change + redeploy:

| Candidate | Type | Why it helps |
|-----------|------|--------------|
| `evidenceURI` | `string` / `bytes32` | On-chain pointer to dispute evidence (photos, logs) so the arbiter's input is auditable, not off-band. |
| `milestones` | `uint256[]` | Split a multi-day assignment into staged releases instead of a single check-out. |
| `secondaryWitness` | `address` | Require two attestations (e.g. safety officer + supervisor) for high-risk sites. |
| `autoReleaseAt` | `uint64` | Release to the worker automatically at a timestamp if no dispute is open — removes reliance on the witness calling `checkOut()` at all. |

---

## 8. Real-world references

- **Instawork** — business late-cancel pays the worker up to 4 hours; no-show / weather = no pay.
- **Indeed Flex** — client late-cancel pays 4–6 hours; worker late-cancel earns a strike.
- **Upwork** — fixed-price escrow with mediation → binding arbitration by a neutral third party.
- **Freelancer.com / Fiverr** — milestone escrow with multi-stage dispute and arbitration.

Cofferdam encodes the protective intent of these policies into **enforceable
on-chain rules**, removing the need to trust a platform's discretion.
