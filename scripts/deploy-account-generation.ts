import { ethers, network } from 'hardhat';
import { chainId as nodeChainId, getDeployer, isRehearsal, refuseMainnet } from './lib/chain';
import { readDeployments, writeDeployments } from './lib/deployments';
import { ENTRYPOINTS, assertEntryPoint, entryPointVersion } from './lib/entryPoint';
import { FactoryPins, generationEntries, generationRefusal } from './lib/accountGeneration';
import { accountCodeFingerprint } from './lib/paymaster';

// A new account generation on Base Sepolia (workspace decision 0114): a new
// CofferdamAccountFactory4337 on another EntryPoint (ENTRY_POINT_VERSION,
// default v0.9), pinning the module registry, the ceremony attester registry,
// the NullifierRegistry, the recovery delay and the probation period the
// recorded factory pins. Registries and modules that did not change stay
// (decision 0025 rule 5); deploy-auth.ts is for a layer with new registries.
//
// The deployments file then holds the new factory and EntryPoint under the
// usual names and the previous generation's factory, EntryPoint and paymaster
// with its EntryPoint's suffix (`CofferdamAccountFactory4337V07`, …). Next:
//
//   1. the new generation's paymaster, CofferdamRelayPaymaster (decision 0114
//      Q4): REGISTRY_OWNER=<the test Safe> RELAYER_ADDRESS=<the plane's
//      Sepolia relayer> PAYMASTER_MAX_COST_WEI=… yarn deploy:relay-paymaster:sepolia
//   2. its deposit, from the Safe (SAFE_ACTION=paymaster-deposit);
//   3. the mirrors together: cofferdam-api's SEPOLIA_DEPLOYMENTS and generation
//      list, the SDK's generation table, the app's EXPO_PUBLIC_NATIVE_* env, and
//      the attester's CEREMONY_SIGNATURE=eip712 (this source verifies EIP-712).
//
// The previous paymaster keeps its deposit: it sponsors the moves out of the
// previous generation (decision 0025 Layer A).
async function main() {
  await refuseMainnet('A Base Sepolia account generation (deploy-account-generation.ts)');
  if (await isRehearsal()) throw new Error('A rehearsal deploys its generation with deploy-auth.ts');
  const chainId = await nodeChainId();
  const local = network.name === 'hardhat' || network.name === 'localhost';
  const deployer = await getDeployer();
  const next = ENTRYPOINTS[entryPointVersion()];
  await assertEntryPoint(next, chainId, { allowAbsent: local });

  const recorded = readDeployments(network.name, chainId);
  const oldFactory = process.env.FACTORY?.trim() || recorded.CofferdamAccountFactory4337?.address;
  if (!oldFactory || !ethers.isAddress(oldFactory)) throw new Error('No CofferdamAccountFactory4337 recorded: deploy-auth.ts first');
  const f = await ethers.getContractAt('CofferdamAccountFactory4337', oldFactory);
  const current: FactoryPins = {
    entryPoint: await f.ENTRY_POINT(),
    moduleRegistry: await f.MODULE_REGISTRY(),
    ceremonyAttesters: await f.CEREMONY_ATTESTERS(),
    nullifierRegistry: await f.NULLIFIER_REGISTRY(),
    recoveryDelay: await f.RECOVERY_DELAY(),
    probationPeriod: await f.PROBATION_PERIOD(),
  };
  const refusal = generationRefusal(recorded, current, next);
  if (refusal) throw new Error(refusal);

  const highModule = recorded.WebAuthnPasskeyAuthority?.address;
  if (!highModule) throw new Error('No WebAuthnPasskeyAuthority recorded');
  const modules = await ethers.getContractAt('CofferdamModuleRegistry', current.moduleRegistry);
  if (!(await modules.isAllowedModule(highModule))) throw new Error(`The module registry does not list ${highModule}`);

  console.log({ network: network.name, chainId, deployer: deployer.address, from: current.entryPoint, to: `${next.version} ${next.address}`, ...current });
  const Factory = await ethers.getContractFactory('CofferdamAccountFactory4337', deployer);
  const factory = await Factory.deploy(
    next.address,
    current.moduleRegistry,
    current.ceremonyAttesters,
    current.nullifierRegistry,
    current.recoveryDelay,
    current.probationPeriod,
  );
  await factory.waitForDeployment();
  const address = await factory.getAddress();
  console.log('CofferdamAccountFactory4337:', address);

  // Read back what the constructor pinned, at the block that mined it.
  const receipt = await factory.deploymentTransaction()!.wait();
  const at = { blockTag: receipt!.blockNumber };
  const g = await ethers.getContractAt('CofferdamAccountFactory4337', address);
  const check = (what: string, actual: unknown, wanted: unknown) => {
    if (String(actual).toLowerCase() !== String(wanted).toLowerCase()) throw new Error(`${what}: read ${actual}, expected ${wanted}`);
    console.log(`  ${what}: ${actual}`);
  };
  check('ENTRY_POINT', await g.ENTRY_POINT(at), next.address);
  check('MODULE_REGISTRY', await g.MODULE_REGISTRY(at), current.moduleRegistry);
  check('CEREMONY_ATTESTERS', await g.CEREMONY_ATTESTERS(at), current.ceremonyAttesters);
  check('NULLIFIER_REGISTRY', await g.NULLIFIER_REGISTRY(at), current.nullifierRegistry);
  check('RECOVERY_DELAY', await g.RECOVERY_DELAY(at), current.recoveryDelay);
  check('PROBATION_PERIOD', await g.PROBATION_PERIOD(at), current.probationPeriod);

  // The recorded paymasters that serve the previous generation: those pinning its EntryPoint.
  const previousPaymasters: Record<string, string> = {};
  for (const name of ['CofferdamPaymaster', 'CofferdamRelayPaymaster']) {
    const at = recorded[name]?.address;
    if (!at || (await ethers.provider.getCode(at)) === '0x') continue;
    const pm = await ethers.getContractAt(name, at);
    if ((await pm.ENTRY_POINT()).toLowerCase() === current.entryPoint.toLowerCase()) previousPaymasters[name] = at;
  }
  console.log('Previous generation\'s paymasters:', previousPaymasters);

  const fp = await accountCodeFingerprint(address, highModule);
  console.log('Account code (the paymaster and the plane pin it):', fp.codeHash, `${fp.codeSize} bytes, masked words at ${fp.maskOffsets.join(', ')}`);
  console.log('Wrote', writeDeployments(network.name, chainId, generationEntries(current, ethers.getAddress(oldFactory), address, next, previousPaymasters)));
  console.log('Next: CofferdamRelayPaymaster for this factory (deploy-relay-paymaster.ts), its deposit, then the mirrors together.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
