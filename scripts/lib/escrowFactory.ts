// EscrowFactory's deploy settings (workspace decisions 0100 question 7 and
// 0101): the owner a deploy hands the factory to, the token allowlist it starts
// with on Base mainnet, and the demo's role keys, which never reach chain 8453.
// Imports nothing from Hardhat, so the tests call it without a network.
//
// The factory (contracts/escrow/EscrowFactory.sol) makes its deployer the owner
// and an authorized caller in its constructor, and its `transferOwnership` is
// single-step: a deploy that hands it to the company Safe transfers it in the
// same run, and a wrong address cannot be taken back.

import { createHmac } from 'crypto';
import { getAddress } from 'ethers';
import { DEV_KEY_EXCEPTION, devKeyExceptionRequested } from './devKeyException';

type Env = Record<string, string | undefined>;

/** The deployments-file key. */
export const ESCROW_FACTORY = 'EscrowFactory';

/** Circle's USDC on Base mainnet (native, 6 decimals). */
export const BASE_MAINNET_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

/**
 * BRS on Base Sepolia is Pods' test token pBRL (18 decimals; mainnet BRS has
 * 6). Nobody but Pods' staging sandbox mints it (workspace
 * docs/runbooks/pods-pix-ramp.md, `scripts/pods/sandbox.mjs mint`).
 */
export const PODS_PBRL_BASE_SEPOLIA = '0x9762f60740142cF11C0F32C6e24cd3e86016C0f2';

const BASE_MAINNET = 8453n;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** An address, checksum-checked when it is mixed case; `name` names it in the error. */
function address(name: string, value: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error(`${name}: ${value || 'nothing'} is not an address`);
  try {
    return getAddress(value);
  } catch {
    throw new Error(`${name}: ${value} fails its checksum (a typo?)`);
  }
}

/**
 * Why deploy-escrow.ts may not run on chain 8453 with this environment, or
 * null. Never under the M2 dev-key exception (the Ledger path only), never with
 * the demo's mock-token switch.
 */
export function mainnetEscrowEnvRefusal(env: Env = process.env): string | null {
  if (devKeyExceptionRequested(env)) {
    return `${ESCROW_FACTORY} deploys on Base mainnet through the Ledger only, never under the dev-key exception (${DEV_KEY_EXCEPTION.env})`;
  }
  if (env.NEW_MOCK_USDC?.trim()) return 'NEW_MOCK_USDC: no mock token on Base mainnet, ever';
  return null;
}

/**
 * Off chain 8453 the tokens are the demo's (MockUSDC, and BRS: pBRL on Base
 * Sepolia, a MockToken on a local node); ESCROW_TOKENS is read on chain 8453
 * only, so it is refused elsewhere rather than ignored.
 */
export function offMainnetEscrowEnvRefusal(env: Env = process.env): string | null {
  if (env.ESCROW_TOKENS?.trim()) {
    return 'ESCROW_TOKENS is read on Base mainnet only; off mainnet the script deploys or reuses MockUSDC and BRS';
  }
  return null;
}

/**
 * The factory's owner. On chain 8453 REGISTRY_OWNER is required (the company
 * Safe; checked on chain by `assertMainnetOwner`). Elsewhere REGISTRY_OWNER, or
 * the deployer when it is unset (the Base Sepolia and local path as before).
 */
export function escrowFactoryOwner(env: Env, o: { mainnet: boolean; deployer: string }): string {
  const v = env.REGISTRY_OWNER?.trim();
  if (!v) {
    if (o.mainnet) throw new Error('REGISTRY_OWNER is required on Base mainnet: the company Safe (2-of-3) that owns the EscrowFactory');
    return getAddress(o.deployer);
  }
  const owner = address('REGISTRY_OWNER', v);
  if (owner === '0x0000000000000000000000000000000000000000') throw new Error('REGISTRY_OWNER is the zero address');
  return owner;
}

/**
 * On chain 8453 the owner must be the generation's recorded CofferdamSafe
 * (create-safe.ts writes it), not only a Safe shaped like the company's: the
 * transfer is single-step, so the factory is handed only to the Safe the
 * generation already names. Null when it may.
 */
export function recordedSafeRefusal(owner: string, recordedSafe: string | undefined): string | null {
  if (!recordedSafe) {
    return "The generation's deployments file records no CofferdamSafe: create the company Safe first (create-safe.ts, the same GENERATION); the factory's transfer is single-step and goes only to the recorded Safe";
  }
  if (!same(owner, recordedSafe)) return `REGISTRY_OWNER ${owner} is not the generation's recorded CofferdamSafe ${recordedSafe}`;
  return null;
}

/**
 * ESCROW_TOKENS on chain 8453: required, comma-separated, Base mainnet USDC
 * first. Any other entry is taken only as given (BRS's mainnet address comes
 * from the founder, never from this file); never Pods' Sepolia pBRL, the zero
 * address, the dev wallet or a token twice. The chain checks (code, decimals,
 * USDC's symbol) are the deploy's.
 */
export function mainnetEscrowTokens(value: string | undefined): string[] {
  const v = value?.trim();
  if (!v) {
    throw new Error(
      `ESCROW_TOKENS is required on Base mainnet: the factory's first allowlist, comma-separated, Base USDC (${BASE_MAINNET_USDC}) first; BRS only at the address the founder gives`,
    );
  }
  const tokens = v.split(',').map((t, i) => address(`ESCROW_TOKENS entry ${i + 1}`, t.trim()));
  if (!same(tokens[0], BASE_MAINNET_USDC)) {
    throw new Error(`ESCROW_TOKENS must start with Base mainnet USDC ${BASE_MAINNET_USDC}; got ${tokens[0]}`);
  }
  if (new Set(tokens.map((t) => t.toLowerCase())).size !== tokens.length) throw new Error('ESCROW_TOKENS lists a token twice');
  for (const t of tokens) {
    if (/^0x0{40}$/.test(t)) throw new Error('ESCROW_TOKENS lists the zero address');
    if (same(t, PODS_PBRL_BASE_SEPOLIA)) throw new Error(`ESCROW_TOKENS lists ${t}, Pods' pBRL on Base Sepolia: a testnet token, never on Base mainnet`);
    if (same(t, DEV_KEY_EXCEPTION.signer)) throw new Error(`ESCROW_TOKENS lists the CofferdamDev wallet ${t}`);
  }
  return tokens;
}

/**
 * Why a token's on-chain facts refuse it on chain 8453, or null. Every token
 * has code and answers `decimals()`; USDC (the first) must read as USDC with 6
 * decimals, so a wrong chain or a look-alike stops before the deploy.
 */
export function mainnetTokenRefusal(token: string, facts: { code: string; decimals?: number; symbol?: string }): string | null {
  if (facts.code === '0x') return `ESCROW_TOKENS: no contract at ${token} on this chain`;
  if (facts.decimals === undefined) return `ESCROW_TOKENS: ${token} does not answer decimals()`;
  if (same(token, BASE_MAINNET_USDC) && (facts.symbol !== 'USDC' || facts.decimals !== 6)) {
    return `${token} reads as ${facts.symbol ?? '?'} with ${facts.decimals} decimals, not USDC with 6: is this Base mainnet?`;
  }
  return null;
}

/**
 * The demo's role key for `mockUserId`: the same salt and algorithm as
 * LocalChainDemo's deriveDeterministicPk, so the sample escrow's policy matches
 * the demo's wallets. Derived from public strings, so anyone can compute it:
 * refused on chain 8453.
 */
export function demoRoleKey(mockUserId: string, chainId: bigint): string {
  if (chainId === BASE_MAINNET) throw new Error('The escrow demo derives keys from public strings: never on Base mainnet (chain 8453), a fork of it included');
  const salt = 'cofferdam-local-privatekey-v1';
  return '0x' + createHmac('sha256', salt).update(mockUserId).digest().toString('hex');
}
