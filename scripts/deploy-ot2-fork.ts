import * as fs from 'fs';
import { artifacts, ethers, network } from 'hardhat';
import { chainId as nodeChainId, forkReceipt, getDeployer, isLocalFork, readSafe } from './lib/chain';
import { readDeployments } from './lib/deployments';
import { ENTRYPOINTS } from './lib/entryPoint';
import {
  ERC5564_ANNOUNCER_SINGLETON,
  OFFICIAL_USDC_BY_CHAIN,
  OT2_CREATE2_VECTOR_SIGNERS,
  ZEPPELIN_PROXY_IMPL_SLOT,
  computeOT2Create2Vectors,
  maskedRuntimeCodeHash,
  ot2Erc1167InitCodeHash,
  ot2Erc1167RuntimeCodeHash,
  ot2ForkEnvRefusal,
  ot2ManifestPath,
  ot2PreDeployRefusal,
  ot2ReadbackRefusal,
  writeOT2Manifest,
  type ForkOnlyNetwork,
  type ImmutableRange,
  type OT2ChainReadbackFacts,
  type OT2GenerationManifest,
} from './lib/ot2Deploy';
import { parseWei } from './lib/relayPaymaster';
import { relayerAnchorRefusal } from './lib/safeProposal';

// Fail-closed FORK-ONLY OT2 deployment + immediate readback + immutable
// per-generation manifest writer (decision 0141, Slice 3).
//
// Refuses any non-fork RPC or public network (`base`, `baseSepolia`,
// `baseSepoliaRehearsal`, `baseDevTest`) and never writes `baseSepolia.json`.
//
// Required env:
//   GENERATION              rehearsal-<name> on rehearsalFork; <name> on baseFork
//   RELAYER_ADDRESS         plain-EOA relayer (never deployer, owner or Safe signer)
//   PAYMASTER_MAX_COST_WEI  per-op cap in wei (0 < cap <= 0.01 ETH)
// Optional env:
//   REGISTRY_OWNER          2-of-3 Safe v1.4.1 (defaults to recorded CofferdamSafe)
//   OT2_TOKEN               must equal official Circle USDC for the chain
//   OT2_ANNOUNCER           must equal canonical ERC-5564 singleton
//   DRY_RUN=1               verifies all gates and estimates gas; sends/writes nothing

const ERC20_META_ABI = [
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function totalSupply() view returns (uint256)',
];
const EP_SC_ABI = ['function senderCreator() view returns (address)'];

async function artifactImmutableRefs(fqn: string): Promise<{ deployedBytecode: string; refs: ImmutableRange[] }> {
  const buildInfo = await artifacts.getBuildInfo(fqn);
  if (!buildInfo) throw new Error(`No build info for ${fqn}: run hardhat compile first`);
  const [file, name] = fqn.split(':');
  const out = buildInfo.output.contracts[file][name].evm.deployedBytecode;
  const refs = Object.values(out.immutableReferences ?? {}).flat() as ImmutableRange[];
  return { deployedBytecode: `0x${out.object}`, refs };
}

async function readForkBlockNumber(): Promise<number | null> {
  try {
    const info = (await ethers.provider.send('anvil_nodeInfo', [])) as {
      forkConfig?: { forkBlockNumber?: number | string };
    };
    const raw = info?.forkConfig?.forkBlockNumber;
    return raw !== undefined ? Number(raw) : null;
  } catch {
    return null;
  }
}

async function main() {
  const chainId = await nodeChainId();
  const isFork = await isLocalFork();
  const envRefusal = ot2ForkEnvRefusal({ networkName: network.name, chainId, isFork, env: process.env });
  if (envRefusal) throw new Error(envRefusal);

  const forkNetwork = network.name as ForkOnlyNetwork;
  const generation = process.env.GENERATION!.trim();
  const dryRun = process.env.DRY_RUN?.trim() === '1';

  const manifestFile = ot2ManifestPath(forkNetwork, generation);
  if (fs.existsSync(manifestFile)) {
    throw new Error(`Immutable OT2 manifest already exists at ${manifestFile}: use a new GENERATION`);
  }

  const deployer = await getDeployer();
  const recorded = readDeployments(network.name, chainId);
  const recordedSafe = recorded.CofferdamSafe?.address;
  const owner = process.env.REGISTRY_OWNER?.trim() || recordedSafe || '';
  const relayer = process.env.RELAYER_ADDRESS?.trim() || '';
  const token = process.env.OT2_TOKEN?.trim() || OFFICIAL_USDC_BY_CHAIN[chainId.toString()] || '';
  const announcer = process.env.OT2_ANNOUNCER?.trim() || ERC5564_ANNOUNCER_SINGLETON;
  const epAddress = ENTRYPOINTS['v0.9'].address;

  const [entryPointCode, tokenCode, announcerCode, relayerCode, safeFacts] = await Promise.all([
    ethers.provider.getCode(epAddress),
    ethers.isAddress(token) ? ethers.provider.getCode(token) : Promise.resolve('0x'),
    ethers.isAddress(announcer) ? ethers.provider.getCode(announcer) : Promise.resolve('0x'),
    ethers.isAddress(relayer) ? ethers.provider.getCode(relayer) : Promise.resolve('0x'),
    ethers.isAddress(owner) ? readSafe(owner) : Promise.resolve(null),
  ]);

  const ep = new ethers.Contract(epAddress, EP_SC_ABI, ethers.provider);
  const senderCreator: string = entryPointCode !== '0x' ? await ep.senderCreator() : ethers.ZeroAddress;

  let tokenDecimals: number | null = null;
  let tokenSymbol: string | null = null;
  let tokenTotalSupply: bigint | null = null;
  if (tokenCode !== '0x') {
    const erc20 = new ethers.Contract(token, ERC20_META_ABI, ethers.provider);
    try {
      tokenDecimals = Number(await erc20.decimals());
      tokenSymbol = String(await erc20.symbol());
      tokenTotalSupply = BigInt(await erc20.totalSupply());
    } catch {
      // caught by ot2PreDeployRefusal
    }
  }

  const preRefusal = ot2PreDeployRefusal({
    chainId,
    entryPointCode,
    senderCreator,
    token,
    tokenCode,
    tokenDecimals,
    tokenSymbol,
    tokenTotalSupply,
    announcer,
    announcerCode,
    deployer: deployer.address,
    owner,
    recordedSafe,
    safeFacts,
    relayer,
    relayerCode,
    maxCostPerOpRaw: process.env.PAYMASTER_MAX_COST_WEI,
  });
  if (preRefusal) throw new Error(preRefusal);

  const anchorRefusal = await relayerAnchorRefusal(ethers.provider, recorded.CofferdamHandleAnchor?.address, relayer);
  if (anchorRefusal) throw new Error(anchorRefusal);

  const checksummedOwner = ethers.getAddress(owner);
  const checksummedRelayer = ethers.getAddress(relayer);
  const checksummedToken = ethers.getAddress(token);
  const checksummedAnnouncer = ethers.getAddress(announcer);
  const maxCostPerOp = parseWei('PAYMASTER_MAX_COST_WEI', process.env.PAYMASTER_MAX_COST_WEI);

  console.log(`OT2 FORK-ONLY DEPLOY (${forkNetwork}, chain ${chainId}, generation ${generation})${dryRun ? ' [DRY RUN]' : ''}`);
  console.log({
    deployer: deployer.address,
    ownerSafe: `${checksummedOwner} (${safeFacts!.threshold}-of-${safeFacts!.owners.length})`,
    relayer: checksummedRelayer,
    maxCostPerOpWei: maxCostPerOp.toString(),
    entryPoint: epAddress,
    token: `${checksummedToken} (${tokenSymbol}, ${tokenDecimals} decimals)`,
    announcer: checksummedAnnouncer,
  });

  const Factory = await ethers.getContractFactory('CofferdamOT2AccountFactory', deployer);
  const Paymaster = await ethers.getContractFactory('CofferdamOT2Paymaster', deployer);

  if (dryRun) {
    const factoryTx = await Factory.getDeployTransaction(epAddress, checksummedToken, checksummedAnnouncer);
    const factoryGas = await ethers.provider.estimateGas({ ...factoryTx, from: deployer.address });
    console.log(`  DRY_RUN estimated CofferdamOT2AccountFactory gas: ${factoryGas.toString()}`);
    console.log('  DRY_RUN complete: no transactions sent and no manifest written.');
    return;
  }

  const factory = await Factory.deploy(epAddress, checksummedToken, checksummedAnnouncer);
  const factoryReceipt = await forkReceipt(() => factory.deploymentTransaction()!.wait());
  if (!factoryReceipt) throw new Error('CofferdamOT2AccountFactory deploy returned no receipt');
  const factoryAddress = await factory.getAddress();

  const paymaster = await Paymaster.deploy(factoryAddress, checksummedOwner, checksummedRelayer, maxCostPerOp);
  const paymasterReceipt = await forkReceipt(() => paymaster.deploymentTransaction()!.wait());
  if (!paymasterReceipt) throw new Error('CofferdamOT2Paymaster deploy returned no receipt');
  const paymasterAddress = await paymaster.getAddress();

  const implementationAddress = await factory.IMPLEMENTATION();
  const initCodeHash = await factory.INIT_CODE_HASH();
  const cloneRuntimeCodeHash = await factory.CLONE_RUNTIME_CODE_HASH();

  const [factoryArt, implArt, pmArt, factoryLiveCode, implLiveCode, pmLiveCode] = await Promise.all([
    artifactImmutableRefs('contracts/account/CofferdamOT2AccountFactory.sol:CofferdamOT2AccountFactory'),
    artifactImmutableRefs('contracts/account/CofferdamOT2Account.sol:CofferdamOT2Account'),
    artifactImmutableRefs('contracts/account/CofferdamOT2Paymaster.sol:CofferdamOT2Paymaster'),
    ethers.provider.getCode(factoryAddress),
    ethers.provider.getCode(implementationAddress),
    ethers.provider.getCode(paymasterAddress),
  ]);

  const factoryDigest = maskedRuntimeCodeHash(factoryLiveCode, factoryArt.refs);
  const factoryArtifactDigest = maskedRuntimeCodeHash(factoryArt.deployedBytecode, factoryArt.refs);
  const implDigest = maskedRuntimeCodeHash(implLiveCode, implArt.refs);
  const implArtifactDigest = maskedRuntimeCodeHash(implArt.deployedBytecode, implArt.refs);
  const pmDigest = maskedRuntimeCodeHash(pmLiveCode, pmArt.refs);
  const pmArtifactDigest = maskedRuntimeCodeHash(pmArt.deployedBytecode, pmArt.refs);

  const rawProxySlot = await ethers.provider.getStorage(checksummedToken, ZEPPELIN_PROXY_IMPL_SLOT);
  const proxyImplCandidate = ethers.getAddress(`0x${rawProxySlot.slice(-40)}`);
  const proxyImplCode =
    proxyImplCandidate !== ethers.ZeroAddress ? await ethers.provider.getCode(proxyImplCandidate) : '0x';

  const create2Vectors = computeOT2Create2Vectors(factoryAddress, ot2Erc1167InitCodeHash(implementationAddress));
  const onChainCreate2Vectors = await Promise.all(
    OT2_CREATE2_VECTOR_SIGNERS.map(async (s) => ({
      signer: ethers.getAddress(s),
      account: ethers.getAddress(await factory.getFunction('getAddress')(s)),
    })),
  );

  const manifest: OT2GenerationManifest = {
    schemaVersion: 1,
    forkOnly: true,
    releaseVerdict: 'BLOCK_DEPLOY',
    generation,
    network: forkNetwork,
    chainId: Number(chainId),
    forkBlockNumber: await readForkBlockNumber(),
    deploymentBlock: factoryReceipt.blockNumber,
    compiler: {
      solidity: '0.8.28',
      evmVersion: 'cancun',
      viaIR: true,
      optimizerRuns: 200,
      openzeppelinContracts: '5.7.0',
    },
    contracts: {
      factory: {
        address: factoryAddress,
        txHash: factoryReceipt.hash,
        codeSize: factoryDigest.codeSize,
        rawCodeHash: factoryDigest.rawCodeHash,
        maskedCodeHash: factoryDigest.maskedCodeHash,
      },
      implementation: {
        address: implementationAddress,
        codeSize: implDigest.codeSize,
        rawCodeHash: implDigest.rawCodeHash,
        maskedCodeHash: implDigest.maskedCodeHash,
      },
      paymaster: {
        address: paymasterAddress,
        txHash: paymasterReceipt.hash,
        codeSize: pmDigest.codeSize,
        rawCodeHash: pmDigest.rawCodeHash,
        maskedCodeHash: pmDigest.maskedCodeHash,
      },
    },
    dependencies: {
      entryPoint: {
        address: epAddress,
        version: 'v0.9',
        codeHash: ethers.keccak256(entryPointCode),
        senderCreator,
      },
      token: {
        address: checksummedToken,
        symbol: tokenSymbol!,
        decimals: tokenDecimals!,
        codeHash: ethers.keccak256(tokenCode),
        proxyImplementation: proxyImplCode !== '0x' ? proxyImplCandidate : null,
        proxyImplementationCodeHash: proxyImplCode !== '0x' ? ethers.keccak256(proxyImplCode) : null,
      },
      announcer: {
        address: checksummedAnnouncer,
        codeHash: ethers.keccak256(announcerCode),
      },
    },
    governance: {
      ownerSafe: checksummedOwner,
      safeSingleton: safeFacts!.singleton,
      safeOwners: safeFacts!.owners.map((o) => ethers.getAddress(o)),
      safeThreshold: Number(safeFacts!.threshold),
      deployer: ethers.getAddress(deployer.address),
      relayer: checksummedRelayer,
      maxCostPerOpWei: maxCostPerOp.toString(),
    },
    create2Vectors,
    sdkGenerationDescriptor: {
      id: generation,
      chainId: Number(chainId),
      protocol: 'ot2',
      derivationVersion: 'signer-salt-erc1167-v1',
      encodingVersion: 'ot2-payment-v1',
      factory: factoryAddress,
      implementation: implementationAddress,
      initCodeHash: ot2Erc1167InitCodeHash(implementationAddress),
      cloneRuntimeCodeHash: ot2Erc1167RuntimeCodeHash(implementationAddress),
      deploymentBlock: factoryReceipt.blockNumber,
      entryPoint: epAddress,
      token: checksummedToken,
      announcer: checksummedAnnouncer,
      paymaster: paymasterAddress,
      capabilities: {
        issueReceipts: true,
        multiSourceSettlement: true,
        escrowDelegate: true,
      },
    },
  };

  const implContract = await ethers.getContractAt('CofferdamOT2Account', implementationAddress);
  const readbackFacts: OT2ChainReadbackFacts = {
    chainId,
    entryPointCode,
    senderCreator,
    tokenCode,
    tokenDecimals: tokenDecimals!,
    tokenSymbol: tokenSymbol!,
    announcerCode,
    safeFacts,
    relayerCode,
    factory: {
      entryPoint: await factory.ENTRY_POINT(),
      implementation: implementationAddress,
      token: await factory.TOKEN(),
      announcer: await factory.ANNOUNCER(),
      initCodeHash,
      cloneRuntimeCodeHash,
      codeDigest: factoryDigest,
      expectedArtifactDigest: factoryArtifactDigest,
    },
    implementation: {
      signer: await implContract.getFunction('signer')(),
      entryPoint: await implContract.ENTRY_POINT(),
      factory: await implContract.FACTORY(),
      token: await implContract.TOKEN(),
      announcer: await implContract.ANNOUNCER(),
      codeDigest: implDigest,
      expectedArtifactDigest: implArtifactDigest,
    },
    paymaster: {
      entryPoint: await paymaster.entryPoint(),
      factory: await paymaster.FACTORY(),
      cloneRuntimeCodeHash: await paymaster.CLONE_RUNTIME_CODE_HASH(),
      owner: await paymaster.owner(),
      pendingOwner: await paymaster.pendingOwner(),
      relayer: await paymaster.relayer(),
      maxCostPerOp: await paymaster.maxCostPerOp(),
      paused: await paymaster.paused(),
      codeDigest: pmDigest,
      expectedArtifactDigest: pmArtifactDigest,
    },
    onChainCreate2Vectors,
  };

  const readbackErr = ot2ReadbackRefusal(manifest, readbackFacts);
  if (readbackErr) throw new Error(`Inline post-deploy readback failed: ${readbackErr}`);

  const writtenPath = writeOT2Manifest(manifest);
  console.log(`Deployed & verified OT2 fork generation ${generation}:`);
  console.log(`  factory:                 ${factoryAddress} (gas ${factoryReceipt.gasUsed})`);
  console.log(`  implementation:          ${implementationAddress} (locked signer ${readbackFacts.implementation.signer})`);
  console.log(`  paymaster:               ${paymasterAddress} (gas ${paymasterReceipt.gasUsed})`);
  console.log(`  INIT_CODE_HASH:          ${initCodeHash}`);
  console.log(`  CLONE_RUNTIME_CODE_HASH: ${cloneRuntimeCodeHash}`);
  console.log(`  manifest (gitignored):   ${writtenPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
