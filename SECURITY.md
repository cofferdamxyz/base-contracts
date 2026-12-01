# Security

These contracts hold people's money and authority on Base. If you find a vulnerability in them, tell us privately first.

## Reporting

Email **security@cofferdam.xyz**. Never report a vulnerability in a public issue, pull request or discussion.

Please include:

- the contract and function (file and line), and the commit you read;
- what an attacker can do: move funds, take an authority, or block a payout, and under which conditions;
- a reproduction, ideally a Hardhat test against this repository, or the steps on a local fork;
- whether the code is deployed: addresses are in `deployments/`.

We acknowledge the report, keep you informed while we fix it, and credit you when the fix is public unless you ask us not to. Please give us a reasonable time to fix and, where needed, redeploy before you disclose: contracts here are immutable, so a fix is a new deployment and a migration, never a patch.

## Scope

- Every contract in `contracts/`. That covers the account layer, the authority modules, the registries, the identity registry and its adapters, the handle anchor, the escrows and the company registries.
- The deploy scripts in `scripts/`, where a flaw could deploy a contract with the wrong owner, keys or parameters.

Out of scope:

- `contracts/test/` (mocks) and `contracts/spike/` (a gas measurement, never deployed);
- the testnet-only `CofferdamPaymaster` and `PasskeyAuthority` behaving as documented;
- findings that need a key the design trusts. For example, the bootstrap arbiter ruling within a dispute window is designed behaviour.

There is no bug bounty programme at this time.
