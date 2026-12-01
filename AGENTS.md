# AGENTS Instructions — base-contracts

## Scope

Cofferdam's Base contracts: the ERC-4337 account layer (`contracts/account/`,
`contracts/auth/`, `contracts/registry/`), the Self.xyz registries (`contracts/self/`), the
identity registry and its ZKPassport adapters (`contracts/identity/`, decision 0080:
through `RootVerifier`, and the pepper's direct one, not deployed), the
handle anchor (`contracts/handles/`, decision 0086; on Base Sepolia since 2026-11-20; `scripts/deploy-handle-anchor.ts`
deploys it on Base Sepolia, and on Base mainnet through the Ledger owned by the company Safe, built, not run) and the
interfaces, all MIT except `contracts/identity/zkpassport/ZKPassportSubVerifierChecks.sol`
(Apache-2.0, ported from ZKPassport with its notice), a gas-measurement spike that is never deployed
(`contracts/spike/`), plus the escrows (`contracts/escrow/`: `EscrowFactory`,
`CofferdamSpotEscrow`, `CofferdamPayrollEscrow`, `IEscrow`), the company
registries (`contracts/company/`) and their CLI (`cli/enterprise/`).
Those were the private submodule `cofferdamxyz/enterprise-contracts` until
they were merged here with their history (workspace decision 0109, which
amends decision 0002), under MIT like the core (the root `LICENSE`; `NOTICE` names the two exceptions). Hardhat with TypeScript tests. Design and the byte-level
encoding live in the workspace: `docs/architecture/contracts.md` and
`docs/architecture/account-encoding.md`.

## Rules

- yarn only; never `npm install`. `yarn compile`, `yarn test` and
  `yarn typecheck` before a commit.
- `typechain-types/` is tracked: regenerate it (compile) and commit it with
  any ABI change.
- Every test runs in any clone and in CI (`.github/workflows/ci.yml`: `yarn
  compile`, `yarn test`, `yarn typecheck`); the fork suites (`test/fork/`)
  need `BASE_FORK=1` and run on the Mac (`yarn test:fork*`). A clone from
  before the merge keeps the old submodule's `contracts/enterprise/`;
  `hardhat.config.ts` refuses to start until that directory is removed.
- Escrows: a company's own escrow comes as a pull request under
  `CONTRIBUTING.md` (decision 0108 rule 10) and is reviewed at the High tier.
  Any source change, a comment included, changes an escrow's runtime code hash
  (the metadata hash covers the source text and path), so the next deploy's
  code-hash grants (`Permission.codeHashes`) follow it; deployed escrows keep
  their code. The deployed Base Sepolia escrow factory was built from
  enterprise-contracts `19cdbda` at `contracts/enterprise/escrow/`, reachable
  through the merge commit's second parent.
- Deployed addresses live in `deployments/baseSepolia.json` and are mirrored
  in the API (`cofferdam-api/src/chain/deployments.ts`), the attester's
  registry pin, the app env and `docs/architecture/contracts.md`; the SDK
  holds no address table. Accounts are immutable: a change to a deployed
  contract is a redeploy (a new generation for the account layer, decision
  0025), every mirror updated in the same pass, and a workspace decision.
  Procedure: `docs/runbooks/sepolia-deploys.md`; Base mainnet:
  `docs/runbooks/mainnet-deploys.md` (the Ledger only, chain-id guards, one
  deployments file per generation; decision 0080).
- A Base Sepolia rehearsal (`GENERATION=rehearsal-<name>`, the networks of
  `scripts/lib/rehearsal.ts`) is thrown away: its own deployments file, no mirror.
- Contract naming follows `Cofferdam*` (`rules/cofferdam-sdk.md`);
  identity rules are `rules/cofferdam-identity.md`, both in the `cofferdam`
  repository (`../` on the Mac, `../cofferdam/` in a cloud session).
- `README.md` here and the workspace `docs/` describe behaviour; update them in the same pass.

## Review

`REVIEW.md` says what failure looks like here and how a reviewer reports it: any review (`/code-review`, a hosted reviewer) reads it with this file. Before the last push a delegated session reviews its own diff against it and answers every finding (workspace decision 0052, `docs/runbooks/code-review.md`).
