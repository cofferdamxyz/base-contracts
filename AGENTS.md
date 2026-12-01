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
(`contracts/spike/`), plus the proprietary enterprise module as the private git
submodule `contracts/enterprise/` (`cofferdamxyz/enterprise-contracts`,
decision 0002). Hardhat with TypeScript tests. Design and the byte-level
encoding live in the workspace: `docs/architecture/contracts.md` and
`docs/architecture/account-encoding.md`.

## Rules

- yarn only; never `npm install`. `yarn compile`, `yarn test` and
  `yarn typecheck` before a commit.
- `typechain-types/` is tracked: regenerate it (compile) and commit it with
  any ABI change.
- The enterprise submodule is private: cloud clones do not receive it and must
  not try to fetch it. The public core compiles without it, but
  `test/spot-escrow-witness.test.ts` needs it (no guard yet), so `yarn test`
  fails in a clone without the submodule.
  CI (`.github/workflows/ci.yml`) never initialises the submodule: it
  compiles the public core and runs every test file except those that
  deploy enterprise contracts (`enterprise-*`, `payroll-escrow*`,
  `spot-escrow*`); run `yarn test` on the Mac for those.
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
