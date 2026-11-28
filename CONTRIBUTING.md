# Contributing to base-contracts

These contracts hold people's money and authority on Base. Accounts and escrows are immutable once deployed, so every change is reviewed as high risk ([`REVIEW.md`](REVIEW.md)), and a change to a deployed contract is a new deployment, never an upgrade.

This file covers every pull request. Its second half covers the case it was written for: a company on Cofferdam's Enterprise plan building **its own escrow** on top of Cofferdam's (Cofferdam workspace decision 0108, rule 10).

## Every pull request

- **Sign off every commit** under the [Developer Certificate of Origin](https://developercertificate.org/): `git commit -s`, which adds `Signed-off-by: Your Name <you@example.com>`. It certifies that you wrote the change, or have the right to submit it, under the licence of the files it touches. A commit without it is not merged.
- **Licence.** Every new file carries an SPDX header. New contracts, scripts and tests are `MIT`, the licence of the public core.
  - The escrow and company contracts (`contracts/escrow/`, `contracts/company/`, `contracts/treasury/`, `contracts/wallet/`, `cli/enterprise/`) are under `LICENSE-ENTERPRISE` until Cofferdam rules on their licence (workspace decision 0109).
  - A new escrow of your own is a new MIT file that does not copy them.
- **Toolchain.**
  - yarn only, never `npm install`.
  - Solidity `0.8.28` exactly (`pragma solidity 0.8.28;`); the Hardhat config compiles with `viaIR` and the `cancun` EVM.
  - OpenZeppelin Contracts v5, from `package.json`.
  - No new dependency without asking first in the pull request.
- **Before you push:**

  ```bash
  yarn install --frozen-lockfile
  yarn compile      # regenerates typechain-types/: commit it with any ABI change
  yarn test
  yarn typecheck
  ```

  CI runs the same three steps on every pull request. The fork suites (`yarn test:fork*`) need a Base RPC and are run by a maintainer.
- **Tests.**
  - Every new path has a test: each state transition, each caller that may act, and each caller that may not.
  - A bug fix comes with the test that failed before it.
- **Naming and documentation.**
  - Contracts are `Cofferdam*`.
  - Every external function and event has NatSpec that says what it does, who may call it and what it moves.
  - A change to behaviour updates the `README.md` beside it in the same pull request.
- **Nothing deploys from a pull request.** Do not change `deployments/` or the deploy scripts' mainnet paths. Cofferdam deploys from its hardware wallet and company Safe after review.
- **Security issues** are never reported in an issue or a pull request. Report them privately through this repository's Security tab ("Report a vulnerability").

## A company's own escrow

An Enterprise company may build an escrow for a shape Cofferdam's do not cover, such as a milestone or a payroll shape, and use it for its own company. The steps:

1. **Propose before you write code.** Describe what the escrow does, its roles and its exits to Cofferdam. Cofferdam confirms that it can keep every invariant below before you start.
2. **Build it in the open.** Open a pull request here. Put the contract in `contracts/escrow/<company>/` with its tests in `test/` and a `README.md` stating its roles, steps and exits. Sign off every commit and license the files MIT (above). The source is public anyway once it is verified on Base.
3. **Verification.**
   - Cofferdam reviews the pull request at the High tier: line by line, plus a security review.
   - An independent audit firm checks it.
   - The company pays for both: Cofferdam's verification fee, quoted per contract, and the auditor's invoice.
4. **Test.** It runs end to end on Base Sepolia, with the Cofferdam app and plane.
5. **Deploy and enable.** Cofferdam deploys it and registers its code hash for your company alone. After that, Cofferdam's plane, its paymaster and your company's scoped grants accept it.
6. **Change it.** A change is a new contract and a new verification: escrows are immutable.

Verification is a review, not a warranty. The contract is yours; Cofferdam stays a rail, and your escrow's NatSpec says so. It is enabled only for your company, unless you agree to offer it to others as a template.

### The invariants

Each one is a reason to refuse the pull request. Cofferdam's own escrows (`CofferdamSpotEscrow`, `CofferdamPayrollEscrow`) keep them too. They are the reference implementations, and [`SPOT_ESCROW_RULES.md`](contracts/escrow/SPOT_ESCROW_RULES.md) explains the worker-facing rules.

**Custody and payouts**
- **Non-custodial.** No Cofferdam key and no key of the company's alone can move a worker's funds. An arbiter acts only on a disputed escrow, only between its funder and its worker. The bounded exceptions are listed in Cofferdam's core invariants: the bootstrap arbiter (decision 0027) and the clearance key (decision 0083).
- **Predetermined payees.** Every path pays the worker fixed at award or the funder, in amounts the escrow's rules fix. No address is chosen at release.
- **No stuck funds.** Every funded state has an exit that does not depend on one party acting: a timeout that pays the worker once they checked in, a no-show reclaim for the funder, and a deadline after which an unresolved dispute pays the worker. Inaction by the company's own witness or approver is the company's risk, never the worker's.

**Roles**
- **Separated roles.** The funder, the company's recruiter and witness, the arbiter and the worker are distinct wherever one could act against another. The arbiter is never a party, and the worker is never their own witness or approver. Role checks happen when a role is granted, not only when it is used.

**Identity and privacy**
- **The award takes a clearance** once Cofferdam's clearance is built (decision 0083 rule 2, as decision 0103 rule 3 moves it): the worker is cleared at award.
- **One-time addresses:** payouts go to the one-time receive address named at award once decision 0059 is built.
- **No identifiers on chain.** No nullifier, passport-derived value, handle or account address is published beyond what Cofferdam's own escrows publish.

**Fee and disputes**
- **Cofferdam's fee** goes through the fee router (decision 0079) once it exists. The escrow never computes or waives it on its own.
- **Disputes** follow decisions 0027 and 0079, or a stricter set that the worker sees before accepting.

**Code**
- **Fixed code.**
  - No proxy, no `delegatecall`, no `selfdestruct`, no owner or admin function, no upgrade path.
  - Grants name the escrow by its runtime code hash, so its code alone must fix what it does, immutables included.
  - The token is an immutable from the factory's allowlist.
- **Narrow external calls.**
  - The escrow calls only its token, through SafeERC20, and the registries Cofferdam names for it (for example the clearance key list and the identity registry).
  - It refuses a funding that delivers less than the amount (a fee-on-transfer token).
  - It is reentrancy-safe, with checks before effects before interactions or a guard.
- **Events.**
  - It emits `IEscrow`'s `EscrowStateChanged` on every transition.
  - Every event that moves an amount names the token, in the token's base units.
- **The worker sees** that the escrow is the company's own, verified by Cofferdam, before accepting. Your escrow exposes what the app needs to show it (its roles, amounts, deadlines and terms hash).

The public escrow interface that a company escrow implements, and the registration path by code hash, are being specified in Cofferdam's workspace decisions (0108 questions 4 and 5). Until they land, start from `IEscrow` and the two reference escrows, and expect the review to ask for the final interface.
