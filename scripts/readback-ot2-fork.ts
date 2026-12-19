import { artifacts, ethers, network } from 'hardhat';
import { chainId as nodeChainId, isLocalFork, readSafe } from './lib/chain';
import {
  maskedRuntimeCodeHash,
  ot2ForkEnvRefusal,
  ot2ReadbackRefusal,
  readOT2Manifest,
  type ForkOnlyNetwork,
  type ImmutableRange,
  type OT2ChainReadbackFacts,
} from './lib/ot2Deploy';

// Standalone fail-closed FORK-ONLY OT2 readback verifier (decision 0141, Slice 3).
// Loads `deployments/<forkNetwork>.<GENERATION>.ot2.json` and re-verifies every
// chain, EntryPoint v0.9, Circle USDC, ERC-5564 announcer, 2-of-3 Safe, relayer
// EOA, factory/implementation/paymaster pin, masked bytecode digest, and CREATE2
// vector against the live fork node.

const ERC20_META_ABI = [
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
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

async function main() {
  const chainId = await nodeChainId();
  const isFork = await isLocalFork();
  const envRefusal = ot2ForkEnvRefusal({ networkName: network.name, chainId, isFork, env: process.env });
  if (envRefusal) throw new Error(envRefusal);

  const forkNetwork = network.name as ForkOnlyNetwork;
  const generation = process.env.GENERATION!.trim();
  const manifest = readOT2Manifest(forkNetwork, generation);
  const desc = manifest.sdkGenerationDescriptor;

  const [
    entryPointCode,
    tokenCode,
    announcerCode,
    relayerCode,
    safeFacts,
    factoryArt,
    implArt,
    pmArt,
    factoryLiveCode,
    implLiveCode,
    pmLiveCode,
  ] = await Promise.all([
    ethers.provider.getCode(desc.entryPoint),
    ethers.provider.getCode(desc.token),
    ethers.provider.getCode(desc.announcer),
    ethers.provider.getCode(manifest.governance.relayer),
    readSafe(manifest.governance.ownerSafe),
    artifactImmutableRefs('contracts/account/CofferdamOT2AccountFactory.sol:CofferdamOT2AccountFactory'),
    artifactImmutableRefs('contracts/account/CofferdamOT2Account.sol:CofferdamOT2Account'),
    artifactImmutableRefs('contracts/account/CofferdamOT2Paymaster.sol:CofferdamOT2Paymaster'),
    ethers.provider.getCode(desc.factory),
    ethers.provider.getCode(desc.implementation),
    ethers.provider.getCode(desc.paymaster),
  ]);

  const ep = new ethers.Contract(desc.entryPoint, EP_SC_ABI, ethers.provider);
  const erc20 = new ethers.Contract(desc.token, ERC20_META_ABI, ethers.provider);
  const factory = await ethers.getContractAt('CofferdamOT2AccountFactory', desc.factory);
  const impl = await ethers.getContractAt('CofferdamOT2Account', desc.implementation);
  const paymaster = await ethers.getContractAt('CofferdamOT2Paymaster', desc.paymaster);

  const onChainCreate2Vectors = await Promise.all(
    manifest.create2Vectors.map(async (v) => ({
      signer: ethers.getAddress(v.signer),
      account: ethers.getAddress(await factory.getFunction('getAddress')(v.signer)),
    })),
  );

  const facts: OT2ChainReadbackFacts = {
    chainId,
    entryPointCode,
    senderCreator: await ep.senderCreator(),
    tokenCode,
    tokenDecimals: Number(await erc20.decimals()),
    tokenSymbol: String(await erc20.symbol()),
    announcerCode,
    safeFacts,
    relayerCode,
    factory: {
      entryPoint: await factory.ENTRY_POINT(),
      implementation: await factory.IMPLEMENTATION(),
      token: await factory.TOKEN(),
      announcer: await factory.ANNOUNCER(),
      initCodeHash: await factory.INIT_CODE_HASH(),
      cloneRuntimeCodeHash: await factory.CLONE_RUNTIME_CODE_HASH(),
      codeDigest: maskedRuntimeCodeHash(factoryLiveCode, factoryArt.refs),
      expectedArtifactDigest: maskedRuntimeCodeHash(factoryArt.deployedBytecode, factoryArt.refs),
    },
    implementation: {
      signer: await impl.getFunction('signer')(),
      entryPoint: await impl.ENTRY_POINT(),
      factory: await impl.FACTORY(),
      token: await impl.TOKEN(),
      announcer: await impl.ANNOUNCER(),
      codeDigest: maskedRuntimeCodeHash(implLiveCode, implArt.refs),
      expectedArtifactDigest: maskedRuntimeCodeHash(implArt.deployedBytecode, implArt.refs),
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
      codeDigest: maskedRuntimeCodeHash(pmLiveCode, pmArt.refs),
      expectedArtifactDigest: maskedRuntimeCodeHash(pmArt.deployedBytecode, pmArt.refs),
    },
    onChainCreate2Vectors,
  };

  const refusal = ot2ReadbackRefusal(manifest, facts);
  if (refusal) throw new Error(`OT2 readback failed: ${refusal}`);

  console.log(`OT2 READBACK OK (${forkNetwork}, chain ${chainId}, generation ${generation}):`);
  console.log(`  EntryPoint v0.9:         ${desc.entryPoint} (senderCreator ${facts.senderCreator})`);
  console.log(`  Token:                   ${desc.token} (${facts.tokenSymbol}, ${facts.tokenDecimals} decimals)`);
  console.log(`  Announcer:               ${desc.announcer}`);
  console.log(`  Owner Safe:              ${manifest.governance.ownerSafe} (${safeFacts!.threshold}-of-${safeFacts!.owners.length}, 0 modules)`);
  console.log(`  Relayer EOA:             ${manifest.governance.relayer} (code 0x)`);
  console.log(`  Factory / Impl / PM:     ${desc.factory} / ${desc.implementation} / ${desc.paymaster}`);
  console.log(`  CREATE2 vectors checked: ${onChainCreate2Vectors.length}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
