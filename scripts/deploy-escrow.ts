import { ethers, network } from 'hardhat';
import type { Signer } from 'ethers';
import { BASE_MAINNET_CHAIN_ID, assertMainnetSigner, chainId as nodeChainId, getDeployer, isRehearsal, refuseMainnet } from './lib/chain';
import { readDeployments, refuseRecordedGeneration, writeDeployments } from './lib/deployments';
import {
  ESCROW_FACTORY,
  PODS_PBRL_BASE_SEPOLIA,
  demoRoleKey,
  escrowFactoryOwner,
  mainnetEscrowEnvRefusal,
  mainnetEscrowTokens,
  mainnetTokenRefusal,
  offMainnetEscrowEnvRefusal,
  recordedSafeRefusal,
} from './lib/escrowFactory';
import { deployOwnedEscrowFactory } from './lib/escrowFactoryDeploy';

// Deploys EscrowFactory (the private enterprise submodule), whose escrows each
// take one token from the owner's allowlist (workspace decision 0100,
// question 7).
//
// On Base mainnet (chain 8453, a fork included; decision 0101), through the
// Ledger only (`--network base`, LEDGER_ADDRESS; `--network baseFork` for the
// dry run), never under the M2 dev-key exception:
//
//   GENERATION      the generation's deployments file, which records the company
//                   Safe as CofferdamSafe (create-safe.ts first)
//   REGISTRY_OWNER  required: that Safe, checked on chain before the deploy and
//                   again before the transfer (assertMainnetOwner)
//   ESCROW_TOKENS   required, comma-separated: Base USDC
//                   0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 first, then BRS at
//                   the address the founder gives, if any
//
// The factory's constructor makes the deployer its owner and an authorized
// caller, and its transferOwnership is single-step: the script transfers it to
// the Safe right after the deploy, before anything else, and reads owner()
// back. No mock token, no sample escrow and no demo key there.
//
// Off mainnet (Base Sepolia, a local node) it deploys or reuses MockUSDC and
// BRS (Pods' pBRL on Sepolia). With REGISTRY_OWNER unset the deployer owns the
// factory and the demo runs as before (the recruiter authorized, a sample
// escrow, MockUSDC minted). With REGISTRY_OWNER set to another address (the
// Sepolia rehearsal's throwaway Safe; it must have code) the factory goes to it
// as on mainnet and the demo is skipped.

/** The address recorded under `name` for this network, if any. */
function recorded(networkName: string, chainId: bigint, name: string): string | null {
  const addr = readDeployments(networkName, chainId)[name]?.address;
  return typeof addr === 'string' && /^0x[0-9a-fA-F]{40}$/.test(addr) ? addr : null;
}

async function main() {
  const chainId = await nodeChainId();
  if (chainId === BASE_MAINNET_CHAIN_ID) return deployOnMainnet(chainId);
  return deployOffMainnet(chainId);
}

/** Chain 8453: the Ledger deploys, the company Safe owns, the tokens are explicit. */
async function deployOnMainnet(chainId: bigint) {
  const refusal = mainnetEscrowEnvRefusal();
  if (refusal) throw new Error(refusal);
  const deployer = await getDeployer();
  console.log(`Deploying ${ESCROW_FACTORY} on ${network.name} (chain ${chainId}) from ${deployer.address}`);
  await assertMainnetSigner(deployer.address);

  const owner = escrowFactoryOwner(process.env, { mainnet: true, deployer: deployer.address });
  const recordedSafe = readDeployments(network.name, chainId).CofferdamSafe?.address;
  const safeProblem = recordedSafeRefusal(owner, recordedSafe);
  if (safeProblem) throw new Error(safeProblem);
  refuseRecordedGeneration(network.name, chainId, [ESCROW_FACTORY]);

  const tokens = mainnetEscrowTokens(process.env.ESCROW_TOKENS);
  const ERC20 = ['function decimals() view returns (uint8)', 'function symbol() view returns (string)'];
  for (const t of tokens) {
    const code = await ethers.provider.getCode(t);
    const c = new ethers.Contract(t, ERC20, ethers.provider);
    const decimals = code === '0x' ? undefined : await c.decimals().then(Number, () => undefined);
    const symbol = code === '0x' ? undefined : await c.symbol().then(String, () => undefined);
    const problem = mainnetTokenRefusal(t, { code, decimals, symbol });
    if (problem) throw new Error(problem);
    console.log(`  token ${t}: ${symbol ?? '?'}, ${decimals} decimals`);
  }

  const result = await deployOwnedEscrowFactory({ deployer, owner, tokens, recordedSafe });
  console.log('Wrote', writeDeployments(network.name, chainId, { [ESCROW_FACTORY]: result.factory }));
  if (result.deployerAuthorized) {
    console.log(
      `Note: the deployer ${deployer.address} is still an authorized caller (the constructor's); only the Safe can revoke it (revoke(${deployer.address})).`,
    );
  }
  console.log('Next: the Safe authorizes the plane\'s escrow creator (authorize) and the escrows launch later (decision 0080 P10).');
}

/** Base Sepolia or a local node: MockUSDC and BRS, and the demo when the deployer keeps the factory. */
async function deployOffMainnet(chainId: bigint) {
  // A mintable mock token and demo keys derived from public strings: never on
  // Base mainnet, a fork of it included (decision 0080).
  await refuseMainnet('deploy-escrow.ts (MockUSDC and demo wallets)');
  const refusal = offMainnetEscrowEnvRefusal();
  if (refusal) throw new Error(refusal);
  console.log('=== Deploy EscrowFactory (USDC + BRS allowed) + Sample SpotEscrow (MockUSDC reused unless NEW_MOCK_USDC=1) ===\n');

  const deployer = await getDeployer();
  await assertMainnetSigner(deployer.address);
  if (await isRehearsal()) {
    // The demo never runs there: the rehearsal's recorded Safe owns the factory, checked before anything is deployed.
    refuseRecordedGeneration(network.name, chainId, [ESCROW_FACTORY]);
    const problem = recordedSafeRefusal(process.env.REGISTRY_OWNER?.trim() || 'nothing', readDeployments(network.name, chainId).CofferdamSafe?.address);
    if (problem) throw new Error(problem);
  }
  console.log('Network:', network.name);
  console.log('Deployer:', deployer.address);
  const owner = escrowFactoryOwner(process.env, { mainnet: false, deployer: deployer.address });
  const demo = owner.toLowerCase() === deployer.address.toLowerCase();
  if (!demo) {
    // Checked again before the deploy and the transfer (deployOwnedEscrowFactory); here so nothing is deployed for a wrong owner.
    if ((await ethers.provider.getCode(owner)) === '0x') {
      throw new Error(`REGISTRY_OWNER ${owner} has no code on this chain: the factory's single-step transfer goes to a Safe, never an EOA`);
    }
    console.log(`Owner: ${owner} (REGISTRY_OWNER; the factory is transferred to it at once, and the demo is skipped)`);
  }
  const isTestnet = network.name === 'baseSepolia';

  // 1. MockUSDC. Reuse the recorded token: a new one would strand every test
  //    balance and break the app, the plane's activity routes and the CDP
  //    webhook, which all pin this address (workspace decision 0032). Set
  //    NEW_MOCK_USDC=1 only for a deliberate token reset.
  const USDC = await ethers.getContractFactory('USDC', deployer);
  const recordedUsdc = process.env.NEW_MOCK_USDC === '1' ? null : recorded(network.name, chainId, 'MockUSDC');
  let usdc;
  if (recordedUsdc) {
    usdc = USDC.attach(recordedUsdc) as Awaited<ReturnType<typeof USDC.deploy>>;
    console.log('MockUSDC (reused):', recordedUsdc);
  } else {
    usdc = await USDC.deploy('USD Coin', 'USDC');
    await usdc.waitForDeployment();
    console.log('MockUSDC (new):', await usdc.getAddress());
  }
  const usdcAddr = await usdc.getAddress();

  // 1b. BRS. On Base Sepolia it is Pods' pBRL, which we cannot deploy or
  //     mint; elsewhere (a local node) an 18-decimal MockToken stands in,
  //     reused when recorded.
  let brsAddr: string;
  if (isTestnet) {
    brsAddr = PODS_PBRL_BASE_SEPOLIA;
    if ((await ethers.provider.getCode(brsAddr)) === '0x') throw new Error(`No pBRL contract at ${brsAddr} on this network`);
    console.log('BRS (Pods pBRL):', brsAddr);
  } else {
    const recordedBrs = recorded(network.name, chainId, 'BRS');
    if (recordedBrs && (await ethers.provider.getCode(recordedBrs)) !== '0x') {
      brsAddr = recordedBrs;
      console.log('BRS (local MockToken, reused):', brsAddr);
    } else {
      const Token = await ethers.getContractFactory('MockToken', deployer);
      const brs = await Token.deploy('pods BRL Testnet (local)', 'pBRL', 18);
      await brs.waitForDeployment();
      brsAddr = await brs.getAddress();
      console.log('BRS (local MockToken, new):', brsAddr);
    }
  }

  // 2. EscrowFactory, allowing USDC and BRS (workspace decision 0100,
  //    question 7). The owner changes the allowlist later (allowToken /
  //    disallowToken). Handed to REGISTRY_OWNER at once when it is set.
  const { factory: factoryAddr } = await deployOwnedEscrowFactory({ deployer, owner, tokens: [usdcAddr, brsAddr] });

  let escrowAddr = '';
  if (demo) {
    escrowAddr = await runDemo(chainId, deployer, factoryAddr, usdcAddr, isTestnet);
  } else {
    console.log('Demo skipped: the factory is owned by', owner);
    const stale = recorded(network.name, chainId, 'CofferdamSpotEscrow');
    if (stale) console.log(`Note: the file still records CofferdamSpotEscrow ${stale}, the sample escrow of an earlier factory, not of this one.`);
  }

  // 5. Persist addresses to deployments/<network>.json (merge with any
  //    existing entries written by deploy-all.ts / deploy-self.ts).
  const registryPath = writeDeployments(network.name, chainId, {
    MockUSDC: usdcAddr,
    BRS: brsAddr,
    EscrowFactory: factoryAddr,
    CofferdamSpotEscrow: escrowAddr,
  });
  console.log('Wrote', registryPath);

  console.log('\n=== Summary ===');
  console.log('MockUSDC:', usdcAddr);
  console.log('BRS:', brsAddr);
  console.log('EscrowFactory:', factoryAddr);
  if (demo) {
    const envPrefix = isTestnet ? 'VITE_TESTNET' : 'VITE_LOCAL';
    console.log('CofferdamSpotEscrow:', escrowAddr);
    console.log(`\nPaste these into the example's .env.local:`);
    console.log(`${envPrefix}_ESCROW_ADDRESS=${escrowAddr}`);
    console.log(`${envPrefix}_FACTORY_ADDRESS=${factoryAddr}`);
    console.log(`${envPrefix}_TOKEN_ADDRESS=${usdcAddr}`);
  }
}

/**
 * The demo, off mainnet only and only while the deployer owns the factory: the
 * recruiter authorized, one sample spot escrow, MockUSDC minted. Returns the
 * sample escrow's address.
 */
async function runDemo(
  chainId: bigint,
  deployer: Signer,
  factoryAddr: string,
  usdcAddr: string,
  isTestnet: boolean,
): Promise<string> {
  await refuseMainnet('The escrow demo (keys derived from public strings)');
  const deployerAddr = await deployer.getAddress();

  // The demo derives each role's wallet from a per-network mockUserId
  // (LocalChainDemo buildConfig): `local-*` on the local-chain target and
  // `sepolia-*` on the testnet target. Match that here so the sample escrow's
  // policy + the recruiter authorization line up with the wallets the demo
  // will actually sign in as.
  const funderId = isTestnet ? 'sepolia-finance-1' : 'local-finance-1';
  const recruiterId = isTestnet ? 'sepolia-recruiter-1' : 'local-recruiter-1';
  const funderWallet = new ethers.Wallet(demoRoleKey(funderId, chainId));
  console.log('Demo funder wallet:', funderWallet.address);
  const witnessWallet = new ethers.Wallet(demoRoleKey(recruiterId, chainId));
  console.log('Demo witness (HR) wallet:', witnessWallet.address);

  const factory = await ethers.getContractAt(ESCROW_FACTORY, factoryAddr, deployer);
  const usdc = await ethers.getContractAt('USDC', usdcAddr, deployer);

  // Authorize the recruiter (HR) wallet so it can create escrows from the demo
  await (await factory.authorize(witnessWallet.address)).wait();
  console.log('Authorized recruiter (HR) wallet to create escrows');

  // 3. Create a sample spot escrow via CREATE2.
  //    funder = demo's Finance wallet (so onlyFunder passes)
  //    recruiter = demo's HR wallet (so onlyRecruiter passes for setWitness)
  //    witness = demo's HR wallet initially (HR as fallback for remote jobs;
  //              HR can setWitness to supervisor on-site when ready)
  //    checkOutTimeout = 120 seconds (so void can be tested quickly on local node)
  //    salt = deterministic so the address is reproducible across redeployments
  //    arbiter = deployer (platform/Cofferdam acts as the neutral dispute
  //              resolver; the demo's admin key is this same wallet so it can
  //              call resolveDispute)
  //    killFeeBps = 1000 (10%) — recommended default funder cancellation fee
  //              paid to the awarded worker (allowed range 5%-25%), analogous
  //              to Instawork/Indeed Flex cancellation pay; see SPOT_ESCROW_RULES.md
  const policy = {
    funder: funderWallet.address,
    recruiter: witnessWallet.address,
    workerNullifier: ethers.ZeroHash, // the field is unchecked and never a key; zero until it is removed (workspace TODO)
    checkInTimeout: 3600,
    checkOutTimeout: 120,
    witness: witnessWallet.address,
    arbiter: deployerAddr,
    killFeeBps: 1000,
    amount: 1_000_000n, // 1 USDC (6 decimals; the sample escrow is in USDC) — fund() must match; equals the testnet demo amount
    termsHash: ethers.id('cofferdam-spot-demo-terms-v1'), // pointer to off-chain agreed terms
    jobStartTime: 0, // effective at creation (no scheduled start)
    disputeWindow: 120, // 2m demo — worker can claim if the arbiter stays silent
  };

  // Predict the address before deploying
  const predictedAddr = await factory.predictSpotEscrowAddress(usdcAddr, policy, ethers.id('cofferdam-spot-demo-v1'));
  console.log('Predicted escrow address:', predictedAddr);

  const tx = await factory.createSpotEscrow(usdcAddr, policy, ethers.id('cofferdam-spot-demo-v1'));
  const receipt = await tx.wait();

  const iface = factory.interface;
  const log = receipt!.logs.find((l: any) => {
    try { return iface.parseLog(l)?.name === 'SpotEscrowCreated'; } catch { return false; }
  });

  let escrowAddr = '';
  if (log) {
    const parsed = iface.parseLog(log!);
    escrowAddr = parsed!.args.escrow;
    console.log('CofferdamSpotEscrow (sample):', escrowAddr);
  }

  // 4. Mint USDC to the funder (so they can approve + fund the escrow).
  //    MockUSDC has a public mint, so the demo funder can be topped up freely
  //    on testnet too — no faucet round-trip per role wallet.
  await usdc.mint(funderWallet.address, ethers.parseUnits('1000000', 6));
  console.log('Minted 1,000,000 USDC to demo funder');

  // Also mint to deployer for convenience
  await usdc.mint(deployerAddr, ethers.parseUnits('1000000', 6));
  console.log('Minted 1,000,000 USDC to deployer');
  return escrowAddr;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
