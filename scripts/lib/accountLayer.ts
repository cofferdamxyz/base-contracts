import { ethers, network } from 'hardhat';
import { assertMainnetOwner, assertMainnetSigner, chainId as nodeChainId, getDeployer, isRehearsal, mainnetDelay } from './chain';
import { readDeployments, refuseRecordedGeneration } from './deployments';
import { mainnetRegistryOwner } from './devKeyException';
import { ENTRYPOINTS, assertEntryPoint, entryPointVersion } from './entryPoint';
import { accountCodeFingerprint, paymasterRelayer } from './paymaster';

export { ENTRYPOINT_V07, ENTRYPOINT_V09 } from './entryPoint';

/**
 * The account source this script deploys verifies ceremonies as EIP-712 under
 * the registry's domain (decision 0090 item 5). A stale build that still
 * verifies EIP-191 has no `ceremonyDomainSeparator`: refuse it before the
 * first contract is deployed.
 */
export async function assertTypedCeremonyBuild(): Promise<void> {
  const Account = await ethers.getContractFactory('CofferdamAccount4337');
  if (!Account.interface.getFunction('ceremonyDomainSeparator')) {
    throw new Error('CofferdamAccount4337 build verifies EIP-191 ceremonies: recompile (decision 0090 item 5)');
  }
}

/**
 * Deploy the account layer (decisions 0016, 0023): authority modules, the
 * module registry, the ceremony attester registry, the factory that pins them
 * with the nullifier registry and the hard-recovery delay, and the paymaster.
 *
 * - `REGISTRY_OWNER` owns both registries (the Cofferdam Safe on mainnet);
 *   defaults to the deployer off mainnet and is required on mainnet.
 * - `CEREMONY_ATTESTERS` is a comma-separated list of ceremony attester
 *   addresses; empty means first-High upgrades, Partner recoveries and hard
 *   recoveries stay paused until the owner adds one.
 * - The raw P-256 `PasskeyAuthority` has no RP binding: it is deployed and
 *   listed only off mainnet.
 * - `nullifierRegistry` (or `NULLIFIER_REGISTRY`, else the `NullifierRegistry`
 *   entry in the deployments file) is pinned into every account for hard
 *   recovery; deploy it first (`deploy-self.ts`).
 * - On Base mainnet (chain 8453, a fork included) Self's registry never goes:
 *   the factory pins the generation's `CofferdamIdentityRegistry`
 *   (`IDENTITY_REGISTRY`, else the generation file's entry; `deploy-identity.ts`
 *   first). That is decision 0080's test generation: binds and rebinds work,
 *   `recoverHigh` reverts, since today's account calls Self's `provenNullifier`.
 *   The deployer must be the Ledger (the CofferdamDev wallet under the M2
 *   dev-key exception, ./devKeyException.ts; the owner is then that wallet or
 *   a Safe it signs for),
 *   and the generation's file must not already hold an account layer.
 * - The Base Sepolia rehearsal (./rehearsal.ts) takes the mainnet path: the
 *   Ledger, the recorded 2-of-3 Safe, the identity registry pinned, no
 *   PasskeyAuthority, no CofferdamPaymaster; only the delays are Sepolia's.
 * - `RECOVERY_DELAY_SECONDS` is the hard-recovery delay pinned into every
 *   account: 72 hours on mainnet, 0 elsewhere by default.
 * - `PROBATION_PERIOD_SECONDS` is the probation of a High added by a High:
 *   72 hours on mainnet, 600 seconds elsewhere by default.
 * - `ENTRY_POINT_VERSION` (`v0.7` or `v0.9`, default v0.9; workspace decision
 *   0114) is the EntryPoint the factory and the paymaster pin. The script
 *   refuses to deploy unless the code at its address hashes to the value
 *   recorded for the chain (./entryPoint.ts); a local node without one passes.
 * - `RELAYER_ADDRESS` is the plane's relayer EOA, the only `tx.origin` the
 *   paymaster sponsors; required off the local networks. `CofferdamPaymaster`
 *   is testnet only: on mainnet the account layer deploys none, and the
 *   production generation's `CofferdamRelayPaymaster` (ruling P9) is deployed
 *   next by `scripts/deploy-relay-paymaster.ts`, through the Ledger.
 * - Accounts from this source verify ceremony co-signs as EIP-712 (decision
 *   0090 item 5): domain ("Cofferdam Ceremony", "1", chainId, the ceremony
 *   registry deployed here). The attester Worker for this chain must then pin
 *   `CEREMONY_SIGNATURE=eip712` and `CEREMONY_REGISTRY_ADDRESS` to that
 *   registry; the script refuses an account build that still verifies
 *   EIP-191 before deploying anything, and prints both with the domain
 *   separator.
 */
export async function deployAccountLayer(nullifierRegistry?: string): Promise<Record<string, string>> {
  await assertTypedCeremonyBuild();
  const deployer = await getDeployer();
  const chainId = await nodeChainId();
  // By the chain id the node reports, so a fork of mainnet takes this path too.
  const isMainnet = chainId === 8453n;
  // The Base Sepolia rehearsal deploys what mainnet does (./rehearsal.ts), with Sepolia's delays.
  const production = isMainnet || (await isRehearsal());
  await assertMainnetSigner(deployer.address);
  const owner = isMainnet ? mainnetRegistryOwner() : process.env.REGISTRY_OWNER?.trim() || deployer.address;
  if (!ethers.isAddress(owner)) throw new Error(`REGISTRY_OWNER ${owner} is not an address`);
  await assertMainnetOwner(owner, { deployer: deployer.address, recordedSafe: readDeployments(network.name, chainId).CofferdamSafe?.address });
  // CofferdamPaymaster is testnet only; mainnet's is deploy-relay-paymaster.ts.
  const skipPaymaster = production;
  const relayer = skipPaymaster ? '' : paymasterRelayer(deployer.address);
  const attesters = (process.env.CEREMONY_ATTESTERS || '')
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean)
    .map((a) => ethers.getAddress(a));

  const entryPoint = ENTRYPOINTS[entryPointVersion()];
  // Only a local node may lack the EntryPoint (deploys that never run an op).
  await assertEntryPoint(entryPoint, chainId, { allowAbsent: network.name === 'hardhat' || network.name === 'localhost' });
  console.log(`EntryPoint ${entryPoint.version}:`, entryPoint.address);

  const recorded = readDeployments(network.name, chainId);
  let pinned: string | undefined;
  if (production) {
    refuseRecordedGeneration(network.name, chainId, ['CofferdamAccountFactory4337', 'CofferdamModuleRegistry']);
    if (nullifierRegistry || process.env.NULLIFIER_REGISTRY?.trim()) {
      throw new Error("Self's NullifierRegistry never goes to Base mainnet, nor to its rehearsal (decision 0080): set IDENTITY_REGISTRY");
    }
    // The generation's file is the record: an env value may only repeat it,
    // and the factory's registry is written to the same file below.
    const fromEnv = process.env.IDENTITY_REGISTRY?.trim();
    const fromFile = recorded.CofferdamIdentityRegistry?.address;
    if (fromEnv && fromFile && fromEnv.toLowerCase() !== fromFile.toLowerCase()) {
      throw new Error(`IDENTITY_REGISTRY ${fromEnv} differs from the generation's CofferdamIdentityRegistry ${fromFile}`);
    }
    pinned = fromEnv || fromFile;
    if (!pinned || !ethers.isAddress(pinned)) {
      throw new Error('No CofferdamIdentityRegistry: deploy it first (deploy-identity.ts) or set IDENTITY_REGISTRY');
    }
    const registry = await ethers.getContractAt('CofferdamIdentityRegistry', pinned);
    if ((await ethers.provider.getCode(pinned)) === '0x') throw new Error(`No contract at IDENTITY_REGISTRY ${pinned}`);
    if (isMainnet && (await registry.REBIND_DELAY()) < 259_200n) throw new Error('The identity registry rebinds in less than 72 hours');
  } else {
    pinned = nullifierRegistry || process.env.NULLIFIER_REGISTRY?.trim() || recorded.NullifierRegistry?.address;
    if (!pinned || !ethers.isAddress(pinned)) {
      throw new Error('No NullifierRegistry: deploy it first (deploy-self.ts) or set NULLIFIER_REGISTRY');
    }
    if ((await ethers.provider.getCode(pinned)) === '0x') throw new Error(`No contract at NULLIFIER_REGISTRY ${pinned}`);
  }
  const nullifier = pinned;
  const recoveryDelay = await mainnetDelay('RECOVERY_DELAY_SECONDS', 0n);
  console.log(production ? 'CofferdamIdentityRegistry (pinned):' : 'NullifierRegistry (pinned):', nullifier);
  console.log('recoveryDelay:', recoveryDelay.toString(), 'seconds');
  const probationPeriod = await mainnetDelay('PROBATION_PERIOD_SECONDS', 600n);
  if (probationPeriod >= 2n ** 48n) throw new Error('PROBATION_PERIOD_SECONDS does not fit uint48');
  console.log('probationPeriod:', probationPeriod.toString(), 'seconds');

  // Every contract from the deployer, never the node's first account: on a
  // fork dry run that is anvil's account #0, not the Ledger or the dev wallet.
  async function deploy(name: string, args: unknown[] = []): Promise<string> {
    const c = await (await ethers.getContractFactory(name, deployer)).deploy(...args);
    await c.waitForDeployment();
    const addr = await c.getAddress();
    console.log(`${name}:`, addr);
    return addr;
  }

  const out: Record<string, string> = { EntryPoint: entryPoint.address };
  // On mainnet and in the rehearsal the generation's file records the registry its factory pins.
  if (production) out.CofferdamIdentityRegistry = nullifier;
  if (!production) out.PasskeyAuthority = await deploy('PasskeyAuthority');
  out.WebAuthnPasskeyAuthority = await deploy('WebAuthnPasskeyAuthority');
  out.PartnerPasskeyAuthority = await deploy('PartnerPasskeyAuthority');
  out.SessionKeyAuthorityLowManaged = await deploy('SessionKeyAuthority');

  const modules = [
    out.PasskeyAuthority,
    out.WebAuthnPasskeyAuthority,
    out.PartnerPasskeyAuthority,
    out.SessionKeyAuthorityLowManaged,
  ].filter(Boolean);
  out.CofferdamModuleRegistry = await deploy('CofferdamModuleRegistry', [owner, modules]);
  out.CofferdamCeremonyAttesterRegistry = await deploy('CofferdamCeremonyAttesterRegistry', [owner, attesters]);
  out.CofferdamAccountFactory4337 = await deploy('CofferdamAccountFactory4337', [
    entryPoint.address,
    out.CofferdamModuleRegistry,
    out.CofferdamCeremonyAttesterRegistry,
    nullifier,
    recoveryDelay,
    probationPeriod,
  ]);
  if (skipPaymaster) {
    console.log('No CofferdamPaymaster here: deploy CofferdamRelayPaymaster next (scripts/deploy-relay-paymaster.ts, the Ledger; ruling P9).');
  } else {
    const fp = await accountCodeFingerprint(out.CofferdamAccountFactory4337, out.WebAuthnPasskeyAuthority);
    console.log('Paymaster relayer:', relayer, '| account code hash:', fp.codeHash, `(${fp.codeSize} bytes, ${fp.maskOffsets.length} masked words)`);
    out.CofferdamPaymaster = await deploy('CofferdamPaymaster', [entryPoint.address, relayer, fp.codeHash, fp.codeSize, fp.maskOffsets]);
  }
  if (attesters.length === 0) console.log('No CEREMONY_ATTESTERS: first-High upgrades, Partner recoveries and hard recoveries are paused until one is added.');
  const ceremonyDomain = ethers.TypedDataEncoder.hashDomain({
    name: 'Cofferdam Ceremony',
    version: '1',
    chainId,
    verifyingContract: out.CofferdamCeremonyAttesterRegistry,
  });
  console.log('Ceremony domain separator:', ceremonyDomain);
  console.log(
    'Ceremony attestations: EIP-712, domain ("Cofferdam Ceremony", "1",',
    chainId.toString() + ',',
    out.CofferdamCeremonyAttesterRegistry + ').',
    'Attester Worker: CEREMONY_SIGNATURE=eip712, CEREMONY_REGISTRY_ADDRESS=' + out.CofferdamCeremonyAttesterRegistry,
  );
  return out;
}
