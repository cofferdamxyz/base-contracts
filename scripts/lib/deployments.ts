import * as fs from 'fs';
import * as path from 'path';
import { BASE_MAINNET_CHAIN_ID } from './chain';
import { devKeyExceptionRecord, devKeyExceptionRequested } from './devKeyException';
import { isRehearsalNetwork, rehearsalRefusal } from './rehearsal';

const DEPLOYMENTS_DIR = path.join(__dirname, '..', '..', 'deployments');
const ZERO = '0x0000000000000000000000000000000000000000';

/**
 * The deployments file a script reads and writes.
 *
 * - Off Base mainnet: `deployments/<network>.json`, one file per network, as
 *   before (Base Sepolia keeps its single file and its mirrors).
 * - On Base mainnet (chain 8453, a fork included): one file per generation,
 *   `deployments/<network>.<GENERATION>.json`, for example
 *   `base.zkp-test-1.json` (decision 0080). Accounts are immutable, so a
 *   generation's addresses never change once written; a redeploy is a new
 *   GENERATION. Fork dry runs write under their own network name
 *   (`baseFork.*`, `hardhat.*`), which git ignores.
 * - On the Base Sepolia rehearsal's networks: one file per rehearsal,
 *   `deployments/baseSepoliaRehearsal.<GENERATION>.json`, never Base Sepolia's
 *   live file (./rehearsal.ts).
 */
export function deploymentsPath(networkName: string, chainId: bigint): string {
  const generation = process.env.GENERATION?.trim();
  const refusal = rehearsalRefusal(networkName, chainId, generation);
  if (refusal) throw new Error(refusal);
  if (isRehearsalNetwork(networkName)) return path.join(DEPLOYMENTS_DIR, `${networkName}.${generation}.json`);
  if (chainId !== BASE_MAINNET_CHAIN_ID) return path.join(DEPLOYMENTS_DIR, `${networkName}.json`);
  if (!generation || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(generation)) {
    throw new Error('On Base mainnet set GENERATION (lowercase letters, digits and dashes, e.g. zkp-test-1): one deployments file per generation');
  }
  if (generation === HANDLES_FILE_NAME) throw new Error(`GENERATION ${HANDLES_FILE_NAME} is reserved for the handle anchor's own file`);
  return path.join(DEPLOYMENTS_DIR, `${networkName}.${generation}.json`);
}

/** The network keeps one file per generation, whose entries never change once written: Base mainnet, and a rehearsal's. */
function isGenerational(networkName: string, chainId: bigint): boolean {
  return chainId === BASE_MAINNET_CHAIN_ID || isRehearsalNetwork(networkName);
}

/** The name of the handle anchor's own deployments file on Base mainnet. */
export const HANDLES_FILE_NAME = 'handles';
/** What the handle anchor's file holds: handles outlive account generations (the founder, 2026-11-28). */
export const HANDLES_KEYS = ['CofferdamHandleAnchor', 'CofferdamHandleAnchorSafe'] as const;

/**
 * The handle anchor's own deployments file on Base mainnet (a fork included):
 * `deployments/<network>.handles.json`. Handles outlive account generations,
 * so the production anchor is recorded once, apart from any generation, and
 * every generation's scripts read it (readDeployments).
 */
export function handlesDeploymentsPath(networkName: string): string {
  return path.join(DEPLOYMENTS_DIR, `${networkName}.${HANDLES_FILE_NAME}.json`);
}

function readJson(file: string): Record<string, { address: string }> {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

/**
 * Read the deployments file, or `{}` when it does not exist yet. On Base
 * mainnet the generation's file with the handle anchor's own file over it
 * (HANDLES_KEYS), so every generation sees the one anchor; a generation file
 * that records another anchor than the handles file is refused.
 */
export function readDeployments(networkName: string, chainId: bigint): Record<string, { address: string }> {
  const generation = readJson(deploymentsPath(networkName, chainId));
  if (chainId !== BASE_MAINNET_CHAIN_ID) return generation;
  const handles = readJson(handlesDeploymentsPath(networkName));
  const merged = { ...generation };
  for (const key of HANDLES_KEYS) {
    const h = handles[key]?.address;
    if (!h) continue;
    const g = generation[key]?.address;
    if (g && g.toLowerCase() !== h.toLowerCase()) {
      throw new Error(`The generation's file records ${key} at ${g}, the handles file at ${h}: one anchor serves every generation`);
    }
    merged[key] = handles[key];
  }
  return merged;
}

/**
 * Before deploying on Base mainnet, or in a Base Sepolia rehearsal: refuse when
 * the generation's file already records any of `names`, so a rerun stops before
 * it spends gas instead of after. A no-op elsewhere.
 */
export function refuseRecordedGeneration(networkName: string, chainId: bigint, names: string[]): void {
  if (!isGenerational(networkName, chainId)) return;
  const recorded = readDeployments(networkName, chainId);
  const taken = names.filter((n) => recorded[n]?.address);
  if (taken.length > 0) {
    throw new Error(
      `${path.basename(deploymentsPath(networkName, chainId))} already records ${taken.join(', ')}: a generation is deployed once (use a new GENERATION)`,
    );
  }
}

/**
 * Merge a set of deployed contract addresses into the deployments file.
 *
 * Every deploy script calls this so the file stays current no matter which
 * script (full deploy, auth-only, paymaster-only, self-only, escrow-only,
 * identity) ran last. Existing entries are preserved; only the keys passed in
 * are written. Empty/zero addresses are skipped so a partial run never wipes a
 * good entry. On Base mainnet, and in a Base Sepolia rehearsal, an entry is
 * never overwritten with another address: that would be a new generation. A generation made under the M2
 * dev-key exception records it under `devKeyException`.
 */
export function writeDeployments(
  networkName: string,
  chainId: bigint,
  entries: Record<string, string | undefined>,
): string {
  if (!fs.existsSync(DEPLOYMENTS_DIR)) fs.mkdirSync(DEPLOYMENTS_DIR, { recursive: true });

  const registryPath = deploymentsPath(networkName, chainId);
  const registry = fs.existsSync(registryPath) ? JSON.parse(fs.readFileSync(registryPath, 'utf8')) : {};

  for (const [name, address] of Object.entries(entries)) {
    if (!address || address === ZERO) continue;
    const previous: string | undefined = registry[name]?.address;
    if (isGenerational(networkName, chainId) && previous && previous.toLowerCase() !== address.toLowerCase()) {
      throw new Error(
        `${path.basename(registryPath)} already records ${name} at ${previous}; a generation never changes (use a new GENERATION)`,
      );
    }
    registry[name] = { address };
  }
  if (chainId === BASE_MAINNET_CHAIN_ID && devKeyExceptionRequested()) registry.devKeyException = devKeyExceptionRecord();

  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n');
  return registryPath;
}
