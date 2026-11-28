import { ethers, network } from 'hardhat';
import { assertMainnetSigner, chainId as nodeChainId, getDeployer, readSafe } from './lib/chain';
import { readDeployments, writeDeployments } from './lib/deployments';
import { devKeyExceptionRequested } from './lib/devKeyException';
import { zkpCircuitsVersion } from './lib/identity';
import { productionOwnerRefusal } from './lib/productionSafe';
import { ADAPTER_CONTRACT, adapterKeyForVersion, liveAdapterAddress } from './lib/safe';
import { adapterKindOf, deployAdapterCopy } from './lib/adapterCopy';
import { outerVerifierPins } from './lib/zkpOuterPins';

// The deployer's half of a new ZKPassport circuits version under the company
// Safe (2-of-3; decision 0101): deploys a copy of the generation's live
// adapter pinned to ZKP_CIRCUITS_VERSION and the helper ZKPassport's
// RootVerifier names for it now (for the pepper's adapter, also the outer
// verifiers its sub-verifier lists), and records it under the version's key
// (ZKPassportEvidenceAdapterV0_24_0, CofferdamZKPassportPepperAdapterV0_24_0).
// It sends nothing from the Safe. Then the owners propose it, wait the
// registry's 72-hour timelock and activate it:
//
//   SAFE_ACTION=adapter-propose  ZKP_CIRCUITS_VERSION=<v> yarn safe:propose:<network>
//   SAFE_ACTION=adapter-activate ZKP_CIRCUITS_VERSION=<v> yarn safe:propose:<network>   (after the timelock)
//
// For zkp-test-1's threshold-1 Safe, safe-exec.ts (adapter-propose) still
// deploys and proposes in one run.
//
//   ZKP_CIRCUITS_VERSION   the version, e.g. 0.24.0 (required)
//   ZKP_OUTER_VKEY_HASHES  a pepper adapter: the version's outer vkey hashes, comma-separated
//   IDENTITY_REGISTRY      default the generation's recorded CofferdamIdentityRegistry
//   IDENTITY_ADAPTER       the live adapter copied, default the one recorded
//   GENERATION, LEDGER_ADDRESS  on Base mainnet, as the deploy scripts (the Ledger signs)
//
// On Base mainnet the registry must be owned by the company Safe: the copy is
// for that Safe to propose.

function pick(name: string, fromEnv: string | undefined, recorded: string | undefined): string {
  const env = fromEnv?.trim();
  if (env && recorded && env.toLowerCase() !== recorded.toLowerCase()) throw new Error(`${name} ${env} differs from the generation's recorded ${recorded}`);
  const address = env || recorded;
  if (!address || !ethers.isAddress(address)) throw new Error(`No ${name}: set it, or run with the generation's GENERATION`);
  return ethers.getAddress(address);
}

async function main() {
  const signer = await getDeployer();
  const chainId = await nodeChainId();
  console.log(`Adapter copy on ${network.name} (chain ${chainId}) from ${signer.address}`);
  await assertMainnetSigner(signer.address);
  if (chainId === 8453n && devKeyExceptionRequested()) {
    throw new Error("Under the M2 dev-key exception, safe-exec.ts's adapter-propose deploys and proposes in one run");
  }

  const versionText = process.env.ZKP_CIRCUITS_VERSION?.trim();
  const recorded = readDeployments(network.name, chainId);
  const registryAddress = pick('IDENTITY_REGISTRY', process.env.IDENTITY_REGISTRY, recorded.CofferdamIdentityRegistry?.address);
  const registry = await ethers.getContractAt('CofferdamIdentityRegistry', registryAddress);
  const owner: string = await registry.owner();
  const safe = await readSafe(owner);
  if (chainId === 8453n) {
    const refusal = productionOwnerRefusal(owner, safe, { deployer: signer.address, recordedSafe: recorded.CofferdamSafe?.address });
    if (refusal) throw new Error(`The registry's owner: ${refusal}`);
  } else if (!safe) {
    console.log(`  NOTE: the registry's owner ${owner} is not a Safe: it proposes the copy itself`);
  }

  const live = ethers.getAddress(liveAdapterAddress(process.env.IDENTITY_ADAPTER, recorded));
  if (!(await registry.isAdapter(live))) throw new Error(`${live} is not an active adapter of ${registryAddress}`);
  const kind = await adapterKindOf(live);
  const key = adapterKeyForVersion(versionText, kind);
  if (recorded[key]?.address) throw new Error(`${key} is recorded already at ${recorded[key]!.address}: propose that one, or record a replacement under a new generation`);
  const version = zkpCircuitsVersion(versionText!);
  const liveAdapter = await ethers.getContractAt(ADAPTER_CONTRACT[kind], live);
  if ((await liveAdapter.VERSION()) === version) throw new Error(`The live adapter ${live} pins circuits ${versionText} already`);
  if (kind === 'pepper') {
    const min: string = await (await ethers.getContractAt('CofferdamZKPassportPepperAdapter', live)).MIN_VERSION();
    if (BigInt(version) < BigInt(min)) throw new Error(`The pepper adapter reads circuits ${min} or later; ${versionText} is older`);
  }
  const rootVerifier: string = await liveAdapter.ROOT_VERIFIER();
  const helper: string = await (await ethers.getContractAt('IZKPassportRootVerifier', rootVerifier)).getHelper(version);
  if (helper === ethers.ZeroAddress) throw new Error(`ZKPassport's RootVerifier has no helper for circuits ${versionText}: it does not verify that version yet`);
  const pins = kind === 'pepper' ? await outerVerifierPins(rootVerifier, version, versionText!, false) : [];
  for (const [h, v] of pins) console.log(`  Outer verifier (pinned): ${h} -> ${v}`);

  const address = await deployAdapterCopy({ signer, kind, live, registry: registryAddress, version, helper, pins });
  console.log(`${key}: ${address} (circuits ${versionText}, helper ${helper}; a copy of ${live})`);
  console.log('Wrote', writeDeployments(network.name, chainId, { [key]: address }));
  console.log(`\nNext, through the Safe ${owner}:`);
  console.log(`  SAFE_ACTION=adapter-propose ZKP_CIRCUITS_VERSION=${versionText}${kind === 'pepper' ? ' ZKP_ADAPTER_KIND=pepper' : ''} yarn safe:propose:<network>`);
  console.log(`  then, after the registry's timelock: SAFE_ACTION=adapter-activate (the same variables)`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
