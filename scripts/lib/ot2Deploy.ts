// Fail-closed, fork-only OT2 deployment and readback rules (workspace decision
// 0141, Slice 3). Imports nothing from Hardhat so `test/ot2-deploy.test.ts` can
// test every refusal without a network.

import * as fs from 'fs';
import * as path from 'path';
import { ethers } from 'ethers';
import { devKeyExceptionRequested, type SafeFacts } from './devKeyException';
import { ENTRYPOINTS, SENDER_CREATOR_V09, entryPointRefusal } from './entryPoint';
import { productionOwnerRefusal } from './productionSafe';
import { MAINNET_MAX_COST_CEILING, parseWei, relayerRefusal } from './relayPaymaster';

export const FORK_ONLY_NETWORKS = ['rehearsalFork', 'baseFork', 'hardhat'] as const;
export type ForkOnlyNetwork = (typeof FORK_ONLY_NETWORKS)[number];

/** Official Circle USDC proxy addresses per Base chain (6 decimals). */
export const OFFICIAL_USDC_BY_CHAIN: Readonly<Record<string, string>> = {
  '84532': '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  '8453': '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
};

/** Canonical ERC-5564 announcer singleton (scheme 1). */
export const ERC5564_ANNOUNCER_SINGLETON = '0x55649E01B5Df198D18D95b5cc5051630cfD45564';

/** Locked implementation signer sentinel on `CofferdamOT2Account`. */
export const OT2_LOCKED_SIGNER = '0x000000000000000000000000000000000000dEaD';

/** Standard 45-byte ERC-1167 runtime size. */
export const OT2_CLONE_RUNTIME_BYTES = 45;

/** Deterministic CREATE2 check signers recorded in every OT2 manifest. */
export const OT2_CREATE2_VECTOR_SIGNERS = [
  '0x1111111111111111111111111111111111111111',
  '0x2222222222222222222222222222222222222222',
  '0xdEADbeEF00000000000000000000000000000001',
] as const;

/** ZeppelinOS / Circle `FiatTokenProxy` implementation storage slot. */
export const ZEPPELIN_PROXY_IMPL_SLOT =
  '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3';

const DEFAULT_DEPLOYMENTS_DIR = path.join(__dirname, '..', '..', 'deployments');
const REHEARSAL_GENERATION_RE = /^rehearsal-[a-z0-9][a-z0-9-]{0,30}$/;
const MAINNET_GENERATION_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export interface ImmutableRange {
  readonly start: number;
  readonly length: number;
}

export interface MaskedCodeDigest {
  readonly codeSize: number;
  readonly rawCodeHash: string;
  readonly maskedCodeHash: string;
}

export interface OT2Create2Vector {
  readonly signer: string;
  readonly account: string;
}

export interface OT2SdkGenerationDescriptor {
  readonly id: string;
  readonly chainId: number;
  readonly protocol: 'ot2';
  readonly derivationVersion: 'signer-salt-erc1167-v1';
  readonly encodingVersion: 'ot2-payment-v1';
  readonly factory: string;
  readonly implementation: string;
  readonly initCodeHash: string;
  readonly cloneRuntimeCodeHash: string;
  readonly deploymentBlock: number;
  readonly entryPoint: string;
  readonly token: string;
  readonly announcer: string;
  readonly paymaster: string;
  readonly capabilities: {
    readonly issueReceipts: boolean;
    readonly multiSourceSettlement: true;
    readonly escrowDelegate: true;
  };
}

export interface OT2GenerationManifest {
  readonly schemaVersion: 1;
  readonly forkOnly: true;
  readonly releaseVerdict: 'BLOCK_DEPLOY';
  readonly generation: string;
  readonly network: ForkOnlyNetwork;
  readonly chainId: number;
  readonly forkBlockNumber: number | null;
  readonly deploymentBlock: number;
  readonly compiler: {
    readonly solidity: '0.8.28';
    readonly evmVersion: 'cancun';
    readonly viaIR: true;
    readonly optimizerRuns: 200;
    readonly openzeppelinContracts: '5.7.0';
  };
  readonly contracts: {
    readonly factory: {
      readonly address: string;
      readonly txHash: string;
      readonly codeSize: number;
      readonly rawCodeHash: string;
      readonly maskedCodeHash: string;
    };
    readonly implementation: {
      readonly address: string;
      readonly codeSize: number;
      readonly rawCodeHash: string;
      readonly maskedCodeHash: string;
    };
    readonly paymaster: {
      readonly address: string;
      readonly txHash: string;
      readonly codeSize: number;
      readonly rawCodeHash: string;
      readonly maskedCodeHash: string;
    };
  };
  readonly dependencies: {
    readonly entryPoint: {
      readonly address: string;
      readonly version: 'v0.9';
      readonly codeHash: string;
      readonly senderCreator: string;
    };
    readonly token: {
      readonly address: string;
      readonly symbol: string;
      readonly decimals: number;
      readonly codeHash: string;
      readonly proxyImplementation: string | null;
      readonly proxyImplementationCodeHash: string | null;
    };
    readonly announcer: {
      readonly address: string;
      readonly codeHash: string;
    };
  };
  readonly governance: {
    readonly ownerSafe: string;
    readonly safeSingleton: string;
    readonly safeOwners: readonly string[];
    readonly safeThreshold: number;
    readonly deployer: string;
    readonly relayer: string;
    readonly maxCostPerOpWei: string;
  };
  readonly create2Vectors: readonly OT2Create2Vector[];
  readonly sdkGenerationDescriptor: OT2SdkGenerationDescriptor;
}

/**
 * Why an OT2 fork-only deploy/readback script may not run in this environment,
 * or null. Enforces both `isFork` (node answered `anvil_nodeInfo` or
 * `hardhat_metadata`) and the fork-only network allowlist so no command can
 * ever broadcast to a public network.
 */
export function ot2ForkEnvRefusal(input: {
  networkName: string;
  chainId: bigint;
  isFork: boolean;
  env: Record<string, string | undefined>;
}): string | null {
  if (!input.isFork) {
    return 'OT2 deployment/readback is restricted to local forks (BLOCK DEPLOY): node did not answer anvil_nodeInfo or hardhat_metadata';
  }
  if (!(FORK_ONLY_NETWORKS as readonly string[]).includes(input.networkName)) {
    return `OT2 deployment/readback runs only on ${FORK_ONLY_NETWORKS.join(', ')}; refused on ${input.networkName}`;
  }
  if (devKeyExceptionRequested(input.env)) {
    return 'OT2 deployment/readback refuses MAINNET_DEV_KEY_EXCEPTION';
  }
  if (input.networkName === 'rehearsalFork' && input.chainId !== 84532n) {
    return `rehearsalFork requires Base Sepolia chain 84532; node reported ${input.chainId}`;
  }
  if ((input.networkName === 'baseFork' || input.networkName === 'hardhat') && input.chainId !== 8453n) {
    return `${input.networkName} OT2 rehearsal requires Base mainnet fork chain 8453; node reported ${input.chainId}`;
  }
  const gen = input.env.GENERATION?.trim() ?? '';
  if (input.chainId === 84532n) {
    if (!REHEARSAL_GENERATION_RE.test(gen)) {
      return `On rehearsalFork set GENERATION to rehearsal-<name> (e.g. rehearsal-ot2-local-1); got ${gen || 'nothing'}`;
    }
  } else {
    if (!MAINNET_GENERATION_RE.test(gen) || gen === 'handles' || /^rehearsal(-|$)/.test(gen)) {
      return `On chain 8453 set GENERATION to a lowercase generation id (not handles or rehearsal-*); got ${gen || 'nothing'}`;
    }
  }
  return null;
}

export interface OT2PreDeployFacts {
  readonly chainId: bigint;
  readonly entryPointCode: string;
  readonly senderCreator: string;
  readonly token: string;
  readonly tokenCode: string;
  readonly tokenDecimals: number | null;
  readonly tokenSymbol: string | null;
  readonly tokenTotalSupply: bigint | null;
  readonly announcer: string;
  readonly announcerCode: string;
  readonly deployer: string;
  readonly owner: string;
  readonly recordedSafe?: string | undefined;
  readonly safeFacts: SafeFacts | null;
  readonly relayer: string;
  readonly relayerCode: string;
  readonly maxCostPerOpRaw: string | undefined;
}

/**
 * Why OT2 deployment must refuse the pre-deploy chain/role facts, or null.
 * Verifies EntryPoint v0.9 release hash + SenderCreator, official Circle USDC
 * code/decimals/symbol/supply, canonical ERC-5564 announcer, 2-of-3 Safe v1.4.1
 * ownership, plain-EOA relayer separated from deployer/owner/Safe signers, and
 * `0 < maxCostPerOp <= 0.01 ETH`.
 */
export function ot2PreDeployRefusal(facts: OT2PreDeployFacts): string | null {
  const epRefusal = entryPointRefusal(ENTRYPOINTS['v0.9'], facts.chainId, facts.entryPointCode);
  if (epRefusal) return epRefusal;
  if (!same(facts.senderCreator, SENDER_CREATOR_V09)) {
    return `EntryPoint v0.9 senderCreator is ${facts.senderCreator}, expected ${SENDER_CREATOR_V09}`;
  }

  const officialUsdc = OFFICIAL_USDC_BY_CHAIN[facts.chainId.toString()];
  if (!officialUsdc) return `No official Circle USDC configured for chain ${facts.chainId}`;
  if (!ethers.isAddress(facts.token) || !same(facts.token, officialUsdc)) {
    return `OT2 token must be official Circle USDC ${officialUsdc} on chain ${facts.chainId}; got ${facts.token}`;
  }
  if (facts.tokenCode === '0x') return `No contract code at official USDC ${facts.token}`;
  if (facts.tokenDecimals !== 6) {
    return `Token ${facts.token} reports decimals=${facts.tokenDecimals ?? 'unread'}, expected 6`;
  }
  if (facts.tokenSymbol !== 'USDC') {
    return `Token ${facts.token} reports symbol=${facts.tokenSymbol ?? 'unread'}, expected USDC`;
  }
  if (facts.tokenTotalSupply === null || facts.tokenTotalSupply <= 0n) {
    return `Token ${facts.token} reports non-positive totalSupply`;
  }

  if (!ethers.isAddress(facts.announcer) || !same(facts.announcer, ERC5564_ANNOUNCER_SINGLETON)) {
    return `OT2 announcer must be canonical ERC-5564 singleton ${ERC5564_ANNOUNCER_SINGLETON}; got ${facts.announcer}`;
  }
  if (facts.announcerCode === '0x') return `No contract code at ERC-5564 announcer ${facts.announcer}`;

  if (!ethers.isAddress(facts.owner) || same(facts.owner, ethers.ZeroAddress)) {
    return 'REGISTRY_OWNER (or recorded CofferdamSafe) is required: a 2-of-3 Safe v1.4.1';
  }
  const ownerRefusal = productionOwnerRefusal(facts.owner, facts.safeFacts, {
    deployer: facts.deployer,
    recordedSafe: facts.recordedSafe,
    devWalletAllowed: facts.chainId === 84532n,
  });
  if (ownerRefusal) return ownerRefusal;

  const relayerProblem = relayerRefusal(facts.relayer, {
    owner: facts.owner,
    deployer: facts.deployer,
    mainnet: true,
    code: facts.relayerCode,
  });
  if (relayerProblem) return relayerProblem;
  if (facts.safeFacts?.owners.some((o) => same(o, facts.relayer))) {
    return `The relayer ${facts.relayer} is an owner of Safe ${facts.owner}: a Safe signer is never the relayer`;
  }

  try {
    const cap = parseWei('PAYMASTER_MAX_COST_WEI', facts.maxCostPerOpRaw);
    if (cap > MAINNET_MAX_COST_CEILING) {
      return `PAYMASTER_MAX_COST_WEI ${cap} exceeds CofferdamOT2Paymaster ceiling ${MAINNET_MAX_COST_CEILING} (0.01 ETH)`;
    }
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }

  return null;
}

/** Pure ERC-1167 creation bytecode hash matching `CofferdamOT2AccountFactory.INIT_CODE_HASH`. */
export function ot2Erc1167InitCodeHash(implementation: string): string {
  return ethers.keccak256(
    ethers.solidityPacked(
      ['bytes', 'address', 'bytes'],
      ['0x3d602d80600a3d3981f3363d3d373d3d3d363d73', ethers.getAddress(implementation), '0x5af43d82803e903d91602b57fd5bf3'],
    ),
  );
}

/** Pure 45-byte ERC-1167 runtime bytecode hash matching `CofferdamOT2AccountFactory.CLONE_RUNTIME_CODE_HASH`. */
export function ot2Erc1167RuntimeCodeHash(implementation: string): string {
  return ethers.keccak256(
    ethers.solidityPacked(
      ['bytes', 'address', 'bytes'],
      ['0x363d3d373d3d3d363d73', ethers.getAddress(implementation), '0x5af43d82803e903d91602b57fd5bf3'],
    ),
  );
}

/** Compute deterministic CREATE2 clone addresses for `signers` under `factory` + `initCodeHash`. */
export function computeOT2Create2Vectors(
  factory: string,
  initCodeHash: string,
  signers: readonly string[] = OT2_CREATE2_VECTOR_SIGNERS,
): OT2Create2Vector[] {
  const f = ethers.getAddress(factory);
  return signers.map((s) => {
    const signer = ethers.getAddress(s);
    const account = ethers.getCreate2Address(f, ethers.zeroPadValue(signer, 32), initCodeHash);
    return { signer, account };
  });
}

/**
 * Compute raw and immutable-masked runtime code hashes for a deployed contract
 * or compiled `deployedBytecode` artifact. Zeroing every `immutableReferences`
 * range proves every non-immutable opcode byte matches the checked-out build.
 */
export function maskedRuntimeCodeHash(
  runtimeHex: string,
  immutableRefs: readonly ImmutableRange[],
): MaskedCodeDigest {
  const bytes = Uint8Array.from(ethers.getBytes(runtimeHex));
  const rawCodeHash = ethers.keccak256(bytes);
  const masked = Uint8Array.from(bytes);
  for (const ref of immutableRefs) {
    if (ref.start < 0 || ref.length < 0 || ref.start + ref.length > masked.length) {
      throw new Error(`Immutable range [${ref.start}, ${ref.start + ref.length}) exceeds runtime size ${masked.length}`);
    }
    masked.fill(0, ref.start, ref.start + ref.length);
  }
  return {
    codeSize: bytes.length,
    rawCodeHash,
    maskedCodeHash: ethers.keccak256(masked),
  };
}

/** Immutable per-generation OT2 fork manifest path (gitignored under `deployments/<fork>.*.json`). */
export function ot2ManifestPath(
  networkName: ForkOnlyNetwork,
  generation: string,
  deploymentsDir: string = DEFAULT_DEPLOYMENTS_DIR,
): string {
  return path.join(deploymentsDir, `${networkName}.${generation}.ot2.json`);
}

/** Write an OT2 generation manifest once; refuses to overwrite an existing file. */
export function writeOT2Manifest(
  manifest: OT2GenerationManifest,
  deploymentsDir: string = DEFAULT_DEPLOYMENTS_DIR,
): string {
  if (!fs.existsSync(deploymentsDir)) fs.mkdirSync(deploymentsDir, { recursive: true });
  const filePath = ot2ManifestPath(manifest.network, manifest.generation, deploymentsDir);
  if (fs.existsSync(filePath)) {
    throw new Error(
      `Refusing to overwrite immutable OT2 manifest ${path.basename(filePath)}: use a new GENERATION`,
    );
  }
  fs.writeFileSync(filePath, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  return filePath;
}

/** Read an existing OT2 generation manifest from disk. */
export function readOT2Manifest(
  networkName: ForkOnlyNetwork,
  generation: string,
  deploymentsDir: string = DEFAULT_DEPLOYMENTS_DIR,
): OT2GenerationManifest {
  const filePath = ot2ManifestPath(networkName, generation, deploymentsDir);
  if (!fs.existsSync(filePath)) {
    throw new Error(`OT2 manifest not found: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as OT2GenerationManifest;
}

export interface OT2ChainReadbackFacts {
  readonly chainId: bigint;
  readonly entryPointCode: string;
  readonly senderCreator: string;
  readonly tokenCode: string;
  readonly tokenDecimals: number;
  readonly tokenSymbol: string;
  readonly announcerCode: string;
  readonly safeFacts: SafeFacts | null;
  readonly relayerCode: string;
  readonly factory: {
    readonly entryPoint: string;
    readonly implementation: string;
    readonly token: string;
    readonly announcer: string;
    readonly initCodeHash: string;
    readonly cloneRuntimeCodeHash: string;
    readonly codeDigest: MaskedCodeDigest;
    readonly expectedArtifactDigest: MaskedCodeDigest;
  };
  readonly implementation: {
    readonly signer: string;
    readonly entryPoint: string;
    readonly factory: string;
    readonly token: string;
    readonly announcer: string;
    readonly codeDigest: MaskedCodeDigest;
    readonly expectedArtifactDigest: MaskedCodeDigest;
  };
  readonly paymaster: {
    readonly entryPoint: string;
    readonly factory: string;
    readonly cloneRuntimeCodeHash: string;
    readonly owner: string;
    readonly pendingOwner: string;
    readonly relayer: string;
    readonly maxCostPerOp: bigint;
    readonly paused: boolean;
    readonly codeDigest: MaskedCodeDigest;
    readonly expectedArtifactDigest: MaskedCodeDigest;
  };
  readonly onChainCreate2Vectors: readonly OT2Create2Vector[];
}

/**
 * Verify every live on-chain OT2 pin, masked bytecode digest, governance role,
 * dependency hash, and CREATE2 vector against `manifest`, returning a refusal
 * message on the first mismatch or `null` when all checks pass.
 */
export function ot2ReadbackRefusal(
  manifest: OT2GenerationManifest,
  actual: OT2ChainReadbackFacts,
): string | null {
  if (Number(actual.chainId) !== manifest.chainId) {
    return `Chain mismatch: node is ${actual.chainId}, manifest is ${manifest.chainId}`;
  }
  const epRefusal = entryPointRefusal(ENTRYPOINTS['v0.9'], actual.chainId, actual.entryPointCode);
  if (epRefusal) return epRefusal;
  if (!same(actual.senderCreator, manifest.dependencies.entryPoint.senderCreator)) {
    return `SenderCreator drift: read ${actual.senderCreator}, manifest ${manifest.dependencies.entryPoint.senderCreator}`;
  }

  const actualTokenHash = ethers.keccak256(actual.tokenCode);
  if (!same(actualTokenHash, manifest.dependencies.token.codeHash)) {
    return `Token codeHash drift: read ${actualTokenHash}, manifest ${manifest.dependencies.token.codeHash}`;
  }
  if (actual.tokenDecimals !== manifest.dependencies.token.decimals || actual.tokenSymbol !== manifest.dependencies.token.symbol) {
    return `Token metadata drift: read ${actual.tokenSymbol}/${actual.tokenDecimals}`;
  }
  const actualAnnouncerHash = ethers.keccak256(actual.announcerCode);
  if (!same(actualAnnouncerHash, manifest.dependencies.announcer.codeHash)) {
    return `Announcer codeHash drift: read ${actualAnnouncerHash}, manifest ${manifest.dependencies.announcer.codeHash}`;
  }

  const ownerRefusal = productionOwnerRefusal(manifest.governance.ownerSafe, actual.safeFacts, {
    deployer: manifest.governance.deployer,
    recordedSafe: manifest.governance.ownerSafe,
    devWalletAllowed: manifest.chainId === 84532,
  });
  if (ownerRefusal) return `Safe readback failed: ${ownerRefusal}`;

  const relayerProblem = relayerRefusal(manifest.governance.relayer, {
    owner: manifest.governance.ownerSafe,
    deployer: manifest.governance.deployer,
    mainnet: true,
    code: actual.relayerCode,
  });
  if (relayerProblem) return `Relayer readback failed: ${relayerProblem}`;

  const expectedInitHash = ot2Erc1167InitCodeHash(manifest.contracts.implementation.address);
  const expectedRuntimeHash = ot2Erc1167RuntimeCodeHash(manifest.contracts.implementation.address);
  const desc = manifest.sdkGenerationDescriptor;

  if (!same(actual.factory.entryPoint, desc.entryPoint)) return 'Factory ENTRY_POINT drift';
  if (!same(actual.factory.implementation, desc.implementation)) return 'Factory IMPLEMENTATION drift';
  if (!same(actual.factory.token, desc.token)) return 'Factory TOKEN drift';
  if (!same(actual.factory.announcer, desc.announcer)) return 'Factory ANNOUNCER drift';
  if (!same(actual.factory.initCodeHash, expectedInitHash) || !same(desc.initCodeHash, expectedInitHash)) {
    return 'Factory INIT_CODE_HASH does not match ERC-1167 formula';
  }
  if (!same(actual.factory.cloneRuntimeCodeHash, expectedRuntimeHash) || !same(desc.cloneRuntimeCodeHash, expectedRuntimeHash)) {
    return 'Factory CLONE_RUNTIME_CODE_HASH does not match ERC-1167 formula';
  }

  if (!same(actual.implementation.signer, OT2_LOCKED_SIGNER)) {
    return `Implementation signer is ${actual.implementation.signer}, expected locked ${OT2_LOCKED_SIGNER}`;
  }
  if (!same(actual.implementation.entryPoint, desc.entryPoint)) return 'Implementation ENTRY_POINT drift';
  if (!same(actual.implementation.factory, desc.factory)) return 'Implementation FACTORY drift';
  if (!same(actual.implementation.token, desc.token)) return 'Implementation TOKEN drift';
  if (!same(actual.implementation.announcer, desc.announcer)) return 'Implementation ANNOUNCER drift';

  if (!same(actual.paymaster.entryPoint, desc.entryPoint)) return 'Paymaster entryPoint drift';
  if (!same(actual.paymaster.factory, desc.factory)) return 'Paymaster FACTORY drift';
  if (!same(actual.paymaster.cloneRuntimeCodeHash, expectedRuntimeHash)) return 'Paymaster CLONE_RUNTIME_CODE_HASH drift';
  if (!same(actual.paymaster.owner, manifest.governance.ownerSafe)) return 'Paymaster owner drift';
  if (!same(actual.paymaster.pendingOwner, ethers.ZeroAddress)) return 'Paymaster pendingOwner is non-zero';
  if (!same(actual.paymaster.relayer, manifest.governance.relayer)) return 'Paymaster relayer drift';
  if (actual.paymaster.maxCostPerOp !== BigInt(manifest.governance.maxCostPerOpWei)) return 'Paymaster maxCostPerOp drift';
  if (actual.paymaster.paused) return 'Paymaster is paused';

  for (const [label, got, artifact, recorded] of [
    ['Factory', actual.factory.codeDigest, actual.factory.expectedArtifactDigest, manifest.contracts.factory],
    ['Implementation', actual.implementation.codeDigest, actual.implementation.expectedArtifactDigest, manifest.contracts.implementation],
    ['Paymaster', actual.paymaster.codeDigest, actual.paymaster.expectedArtifactDigest, manifest.contracts.paymaster],
  ] as const) {
    if (got.codeSize !== artifact.codeSize || !same(got.maskedCodeHash, artifact.maskedCodeHash)) {
      return `${label} runtime code differs outside immutables from compiled checkout artifact`;
    }
    if (!same(got.rawCodeHash, recorded.rawCodeHash) || !same(got.maskedCodeHash, recorded.maskedCodeHash)) {
      return `${label} runtime code hash differs from manifest`;
    }
  }

  const expectedVectors = computeOT2Create2Vectors(desc.factory, expectedInitHash);
  if (
    manifest.create2Vectors.length !== expectedVectors.length ||
    actual.onChainCreate2Vectors.length !== expectedVectors.length
  ) {
    return 'CREATE2 vector count mismatch';
  }
  for (let i = 0; i < expectedVectors.length; i++) {
    const exp = expectedVectors[i]!;
    const man = manifest.create2Vectors[i]!;
    const live = actual.onChainCreate2Vectors[i]!;
    if (!same(man.signer, exp.signer) || !same(man.account, exp.account)) {
      return `Manifest CREATE2 vector ${i} disagrees with formula`;
    }
    if (!same(live.signer, exp.signer) || !same(live.account, exp.account)) {
      return `On-chain factory.getAddress(${exp.signer}) returned ${live.account}, expected ${exp.account}`;
    }
  }

  return null;
}
