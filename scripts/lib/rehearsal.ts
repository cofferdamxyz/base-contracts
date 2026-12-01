// The Base Sepolia rehearsal (workspace decision 0101 item 7; docs/runbooks/
// mainnet-deploys.md, "The rehearsal"): the production generation's deploys and
// owner actions on Base Sepolia, from the real Ledger, under a throwaway
// 2-of-3 Safe.
//
// Base Sepolia's live addresses are in deployments/baseSepolia.json, mirrored
// by the plane, the app and the docs, so a rehearsal runs on networks of its
// own and keeps its own deployments file, <network>.<GENERATION>.json:
//
//   baseSepoliaRehearsal   Base Sepolia, the Ledger only: no private key
//   rehearsalFork          a local fork of Base Sepolia, for a dry run
//
// Its GENERATION starts with `rehearsal-`, and no other network takes such a
// generation, so a command typed with the wrong --network stops instead of
// writing the live file or reaching Base mainnet.
//
// Imports nothing from Hardhat, so hardhat.config.ts and the tests can use it.

export const REHEARSAL_NETWORK = 'baseSepoliaRehearsal';
export const REHEARSAL_FORK_NETWORK = 'rehearsalFork';
export const REHEARSAL_CHAIN_ID = 84532n;
const REHEARSAL_GENERATION = /^rehearsal-[a-z0-9][a-z0-9-]{0,30}$/;

export function isRehearsalNetwork(networkName: string): boolean {
  return networkName === REHEARSAL_NETWORK || networkName === REHEARSAL_FORK_NETWORK;
}

/**
 * Why this network and generation do not go together, or null. A rehearsal
 * network is chain 84532 and names a `rehearsal-*` GENERATION; every other
 * network refuses one, Base mainnet included.
 */
export function rehearsalRefusal(networkName: string, chainId: bigint, generation: string | undefined): string | null {
  const gen = generation?.trim() ?? '';
  if (isRehearsalNetwork(networkName)) {
    if (chainId !== REHEARSAL_CHAIN_ID) return `${networkName} is the Base Sepolia rehearsal (chain ${REHEARSAL_CHAIN_ID}); the node is chain ${chainId}`;
    if (!REHEARSAL_GENERATION.test(gen)) {
      return `On ${networkName} set GENERATION to the rehearsal's name, rehearsal-<name> (e.g. rehearsal-1): its own deployments file; got ${gen || 'nothing'}`;
    }
    return null;
  }
  if (/^rehearsal(-|$)/.test(gen)) {
    return `GENERATION ${gen} is a Base Sepolia rehearsal's: it runs on ${REHEARSAL_NETWORK} (or ${REHEARSAL_FORK_NETWORK}), never on ${networkName}`;
  }
  return null;
}
