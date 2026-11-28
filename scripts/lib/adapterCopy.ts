import { ethers } from 'hardhat';
import type { Signer } from 'ethers';
import {
  CofferdamIdentityRegistry__factory,
  CofferdamZKPassportPepperAdapter__factory,
  ZKPassportEvidenceAdapter__factory,
  type ZKPassportEvidenceAdapter,
} from '../../typechain-types';
import { type AdapterKind } from './safe';

// A copy of a generation's live ZKPassport adapter for another circuits
// version (decision 0080, 8): the same kind, scope, validity, identifier type,
// OPRF key hash, minimum age and expiry margin, so the registry takes the
// proposal; only the version and its helper (and, for the pepper's adapter,
// the outer verifiers pinned) differ. Shared by safe-exec.ts (a threshold-1
// Safe deploys and proposes in one run) and deploy-adapter-copy.ts (the
// deployer deploys it, then the 2-of-3 Safe proposes it with safe-propose.ts).

/** The getters both adapter contracts share, the ones a copy is built from. */
export type AdapterCommon = Pick<
  ZKPassportEvidenceAdapter,
  'ROOT_VERIFIER' | 'HELPER' | 'VERSION' | 'scope' | 'VALIDITY' | 'OPRF_KEY_HASH' | 'MIN_AGE' | 'EXPIRY_MARGIN'
>;

export const pepperAt = (address: string) => CofferdamZKPassportPepperAdapter__factory.connect(address, ethers.provider);

/** An adapter of `kind` at `address`, as the getters both contracts share. */
export function adapterAt(kind: AdapterKind, address: string): AdapterCommon {
  return kind === 'pepper' ? pepperAt(address) : ZKPassportEvidenceAdapter__factory.connect(address, ethers.provider);
}

/**
 * Which adapter contract is at `address`: the pepper's answers `vkeyHashes()`,
 * which ZKPassportEvidenceAdapter does not have, so the call reverts (ethers
 * reports CALL_EXCEPTION, Hardhat's provider "execution reverted"). Any other
 * failure, a timeout say, is thrown.
 */
export async function adapterKindOf(address: string): Promise<AdapterKind> {
  try {
    await pepperAt(address).vkeyHashes();
    return 'pepper';
  } catch (e) {
    const { code, message } = e as { code?: string; message?: string };
    if (code === 'CALL_EXCEPTION' || code === 'BAD_DATA' || /execution reverted|transaction reverted|selector was not recognized/i.test(message ?? '')) return 'root-verifier';
    throw e;
  }
}

/** A circuits version as the adapter stores it (bytes32 of three uint16 words), printed. */
export const versionLabel = (v: string) => [2, 6, 10].map((i) => parseInt(v.slice(i, i + 4), 16)).join('.');

/**
 * Deploy a copy of `live` (of `kind`) pinned to `version` and `helper`, and,
 * for the pepper's, `pins` (vkey hash, outer verifier). The copy must report
 * the registry's identifier kind and scope, or the deploy is refused.
 */
export async function deployAdapterCopy(o: {
  signer: Signer;
  kind: AdapterKind;
  live: string;
  /** The identity registry the copy is for. */
  registry: string;
  version: string;
  helper: string;
  pins: [string, string][];
}): Promise<string> {
  const a = adapterAt(o.kind, o.live);
  const common = [await a.ROOT_VERIFIER(), o.helper, o.version, await a.scope(), await a.VALIDITY()] as const;
  const copy =
    o.kind === 'pepper'
      ? await (await ethers.getContractFactory('CofferdamZKPassportPepperAdapter', o.signer)).deploy(
          ...common,
          await a.OPRF_KEY_HASH(),
          await a.MIN_AGE(),
          await a.EXPIRY_MARGIN(),
          o.pins.map(([h]) => h),
          o.pins.map(([, v]) => v),
        )
      : await (await ethers.getContractFactory('ZKPassportEvidenceAdapter', o.signer)).deploy(
          ...common,
          await (await ethers.getContractAt('ZKPassportEvidenceAdapter', o.live)).IDENTIFIER_TYPE(),
          await a.OPRF_KEY_HASH(),
          await a.MIN_AGE(),
          await a.EXPIRY_MARGIN(),
        );
  await copy.waitForDeployment();
  const address = await copy.getAddress();
  const registry = CofferdamIdentityRegistry__factory.connect(o.registry, ethers.provider);
  if ((await copy.identifierKind()) !== (await registry.IDENTIFIER_KIND()) || (await copy.scopeId()) !== (await registry.SCOPE_ID())) {
    throw new Error(`The adapter ${address} reports another kind or scope than the registry`);
  }
  return address;
}
