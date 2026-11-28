// The Base mainnet deploy of CofferdamHandleAnchor (workspace decision 0086,
// rule 3 and rule 10's gate (i); decision 0090 item 4 and its sealed standby
// registrar; decision 0101's company Safe) for scripts/deploy-handle-anchor.ts
// on chain 8453, a fork of it included: its parameters, its refusals, the
// deploy and the read-back, and the generation's deployments entries.
// Imports nothing from Hardhat, so the tests drive it on an in-process fork.
//
// - The deployer is the Ledger (the script checks it with chain.ts
//   `assertMainnetSigner`); the M2 dev-key exception is refused.
// - The owner, from the constructor, is the generation's recorded company Safe
//   (`CofferdamSafe`), read on chain: Safe v1.4.1, at least 3 owners,
//   threshold 2 or more, no module, the deployer among its owners
//   (./productionSafe.ts, as every mainnet deploy checks it).
// - The delays are 0086's only (72 h, 14 d, 365 d, 72 h), as the constructor
//   enforces on chain 8453.
// - The registrars are the constructor's `initialRegistrars`: the CDP
//   `handle-registrar` account first, required, and the sealed standby second,
//   optional. Listed there they are trusted from the anchor's first block,
//   with no 72-hour wait; a registrar added later goes through the Safe's
//   `scheduleAddRegistrar` and waits the anchor's SAFE_DELAY.

import * as fs from 'fs';
import { ethers } from 'ethers';
import { devKeyExceptionRequested, DEV_KEY_EXCEPTION, type SafeFacts } from './devKeyException';
import { HANDLE_ANCHOR_MAINNET } from './handleAnchor';
import {
  BASE_MAINNET_CHAIN_ID,
  HANDLE_ANCHOR_DELAY_ENV,
  handleAnchorEntries,
  mainnetDelaysRefusal,
  readBackAnchor,
  registrarRefusal,
  type HandleAnchorDelays,
} from './handleAnchorDeploy';
import { productionOwnerRefusal } from './productionSafe';
import { hotKeyCodeRefusal } from './relayPaymaster';

/** The registrars a mainnet anchor lists from its first block: the CDP account and the sealed standby. */
export const MAINNET_MAX_INITIAL_REGISTRARS = 2;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The delays on chain 8453: decision 0086's, nothing else. A delay variable
 * left set from a Sepolia run is refused rather than ignored, unless it
 * repeats 0086's value.
 */
export function mainnetAnchorDelaysFrom(env: NodeJS.ProcessEnv): HandleAnchorDelays {
  const out: HandleAnchorDelays = { ...HANDLE_ANCHOR_MAINNET };
  for (const key of Object.keys(HANDLE_ANCHOR_DELAY_ENV) as (keyof HandleAnchorDelays)[]) {
    const name = HANDLE_ANCHOR_DELAY_ENV[key];
    const raw = env[name]?.trim();
    if (!raw) continue;
    if (!/^\d{1,12}$/.test(raw)) throw new Error(`${name} is a whole number of seconds; got ${raw}`);
    out[key] = BigInt(raw);
  }
  const refusal = mainnetDelaysRefusal(out);
  if (refusal) throw new Error(`${refusal} (unset ${Object.values(HANDLE_ANCHOR_DELAY_ENV).join(', ')} on Base mainnet)`);
  return out;
}

/**
 * HANDLE_REGISTRARS: comma-separated, the CDP `handle-registrar` account's
 * address first (required, no default), then optionally the sealed standby
 * registrar's (decision 0090, re-ruled 2026-11-25). Two at most, distinct,
 * non-zero. HANDLE_REGISTRAR_ADDRESS, the Sepolia path's single registrar, is
 * refused here so a value left from a Sepolia run is never taken for the CDP
 * account.
 */
export function mainnetRegistrarsFrom(env: NodeJS.ProcessEnv): string[] {
  if (env.HANDLE_REGISTRAR_ADDRESS?.trim()) {
    throw new Error(
      'HANDLE_REGISTRAR_ADDRESS is the Sepolia path\'s variable: on Base mainnet set HANDLE_REGISTRARS=<the CDP handle-registrar account>[,<the sealed standby registrar>] and unset it',
    );
  }
  const raw = env.HANDLE_REGISTRARS?.trim();
  if (!raw) {
    throw new Error(
      'HANDLE_REGISTRARS is required on Base mainnet: the CDP handle-registrar account\'s address (scripts/cdp/setup.mjs apply), then optionally the sealed standby registrar\'s, comma-separated',
    );
  }
  const parts = raw.split(',').map((p) => p.trim());
  if (parts.some((p) => !p)) throw new Error(`HANDLE_REGISTRARS has an empty entry: ${raw}`);
  if (parts.length > MAINNET_MAX_INITIAL_REGISTRARS) {
    throw new Error(
      `HANDLE_REGISTRARS lists ${parts.length}: the anchor deploys with the CDP account and at most the sealed standby; any other registrar is added through the Safe (72 hours)`,
    );
  }
  const out = parts.map((p) => {
    if (!ethers.isAddress(p)) throw new Error(`HANDLE_REGISTRARS: ${p} is not an address`);
    if (same(p, ethers.ZeroAddress)) throw new Error('HANDLE_REGISTRARS lists the zero address');
    return ethers.getAddress(p);
  });
  if (new Set(out.map((a) => a.toLowerCase())).size !== out.length) throw new Error('HANDLE_REGISTRARS lists a registrar twice: the standby is a key of its own');
  return out;
}

/**
 * The anchor's owner on chain 8453: the generation's recorded `CofferdamSafe`
 * (yarn safe:create:base records it), required. HANDLE_ANCHOR_SAFE and
 * REGISTRY_OWNER may only repeat it, and a recorded
 * `CofferdamHandleAnchorSafe` must be the same Safe, since safe-propose.ts
 * reads that key first for the anchor's actions.
 */
export function mainnetAnchorSafeFrom(env: NodeJS.ProcessEnv, recorded: { safe?: string; anchorSafe?: string }): string {
  if (!recorded.safe) {
    throw new Error(
      "The generation's deployments file records no CofferdamSafe: on Base mainnet the anchor is owned by the company Safe from its first block (yarn safe:create:base with this GENERATION first)",
    );
  }
  const safe = ethers.getAddress(recorded.safe);
  for (const name of ['HANDLE_ANCHOR_SAFE', 'REGISTRY_OWNER'] as const) {
    const v = env[name]?.trim();
    if (!v) continue;
    if (!ethers.isAddress(v)) throw new Error(`${name} ${v} is not an address`);
    if (!same(v, safe)) throw new Error(`${name} ${v} is not the generation's recorded CofferdamSafe ${safe}`);
  }
  if (recorded.anchorSafe && !same(recorded.anchorSafe, safe)) {
    throw new Error(`The generation records CofferdamHandleAnchorSafe ${recorded.anchorSafe}, not its CofferdamSafe ${safe}`);
  }
  return safe;
}

export interface HandleAnchorMainnetDeployment {
  chainId: bigint;
  address: string;
  txHash: string;
  blockNumber: number;
  deployer: string;
  safe: string;
  /** The constructor's list, in order: the CDP account, then the standby if given. */
  registrars: string[];
  delays: HandleAnchorDelays;
}

/** The registrar list as the read-back finds it in the deploy's `RegistrarAdded` events: exactly `registrars`, in order. */
async function readBackRegistrarEvents(provider: ethers.Provider, d: HandleAnchorMainnetDeployment): Promise<void> {
  const iface = new ethers.Interface(['event RegistrarAdded(address indexed registrar)']);
  const topic = iface.getEvent('RegistrarAdded')!.topicHash;
  const logs = await provider.getLogs({ address: d.address, fromBlock: d.blockNumber, toBlock: d.blockNumber, topics: [topic] });
  const listed = logs.map((l) => ethers.getAddress(iface.parseLog(l)!.args.registrar));
  if (listed.length !== d.registrars.length || listed.some((a, i) => !same(a, d.registrars[i]))) {
    throw new Error(`it lists the registrars ${listed.join(', ') || 'none'} at deployment, expected ${d.registrars.join(', ')}`);
  }
}

/**
 * Check everything, then deploy (unless `dryRun`, which estimates the gas and
 * stops), then read the anchor back at the block that mined it: 0086's delays,
 * the company Safe as owner with no pending owner, each registrar listed and
 * no other, the deployer no role, and the EIP-712 domain on chain 8453.
 * Returns null on a dry run. Nothing is sent before every check passes.
 */
export async function deployHandleAnchorMainnet(o: {
  /** CofferdamHandleAnchor's factory, connected to the deployer (the Ledger). */
  factory: ethers.ContractFactory;
  deployer: ethers.Signer;
  provider: ethers.Provider;
  env: NodeJS.ProcessEnv;
  /** The generation's recorded CofferdamSafe and CofferdamHandleAnchorSafe. */
  recorded: { safe?: string; anchorSafe?: string; anchor?: string };
  readSafe: (address: string) => Promise<SafeFacts | null>;
  /**
   * Keys a registrar may never be: the plane's relayer (the generation's relay
   * paymaster's, RELAYER_ADDRESS). At least one: on mainnet the relayer and
   * the registrar are both CDP accounts, so the check never passes empty.
   */
  relayers: string[];
  dryRun?: boolean;
  /**
   * A live Base mainnet deploy (not a fork, not a dry run) must name the address
   * the CDP registrar's policy was pinned to and simulated against
   * (HANDLE_ANCHOR_EXPECTED_ADDRESS): any Ledger transaction moves the nonce.
   */
  requireExpectedAddress?: boolean;
  /** Called once the deploy mines, before the read-back, so the anchor is recorded even when a read fails. */
  onMined?: (d: HandleAnchorMainnetDeployment) => void;
  log?: (line: string) => void;
}): Promise<HandleAnchorMainnetDeployment | null> {
  const log = o.log ?? (() => {});
  const chainId = (await o.provider.getNetwork()).chainId;
  if (chainId !== BASE_MAINNET_CHAIN_ID) {
    throw new Error(`The mainnet path deploys on chain 8453 only (a fork included); this node is chain ${chainId}: use the Sepolia path`);
  }
  if (devKeyExceptionRequested(o.env)) {
    throw new Error(`CofferdamHandleAnchor deploys on Base mainnet through the Ledger only, never under the dev-key exception (${DEV_KEY_EXCEPTION.env})`);
  }
  if (o.env.HANDLE_ANCHOR_REDEPLOY?.trim()) {
    throw new Error('HANDLE_ANCHOR_REDEPLOY is refused on Base mainnet: a generation\'s anchor is deployed once (a new anchor strands every handle claimed on it)');
  }
  if (o.recorded.anchor) {
    throw new Error(`The generation already records CofferdamHandleAnchor at ${o.recorded.anchor}: a mainnet generation is deployed once`);
  }

  if (o.relayers.length === 0) {
    throw new Error(
      "No relayer to refuse as a registrar: on Base mainnet set RELAYER_ADDRESS (the CDP relayer account) or deploy the generation's CofferdamRelayPaymaster first",
    );
  }
  const expected = o.env.HANDLE_ANCHOR_EXPECTED_ADDRESS?.trim();
  if (expected && !ethers.isAddress(expected)) throw new Error(`HANDLE_ANCHOR_EXPECTED_ADDRESS ${expected} is not an address`);
  if (!expected && o.requireExpectedAddress && !o.dryRun) {
    throw new Error(
      'HANDLE_ANCHOR_EXPECTED_ADDRESS is required on Base mainnet: run with DRY_RUN=1 for the predicted address, pin the CDP registrar policy to it and pass setup.mjs simulate, then deploy with it set',
    );
  }

  const deployer = ethers.getAddress(await o.deployer.getAddress());
  const delays = mainnetAnchorDelaysFrom(o.env);
  const registrars = mainnetRegistrarsFrom(o.env);
  const safe = mainnetAnchorSafeFrom(o.env, o.recorded);
  const facts = await o.readSafe(safe);
  const ownerRefused = productionOwnerRefusal(safe, facts, { deployer, recordedSafe: o.recorded.safe });
  if (ownerRefused) throw new Error(ownerRefused);
  for (const registrar of registrars) {
    // A 7702-delegated EOA is named as such, before the generic "has code" refusal.
    const delegated = hotKeyCodeRefusal('The registrar', registrar, await o.provider.getCode(registrar));
    if (delegated) throw new Error(delegated);
    const refused = registrarRefusal({
      registrar,
      deployer,
      safe,
      safeOwners: facts!.owners,
      relayers: o.relayers,
      registrarHasCode: (await o.provider.getCode(registrar)) !== '0x',
    });
    if (refused) throw new Error(refused);
  }

  const nonce = await o.provider.getTransactionCount(deployer, 'pending');
  const predicted = ethers.getCreateAddress({ from: deployer, nonce });
  log(`  owner (the company Safe): ${safe} (${facts!.threshold}-of-${facts!.owners.length}: ${facts!.owners.join(', ')})`);
  log(`  registrars from the first block: ${registrars[0]} (the CDP handle-registrar)${registrars[1] ? `, ${registrars[1]} (the sealed standby)` : '; no standby'}`);
  log('  listed by the constructor, a registrar is trusted at once, without the Safe\'s 72 hours: the CDP account only after scripts/cdp/setup.mjs simulate passed');
  for (const key of Object.keys(delays) as (keyof HandleAnchorDelays)[]) log(`  ${key}: ${delays[key]} s`);
  log(`  the anchor's address at the deployer's nonce ${nonce}: ${predicted} (the CDP registrar policy pins it)`);
  if (expected && !same(expected, predicted)) {
    throw new Error(
      `HANDLE_ANCHOR_EXPECTED_ADDRESS ${expected} is not the address this deploy creates (${predicted}, the deployer's nonce ${nonce}): the deployer has sent since the policy was made; re-pin the CDP policy and simulate again`,
    );
  }
  if (!expected) log('  HANDLE_ANCHOR_EXPECTED_ADDRESS unset: the address above is not checked against the CDP policy');

  const args = [safe, delays.changeDelay, delays.freezeDuration, delays.quarantine, delays.safeDelay, registrars] as const;
  if (o.dryRun) {
    const tx = await o.factory.getDeployTransaction(...args);
    const gas = await o.provider.estimateGas({ ...tx, from: deployer });
    log(`DRY RUN: the deploy would take about ${gas} gas; nothing sent`);
    return null;
  }

  const contract = await o.factory.deploy(...args);
  const sent = contract.deploymentTransaction();
  if (!sent) throw new Error('The factory returned no deployment transaction');
  const receipt = await sent.wait();
  if (!receipt || receipt.status !== 1 || !receipt.contractAddress) throw new Error(`The deploy ${sent.hash} did not create a contract`);
  const address = ethers.getAddress(receipt.contractAddress);
  log(`CofferdamHandleAnchor: ${address} (tx ${receipt.hash}, block ${receipt.blockNumber}, gas ${receipt.gasUsed})`);
  const deployed: HandleAnchorMainnetDeployment = { chainId, address, txHash: receipt.hash, blockNumber: receipt.blockNumber, deployer, safe, registrars, delays };
  o.onMined?.(deployed);
  // The Ledger may have sent between the nonce read and the deploy: the anchor is recorded as it
  // is (it exists), but an address the CDP policy does not pin is refused loudly.
  if (expected && !same(expected, address)) {
    throw new Error(
      `The anchor landed at ${address}, not HANDLE_ANCHOR_EXPECTED_ADDRESS ${expected}: the CDP registrar policy pins the other address. Re-pin the policy to ${address} and simulate again before the registrar signs anything`,
    );
  }

  try {
    await readBackAnchor(o.provider, deployed);
    await readBackRegistrarEvents(o.provider, deployed);
  } catch (e) {
    throw new Error(
      `CofferdamHandleAnchor ${address} is deployed (tx ${receipt.hash}, block ${receipt.blockNumber}) but its read-back failed: ${(e as Error).message}`,
    );
  }
  log("  read back: 0086's delays, owner = the company Safe, no pending owner, exactly these registrars, the deployer no role, the EIP-712 domain on chain 8453");
  return deployed;
}

/**
 * Write the anchor's entries into the generation's deployments file, keeping
 * every other entry. On a mainnet generation an entry is never replaced by
 * another address (deployments.ts's rule): `CofferdamHandleAnchorSafe` is the
 * company Safe, which safe-propose.ts reads first for the anchor's actions.
 */
export function recordHandleAnchorMainnet(file: string, d: HandleAnchorMainnetDeployment): void {
  const registry = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const entries = handleAnchorEntries(d);
  for (const [name, entry] of Object.entries(entries)) {
    const previous: string | undefined = registry[name]?.address;
    if (previous && !same(previous, String(entry.address))) {
      throw new Error(`${file} already records ${name} at ${previous}; a mainnet generation never changes (use a new GENERATION)`);
    }
  }
  Object.assign(registry, entries);
  fs.writeFileSync(file, JSON.stringify(registry, null, 2) + '\n');
}

/** The Safe's proposal that lists the standby registrar after the deploy, when it was not in the constructor. */
export function standbyScheduleCommand(generation: string): string {
  return `GENERATION=${generation} SAFE_ACTION=anchor-registrar-schedule REGISTRAR=<the sealed standby registrar> yarn safe:propose:base`;
}
