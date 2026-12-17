import { ethers, network } from 'hardhat';
import { assertEntryPoint, entryPointAt } from './lib/entryPoint';
import {
  assertMainnetOwner,
  assertMainnetSigner,
  chainId as nodeChainId,
  getDeployer,
  isRehearsal,
  readSafe,
} from './lib/chain';
import { readDeployments, refuseRecordedGeneration, writeDeployments } from './lib/deployments';
import { DEV_KEY_EXCEPTION, devKeyExceptionRequested, mainnetRegistryOwner } from './lib/devKeyException';
import { relayerAnchorRefusal } from './lib/safeProposal';
import { RELAY_PAYMASTER, relayPaymasterMaxCost, relayPaymasterRelayer, relayerRefusal } from './lib/relayPaymaster';

// Deploys a `CofferdamRelayPaymaster` instance pinned to `CofferdamOneTimeAccountFactory`'s
// 45-byte ERC-1167 `CLONE_RUNTIME_CODE_HASH` (`maskOffsets = []`), so the plane's relayer
// can sponsor lazy-deploy + spends from one-time accounts gaslessly (decisions 0059, 0083, 0114).
//
// Env:
//   REGISTRY_OWNER          Owner Safe (required off local networks; defaults to recorded CofferdamSafe if unset)
//   RELAYER_ADDRESS         Plane relayer EOA (required off local networks)
//   PAYMASTER_MAX_COST_WEI  Max cost per op in wei (required off local networks)
//   ONE_TIME_FACTORY        Defaults to recorded CofferdamOneTimeAccountFactory
//   FUND_ETH                Optional ETH amount (at most 0.05) sent to the paymaster to fund its EntryPoint deposit
//   DRY_RUN=1               Verifies inputs & estimates deploy gas; sends nothing

const RECORD_KEY = 'CofferdamOneTimeRelayPaymaster';
const CLONE_CODE_SIZE = 45;

async function main() {
  const chainId = await nodeChainId();
  const mainnet = chainId === 8453n;
  const dryRun = process.env.DRY_RUN?.trim() === '1';

  if (mainnet && devKeyExceptionRequested()) {
    throw new Error(`${RECORD_KEY} deploys on Base mainnet through the Ledger only, never under ${DEV_KEY_EXCEPTION.env}`);
  }
  const deployer = await getDeployer();
  console.log(`Deploying ${RECORD_KEY} on ${network.name} (chain ${chainId}) from ${deployer.address}${dryRun ? ' (DRY RUN)' : ''}`);
  await assertMainnetSigner(deployer.address);
  const local = network.name === 'hardhat' || network.name === 'localhost';

  const recorded = readDeployments(network.name, chainId);
  const owner = mainnet
    ? mainnetRegistryOwner()
    : process.env.REGISTRY_OWNER?.trim() || recorded.CofferdamSafe?.address || (local ? deployer.address : '');
  if (!owner || !ethers.isAddress(owner)) {
    throw new Error('REGISTRY_OWNER is required off local networks: the Safe that owns the paymaster');
  }
  await assertMainnetOwner(owner, { deployer: deployer.address, recordedSafe: recorded.CofferdamSafe?.address });

  const relayer = ethers.getAddress(
    relayPaymasterRelayer(process.env.RELAYER_ADDRESS, { mainnet, local, deployer: deployer.address }),
  );
  const relayerProblem = relayerRefusal(relayer, {
    owner,
    deployer: deployer.address,
    mainnet,
    code: await ethers.provider.getCode(relayer),
  });
  if (relayerProblem) throw new Error(relayerProblem);

  const ownerSafe = await readSafe(owner);
  if (ownerSafe?.owners.some((o) => o.toLowerCase() === relayer.toLowerCase())) {
    throw new Error(`The relayer ${relayer} is an owner of the Safe ${owner}: a Safe signer is never the relayer`);
  }
  const maxCost = relayPaymasterMaxCost(process.env.PAYMASTER_MAX_COST_WEI, { mainnet, local });

  refuseRecordedGeneration(network.name, chainId, [RECORD_KEY]);
  if (recorded[RECORD_KEY] && process.env.ONE_TIME_PAYMASTER_REDEPLOY?.trim() !== '1') {
    throw new Error(
      `${RECORD_KEY} already recorded at ${recorded[RECORD_KEY].address} on ${network.name}. Set ONE_TIME_PAYMASTER_REDEPLOY=1 to deploy a new one.`,
    );
  }
  const anchorRefusal = await relayerAnchorRefusal(ethers.provider, recorded.CofferdamHandleAnchor?.address, relayer);
  if (anchorRefusal) throw new Error(anchorRefusal);

  const generational = mainnet || (await isRehearsal());
  const envFactory = process.env.ONE_TIME_FACTORY?.trim();
  const recordedFactory = recorded.CofferdamOneTimeAccountFactory?.address;
  if (generational && envFactory && recordedFactory && envFactory.toLowerCase() !== recordedFactory.toLowerCase()) {
    throw new Error(`ONE_TIME_FACTORY ${envFactory} differs from the generation's ${recordedFactory}`);
  }
  const factoryAddress = envFactory || recordedFactory;
  if (!factoryAddress || !ethers.isAddress(factoryAddress)) {
    throw new Error('No CofferdamOneTimeAccountFactory recorded; deploy it first or set ONE_TIME_FACTORY');
  }

  const factory = await ethers.getContractAt('CofferdamOneTimeAccountFactory', factoryAddress);
  const pinnedEntryPoint = await factory.ENTRY_POINT();
  const entryPoint = entryPointAt(pinnedEntryPoint);
  if (!entryPoint) throw new Error(`Factory ${factoryAddress} pins unknown EntryPoint ${pinnedEntryPoint}`);
  await assertEntryPoint(entryPoint, chainId, { allowAbsent: local });

  const cloneCodeHash = await factory.CLONE_RUNTIME_CODE_HASH();
  const fundEthRaw = process.env.FUND_ETH?.trim();
  const fundWei = fundEthRaw ? ethers.parseEther(fundEthRaw) : 0n;
  if (fundWei > ethers.parseEther('0.05')) {
    throw new Error(`FUND_ETH ${fundEthRaw} exceeds 0.05 ETH safety cap`);
  }

  console.log({
    owner,
    ownerSafe: ownerSafe ? `${ownerSafe.threshold}-of-${ownerSafe.owners.length}` : 'not a Safe',
    relayer,
    maxCostPerOp: `${maxCost} wei (${ethers.formatEther(maxCost)} ETH)`,
    oneTimeFactory: factoryAddress,
    entryPoint: `${entryPoint.version} ${entryPoint.address}`,
    accountCodeHash: cloneCodeHash,
    accountCodeSize: CLONE_CODE_SIZE,
    maskOffsets: '[]',
    fundEth: fundEthRaw || '0',
  });

  const Paymaster = await ethers.getContractFactory(RELAY_PAYMASTER, deployer);
  if (dryRun) {
    const txReq = await Paymaster.getDeployTransaction(
      entryPoint.address,
      owner,
      relayer,
      maxCost,
      cloneCodeHash,
      CLONE_CODE_SIZE,
      [],
    );
    const gas = await ethers.provider.estimateGas({ ...txReq, from: deployer.address });
    console.log(`  estimated deploy gas: ${gas.toString()}`);
    return;
  }

  const paymaster = await Paymaster.deploy(
    entryPoint.address,
    owner,
    relayer,
    maxCost,
    cloneCodeHash,
    CLONE_CODE_SIZE,
    [],
  );
  await paymaster.waitForDeployment();
  const address = await paymaster.getAddress();
  const receipt = await paymaster.deploymentTransaction()!.wait();
  if (!receipt) throw new Error('Deployment transaction returned no receipt');

  const at = { blockTag: receipt.blockNumber };
  const p = await ethers.getContractAt(RELAY_PAYMASTER, address);
  const check = (what: string, actual: unknown, wanted: unknown) => {
    if (String(actual).toLowerCase() !== String(wanted).toLowerCase()) {
      throw new Error(`${what}: read ${actual}, expected ${wanted}`);
    }
    console.log(`  ${what}: ${actual}`);
  };
  check('owner', await p.owner(at), owner);
  check('pendingOwner', await p.pendingOwner(at), ethers.ZeroAddress);
  check('relayer', await p.relayer(at), relayer);
  check('maxCostPerOp', await p.maxCostPerOp(at), maxCost);
  check('paused', await p.paused(at), false);
  check('ENTRY_POINT', await p.ENTRY_POINT(at), entryPoint.address);
  check('ACCOUNT_CODE_HASH', await p.ACCOUNT_CODE_HASH(at), cloneCodeHash);
  console.log(`  txHash: ${receipt.hash} (block ${receipt.blockNumber}, gas ${receipt.gasUsed})`);

  if (fundWei > 0n) {
    const fundTx = await deployer.sendTransaction({ to: address, value: fundWei });
    const fundReceipt = await fundTx.wait();
    console.log(`  funded EntryPoint deposit: ${ethers.formatEther(fundWei)} ETH (tx ${fundReceipt!.hash})`);
  }

  console.log('Wrote', writeDeployments(network.name, chainId, { [RECORD_KEY]: address }));
  console.log('');
  console.log('Next env lines:');
  console.log(`  ONE_TIME_PAYMASTER_ADDRESS=${address}`);
  console.log(`  EXPO_PUBLIC_ONE_TIME_PAYMASTER=${address}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
