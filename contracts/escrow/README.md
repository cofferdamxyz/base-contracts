# Escrows and company registries

The escrows and the company registries on Base: per-job spot escrows, per-period payroll escrows, the factory that creates them, and the registries that record a verified company and its org root. They were the private module `cofferdamxyz/enterprise-contracts` until it was merged here, history included (workspace decision 0109).

These files describe the contracts as written. The design (onboarding, SSO, treasuries, the plane's routes) lives in the Cofferdam workspace: `docs/product/enterprise.md`, `docs/product/work-wallet.md` and `docs/architecture/contracts.md`. The worker-facing rules of the spot escrow are in [`SPOT_ESCROW_RULES.md`](SPOT_ESCROW_RULES.md).

## Layout

```
contracts/company/
  CofferdamCompanyRegistry.sol     the registrar's record of verified companies and the wallet each signs with
  CofferdamCorporateRegistry.sol   per-company org root and witness delegation, written by the company's wallet
contracts/escrow/
  IEscrow.sol                      the state enum and the events every escrow emits
  EscrowFactory.sol                CREATE2 factory for both escrows, with a token allowlist
  CofferdamSpotEscrow.sol          one job: fund, award, witness check-in and check-out, kill fee, arbiter
  CofferdamPayrollEscrow.sol       one pay period for one employee, proven against the org root
  SPOT_ESCROW_RULES.md             the spot escrow's rules and parameters
cli/enterprise/                    an interactive CLI that runs the contracts on a local Anvil node
```

The private module also held two P2 skeletons, `CofferdamSubTreasuryFactory` and `CofferdamWalletBind`, with no access control and never deployed. They were left out here (workspace decision 0109) and remain in the history: `git show 19cdbda:treasury/CofferdamSubTreasuryFactory.sol` (enterprise-contracts `19cdbda`, reachable through the merge).

## Who may do what

No Cofferdam key can write a company's state or move its funds (workspace decision 0026). The registrar may only register a company and pause it. The arbiter acts only on a disputed spot escrow, between its funder and worker (decision 0027).

| Contract | Caller | May |
|---|---|---|
| `CofferdamCompanyRegistry` | owner (the registrar: the Cofferdam Safe on mainnet; two-step transfer) | `registerCompany(domainHash, companyAnchor, companyWallet, dnsProofHash)` once per domain and per anchor; `pauseCompany`, `unpauseCompany` |
| `CofferdamCorporateRegistry` | the company's wallet (`companyWalletOf(anchor)`) | `updateOrgRoot`, `delegateWitness`, `revokeWitness` |
| | owner (the registrar; two-step transfer) | `pauseCompany`, `unpauseCompany`, which block root updates and nothing else |
| `EscrowFactory` | owner, named in the constructor (the Cofferdam Safe on mainnet, from its first block; two-step transfer: `transferOwnership`, then the nominee's `acceptOwnership`) | `authorize` / `revoke` callers; `allowToken` / `disallowToken` |
| | an authorized caller | `createSpotEscrow(token, policy, salt)`, `createPayrollEscrow(token, funder, orgRoot, policy, salt)`, in an allowed token only |

`companyAnchor = keccak256("cofferdam-company-v1" || canonicalDomain)` and `domainHash = keccak256(canonicalDomain)`. The DNS TXT proof (`_cofferdam-verify.<domain>`) is checked off-chain; its hash is recorded in `CompanyRegistered`.

## Currency

Each escrow holds one ERC-20, named at creation and immutable in that escrow (workspace decision 0100, question 7). The factory creates escrows only in tokens on `allowedTokens`: USDC and BRS (Pods' pBRL on Base Sepolia). Amounts are in the token's base units, so no escrow reads decimals. Tokens move through SafeERC20, and `fund` refuses a receipt short of the amount (a fee-on-transfer token). Every event that moves an amount names its token. Removing a token stops new escrows in it; escrows already made keep working.

## `CofferdamSpotEscrow`

One contract per job. The worker is not an employee and is in no org tree.

| Role | Policy field | Rules |
|---|---|---|
| Funder | `funder` | Funds; cancels before funding; refunds before the check-in deadline (an awarded worker gets the kill fee); reclaims a no-show |
| Recruiter | `recruiter` | Required. Awards the worker; assigns and replaces the witness |
| Witness | `witness` | Required. Checks the awarded worker in and out. Never the arbiter or the worker; the funder only when the escrow was created with funder == witness (`selfWitnessed`) |
| Arbiter | `arbiter` | Required. Never the funder, recruiter, witness or worker. Splits a disputed amount |
| Worker | `awardedWorker` → `worker` | Never the funder, recruiter, witness or arbiter. Fixed once awarded |

Policy fields besides the roles: `checkInTimeout` (from `jobStartTime`, or creation when it is 0), `checkOutTimeout` (from check-in), `killFeeBps` (500–2500), `amount` (if nonzero, `fund` must match it), `termsHash`, `disputeWindow` (0 = no deadline), and `workerNullifier`, which is unchecked and should be zero (workspace decision 0059).

| Step | Caller | State | Effect |
|---|---|---|---|
| `fund(amount)` | funder | Created → Funded | pulls the token |
| `awardWorker(worker)` | recruiter | Funded | fixes the worker |
| `setWitness(w)` | recruiter | Created, Funded or Active | rotates the witness; appends to `witnessHistory` |
| `checkIn(worker)` | witness | Funded → Active | the awarded worker, before the deadline |
| `checkOut()` | witness | Active → Released | pays the worker in the same transaction |
| `cancel()` | funder | Created → Cancelled | |
| `refund()` | funder | Funded → Refunded | before the check-in deadline; kill fee to an awarded worker, the rest to the funder |
| `reclaimNoShow()` | funder | Funded → Void | after the check-in deadline; full amount |
| `claimAfterCheckoutTimeout()` | anyone | Active → Released | pays the worker |
| `raiseDispute(reason)` | funder, worker or witness | Funded (awarded) or Active → Disputed | |
| `resolveDispute(workerAmount)` | arbiter | Disputed → Released | any split between worker and funder |
| `claimAfterDisputeTimeout()` | anyone | Disputed → Released | after `disputeWindow` (if nonzero): the full amount to the worker |

Every path pays the predetermined worker or the funder, never an address chosen at release.

## `CofferdamPayrollEscrow`

One calendar pay period for one employee, against an org root fixed at construction.

- The policy names `worker`, `workerRole`, `managerRole`, the period (`payPeriodStart`, `payPeriodEnd`), `releaseDelay`, `disputeWindow` and `managerApproval`.
- `fund(amount)` is the funder's.
- `managerApprove(proof)` runs only when the policy requires approval, from an account proving its own `(account, managerRole)` leaf. The worker never approves their own pay.
- `claim(proof)` is permissionless after `payPeriodEnd + releaseDelay`. It verifies the named worker's `(worker, workerRole)` leaf and pays that worker only.
- `dispute(reason)` is the funder's or the worker's, from a funded or approved period, until `releaseAt + disputeWindow`. `refund()` of a disputed period is the funder's.
- Leaves are `keccak256(abi.encode(account, roleHash))`, combined in sorted pairs. A leaf names an account address, so an account migration (workspace decision 0025) needs a new root.

## Events

`IEscrow` defines `EscrowStateChanged(escrowId, fromState, toState, actor, timestamp, proofHash)` for every transition, plus `EscrowFunded`, `EscrowReleased`, `EscrowDisputed` and `EscrowRefunded`. `escrowId` is always 0: each escrow is its own contract, identified by its address. The factory emits `SpotEscrowCreated`, `PayrollEscrowCreated`, `TokenAllowed` (with the token's decimals) and `TokenDisallowed`.

## Build and test

They compile with the rest of `base-contracts` (`yarn compile`); their tests are `test/enterprise-*`, `test/payroll-escrow*`, `test/spot-escrow*` and `test/escrow-factory-owner.test.ts`, run by `yarn test` and in CI. The CLI (`yarn enterprise:cli`) is described in [`cli/enterprise/README.md`](../../cli/enterprise/README.md). Building an escrow of your own on top of these: [`CONTRIBUTING.md`](../../CONTRIBUTING.md).
