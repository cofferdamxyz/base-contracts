# Cofferdam Enterprise Module

On-chain corporate management for companies migrating payroll and treasury operations to Base.

The enterprise module lets a company register its domain, build an organizational hierarchy, provision wallets for employees, fund escrows from a company treasury, and settle payroll in USDC — all through smart contracts that are agnostic of whatever off-chain UI is built on top.

---

## Architecture

```
contracts/enterprise/
├── company/
│   ├── CofferdamCompanyRegistry.sol    # Domain-proof company registration
│   └── CofferdamCorporateRegistry.sol  # Merkle org root + witness delegation + pause
├── escrow/
│   ├── IEscrow.sol                     # Shared interface (states + events)
│   ├── EscrowFactory.sol               # CREATE2 deployment of Spot + Payroll escrows
│   ├── CofferdamSpotEscrow.sol         # Gig/temporary work escrow (check-in/out)
│   └── CofferdamPayrollEscrow.sol      # Recurring salary escrow (Merkle proof claims)
├── treasury/
│   └── CofferdamSubTreasuryFactory.sol # Role-bound sub-treasuries with spending caps (P2)
└── wallet/
    └── CofferdamWalletBind.sol         # SSO-proof linking of existing wallets (P2)
```

---

## Contracts

### CofferdamCompanyRegistry

Registers a company on-chain using a DNS-based domain ownership proof.

**Flow:**
1. IT admin publishes a TXT record: `_cofferdam-verify.<domain> = cofferdam-site-verification=<32 hex>`
2. Cofferdam backend verifies the TXT record off-chain
3. Backend submits `registerCompany(domainHash, companyAnchor, dnsProofHash)` on-chain
4. Company is registered with a deterministic `companyAnchor`

**Key identifiers:**
- `companyAnchor = keccak256("cofferdam-company-v1" || canonicalDomain)` — global, immutable, domain-derived on-chain identity
- `domainHash = keccak256(canonicalDomain)` — lookup key

**Functions:**
| Function | Access | Purpose |
|---|---|---|
| `registerCompany(domainHash, companyAnchor, dnsProofHash)` | Cofferdam backend | Register a new company |
| `pauseCompany(domainHash)` | Cofferdam admin | Emergency freeze |
| `unpauseCompany(domainHash)` | Cofferdam admin | Unfreeze |
| `getCompanyWallet(domainHash)` | Read | Returns company treasury address |
| `isCompanyPaused(domainHash)` | Read | Check pause state |

### CofferdamCorporateRegistry

Stores the Merkle root of each company's organizational tree. The root reveals zero org-chart structure (no headcount, no role distribution, no supervisor chain). Leaves are stored off-chain; only the root is on-chain.

**Functions:**
| Function | Access | Purpose |
|---|---|---|
| `updateOrgRoot(companyAnchor, newRoot)` | Company wallet | Publish a new Merkle root (increments generation) |
| `getOrgRoot(companyAnchor)` | Read | Returns root, generation, updatedAt |
| `delegateWitness(companyAnchor, witness)` | Company wallet | Authorize a witness for spot escrows |
| `revokeWitness(companyAnchor, witness)` | Company wallet | Revoke witness |
| `pauseCompany(companyAnchor)` | Cofferdam admin | Emergency freeze |
| `unpauseCompany(companyAnchor)` | Cofferdam admin | Unfreeze |

### EscrowFactory

Single entry point for deploying escrows. Uses CREATE2 for deterministic addresses.

**Currency.** Each escrow holds one ERC-20, named at creation and immutable in
that escrow (workspace decision 0100, question 7, ruled 2026-11-26). The factory
creates escrows only in tokens on `allowedTokens`, which only its owner (the
Cofferdam Safe on mainnet) changes: USDC and BRS (Pods' pBRL on Base Sepolia).
Amounts are in the token's base units, so the escrows read no decimals (USDC
and mainnet BRS 6, pBRL 18). Removing a token stops new escrows in it; escrows
already made keep working. The escrows move tokens through SafeERC20 and refuse
a `fund` that delivers less than the amount (a fee-on-transfer token).

**Functions:**
| Function | Purpose |
|---|---|
| `createSpotEscrow(token, policy, salt)` | Deploy a `CofferdamSpotEscrow` in an allowed token |
| `predictSpotEscrowAddress(token, policy, salt)` | Its CREATE2 address |
| `createPayrollEscrow(token, funder, companyOrgRoot, policy, salt)` | Deploy a `CofferdamPayrollEscrow` in an allowed token |
| `allowToken(token)` / `disallowToken(token)` | Owner: change the allowlist (`TokenAllowed` carries the token's decimals) |
| `authorize(caller)` / `revoke(caller)` | Owner: who may create escrows |

### CofferdamSpotEscrow

For temporary/gig work. Worker is NOT an employee — identity is via Self.xyz nullifier, not the Merkle org tree.

**State machine:**
```
Created → Funded → Active → Pending → Released
                ↓         ↓        ↓
            Refunded   Cancelled  Disputed → Refunded
```

**Flow:**
1. **Funder** creates escrow with policy (funder, workerNullifier, timeouts, witness)
2. **Funder** calls `fund(amount)` — deposits the escrow's token
3. **Worker** calls `checkIn(workerAddress)` — resolves identity, starts work
4. **Worker** calls `checkOut()` — completes work
5. After dispute window, **anyone** calls `release()` — the token transferred to worker
6. **Funder** can `cancel()` before funding or `refund()` after funding (if funded but not checked in)

**Policy struct:**
```solidity
struct SpotEscrowPolicy {
    address funder;          // company treasury
    bytes32 workerNullifier; // Self.xyz nullifier
    uint32  checkInTimeout;  // worker must check in within N seconds
    uint32  checkOutTimeout; // auto-release if worker doesn't check out
    uint32  disputeWindow;   // dispute window after check-out
    address witness;         // optional witness (0 = none)
}
```

### CofferdamPayrollEscrow

For recurring calendar-based salary payments. Worker IS an employee — identity is verified via Merkle proof against the company's org tree root.

**State machine:**
```
Created → Funded → Pending → Released
                ↓           ↓
            Refunded     Disputed → Refunded
```

**Flow:**
1. **Finance** creates escrow (triggers intent) — funder is always `companyWallet`
2. **Treasury** calls `fund(amount)` — deposits USDC
3. **Manager/CFO/CEO** calls `managerApprove()` (if `managerApproval = true`)
4. After `payPeriodEnd + releaseDelay`, **employee** calls `claim(workerAddress, merkleProof)`
5. Contract verifies Merkle membership and transfers USDC to worker
6. **Dispute** window available after release for challenging

**Policy struct:**
```solidity
struct PayrollEscrowPolicy {
    bytes32 workerRole;      // keccak256(title) — must match Merkle leaf
    uint48  payPeriodStart;  // unix seconds
    uint48  payPeriodEnd;    // unix seconds
    uint32  releaseDelay;    // seconds after payPeriodEnd
    uint32  disputeWindow;   // dispute window after release
    bool    managerApproval; // require manager sign-off
}
```

**Merkle verification:**
```solidity
leaf = keccak256(abi.encode(workerAddress, workerRole))
node = keccak256(abi.encodePacked(min(a,b), max(a,b)))
```

### CofferdamSubTreasuryFactory (P2)

Creates role-bound sub-treasury wallets for finance officers, managers, and AI agents. Each sub-treasury has USDC spending caps and role-based permissions. May be replaced by Base Spend Permissions.

### CofferdamWalletBind (P2)

Allows a worker who already has a Cofferdam account (passkey-based Base Account) to bind it to their enterprise identity. They prove ownership of their company email via SSO login, and their existing wallet address is mapped to the company's Merkle leaf instead of provisioning a new account.

---

## Role Model

Based on Workday's security model — role-based access control with management levels driving approval authority.

### Roles

| Role | Who | On-Chain Authority |
|---|---|---|
| **Platform operator** | Cofferdam (us) | Deploys contracts, emergency pause |
| **IT admin** | Company IT department | Registers domain, builds org tree, sets up departments/privileges |
| **Company treasury** | `companyAnchor` — domain-derived, multisig-controlled | Funds all escrows, holds USDC from Circle DAA mint |
| **Finance** | Finance department employee | Creates payroll intents (triggers escrow creation) |
| **Manager / CFO / CEO** | Management-level employees | Approves payrolls via `managerApprove()` |
| **Employee** | Any worker in the org tree | Claims payroll via `claim()` with Merkle proof |
| **Contractor** | External worker (not in org tree) | Uses spot escrow with Self.xyz identity |
| **Witness** | Delegated by company | Optional approval for spot escrow release |

### Management Levels (Workday-aligned)

| Level | Can Approve Payroll | Can Create Intent |
|---|---|---|
| CEO | Yes | Yes |
| C-Type Executive (CFO, COO, CTO) | Yes | Yes |
| Executive Vice President | Yes | Yes |
| Vice President | Yes | Yes |
| Senior Director | Yes | Yes |
| Director | Yes | Yes |
| Manager | No (P2: department-level) | No |
| Supervisor | No | No |
| Individual Contributor | No | No |

### CSV Format (Workday Export)

```
employee_id,name,title,salary,manager_id,department,email,management_level,is_manager,worker_type
```

| Column | Required | Description |
|---|---|---|
| `employee_id` | Yes | Unique ID (e.g. EMP001) |
| `name` | Yes | Full name |
| `title` | Yes | Job title |
| `salary` | Yes | Annual salary in USD |
| `manager_id` | No | References another employee_id |
| `department` | No | Department name |
| `email` | No | Auto-derived as `name@domain.com` if blank |
| `management_level` | No | CEO / C-Type Executive / VP / Director / Manager / Supervisor / IC |
| `is_manager` | No | true/false |
| `worker_type` | No | Employee / Contingent Worker |

---

## End-to-End Lifecycle

### Phase 1: Company Onboarding

```
Cofferdam deploys contracts (one-time, platform-level)
    ↓
IT admin arrives at cofferdam.xyz/enterprise
    ↓
IT admin verifies domain via DNS TXT challenge
    → _cofferdam-verify.acme.com = cofferdam-site-verification=<hash>
    ↓
Cofferdam backend verifies DNS, submits proof on-chain
    → registerCompany(domainHash, companyAnchor, dnsProofHash)
    ↓
companyAnchor derived: keccak256("cofferdam-company-v1" || "acme.com")
companyWallet = multisig/Safe (controlled by company authorized signers)
```

### Phase 2: Org Tree Building

**Option A — Batch import (Workday CSV):**
```
IT admin exports custom report from Workday / Gusto / ADP
    ↓
CSV: employee_id,name,title,salary,manager_id,department,email,management_level,is_manager,worker_type
    ↓
Cofferdam imports CSV, provisions deterministic wallets for each employee
    → m/44'/60'/0'/0/<index> from company-specific mnemonic
    → Emails auto-derived as firstname.lastname@acme.com where missing
    ↓
Cofferdam dispatches onboarding emails
    → Tier 2: SSO via company email (for companies with identity provider)
    → Tier 1: Deeplink from email (for smaller companies / personal emails)
    ↓
Employees complete Cofferdam onboarding (passkey-based, no MetaMask)
```

**Option B — Build manually (brick by brick):**
```
IT admin adds employees one by one via dashboard
    → Sets name, title, salary, management level, department
    → Selects manager from already-added employees
    → Repeats until org tree is complete
    ↓
Provision wallets + dispatch emails (same as Option A)
```

### Phase 3: Treasury Funding

```
Company sends KYB documents to Cofferdam
    ↓
Cofferdam routes KYB to Circle DAA
    ↓
Company wires fiat to Circle
    ↓
Circle mints USDC to companyWallet (the companyAnchor / treasury)
    → One Circle DAA per company (not per consumer/vertical)
    ↓
Company treasury now holds USDC on Base
```

### Phase 4: Payroll Cycle

```
Finance employee creates payroll intent
    → Selects employee from org tree
    → Sets pay period, amount, manager approval flag
    → EscrowFactory.createPayrollEscrow(USDC, companyWallet, orgRoot, policy, salt)
    → Funder = companyWallet (always the treasury)
    ↓
Company treasury funds the escrow
    → fund(amount) — USDC transferred from treasury to escrow
    ↓
Manager / CFO / CEO approves
    → managerApprove() — if managerApproval = true
    ↓
After payPeriodEnd + releaseDelay, employee claims
    → claim(workerAddress, merkleProof)
    → Contract verifies Merkle membership against orgRoot
    → USDC transferred to employee's provisioned wallet
```

### Phase 5: Spot Work (Contractors)

```
Company creates spot escrow for a gig/contract
    → EscrowFactory.createSpotEscrow(USDC, policy, salt)
    → Worker identity = Self.xyz nullifier (not org tree)
    ↓
Treasury funds escrow
    → fund(amount)
    ↓
Worker checks in
    → checkIn(workerAddress)
    ↓
Worker checks out
    → checkOut()
    ↓
After dispute window, anyone calls release()
    → USDC transferred to worker
```

---

## Concrete Example: Acme Manufacturing

### Company

| Field | Value |
|---|---|
| Domain | `acme.com` |
| companyAnchor | `keccak256("cofferdam-company-v1" \|\| "acme.com")` |
| companyWallet | `0x742d...` (Safe multisig, 2/3 threshold: CFO + CEO + Cofferdam fallback) |
| USDC balance | 500,000 USDC (minted via Circle DAA after KYB + $500K wire) |

### Org Tree (CSV Import)

```csv
employee_id,name,title,salary,manager_id,department,email,management_level,is_manager,worker_type
EMP001,James Whitfield,Chief Executive Officer,450000,,Executive,james@acme.com,CEO,true,Employee
EMP002,Sofia Mendez,Chief Financial Officer,380000,EMP001,Finance,sofia@acme.com,C-Type Executive,true,Employee
EMP003,Raj Patel,Chief Operating Officer,370000,EMP001,Operations,raj@acme.com,C-Type Executive,true,Employee
EMP004,Linda Chen,VP Engineering,280000,EMP001,Engineering,linda@acme.com,Vice President,true,Employee
EMP005,Marcus Oliveira,VP Operations,260000,EMP003,Operations,marcus@acme.com,Vice President,true,Employee
EMP006,Ana Rivera,Finance Director,220000,EMP002,Finance,ana@acme.com,Director,true,Employee
EMP007,David Kim,Engineering Manager,175000,EMP004,Engineering,david@acme.com,Manager,true,Employee
EMP008,Priya Sharma,Senior Engineer,140000,EMP007,Engineering,priya@acme.com,Individual Contributor,false,Employee
EMP009,Carlos Santos,Senior Engineer,135000,EMP007,Engineering,carlos@acme.com,Individual Contributor,false,Employee
EMP010,Emma Johnson,Engineer,115000,EMP007,Engineering,emma@acme.com,Individual Contributor,false,Employee
EMP011,Tomas Silva,Operations Manager,130000,EMP005,Operations,tomas@acme.com,Manager,true,Employee
EMP012,Lucia Ferreira,Operations Supervisor,95000,EMP011,Operations,lucia@acme.com,Supervisor,true,Employee
EMP013,John Davis,Senior Technician,82000,EMP012,Operations,john@acme.com,Individual Contributor,false,Employee
EMP014,Maria Costa,Technician,75000,EMP012,Operations,maria@acme.com,Individual Contributor,false,Employee
EMP015,Ahmed Hassan,HR Partner,98000,EMP006,Human Resources,ahmed@acme.com,Individual Contributor,false,Employee
EMP016,Yuki Tanaka,Payroll Specialist,85000,EMP006,Finance,yuki@acme.com,Individual Contributor,false,Employee
EMP017,Pedro Alvarez,Field Service Technician,72000,EMP012,Operations,pedro@acme.com,Individual Contributor,false,Contingent Worker
EMP018,Sarah O'Brien,IT Administrator,105000,EMP004,IT,sarah@acme.com,Individual Contributor,false,Employee
```

### Provisioned Wallets (deterministic, company-specific mnemonic)

| Employee | Title | Management Level | Email | Wallet Address |
|---|---|---|---|---|
| James Whitfield | CEO | CEO | james@acme.com | `0xF9ff...3bE8` |
| Sofia Mendez | CFO | C-Type Executive | sofia@acme.com | `0x55bE...6b46` |
| Raj Patel | COO | C-Type Executive | raj@acme.com | `0xa448...7A74` |
| Priya Sharma | Senior Engineer | IC | priya@acme.com | `0x3C44...93BC` |
| Pedro Alvarez | Field Service Tech | IC | pedro@acme.com | `0x90F7...1eC8` |

Each wallet is derived at `m/44'/60'/0'/0/<index>` from a company-specific mnemonic. Employees bind their wallet to a passkey-based Base Account during onboarding.

### Merkle Tree

```
Leaf = keccak256(abi.encode(workerAddress, keccak256(title)))

Leaf 0: keccak256(abi.encode(0xF9ff...3bE8, keccak256("Chief Executive Officer")))
Leaf 1: keccak256(abi.encode(0x55bE...6b46, keccak256("Chief Financial Officer")))
  ...
Leaf 17: keccak256(abi.encode(0x90F7...1eC8, keccak256("Field Service Technician")))

Root: 0x8a3f... (published to CofferdamCorporateRegistry)
```

The root reveals nothing about headcount, roles, or reporting structure. Only someone with the off-chain leaf data (stored in R2) can reconstruct the tree.

### Payroll Escrow — Priya Sharma (Senior Engineer)

```
Finance (Yuki Tanaka, EMP016) creates payroll intent:
  → employee: Priya Sharma (EMP008)
  → workerRole: keccak256("Senior Engineer")
  → payPeriodStart: 1781952475 (July 1, 2026)
  → payPeriodEnd: 1784544475 (July 31, 2026)
  → releaseDelay: 259200 (3 days after period end)
  → disputeWindow: 604800 (7 days)
  → managerApproval: true
  → amount: 11,666.67 USDC (monthly = 140,000 / 12)
  → funder: 0x742d... (company treasury)

Treasury funds escrow:
  → fund(11666670000)  // 6 decimals
  → USDC transferred from treasury to escrow contract

Manager (David Kim, EMP007) approves:
  → managerApprove()
  → State: Funded → Pending

After Aug 3, 2026 (payPeriodEnd + releaseDelay):
  Priya claims:
  → claim(0x3C44...93BC, merkleProof)
  → Contract verifies: keccak256(abi.encode(0x3C44...93BC, keccak256("Senior Engineer")))
    is a leaf in the org tree with root = published root
  → USDC transferred to Priya's wallet
  → State: Pending → Released
```

### Spot Escrow — Pedro Alvarez (Field Service Technician, Contingent Worker)

```
Operations Manager (Tomas Silva, EMP011) creates spot escrow:
  → workerNullifier: Self.xyz nullifier hash (Pedro proves identity off-chain)
  → checkInTimeout: 86400 (24 hours)
  → checkOutTimeout: 604800 (7 days)
  → disputeWindow: 172800 (2 days)
  → witness: 0x0000... (none)
  → amount: 6,000 USDC (one-off gig)
  → funder: 0x742d... (company treasury)

Treasury funds escrow:
  → fund(6000000000)

Pedro checks in:
  → checkIn(0x90F7...1eC8)
  → State: Funded → Active

Pedro completes work, checks out:
  → checkOut()
  → State: Active → Pending

After 2-day dispute window:
  → release()
  → USDC transferred to Pedro's wallet
  → State: Pending → Released
```

---

## Design Principles

1. **Contracts are agnostic** — the base contracts don't know about Cofferdam's web UI, SSO, or off-chain infrastructure. Any off-chain system can integrate.

2. **Treasury is the root of trust** — `companyWallet` (the `companyAnchor`) is the canonical funder for all escrows. Finance creates intents; treasury funds; managers approve; employees claim.

3. **Merkle tree for privacy** — only the root is on-chain. Zero headcount, role distribution, or reporting structure is revealed. Leaves are stored off-chain (R2) and provided as proofs at claim time.

4. **Domain-derived identity** — `companyAnchor = keccak256("cofferdam-company-v1" || canonicalDomain)` is global, immutable, and portable across consumers/verticals. One company, one anchor, one Circle DAA.

5. **Two onboarding tiers** — Tier 2 (SSO via company email for enterprises with identity providers) and Tier 1 (deeplink from email for smaller companies or personal email addresses). Both end up with a passkey-based Base Account — no MetaMask, no seed phrases.

6. **Cofferdam is the rail, not a party** — escrow contracts govern fund release; Cofferdam never holds custody. The non-custodial boundary is always maintained.

7. **Circle DAA for fiat on-ramp** — one USDC contract per company. Company wires fiat → Circle mints USDC to `companyWallet` on Base. No exchanges, no DEX, no bridges.

---

## Escrow State Enum

```solidity
enum EscrowState {
    Created,    // 0 — deployed, not funded
    Funded,     // 1 — the escrow's token deposited
    Active,     // 2 — worker checked in (Spot only)
    Pending,    // 3 — awaiting release condition
    Released,   // 4 — the token released to worker
    Disputed,   // 5 — dispute raised
    Cancelled,  // 6 — funder cancelled before funding
    Refunded,   // 7 — funds returned to funder
    Void        // 8 — timeout / breach
}
```

All state transitions emit `EscrowStateChanged(escrowId, fromState, toState, actor, timestamp, proofHash)` for audit trails.

---

## CLI Testing

The enterprise CLI (`contracts/enterprise/enterprise-cli/`) provides a full simulation on Anvil:

```bash
yarn node:start          # Start local Anvil (Base-forked)
yarn compile             # Compile contracts
yarn enterprise:cli      # Launch interactive CLI
```

**Guided flow:**
1. Deploy contracts + mock USDC
2. Circle DAA mint (simulates USDC mint to company treasury)
3. Register company (domain proof)
4. Build org tree (CSV import or manual entry → provision wallets → build Merkle → publish root)
5. Create payroll escrow (finance creates intent, treasury funds, manager approves, employee claims)
6. Create spot escrow (treasury funds, worker checks in/out, release)

State persists to `.cofferdam-enterprise.json`.
