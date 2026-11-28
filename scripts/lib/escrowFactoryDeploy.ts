// The EscrowFactory deploy that hands the factory to its owner in the same run
// (deploy-escrow.ts; test/fork/escrow-factory-fork.test.ts). The factory's
// constructor makes the deployer its owner and its transfer is single-step
// (./escrowFactory.ts), so the owner is checked before the deploy and again
// before the transfer, the transfer is the first call after the deploy, and
// `owner()` is read back at the block that mined it.

import { ethers } from 'hardhat';
import type { Signer } from 'ethers';
import { assertMainnetOwner, isBaseMainnetChain } from './chain';
import { ESCROW_FACTORY } from './escrowFactory';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export interface OwnedEscrowFactory {
  factory: string;
  owner: string;
  /** The transfer's transaction, when the owner is not the deployer. */
  transferTx?: string;
  /** The deployer stays an authorized caller (the constructor's); only the owner revokes it. */
  deployerAuthorized: boolean;
}

/** Off chain 8453 an owner other than the deployer must have code: an irreversible transfer goes to a Safe, never a typo. */
async function assertOwnerShape(owner: string, deployer: string): Promise<void> {
  if (await isBaseMainnetChain()) return; // assertMainnetOwner's, which is stricter
  if (same(owner, deployer)) return;
  if ((await ethers.provider.getCode(owner)) === '0x') {
    throw new Error(`REGISTRY_OWNER ${owner} has no code on this chain: the factory's single-step transfer goes to a Safe, never an EOA`);
  }
}

/**
 * Deploys EscrowFactory allowing `tokens` from `deployer`, then, when `owner`
 * is not the deployer, transfers it to `owner` before anything else and reads
 * `owner()` back. On chain 8453 `owner` passes `assertMainnetOwner` (the company
 * Safe, the deployer among its owners, the `recordedSafe`) before the deploy
 * and again before the transfer.
 */
export async function deployOwnedEscrowFactory(o: {
  deployer: Signer;
  owner: string;
  tokens: string[];
  recordedSafe?: string;
  log?: (...args: unknown[]) => void;
}): Promise<OwnedEscrowFactory> {
  const log = o.log ?? console.log;
  const deployer = await o.deployer.getAddress();
  const owner = ethers.getAddress(o.owner);
  const guard = async () => {
    await assertMainnetOwner(owner, { deployer, recordedSafe: o.recordedSafe });
    await assertOwnerShape(owner, deployer);
  };

  await guard();
  const Factory = await ethers.getContractFactory(ESCROW_FACTORY, o.deployer);
  const factory = await Factory.deploy(o.tokens);
  await factory.waitForDeployment();
  const address = await factory.getAddress();
  const deployReceipt = await factory.deploymentTransaction()!.wait();
  log(`${ESCROW_FACTORY}:`, address, `(gas ${deployReceipt!.gasUsed}; owned by the deployer until the transfer)`);

  let transferTx: string | undefined;
  let at = { blockTag: deployReceipt!.blockNumber };
  if (!same(owner, deployer)) {
    const c = factory as unknown as {
      owner(o?: object): Promise<string>;
      transferOwnership(a: string): Promise<{ hash: string; wait(): Promise<{ blockNumber: number; logs: unknown[] } | null> }>;
    };
    try {
      if (!same(await c.owner(at), deployer)) throw new Error(`the new factory's owner is not the deployer ${deployer}`);
      await guard();
      const tx = await c.transferOwnership(owner);
      transferTx = tx.hash;
      const receipt = await tx.wait();
      at = { blockTag: receipt!.blockNumber };
      const moved = (receipt!.logs as { topics: string[]; data: string }[])
        .map((l) => {
          try {
            return factory.interface.parseLog(l);
          } catch {
            return null;
          }
        })
        .find((p) => p?.name === 'OwnershipTransferred');
      if (!moved || !same(moved.args[0], deployer) || !same(moved.args[1], owner)) {
        throw new Error(`the transfer ${tx.hash} emitted no OwnershipTransferred(${deployer}, ${owner})`);
      }
    } catch (error) {
      const why = (error as Error).message;
      if (transferTx) {
        // Sent: it may have mined although its receipt or event check failed.
        throw new Error(
          `${ESCROW_FACTORY} ${address}: the transfer to ${owner} was sent (${transferTx}) but not confirmed. Read owner() of ${address} before anything else; the script recorded nothing. (${why})`,
        );
      }
      throw new Error(
        `${ESCROW_FACTORY} ${address} was deployed, and its transfer to ${owner} was refused or never sent: it is most likely still owned by the deployer ${deployer}. Read owner() of ${address} first; the script recorded nothing, so do not use it, and deploy again. (${why})`,
      );
    }
  }

  const read = await ethers.getContractAt(ESCROW_FACTORY, address);
  const readOwner: string = await read.owner(at);
  if (!same(readOwner, owner)) {
    throw new Error(`${ESCROW_FACTORY} ${address}: owner() reads ${readOwner} at block ${at.blockTag}, expected ${owner}. STOP: do not record or use this factory`);
  }
  log(`  owner: ${readOwner}${transferTx ? ` (transferred in ${transferTx})` : ''}`);
  for (const t of o.tokens) {
    if (!(await read.allowedTokens(t, at))) throw new Error(`${ESCROW_FACTORY} ${address}: ${t} is not allowed after the deploy`);
    log(`  allowedTokens(${t}): true`);
  }
  const deployerAuthorized: boolean = await read.authorizedCallers(deployer, at);
  log(`  authorizedCallers(deployer ${deployer}): ${deployerAuthorized}`);
  return { factory: address, owner: readOwner, transferTx, deployerAuthorized };
}
