// The EscrowFactory deploy, owned from its first block (deploy-escrow.ts;
// test/fork/escrow-factory-fork.test.ts). The factory takes its owner and its
// first callers in the constructor and moves ownership in two steps
// (./escrowFactory.ts; workspace decision 0101), so nothing is transferred
// afterwards and the deployer gets no role unless it is listed as a caller
// (the local demo only). The owner is checked before the deploy, and
// `owner()`, `pendingOwner()`, the tokens and the callers are read back at
// the block that mined it.

import { ethers } from 'hardhat';
import type { Signer } from 'ethers';
import { assertMainnetOwner, isBaseMainnetChain } from './chain';
import { ESCROW_FACTORY } from './escrowFactory';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export interface OwnedEscrowFactory {
  factory: string;
  owner: string;
  /** Whether the deployer is an authorized caller: only when `callers` listed it (the local demo). */
  deployerAuthorized: boolean;
}

/** Off chain 8453 an owner other than the deployer must have code: the factory's owner is a Safe, never a typo. */
async function assertOwnerShape(owner: string, deployer: string): Promise<void> {
  if (await isBaseMainnetChain()) return; // assertMainnetOwner's, which is stricter
  if (same(owner, deployer)) return;
  if ((await ethers.provider.getCode(owner)) === '0x') {
    throw new Error(`REGISTRY_OWNER ${owner} has no code on this chain: the factory's owner is a Safe, never an EOA`);
  }
}

/**
 * Deploys EscrowFactory owned by `owner` from its first block, with `callers`
 * authorized and `tokens` allowed. On chain 8453 `owner` passes
 * `assertMainnetOwner` (the company Safe, the deployer among its owners, the
 * `recordedSafe`) and no caller is listed: the Safe authorizes the plane's
 * escrow creator later (`escrow-authorize`).
 */
export async function deployOwnedEscrowFactory(o: {
  deployer: Signer;
  owner: string;
  tokens: string[];
  /** Callers authorized at deploy; the deployer only for the local demo. */
  callers?: string[];
  recordedSafe?: string;
  log?: (...args: unknown[]) => void;
}): Promise<OwnedEscrowFactory> {
  const log = o.log ?? console.log;
  const deployer = await o.deployer.getAddress();
  const owner = ethers.getAddress(o.owner);
  const callers = (o.callers ?? []).map((c) => ethers.getAddress(c));
  const mainnet = await isBaseMainnetChain();
  if (mainnet && callers.length > 0) throw new Error('On Base mainnet the factory is deployed with no caller: the Safe authorizes the escrow creator (escrow-authorize)');
  await assertMainnetOwner(owner, { deployer, recordedSafe: o.recordedSafe });
  await assertOwnerShape(owner, deployer);

  const Factory = await ethers.getContractFactory(ESCROW_FACTORY, o.deployer);
  const factory = await Factory.deploy(owner, callers, o.tokens);
  await factory.waitForDeployment();
  const address = await factory.getAddress();
  const receipt = await factory.deploymentTransaction()!.wait();
  const at = { blockTag: receipt!.blockNumber };
  log(`${ESCROW_FACTORY}:`, address, `(gas ${receipt!.gasUsed}; owned by ${owner} from its first block)`);

  const read = await ethers.getContractAt(ESCROW_FACTORY, address);
  const readOwner: string = await read.owner(at);
  if (!same(readOwner, owner)) {
    throw new Error(`${ESCROW_FACTORY} ${address}: owner() reads ${readOwner} at block ${at.blockTag}, expected ${owner}. STOP: do not record or use this factory`);
  }
  const pending: string = await read.pendingOwner(at);
  if (pending !== ethers.ZeroAddress) throw new Error(`${ESCROW_FACTORY} ${address}: pendingOwner() reads ${pending}, expected none`);
  log(`  owner: ${readOwner}, pendingOwner: none`);
  for (const t of o.tokens) {
    if (!(await read.allowedTokens(t, at))) throw new Error(`${ESCROW_FACTORY} ${address}: ${t} is not allowed after the deploy`);
    log(`  allowedTokens(${t}): true`);
  }
  for (const c of callers) {
    if (!(await read.authorizedCallers(c, at))) throw new Error(`${ESCROW_FACTORY} ${address}: ${c} is not authorized after the deploy`);
  }
  // Exactly the inputs, by the deploy's own events: one CallerAuthorized per caller and one TokenAllowed
  // per token, each credited to the owner, never the deployer.
  const parsed = receipt!.logs
    .map((l) => {
      try {
        return read.interface.parseLog(l);
      } catch {
        return null;
      }
    })
    .filter((p) => p !== null);
  const authorized = parsed.filter((p) => p!.name === 'CallerAuthorized');
  const allowed = parsed.filter((p) => p!.name === 'TokenAllowed');
  if (
    authorized.length !== callers.length ||
    authorized.some((p) => !callers.some((c) => same(c, p!.args[0])) || !same(p!.args[1], owner)) ||
    allowed.length !== o.tokens.length ||
    allowed.some((p) => !o.tokens.some((t) => same(t, p!.args[0])) || !same(p!.args[2], owner))
  ) {
    throw new Error(`${ESCROW_FACTORY} ${address}: the deploy's CallerAuthorized and TokenAllowed events are not exactly the inputs, credited to ${owner}`);
  }
  const deployerAuthorized: boolean = await read.authorizedCallers(deployer, at);
  if (deployerAuthorized !== callers.some((c) => same(c, deployer))) {
    throw new Error(`${ESCROW_FACTORY} ${address}: authorizedCallers(deployer) reads ${deployerAuthorized}, which the constructor's callers do not explain`);
  }
  log(`  authorizedCallers(deployer ${deployer}): ${deployerAuthorized}`);
  return { factory: address, owner: readOwner, deployerAuthorized };
}
