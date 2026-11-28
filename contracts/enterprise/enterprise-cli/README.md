# Cofferdam Enterprise CLI

An interactive CLI that runs the enterprise contracts on a local Anvil node: the
registries, an org tree and both escrows, each step signed by the role the
contract checks. Anvil's public test accounts only; never a real network.

## Quick Start

```bash
# 1. Start local Anvil node (Base-forked)
yarn node:start

# 2. Compile contracts
yarn compile

# 3. Launch enterprise CLI
yarn enterprise:cli
```

## State File

All on-chain confirmations and company state are persisted to `.cofferdam-enterprise.json`.
This file is the single source of truth for the CLI session — it tracks:

- Deployed contract addresses (CompanyRegistry, CorporateRegistry, EscrowFactory, USDC)
- Company registrations (domain → companyAnchor, wallet, pause state)
- Org trees (employees, Merkle root, generation, publish tx)
- Escrow records (address, type, state, amount, worker, tx hashes)
- Circle DAA mint records (simulated)

## Wallets

Uses Anvil's 10 prefunded accounts derived from the standard test mnemonic:

| # | Label     | Role        |
|---|-----------|-------------|
| 0 | deployer  | deploys contracts |
| 1 | finance   | company treasury, funds escrows |
| 2 | hr        | registers companies, manages org |
| 3 | manager   | approves payroll |
| 4 | worker-1  | spot escrow worker |
| 5 | worker-2  | spot escrow worker |
| 6 | worker-3  | spot escrow worker |
| 7 | witness   | escrow witness |
| 8 | arbitrator| dispute resolution |
| 9 | spare     | spare |

## Guided Lifecycle

### 1. Deploy Contracts + USDC

Deploy `CofferdamCompanyRegistry`, `CofferdamCorporateRegistry`, `EscrowFactory`, and
a mock USDC contract (simulates Circle DAA mint contract). All addresses saved to state.

### 2. Circle DAA Mint

Mint USDC to the deployer wallet for a specific company. In production, this maps to
Circle's DAA mint-to-company flow — one USDC contract per enterprise client.

### 3. Register Company

Register a company by domain (e.g. `acme.com`). The CLI:
- Canonicalizes the domain
- Derives `companyAnchor = keccak256("cofferdam-company-v1" || canonicalDomain)`
- Simulates DNS TXT proof (`_cofferdam-verify.<domain>`)
- Submits `registerCompany(domainHash, companyAnchor, companyWallet, dnsProofHash)` on-chain, with an Anvil account as the company's wallet
- Saves company to state JSON

### 4. Org Tree (CSV Import → Merkle → Publish)

1. **Generate sample CSV** or create your own:
   ```
   address,role,salary,label
   0x70997970C51812dc3A010C7d01b50e0d17dc79C8,manager,8000,Alice Chen
   0x3C44CdDdB6a900fa2B585dd299e03d12FA4293BC,engineer,5000,Bob Silva
   ```
2. **Import CSV** — parses and saves employees to state
3. **Build Merkle tree** — computes `keccak256(abi.encode(worker, roleHash))` leaves,
   builds binary tree matching Solidity `_verifyMerkleProof`
4. **Publish org root** — calls `updateOrgRoot(companyAnchor, merkleRoot)` on `CorporateRegistry`
5. **Generate proof** — for any employee, computes the Merkle proof needed for payroll claims

### 5. Spot Escrow (Gig/Temporary Work)

Full lifecycle: **Create → Fund → Award → Check-in → Check-out (pays)**

- The policy's twelve fields: the company's wallet funds; the recruiter (`hr`),
  witness (`witness`) and arbiter (`arbitrator`) default to the Anvil accounts
  named for them; `workerNullifier` is zero
- The funder deposits USDC via `approve` + `fund`; the recruiter awards a worker
- The witness checks the awarded worker in, and checking out pays them in the
  same transaction
- Exits: claim after the check-out timeout (anyone), dispute (a party) and
  resolve (the arbiter), cancel, refund with the kill fee, reclaim a no-show

### 6. Payroll Escrow (Recurring Salary)

Full lifecycle: **Create → Fund → Manager Approve → Claim**

- The policy names the employee (account and role hash) and the approving role
- Funder deposits USDC
- A manager approves with the Merkle proof of their own leaf (if required)
- After pay period + release delay, anyone can claim with the employee's Merkle proof; the pay goes to the named employee
- The funder or the employee may dispute; the funder refunds a disputed period

## Architecture

```
contracts/enterprise/enterprise-cli/
├── index.ts              # Main entry point + menu
├── lib/
│   ├── config.ts         # EnterpriseState model + JSON persistence
│   ├── wallets.ts        # Anvil prefunded wallets (10 accounts with roles)
│   ├── artifacts.ts      # Hardhat artifact loader + contract deploy/get
│   ├── format.ts         # Terminal formatting helpers
│   ├── merkle.ts         # Merkle tree builder + proof generator
│   ├── provisioning.ts   # Deterministic wallet provisioning per employee
│   └── csv.ts            # Workday CSV parser + sample generator
└── menus/
    ├── deploy.ts         # Contract deployment + Circle DAA mint
    ├── company.ts        # Company registration, info, pause
    ├── orgtree.ts        # CSV import, manual build, Merkle, publish root, proof gen
    ├── spot.ts           # Spot escrow full lifecycle
    ├── payroll.ts        # Payroll escrow full lifecycle
    └── state.ts          # Dashboard with on-chain state reads
```

## Contracts

| Contract | Path | Purpose |
|----------|------|---------|
| `CofferdamCompanyRegistry` | `enterprise/company/` | Company registration with DNS proof |
| `CofferdamCorporateRegistry` | `enterprise/company/` | Org root + witness delegation + pause |
| `EscrowFactory` | `enterprise/escrow/` | Deploys Spot and Payroll escrows |
| `CofferdamSpotEscrow` | `enterprise/escrow/` | Temporary/gig escrow with check-in/out |
| `CofferdamPayrollEscrow` | `enterprise/escrow/` | Recurring payroll with Merkle proof claims |
| `USDC` (mock) | `test/` | ERC20 with 6 decimals, unrestricted mint |

## Nomenclature

- **companyAnchor**: `keccak256("cofferdam-company-v1" || canonicalDomain)` — global, immutable,
  domain-derived on-chain identity. Distinct from `companyRef` used in Cofferdam's local data model.
- **DNS proof**: `TXT _cofferdam-verify.<domain> = cofferdam-site-verification=<hash>`
- **Circle DAA**: One USDC contract per enterprise client (simulated here with mock ERC20)
