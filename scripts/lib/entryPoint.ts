import { ethers } from 'hardhat';

// The ERC-4337 EntryPoints Cofferdam's account generations pin (workspace
// decision 0114). Each account, factory and paymaster holds its EntryPoint as
// an immutable, so the EntryPoint is a property of a generation: Base
// Sepolia's first generation (2026-10-14) and the mainnet test generation
// `zkp-test-1` pin v0.7; every generation deployed from this source on pins
// v0.9 unless ENTRY_POINT_VERSION says otherwise.

export const ENTRYPOINT_V07 = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';
export const ENTRYPOINT_V09 = '0x433709009B8330FDa32311DF1C2AFA402eD8D009';
/** v0.9's SenderCreator, the only caller of a factory during a first op (`senderCreator()` on the EntryPoint). */
export const SENDER_CREATOR_V09 = '0x0A630a99Df908A81115A3022927Be82f9299987e';

export type EntryPointVersion = 'v0.7' | 'v0.9';

export interface EntryPointRelease {
  readonly version: EntryPointVersion;
  readonly address: string;
  /**
   * keccak256 of the runtime code, by chain id, read with eth_getCode on
   * 2026-12-02. v0.7's code is the same on every chain. v0.9 caches its
   * EIP-712 chain id and domain separator ("ERC4337", "1") as immutables, so
   * its code differs per chain in those two words only: checked byte for byte
   * across Ethereum mainnet, Base and Base Sepolia that day, its
   * `senderCreator()` the release's SenderCreator. eth-infinitism publishes
   * the addresses (release v0.9.0, commit b36a1ed) but no code hash.
   */
  readonly codeHash: Readonly<Record<string, string>>;
}

export const ENTRYPOINTS: Readonly<Record<EntryPointVersion, EntryPointRelease>> = {
  'v0.7': {
    version: 'v0.7',
    address: ENTRYPOINT_V07,
    codeHash: {
      '84532': '0x8db5ff695839d655407cc8490bb7a5d82337a86a6b39c3f0258aa6c3b582fc58',
      '8453': '0x8db5ff695839d655407cc8490bb7a5d82337a86a6b39c3f0258aa6c3b582fc58',
    },
  },
  'v0.9': {
    version: 'v0.9',
    address: ENTRYPOINT_V09,
    codeHash: {
      '84532': '0x216eed2b302d9cb687852c673dfaa962b4c85e2a790f19aa4b61608ea1fee04d',
      '8453': '0x826b7ec542db9f3345234a25c2a6330a61f99483dedb6e6709928cc97e4e4d5d',
    },
  },
};

/** The version new generations pin (decision 0114). */
export const DEFAULT_ENTRYPOINT_VERSION: EntryPointVersion = 'v0.9';

/** `ENTRY_POINT_VERSION` (`v0.7` or `v0.9`), else the default. */
export function entryPointVersion(env: string | undefined = process.env.ENTRY_POINT_VERSION): EntryPointVersion {
  const v = env?.trim();
  if (!v) return DEFAULT_ENTRYPOINT_VERSION;
  if (v === 'v0.7' || v === 'v0.9') return v;
  throw new Error(`ENTRY_POINT_VERSION ${v}: expected v0.7 or v0.9`);
}

/** The release an address is, or null. */
export function entryPointAt(address: string): EntryPointRelease | null {
  const a = address.toLowerCase();
  return Object.values(ENTRYPOINTS).find((e) => e.address.toLowerCase() === a) ?? null;
}

/**
 * Why `code` (the runtime code at `release.address` on `chainId`) is not that
 * release, or null. A chain with no recorded hash (a local node) is refused
 * unless it has no EntryPoint at all and `allowAbsent` holds: local deploys
 * that never run an op.
 */
export function entryPointRefusal(
  release: EntryPointRelease,
  chainId: bigint,
  code: string,
  o: { allowAbsent?: boolean } = {},
): string | null {
  const expected = release.codeHash[chainId.toString()];
  if (!expected) {
    if (code === '0x' && o.allowAbsent) return null;
    return `No recorded code hash for EntryPoint ${release.version} on chain ${chainId}`;
  }
  if (code === '0x') return `No EntryPoint ${release.version} at ${release.address} on chain ${chainId}`;
  const actual = ethers.keccak256(code);
  if (actual !== expected) {
    return `The code at ${release.address} on chain ${chainId} hashes to ${actual}, not EntryPoint ${release.version}'s ${expected}`;
  }
  return null;
}

/** Read the node's code at the release's address and throw unless it is that release. */
export async function assertEntryPoint(release: EntryPointRelease, chainId: bigint, o: { allowAbsent?: boolean } = {}): Promise<void> {
  const refusal = entryPointRefusal(release, chainId, await ethers.provider.getCode(release.address), o);
  if (refusal) throw new Error(refusal);
}
