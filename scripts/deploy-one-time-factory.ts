import { ethers, network } from 'hardhat';
import {
  BASE_MAINNET_CHAIN_ID,
  assertMainnetSigner,
  chainId as nodeChainId,
  getDeployer,
  isLocalFork,
  isRehearsal,
} from './lib/chain';
import { readDeployments, refuseRecordedGeneration, writeDeployments } from './lib/deployments';
import { assertEntryPoint, ENTRYPOINTS } from './lib/entryPoint';

// Deploys CofferdamOneTimeAccountFactory (workspace decisions 0059, 0083 rule 4,
// 0086 rule 5, 0139) pinned to EntryPoint v0.9.
//
// Prints:
//   - Factory address, implementation address, INIT_CODE_HASH, CLONE_RUNTIME_CODE_HASH
//   - Exact env vars for cofferdam-api (ONE_TIME_FACTORY) and cofferdam-app
//     (EXPO_PUBLIC_ONE_TIME_FACTORY, EXPO_PUBLIC_ONE_TIME_INIT_CODE_HASH)
//
// Supports DRY_RUN=1 (verifies EntryPoint v0.9 + estimates gas, sends nothing).
// Refuses to overwrite an existing recorded entry unless ONE_TIME_FACTORY_REDEPLOY=1.

async function main() {
  const chainId = await nodeChainId();
  const deployer = await getDeployer();
  const dryRun = process.env.DRY_RUN?.trim() === '1';
  const redeploy = process.env.ONE_TIME_FACTORY_REDEPLOY?.trim() === '1';

  if (chainId === BASE_MAINNET_CHAIN_ID || (await isRehearsal())) {
    await assertMainnetSigner(deployer.address);
    refuseRecordedGeneration(network.name, chainId, ['CofferdamOneTimeAccountFactory']);
  }

  const release = ENTRYPOINTS['v0.9'];
  const localDev = await isLocalFork();
  await assertEntryPoint(release, chainId, { allowAbsent: localDev && chainId !== BASE_MAINNET_CHAIN_ID && chainId !== 84532n });

  const recorded = readDeployments(network.name, chainId);
  if (recorded.CofferdamOneTimeAccountFactory && !redeploy) {
    throw new Error(
      `CofferdamOneTimeAccountFactory already recorded at ${recorded.CofferdamOneTimeAccountFactory.address} ` +
        `on ${network.name} (chain ${chainId}). Set ONE_TIME_FACTORY_REDEPLOY=1 to deploy a new one.`,
    );
  }

  console.log(
    `Deploying CofferdamOneTimeAccountFactory (EntryPoint ${release.version} ${release.address}) ` +
      `on ${network.name} (chain ${chainId}) from ${deployer.address}${dryRun ? ' (DRY RUN)' : ''}`,
  );

  const Factory = await ethers.getContractFactory('CofferdamOneTimeAccountFactory', deployer);
  if (dryRun) {
    const txReq = await Factory.getDeployTransaction(release.address);
    const gas = await ethers.provider.estimateGas({ ...txReq, from: deployer.address });
    console.log(`  estimated deploy gas: ${gas.toString()}`);
    return;
  }

  const factory = await Factory.deploy(release.address);
  const receipt = await factory.deploymentTransaction()!.wait();
  if (!receipt) throw new Error('Deployment transaction returned no receipt');

  const factoryAddress = await factory.getAddress();
  const implementation = await factory.IMPLEMENTATION();
  const initCodeHash = await factory.INIT_CODE_HASH();
  const runtimeCodeHash = await factory.CLONE_RUNTIME_CODE_HASH();

  writeDeployments(network.name, chainId, {
    CofferdamOneTimeAccountFactory: factoryAddress,
    CofferdamOneTimeAccountImplementation: implementation,
  });

  console.log('Deployed CofferdamOneTimeAccountFactory:');
  console.log(`  address:                 ${factoryAddress}`);
  console.log(`  implementation:          ${implementation}`);
  console.log(`  INIT_CODE_HASH:          ${initCodeHash}`);
  console.log(`  CLONE_RUNTIME_CODE_HASH: ${runtimeCodeHash}`);
  console.log(`  txHash:                  ${receipt.hash} (block ${receipt.blockNumber})`);
  console.log('');
  console.log('Next env lines (after mirror & review):');
  console.log(`  ONE_TIME_FACTORY=${factoryAddress}:${initCodeHash}`);
  console.log(`  EXPO_PUBLIC_ONE_TIME_FACTORY=${factoryAddress}`);
  console.log(`  EXPO_PUBLIC_ONE_TIME_INIT_CODE_HASH=${initCodeHash}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
