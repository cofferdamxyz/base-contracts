import { expect } from 'chai';
import { ethers, network } from 'hardhat';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import type { Log, LogDescription } from 'ethers';

import { isLocalFork } from '../../scripts/lib/chain';
import { SAFE_V141 } from '../../scripts/lib/devKeyException';
import { ENTRYPOINTS } from '../../scripts/lib/entryPoint';
import { ERC5564_ANNOUNCER_SINGLETON, OFFICIAL_USDC_BY_CHAIN } from '../../scripts/lib/ot2Deploy';

// Standalone type surface for `@cofferdam/sdk` so ordinary `tsc --noEmit` and Mocha
// test discovery in a standalone `base-contracts` clone require ZERO sibling SDK build.
interface SdkEpochKeys {
  readonly spendingKey: { readonly privateKey: Uint8Array; readonly publicKey: Uint8Array };
  readonly viewingKey: { readonly privateKey: Uint8Array; readonly publicKey: Uint8Array };
  readonly metaAddress: Uint8Array;
  readonly selfDerivationSeed: Uint8Array;
}
interface SdkFactoryDesc {
  readonly generationId: string;
  readonly address: string;
  readonly initCodeHash: string;
}
interface SdkGenerationDescriptor {
  readonly id: string;
  readonly chainId: number;
  readonly protocol: 'ot1' | 'ot2';
  readonly derivationVersion: 'signer-salt-erc1167-v1';
  readonly encodingVersion: 'ot1-execute-v1' | 'ot2-payment-v1';
  readonly factory: string;
  readonly implementation: string;
  readonly initCodeHash: string;
  readonly cloneRuntimeCodeHash: string;
  readonly deploymentBlock: number;
  readonly entryPoint: string;
  readonly token: string;
  readonly announcer: string;
  readonly paymaster: string;
  readonly capabilities: {
    readonly issueReceipts: boolean;
    readonly multiSourceSettlement: boolean;
    readonly escrowDelegate: boolean;
  };
}
interface SdkScopedAccount {
  readonly slot: number;
  readonly index: number;
  readonly generationId: string;
  readonly account: string;
  readonly signer: string;
}
interface SdkTwoStageFundingRecord {
  readonly chainId: number;
  readonly generationId: string;
  readonly entryPoint: string;
  readonly token: string;
  readonly fundingAccount: string;
  readonly fundingSlot?: number;
  readonly fundingIndex?: number;
  readonly quotedTotal: bigint;
  readonly termsHash: string;
  readonly stage1Lead: string;
  readonly stage1Contributions: readonly { readonly account: string; readonly amount: bigint }[];
  readonly stage1PlanFingerprint?: string;
  readonly stage1UserOpHash: string;
  readonly stage1SubmittedBlock: number;
  readonly stage2UserOpHash?: string | null;
  readonly stage2SubmittedBlock?: number | null;
  readonly recoveryUserOpHash?: string | null;
  readonly recoverySubmittedBlock?: number | null;
  readonly recoveryAccount?: string | null;
  readonly recoveryAmount?: bigint | null;
}
interface SdkRecoveryView {
  readonly status: string;
  readonly fundingVerified: boolean;
  readonly blocksOfferWaves: boolean;
  readonly escrow: string | null;
  readonly fundingAccountBalance: bigint;
  readonly allowedActions: readonly string[];
  readonly attemptFingerprint: string;
  readonly reconciledStage2UserOpHash: string | null;
  readonly reconciledRecoveryUserOpHash: string | null;
  readonly modelSafe: { readonly status: string; readonly fundingVerified: boolean; readonly blocksOfferWaves: boolean };
}
interface CofferdamSdkSurface {
  phraseSeed(phrase: string): Uint8Array;
  deriveHandleEpochKeys(seed: Uint8Array, epoch: number): SdkEpochKeys;
  erc1167InitCodeHash(implementation: string): string;
  erc1167RuntimeCodeHash(implementation: string): string;
  oneTimeAccountAddress(signer: string, factory: { address: string; initCodeHash: string }): string;
  verifyOneTimeGenerationOnChain(descriptor: SdkGenerationDescriptor, provider: unknown): Promise<SdkGenerationDescriptor>;
  oneTimeFactoryFromGeneration(descriptor: SdkGenerationDescriptor): SdkFactoryDesc;
  generateStealthAddress(
    metaAddress: Uint8Array,
    factory: { address: string; initCodeHash: string },
  ): { account: string; signer: string; ephemeralPublicKey: Uint8Array; viewTag: number };
  encodeStealthErc20Metadata(viewTag: number, token: string, total: bigint): string;
  scanAnnouncementAcrossGenerations(
    announcement: { stealthAddress: string; ephemeralPublicKey: Uint8Array; viewTag: number },
    keys: { viewingPrivateKey: Uint8Array; spendingPublicKey: Uint8Array; factories: readonly SdkFactoryDesc[] },
  ): { kind: 'account' | 'eoa'; generationId: string | null; account: string; signer: string } | null;
  planOneTimeGenerationSpend(
    receipts: readonly { account: string; signer: string; balance: bigint; kind: 'account' | 'eoa'; generationId: string | null }[],
    targetAmount: bigint,
    generation: SdkGenerationDescriptor,
  ): {
    status: string;
    eligibleBalance: bigint;
    legacyAccountBalance: bigint;
    eoaBalance: bigint;
    total: bigint;
    linksAddresses: boolean;
    lead: { account: string; signer: string; amount: bigint } | null;
    peers: readonly { account: string; signer: string; amount: bigint }[];
  };
  ot2PlanFingerprint(input: {
    chainId: number;
    token: string;
    recipient: string;
    splits: readonly { account: string; amount: bigint }[];
  }): string;
  computeStealthPrivateKey(
    spendingPrivateKey: Uint8Array,
    viewingPrivateKey: Uint8Array,
    ephemeralPublicKey: Uint8Array,
  ): { privateKey: Uint8Array; signer: string };
  deriveScopedOneTimeAccount(input: {
    epoch: SdkEpochKeys;
    generation: SdkGenerationDescriptor;
    slot: number;
    index: number;
  }): SdkScopedAccount;
  withScopedOneTimePrivateKey<T>(
    input: { epoch: SdkEpochKeys; generation: SdkGenerationDescriptor; slot: number; index: number },
    work: (derived: { privateKey: Uint8Array; signer: string; account: string }) => Promise<T>,
  ): Promise<T>;
  buildOT2PaymentUserOp(opts: Record<string, unknown>): Promise<{ leadAccount: string; userOp: { nonce: bigint; initCode: string }; userOpHash: string }>;
  buildOneTimeAccountUserOp(
    opts: Record<string, unknown>,
  ): Promise<{ account: string; needsDeploy: boolean; userOp: { nonce: bigint; initCode: string }; userOpHash: string }>;
  walkSelfDerivedAddresses(input: {
    selfDerivationSeed: Uint8Array;
    metaAddress: Uint8Array;
    factory: SdkFactoryDesc;
    slots: readonly number[];
    gapLimit: number;
    isUsed: (account: string) => Promise<boolean>;
  }): Promise<{ index: number; account: string }[]>;
  isScopedAccountUsedOnChain(input: { provider: unknown; token: string; account: string }): Promise<boolean>;
  reconcileOT2PaymentReceipt(receipt: unknown, expected: Record<string, unknown>): Record<string, unknown>;
  reconcileStage2CreationReceipt(receipt: unknown, expected: Record<string, unknown>): Record<string, unknown>;
  serializeTwoStageFundingRecord(record: SdkTwoStageFundingRecord): string;
  deserializeTwoStageFundingRecord(raw: string): SdkTwoStageFundingRecord;
  deriveTwoStageRecoveryView(input: Record<string, unknown>): SdkRecoveryView;
  evaluateTwoStageRetryGuard(
    view: SdkRecoveryView,
    currentRecord: SdkTwoStageFundingRecord,
    candidate: Pick<SdkTwoStageFundingRecord, 'chainId' | 'token' | 'fundingAccount' | 'quotedTotal' | 'termsHash'>,
  ): { allowed: boolean; stage?: string; reason?: string };
  reconcileTwoStageFundingFromChain(opts: {
    provider: unknown;
    record: SdkTwoStageFundingRecord;
    extractCreatedEscrow: (
      opLogs: readonly Pick<Log, 'address' | 'topics' | 'data'>[],
    ) => { escrow: string; funder: string; termsHash: string; total: bigint } | null;
    pageSizeBlocks?: number;
    maxPageRetries?: number;
    retryDelayMs?: number;
  }): Promise<{
    stage1: unknown;
    stage2: unknown;
    recovery: unknown;
    fundingAccountBalance: bigint;
    view: SdkRecoveryView;
  }>;
}

/**
 * Portable lazy loader for `@cofferdam/sdk`: invoked ONLY inside `before()` when
 * `OT2_WORK_RECOVERY_FORK=1`. Checks `COFFERDAM_SDK_DIST`, then `@cofferdam/sdk`
 * package resolution, then walks ancestor directories upward for a sibling
 * `cofferdam-sdk/packages/core/dist/index.js` (works from any worktree or clone depth).
 */
function loadCofferdamSdk(): CofferdamSdkSurface {
  const requireEsm = createRequire(__filename);
  const candidates: string[] = [];
  if (process.env.COFFERDAM_SDK_DIST?.trim()) {
    candidates.push(resolve(process.env.COFFERDAM_SDK_DIST.trim()));
  }
  try {
    candidates.push(requireEsm.resolve('@cofferdam/sdk'));
  } catch {
    // Not installed in node_modules; fall back to ancestor sibling search.
  }
  let dir = __dirname;
  for (let i = 0; i < 12; i++) {
    const sibling = join(dir, 'cofferdam-sdk', 'packages', 'core', 'dist', 'index.js');
    if (existsSync(sibling)) {
      candidates.push(sibling);
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const mod = requireEsm(candidate) as CofferdamSdkSurface;
      if (typeof mod.reconcileTwoStageFundingFromChain !== 'function') {
        throw new Error(`Loaded @cofferdam/sdk at ${candidate} is missing reconcileTwoStageFundingFromChain; rebuild cofferdam-sdk`);
      }
      return mod;
    }
  }
  throw new Error(
    'Unable to locate built @cofferdam/sdk (set COFFERDAM_SDK_DIST or build sibling cofferdam-sdk/packages/core/dist/index.js)',
  );
}

// Fork-only two-stage Work escrow funding & recovery rehearsal (Slice 5 narrow follow-up).
//
// Run identically on pinned local forks of BOTH Base networks:
//   - Base Sepolia (84532): REHEARSAL_FORK_PORT=18545 OT2_WORK_RECOVERY_FORK=1 npx hardhat test test/fork/ot2-work-recovery-rehearsal.test.ts --network rehearsalFork
//   - Base mainnet (8453):  BASE_FORK_PORT=18546      OT2_WORK_RECOVERY_FORK=1 npx hardhat test test/fork/ot2-work-recovery-rehearsal.test.ts --network baseFork

const EP = ENTRYPOINTS['v0.9'].address;
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F';
const USDC_BALANCE_SLOT = 9n;
const FEE_50_MWEI = ethers.parseUnits('0.05', 'gwei');

const EP_ABI = [
  'function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address beneficiary)',
  'function getNonce(address sender, uint192 key) view returns (uint256)',
  'event BeforeExecution()',
  'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)',
  'event UserOperationRevertReason(bytes32 indexed userOpHash, address indexed sender, uint256 nonce, bytes revertReason)',
];
const ORACLE_ABI = ['function getL1Fee(bytes memory _data) view returns (uint256)'];
const ANNOUNCER_ABI = [
  'function announce(uint256 schemeId, address stealthAddress, bytes ephemeralPubKey, bytes metadata) external',
  'event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)',
];
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
];
const SAFE_FACTORY_ABI = [
  'function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)',
];
const SAFE_ABI = [
  'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 nonce) view returns (bytes32)',
  'function approveHash(bytes32 hashToApprove)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
  'function nonce() view returns (uint256)',
];

const HIRER_PHRASE = ethers.Mnemonic.fromEntropy(ethers.id('cofferdam-ot2-hirer-rehearsal-v2')).phrase;
const WORKER_PHRASE = ethers.Mnemonic.fromEntropy(ethers.id('cofferdam-ot2-worker-rehearsal-v2')).phrase;
const FOREIGN_PHRASE = ethers.Mnemonic.fromEntropy(ethers.id('cofferdam-ot2-foreign-rehearsal-v2')).phrase;

describe('OT2 two-stage Work escrow funding & recovery rehearsal (production @cofferdam/sdk + SIMULATED STAGE-2 DOUBLE)', function () {
  this.timeout(600_000);

  let sdk: CofferdamSdkSurface;
  let chainId = 0n;
  let forkBlock: number | null = null;
  let usdcAddress = '';

  before(async function () {
    if (process.env.OT2_WORK_RECOVERY_FORK !== '1') this.skip();
    if (!(await isLocalFork())) throw new Error('OT2_WORK_RECOVERY_FORK refuses non-fork networks');
    if (network.name !== 'rehearsalFork' && network.name !== 'baseFork') {
      throw new Error(`OT2_WORK_RECOVERY_FORK requires rehearsalFork or baseFork, got ${network.name}`);
    }
    sdk = loadCofferdamSdk();
    chainId = (await ethers.provider.getNetwork()).chainId;
    const expected = OFFICIAL_USDC_BY_CHAIN[chainId.toString()];
    if (!expected) throw new Error(`Unsupported chainId ${chainId.toString()}`);
    usdcAddress = expected;
    try {
      const info = (await ethers.provider.send('anvil_nodeInfo', [])) as {
        forkConfig?: { forkBlockNumber?: number | string };
      };
      if (info?.forkConfig?.forkBlockNumber !== undefined) forkBlock = Number(info.forkConfig.forkBlockNumber);
    } catch {
      forkBlock = await ethers.provider.getBlockNumber();
    }
  });

  it('proves Cases 1–4 with production SDK, attempt-bound views, durable 2500-block rate-limited recovery, AA25 vs QuoteAlreadyUsed, and multi-op slicing', async function () {
    const [deployer, owner2, owner3, relayer] = await ethers.getSigners();
    const usdc = new ethers.Contract(usdcAddress, ERC20_ABI, ethers.provider);
    const oracle = new ethers.Contract(GAS_PRICE_ORACLE, ORACLE_ABI, ethers.provider);
    const announcer = new ethers.Contract(ERC5564_ANNOUNCER_SINGLETON, ANNOUNCER_ABI, deployer);
    const epIface = new ethers.Interface(EP_ABI);
    const erc20Iface = new ethers.Interface(ERC20_ABI);
    const announcerIface = new ethers.Interface(ANNOUNCER_ABI);

    const startBlock = await ethers.provider.getBlockNumber();

    // 1. Deploy 2-of-3 Safe v1.4.1, OT2 generation, historical OT1 factory, and SIMULATED Stage-2 factory double
    const safeIface = new ethers.Interface(SAFE_ABI);
    const safeInit = safeIface.encodeFunctionData('setup', [
      [deployer.address, owner2.address, owner3.address],
      2,
      ethers.ZeroAddress,
      '0x',
      ethers.ZeroAddress,
      ethers.ZeroAddress,
      0,
      ethers.ZeroAddress,
    ]);
    const safeFactory = new ethers.Contract(SAFE_V141.proxyFactory, SAFE_FACTORY_ABI, deployer);
    const saltNonce = BigInt(ethers.hexlify(ethers.randomBytes(8)));
    const safeAddr: string = await safeFactory.createProxyWithNonce.staticCall(SAFE_V141.singleton, safeInit, saltNonce);
    await (await safeFactory.createProxyWithNonce(SAFE_V141.singleton, safeInit, saltNonce)).wait();

    const OT2Factory = await ethers.getContractFactory('CofferdamOT2AccountFactory', deployer);
    const ot2Factory = await OT2Factory.deploy(EP, usdcAddress, ERC5564_ANNOUNCER_SINGLETON);
    await ot2Factory.waitForDeployment();
    const ot2FactoryAddr = await ot2Factory.getAddress();
    const ot2ImplAddr: string = await ot2Factory.IMPLEMENTATION();

    const OT2Paymaster = await ethers.getContractFactory('CofferdamOT2Paymaster', deployer);
    const ot2Paymaster = await OT2Paymaster.deploy(ot2FactoryAddr, safeAddr, relayer.address, ethers.parseEther('0.01'));
    await ot2Paymaster.waitForDeployment();
    const ot2PaymasterAddr = await ot2Paymaster.getAddress();

    const OT1Factory = await ethers.getContractFactory('CofferdamOneTimeAccountFactory', deployer);
    const ot1Factory = await OT1Factory.deploy(EP);
    await ot1Factory.waitForDeployment();
    const ot1FactoryAddr = await ot1Factory.getAddress();
    const ot1InitCodeHash: string = await ot1Factory.INIT_CODE_HASH();

    const EscrowFactoryDouble = await ethers.getContractFactory('MockWorkEscrowFactoryDouble', deployer);
    const escrowFactory = await EscrowFactoryDouble.deploy(usdcAddress);
    await escrowFactory.waitForDeployment();
    const escrowFactoryAddr = await escrowFactory.getAddress();

    const safe = new ethers.Contract(safeAddr, SAFE_ABI, relayer);
    const safeExec = async (target: string, value: bigint, data: string) => {
      const h = await safe.getTransactionHash(
        target, value, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, await safe.nonce(),
      );
      for (const s of [deployer, owner2]) {
        await (await (safe.connect(s) as typeof safe).approveHash(h)).wait();
      }
      const sigs = ethers.concat(
        [deployer.address, owner2.address]
          .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
          .map((o) => ethers.concat([ethers.zeroPadValue(o, 32), ethers.ZeroHash, '0x01'])),
      );
      await (await safe.execTransaction(target, value, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, sigs)).wait();
    };
    await (await deployer.sendTransaction({ to: safeAddr, value: ethers.parseEther('0.25') })).wait();
    await safeExec(ot2PaymasterAddr, ethers.parseEther('0.25'), '0x');

    const sdkProvider = ethers.provider;
    const ot2Gen = await sdk.verifyOneTimeGenerationOnChain(
      {
        id: `ot2-fork-${chainId.toString()}`,
        chainId: Number(chainId),
        protocol: 'ot2',
        derivationVersion: 'signer-salt-erc1167-v1',
        encodingVersion: 'ot2-payment-v1',
        factory: ot2FactoryAddr,
        implementation: ot2ImplAddr,
        initCodeHash: sdk.erc1167InitCodeHash(ot2ImplAddr),
        cloneRuntimeCodeHash: sdk.erc1167RuntimeCodeHash(ot2ImplAddr),
        deploymentBlock: startBlock,
        entryPoint: EP,
        token: usdcAddress,
        announcer: ERC5564_ANNOUNCER_SINGLETON,
        paymaster: ot2PaymasterAddr,
        capabilities: { issueReceipts: true, multiSourceSettlement: true, escrowDelegate: true },
      },
      sdkProvider,
    );
    const ot2FactoryDesc = sdk.oneTimeFactoryFromGeneration(ot2Gen);
    const ot1FactoryDesc: SdkFactoryDesc = {
      generationId: `ot1-fork-${chainId.toString()}`,
      address: ot1FactoryAddr,
      initCodeHash: ot1InitCodeHash,
    };

    const entryPoint = new ethers.Contract(EP, EP_ABI, relayer);

    const dealUsdc = async (who: string, amount: bigint) => {
      const slot = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [who, USDC_BALANCE_SLOT]));
      await ethers.provider.send('anvil_setStorageAt', [usdcAddress, slot, ethers.toBeHex(amount, 32)]);
      expect(await usdc.balanceOf(who)).to.equal(amount);
    };

    // NOTE: unsignedSerialized excludes the bundler EOA's ~65-68B outer ECDSA signature (unsigned-envelope L1 estimate).
    type OpMetric = { l2GasUsed: number; actualGasUsed: number; unsignedTxBytes: number; unsignedEnvelopeL1FeeWei: string };
    const metrics: Record<string, OpMetric> = {};
    const submitMeasuredSingleOp = async (label: string, op: unknown, opHash: string) => {
      const data = epIface.encodeFunctionData('handleOps', [[op], relayer.address]);
      const unsignedTx = ethers.Transaction.from({
        type: 2,
        chainId,
        nonce: 0,
        maxPriorityFeePerGas: FEE_50_MWEI,
        maxFeePerGas: FEE_50_MWEI,
        gasLimit: 3_000_000n,
        to: EP,
        value: 0n,
        data,
      }).unsignedSerialized;
      const l1Fee: bigint = await oracle.getL1Fee(unsignedTx);
      const receipt = await (await entryPoint.handleOps([op], relayer.address)).wait();
      const uoEv = receipt!.logs
        .filter((l: { address: string }) => l.address.toLowerCase() === EP.toLowerCase())
        .map((l: { topics: string[]; data: string }) => {
          try {
            return epIface.parseLog(l);
          } catch {
            return null;
          }
        })
        .find((p: LogDescription | null) => p?.name === 'UserOperationEvent' && p.args.userOpHash === opHash);
      metrics[label] = {
        l2GasUsed: Number(receipt!.gasUsed),
        actualGasUsed: Number(uoEv!.args.actualGasUsed),
        unsignedTxBytes: (unsignedTx.length - 2) / 2,
        unsignedEnvelopeL1FeeWei: l1Fee.toString(),
      };
    };

    const extractCreatedEscrow = (opLogs: readonly Pick<Log, 'address' | 'topics' | 'data'>[]) => {
      for (const l of opLogs) {
        if (l.address.toLowerCase() !== escrowFactoryAddr.toLowerCase()) continue;
        try {
          const p = escrowFactory.interface.parseLog({ topics: [...l.topics], data: l.data });
          if (p?.name === 'WorkEscrowCreated') {
            return {
              escrow: p.args.getValue('escrow') as string,
              funder: p.args.getValue('funder') as string,
              termsHash: p.args.getValue('termsHash') as string,
              total: BigInt(p.args.getValue('total') as bigint),
            };
          }
        } catch {
          continue;
        }
      }
      return null;
    };

    // 2. Production SDK phrase derivation & generation-aware ERC-5564 scanning
    const hirerEpoch = sdk.deriveHandleEpochKeys(sdk.phraseSeed(HIRER_PHRASE), 0);
    const workerEpoch = sdk.deriveHandleEpochKeys(sdk.phraseSeed(WORKER_PHRASE), 0);
    const foreignEpoch = sdk.deriveHandleEpochKeys(sdk.phraseSeed(FOREIGN_PHRASE), 0);

    const annFromBlock = (await ethers.provider.getBlockNumber()) + 1;
    const genOt2_1 = sdk.generateStealthAddress(hirerEpoch.metaAddress, ot2FactoryDesc);
    const genOt2_2 = sdk.generateStealthAddress(hirerEpoch.metaAddress, ot2FactoryDesc);
    const genOt2_3 = sdk.generateStealthAddress(hirerEpoch.metaAddress, ot2FactoryDesc);
    const genOt1 = sdk.generateStealthAddress(hirerEpoch.metaAddress, ot1FactoryDesc);
    const genEoa = sdk.generateStealthAddress(hirerEpoch.metaAddress, ot2FactoryDesc);
    const genForeign = sdk.generateStealthAddress(foreignEpoch.metaAddress, ot2FactoryDesc);

    const announceAndDeal = async (stealthAddress: string, ephemeralPublicKey: Uint8Array, viewTag: number, amount: bigint) => {
      const meta = sdk.encodeStealthErc20Metadata(viewTag, usdcAddress, amount);
      await (await announcer.announce(1n, stealthAddress, ethers.hexlify(ephemeralPublicKey), meta)).wait();
      await dealUsdc(stealthAddress, amount);
    };

    await announceAndDeal(genOt2_1.account, genOt2_1.ephemeralPublicKey, genOt2_1.viewTag, 80_000_000n);
    await announceAndDeal(genOt2_2.account, genOt2_2.ephemeralPublicKey, genOt2_2.viewTag, 50_000_000n);
    await announceAndDeal(genOt2_3.account, genOt2_3.ephemeralPublicKey, genOt2_3.viewTag, 40_000_000n);
    await announceAndDeal(genOt1.account, genOt1.ephemeralPublicKey, genOt1.viewTag, 35_000_000n);
    await announceAndDeal(genEoa.signer, genEoa.ephemeralPublicKey, genEoa.viewTag, 15_000_000n);
    await announceAndDeal(genForeign.account, genForeign.ephemeralPublicKey, genForeign.viewTag, 99_000_000n);

    const annLogs = await ethers.provider.getLogs({
      address: ERC5564_ANNOUNCER_SINGLETON,
      topics: [announcerIface.getEvent('Announcement')!.topicHash],
      fromBlock: annFromBlock,
      toBlock: await ethers.provider.getBlockNumber(),
    });
    const scannedByAccount = new Map<
      string,
      { account: string; signer: string; kind: 'account' | 'eoa'; generationId: string | null; ephemeralPublicKey: Uint8Array; balance: bigint }
    >();
    for (const log of annLogs) {
      const parsed = announcerIface.parseLog({ topics: [...log.topics], data: log.data });
      if (!parsed || BigInt(parsed.args.schemeId) !== 1n) continue;
      const ephemBytes = ethers.getBytes(parsed.args.ephemeralPubKey as string);
      const metaBytes = ethers.getBytes(parsed.args.metadata as string);
      const matched = sdk.scanAnnouncementAcrossGenerations(
        { stealthAddress: parsed.args.stealthAddress as string, ephemeralPublicKey: ephemBytes, viewTag: metaBytes[0]! },
        {
          viewingPrivateKey: hirerEpoch.viewingKey.privateKey,
          spendingPublicKey: hirerEpoch.spendingKey.publicKey,
          factories: [ot2FactoryDesc, ot1FactoryDesc],
        },
      );
      if (!matched) continue;
      scannedByAccount.set(matched.account.toLowerCase(), {
        account: matched.account,
        signer: matched.signer,
        kind: matched.kind,
        generationId: matched.generationId,
        ephemeralPublicKey: ephemBytes,
        balance: BigInt(await usdc.balanceOf(matched.account)),
      });
    }
    expect(scannedByAccount.size).to.equal(5);

    const plan150 = sdk.planOneTimeGenerationSpend([...scannedByAccount.values()], 150_000_000n, ot2Gen);
    expect(plan150.status).to.equal('ok');
    expect(plan150.eligibleBalance).to.equal(170_000_000n);
    expect(plan150.legacyAccountBalance).to.equal(35_000_000n);
    expect(plan150.eoaBalance).to.equal(15_000_000n);

    const funding0 = sdk.deriveScopedOneTimeAccount({ epoch: hirerEpoch, generation: ot2Gen, slot: 0, index: 0 });
    const funding1 = sdk.deriveScopedOneTimeAccount({ epoch: hirerEpoch, generation: ot2Gen, slot: 0, index: 1 });
    const recovery2 = sdk.deriveScopedOneTimeAccount({ epoch: hirerEpoch, generation: ot2Gen, slot: 0, index: 2 });
    const coldFunding3 = sdk.deriveScopedOneTimeAccount({ epoch: hirerEpoch, generation: ot2Gen, slot: 0, index: 3 });
    const multiFunding4 = sdk.deriveScopedOneTimeAccount({ epoch: hirerEpoch, generation: ot2Gen, slot: 0, index: 4 });
    const multiFunding5 = sdk.deriveScopedOneTimeAccount({ epoch: hirerEpoch, generation: ot2Gen, slot: 0, index: 5 });
    const worker0 = sdk.deriveScopedOneTimeAccount({ epoch: workerEpoch, generation: ot2Gen, slot: 0, index: 0 });

    const nowTs = (await ethers.provider.getBlock('latest'))!.timestamp;
    const expiry = BigInt(nowTs + 36_000);
    const termsHash = ethers.keccak256(ethers.toUtf8Bytes('work-job-150-usdc-v2'));
    const offerDeadline = nowTs + 72_000;

    const stage1Splits = [plan150.lead!, ...plan150.peers];
    const planFingerprint = sdk.ot2PlanFingerprint({
      chainId: Number(chainId),
      token: usdcAddress,
      recipient: funding0.account,
      splits: stage1Splits.map((s) => ({ account: s.account, amount: s.amount })),
    });

    const deriveReceiptKey = (account: string) => {
      const row = scannedByAccount.get(account.toLowerCase())!;
      return sdk.computeStealthPrivateKey(
        hirerEpoch.spendingKey.privateKey,
        hirerEpoch.viewingKey.privateKey,
        row.ephemeralPublicKey,
      ).privateKey;
    };

    // ── CASE 1: Stage 1 (80 + 50 + 20 = 150 USDC) with durable stage1SubmittedBlock anchor ──
    const stage1SubmittedBlock = await ethers.provider.getBlockNumber();
    const leadPriv = deriveReceiptKey(plan150.lead!.account);
    const peerPrivs = plan150.peers.map((p) => ({ privateKey: deriveReceiptKey(p.account), amount: p.amount }));
    let stage1Built;
    try {
      stage1Built = await sdk.buildOT2PaymentUserOp({
        generation: ot2Gen,
        leadPrivateKey: leadPriv,
        leadAmount: plan150.lead!.amount,
        peers: peerPrivs,
        recipient: funding0.account,
        validUntil: expiry,
        provider: sdkProvider,
        gas: {
          verificationGasLimit: 650_000n,
          callGasLimit: 700_000n,
          preVerificationGas: 120_000n,
          maxFeePerGas: FEE_50_MWEI,
          maxPriorityFeePerGas: FEE_50_MWEI,
          paymasterVerificationGasLimit: 150_000n,
        },
      });
    } finally {
      leadPriv.fill(0);
      peerPrivs.forEach((p) => p.privateKey.fill(0));
    }

    const stage1Record: SdkTwoStageFundingRecord = {
      chainId: Number(chainId),
      generationId: ot2Gen.id,
      entryPoint: EP,
      token: usdcAddress,
      fundingAccount: funding0.account,
      fundingSlot: 0,
      fundingIndex: 0,
      quotedTotal: 150_000_000n,
      termsHash,
      stage1Lead: stage1Built.leadAccount,
      stage1Contributions: stage1Splits.map((s) => ({ account: s.account, amount: s.amount })),
      stage1PlanFingerprint: planFingerprint,
      stage1UserOpHash: stage1Built.userOpHash,
      stage1SubmittedBlock,
      stage2UserOpHash: null,
      stage2SubmittedBlock: null,
      recoveryUserOpHash: null,
      recoverySubmittedBlock: null,
      recoveryAccount: null,
      recoveryAmount: null,
    };
    const stage1PersistedJson = sdk.serializeTwoStageFundingRecord(stage1Record);

    await submitMeasuredSingleOp('stage1_3sources_150usdc', stage1Built.userOp, stage1Built.userOpHash);
    // Recover purely from persisted JSON (durable stage1SubmittedBlock anchor, zero in-memory startBlock)
    const afterStage1Restart = await sdk.reconcileTwoStageFundingFromChain({
      provider: sdkProvider,
      record: sdk.deserializeTwoStageFundingRecord(stage1PersistedJson),
      extractCreatedEscrow,
    });
    expect(afterStage1Restart.stage1).to.include({ status: 'settled', total: 150_000_000n, announced: false });
    expect(afterStage1Restart.view.status).to.equal('funds_ready_job_not_funded');
    expect(afterStage1Restart.view.fundingVerified).to.equal(false);
    expect(afterStage1Restart.view.blocksOfferWaves).to.equal(true);

    let dupStage1Err = '';
    try {
      await entryPoint.handleOps.staticCall([stage1Built.userOp], relayer.address);
    } catch (e) {
      dupStage1Err = (e as Error).message || String(e);
    }
    expect(dupStage1Err).to.match(/AA25/);

    // ── BENCHMARK: Individually measured cold Stage-2 happy path on coldFunding3 (nonce=0, initCode != 0x) ──
    await dealUsdc(coldFunding3.account, 150_000_000n);
    const coldTermsHash = ethers.keccak256(ethers.toUtf8Bytes('work-job-cold-happy-path-v2'));
    const coldStage2Built = await sdk.withScopedOneTimePrivateKey(
      { epoch: hirerEpoch, generation: ot2Gen, slot: 0, index: 3 },
      async ({ privateKey }) =>
        sdk.buildOneTimeAccountUserOp({
          stealthPrivateKey: privateKey,
          factory: ot2FactoryDesc,
          entryPoint: EP,
          paymaster: ot2PaymasterAddr,
          provider: sdkProvider,
          calls: [
            { target: usdcAddress, data: erc20Iface.encodeFunctionData('approve', [escrowFactoryAddr, 150_000_000n]) },
            {
              target: escrowFactoryAddr,
              data: escrowFactory.interface.encodeFunctionData('createAndFund', [
                coldTermsHash,
                150_000_000n,
                offerDeadline,
                nowTs + 36_000,
                ethers.keccak256(ethers.toUtf8Bytes('quote-cold-happy-path')),
                false,
              ]),
            },
          ],
          gas: {
            verificationGasLimit: 400_000n,
            callGasLimit: 1_500_000n,
            preVerificationGas: 120_000n,
            maxFeePerGas: FEE_50_MWEI,
            maxPriorityFeePerGas: FEE_50_MWEI,
            paymasterVerificationGasLimit: 150_000n,
          },
        }),
    );
    expect(coldStage2Built.needsDeploy).to.equal(true);
    await submitMeasuredSingleOp('stage2_cold_success', coldStage2Built.userOp, coldStage2Built.userOpHash);
    expect(await usdc.balanceOf(coldFunding3.account)).to.equal(0n);

    // ── CASE 2: Cold Stage 2 revert (QuoteExpired) -> restart -> attempt-bound retry guard ──
    const stage2FailSubmittedBlock = await ethers.provider.getBlockNumber();
    const stage2FailBuilt = await sdk.withScopedOneTimePrivateKey(
      { epoch: hirerEpoch, generation: ot2Gen, slot: 0, index: 0 },
      async ({ privateKey }) =>
        sdk.buildOneTimeAccountUserOp({
          stealthPrivateKey: privateKey,
          factory: ot2FactoryDesc,
          entryPoint: EP,
          paymaster: ot2PaymasterAddr,
          provider: sdkProvider,
          calls: [
            { target: usdcAddress, data: erc20Iface.encodeFunctionData('approve', [escrowFactoryAddr, 150_000_000n]) },
            {
              target: escrowFactoryAddr,
              data: escrowFactory.interface.encodeFunctionData('createAndFund', [
                termsHash,
                150_000_000n,
                offerDeadline,
                nowTs - 10,
                ethers.keccak256(ethers.toUtf8Bytes('quote-expired-1')),
                false,
              ]),
            },
          ],
          gas: {
            verificationGasLimit: 400_000n,
            callGasLimit: 1_500_000n,
            preVerificationGas: 120_000n,
            maxFeePerGas: FEE_50_MWEI,
            maxPriorityFeePerGas: FEE_50_MWEI,
            paymasterVerificationGasLimit: 150_000n,
          },
        }),
    );
    const stage2FailRecord: SdkTwoStageFundingRecord = {
      ...stage1Record,
      stage2UserOpHash: stage2FailBuilt.userOpHash,
      stage2SubmittedBlock: stage2FailSubmittedBlock,
    };
    const stage2FailJson = sdk.serializeTwoStageFundingRecord(stage2FailRecord);

    // Stale Stage-1-only funds_ready view MUST NOT authorize retry once stage2FailRecord is persisted
    expect(sdk.evaluateTwoStageRetryGuard(afterStage1Restart.view, stage2FailRecord, stage2FailRecord)).to.deep.equal({
      allowed: false,
      reason: 'attempt_state_stale',
    });

    await submitMeasuredSingleOp('stage2_cold_revert_quote_expired', stage2FailBuilt.userOp, stage2FailBuilt.userOpHash);
    const afterStage2FailRestart = await sdk.reconcileTwoStageFundingFromChain({
      provider: sdkProvider,
      record: sdk.deserializeTwoStageFundingRecord(stage2FailJson),
      extractCreatedEscrow,
    });
    expect(afterStage2FailRestart.stage2).to.include({ status: 'reverted', userOpHash: stage2FailBuilt.userOpHash });
    expect(afterStage2FailRestart.view.status).to.equal('funds_ready_job_not_funded');
    expect(sdk.evaluateTwoStageRetryGuard(afterStage2FailRestart.view, stage2FailRecord, stage2FailRecord)).to.deep.equal({
      allowed: true,
      stage: 'stage2_only',
    });

    // ── CASE 2b: Abandoned Job B on funding1 (20 USDC) -> Owner Recovery with durable anchor ──
    const jobBStage1Block = await ethers.provider.getBlockNumber();
    const r3Priv = deriveReceiptKey(genOt2_3.account);
    let stage1JobB;
    try {
      stage1JobB = await sdk.buildOT2PaymentUserOp({
        generation: ot2Gen,
        leadPrivateKey: r3Priv,
        leadAmount: 20_000_000n,
        recipient: funding1.account,
        validUntil: expiry,
        provider: sdkProvider,
        gas: {
          verificationGasLimit: 400_000n,
          callGasLimit: 400_000n,
          preVerificationGas: 120_000n,
          maxFeePerGas: FEE_50_MWEI,
          maxPriorityFeePerGas: FEE_50_MWEI,
          paymasterVerificationGasLimit: 150_000n,
        },
      });
    } finally {
      r3Priv.fill(0);
    }
    await (await entryPoint.handleOps([stage1JobB.userOp], relayer.address)).wait();

    const recoverySubmittedBlock = await ethers.provider.getBlockNumber();
    const recoverBuilt = await sdk.withScopedOneTimePrivateKey(
      { epoch: hirerEpoch, generation: ot2Gen, slot: 0, index: 1 },
      async ({ privateKey }) =>
        sdk.buildOneTimeAccountUserOp({
          stealthPrivateKey: privateKey,
          factory: ot2FactoryDesc,
          entryPoint: EP,
          paymaster: ot2PaymasterAddr,
          provider: sdkProvider,
          calls: [{ target: usdcAddress, data: erc20Iface.encodeFunctionData('transfer', [recovery2.account, 20_000_000n]) }],
          gas: {
            verificationGasLimit: 400_000n,
            callGasLimit: 400_000n,
            preVerificationGas: 120_000n,
            maxFeePerGas: FEE_50_MWEI,
            maxPriorityFeePerGas: FEE_50_MWEI,
            paymasterVerificationGasLimit: 150_000n,
          },
        }),
    );
    const jobBRecord: SdkTwoStageFundingRecord = {
      chainId: Number(chainId),
      generationId: ot2Gen.id,
      entryPoint: EP,
      token: usdcAddress,
      fundingAccount: funding1.account,
      fundingSlot: 0,
      fundingIndex: 1,
      quotedTotal: 20_000_000n,
      termsHash: ethers.keccak256(ethers.toUtf8Bytes('abandoned-job-b')),
      stage1Lead: genOt2_3.account,
      stage1Contributions: [{ account: genOt2_3.account, amount: 20_000_000n }],
      stage1UserOpHash: stage1JobB.userOpHash,
      stage1SubmittedBlock: jobBStage1Block,
      stage2UserOpHash: null,
      stage2SubmittedBlock: null,
      recoveryUserOpHash: recoverBuilt.userOpHash,
      recoverySubmittedBlock,
      recoveryAccount: recovery2.account,
      recoveryAmount: 20_000_000n,
    };
    const jobBJson = sdk.serializeTwoStageFundingRecord(jobBRecord);
    await submitMeasuredSingleOp('owner_recovery_cold', recoverBuilt.userOp, recoverBuilt.userOpHash);

    // ── CASE 3: Warm Stage 2 retry (nonce=1, initCode=0x) -> attempt-bound check -> unresolved recovery precedence -> AA25 vs QuoteAlreadyUsed ──
    const stage2OkSubmittedBlock = await ethers.provider.getBlockNumber();
    const freshQuoteNonce = ethers.keccak256(ethers.toUtf8Bytes('quote-fresh-2'));
    const stage2OkBuilt = await sdk.withScopedOneTimePrivateKey(
      { epoch: hirerEpoch, generation: ot2Gen, slot: 0, index: 0 },
      async ({ privateKey }) =>
        sdk.buildOneTimeAccountUserOp({
          stealthPrivateKey: privateKey,
          factory: ot2FactoryDesc,
          entryPoint: EP,
          paymaster: ot2PaymasterAddr,
          provider: sdkProvider,
          calls: [
            { target: usdcAddress, data: erc20Iface.encodeFunctionData('approve', [escrowFactoryAddr, 150_000_000n]) },
            {
              target: escrowFactoryAddr,
              data: escrowFactory.interface.encodeFunctionData('createAndFund', [
                termsHash,
                150_000_000n,
                offerDeadline,
                nowTs + 36_000,
                freshQuoteNonce,
                false,
              ]),
            },
          ],
          gas: {
            verificationGasLimit: 400_000n,
            callGasLimit: 1_500_000n,
            preVerificationGas: 120_000n,
            maxFeePerGas: FEE_50_MWEI,
            maxPriorityFeePerGas: FEE_50_MWEI,
            paymasterVerificationGasLimit: 150_000n,
          },
        }),
    );
    expect(stage2OkBuilt.needsDeploy).to.equal(false);
    const stage2OkRecord: SdkTwoStageFundingRecord = {
      ...stage1Record,
      stage2UserOpHash: stage2OkBuilt.userOpHash,
      stage2SubmittedBlock: stage2OkSubmittedBlock,
    };
    const stage2OkJson = sdk.serializeTwoStageFundingRecord(stage2OkRecord);

    // Stale `afterStage2FailRestart.view` MUST NOT authorize retry once `stage2OkRecord` is persisted
    expect(sdk.evaluateTwoStageRetryGuard(afterStage2FailRestart.view, stage2OkRecord, stage2OkRecord)).to.deep.equal({
      allowed: false,
      reason: 'attempt_state_stale',
    });

    await submitMeasuredSingleOp('stage2_warm_retry_success', stage2OkBuilt.userOp, stage2OkBuilt.userOpHash);

    // ── LONG INTERRUPTION (2,500 blocks > 4x rolling 120s window) + PROVIDER 429 RATE-LIMIT RECOVERY ──
    await ethers.provider.send('anvil_mine', ['0x9c4']); // +2,500 blocks (~500s on Base, far past 600-block default)

    let injected429s = 2;
    let totalGetLogsCalls = 0;
    const rateLimitedProvider = {
      getNetwork: () => sdkProvider.getNetwork(),
      getBlockNumber: () => sdkProvider.getBlockNumber(),
      getTransactionReceipt: (h: string) => sdkProvider.getTransactionReceipt(h),
      call: (tx: Parameters<typeof sdkProvider.call>[0]) => sdkProvider.call(tx),
      getLogs: async (filter: Parameters<typeof sdkProvider.getLogs>[0]) => {
        totalGetLogsCalls++;
        if (injected429s > 0) {
          injected429s--;
          throw new Error('429 Too Many Requests: simulated eth_getLogs rate limit');
        }
        return sdkProvider.getLogs(filter);
      },
    };

    const afterLongInterruption = await sdk.reconcileTwoStageFundingFromChain({
      provider: rateLimitedProvider,
      record: sdk.deserializeTwoStageFundingRecord(stage2OkJson),
      extractCreatedEscrow,
      pageSizeBlocks: 200,
      maxPageRetries: 3,
      retryDelayMs: 5,
    });
    expect(injected429s).to.equal(0);
    expect(totalGetLogsCalls).to.be.greaterThan(2);
    expect(afterLongInterruption.view.status).to.equal('job_funded');
    expect(afterLongInterruption.view.fundingVerified).to.equal(true);
    expect(afterLongInterruption.view.blocksOfferWaves).to.equal(false);
    const escrowAddr = afterLongInterruption.view.escrow!;
    const escrow = await ethers.getContractAt('MockWorkEscrowDouble', escrowAddr);

    // Also recover Job B owner recovery across the 2,500-block interruption using durable recoverySubmittedBlock
    const afterLongRecovery = await sdk.reconcileTwoStageFundingFromChain({
      provider: sdkProvider,
      record: sdk.deserializeTwoStageFundingRecord(jobBJson),
      extractCreatedEscrow,
    });
    expect(afterLongRecovery.view.status).to.equal('funds_recovered');
    expect(afterLongRecovery.view.fundingVerified).to.equal(false);
    expect(afterLongRecovery.view.blocksOfferWaves).to.equal(true);

    // Persistent 429 rate-limit exhaustion MUST fail closed to uncertain_outcome
    const always429Provider = {
      ...rateLimitedProvider,
      getLogs: async () => {
        throw new Error('429 Too Many Requests: exhausted');
      },
    };
    const exhaustedRecon = await sdk.reconcileTwoStageFundingFromChain({
      provider: always429Provider,
      record: sdk.deserializeTwoStageFundingRecord(stage2OkJson),
      extractCreatedEscrow,
      maxPageRetries: 1,
      retryDelayMs: 1,
    });
    expect(exhaustedRecon.view.status).to.equal('uncertain_outcome');
    expect(exhaustedRecon.view.blocksOfferWaves).to.equal(true);

    // Follow-Up 2 on fork: funded Stage 2 + unresolved persisted owner recovery MUST return uncertain_outcome (blocksOfferWaves=true)
    const inconsistentRecord: SdkTwoStageFundingRecord = {
      ...stage2OkRecord,
      recoveryUserOpHash: '0x' + 'ee'.repeat(32),
      recoverySubmittedBlock: stage2OkSubmittedBlock,
      recoveryAccount: recovery2.account,
      recoveryAmount: 150_000_000n,
    };
    const inconsistentView = sdk.deriveTwoStageRecoveryView({
      record: inconsistentRecord,
      fundingAccountBalance: 0n,
      stage1: afterLongInterruption.stage1,
      stage2: afterLongInterruption.stage2,
      recovery: 'pending',
    });
    expect(inconsistentView.status).to.equal('uncertain_outcome');
    expect(inconsistentView.fundingVerified).to.equal(false);
    expect(inconsistentView.blocksOfferWaves).to.equal(true);
    expect(inconsistentView.escrow).to.equal(null);

    // EntryPoint AA25 vs independent factory QuoteAlreadyUsed
    let dupStage2Err = '';
    try {
      await entryPoint.handleOps.staticCall([stage2OkBuilt.userOp], relayer.address);
    } catch (e) {
      dupStage2Err = (e as Error).message || String(e);
    }
    expect(dupStage2Err).to.match(/AA25/);

    const replayQuoteBuilt = await sdk.withScopedOneTimePrivateKey(
      { epoch: hirerEpoch, generation: ot2Gen, slot: 0, index: 0 },
      async ({ privateKey }) =>
        sdk.buildOneTimeAccountUserOp({
          stealthPrivateKey: privateKey,
          factory: ot2FactoryDesc,
          entryPoint: EP,
          paymaster: ot2PaymasterAddr,
          provider: sdkProvider,
          calls: [
            {
              target: escrowFactoryAddr,
              data: escrowFactory.interface.encodeFunctionData('createAndFund', [
                termsHash,
                150_000_000n,
                offerDeadline,
                nowTs + 36_000,
                freshQuoteNonce,
                false,
              ]),
            },
          ],
          gas: {
            verificationGasLimit: 300_000n,
            callGasLimit: 500_000n,
            preVerificationGas: 120_000n,
            maxFeePerGas: FEE_50_MWEI,
            maxPriorityFeePerGas: FEE_50_MWEI,
            paymasterVerificationGasLimit: 150_000n,
          },
        }),
    );
    const replayQuoteReceipt = await (await entryPoint.handleOps([replayQuoteBuilt.userOp], relayer.address)).wait();
    const replayQuoteRecon = sdk.reconcileStage2CreationReceipt(replayQuoteReceipt!, {
      chainId: Number(chainId),
      entryPoint: EP,
      userOpHash: replayQuoteBuilt.userOpHash,
      fundingAccount: funding0.account,
      token: usdcAddress,
      quotedTotal: 150_000_000n,
      termsHash,
      extractCreatedEscrow,
    });
    expect(replayQuoteRecon.status).to.equal('reverted');
    const Account = await ethers.getContractFactory('CofferdamOT2Account');
    const outerRevert = Account.interface.parseError(replayQuoteRecon.revertData as string);
    expect(outerRevert?.name).to.equal('CallFailed');
    expect(escrowFactory.interface.parseError(outerRevert!.args[0] as string)?.name).to.equal('QuoteAlreadyUsed');

    // Multi-op handleOps([op1, op2]) receipt log-slice isolation on actual fork receipts
    const multiLeadA = ethers.Wallet.createRandom();
    const multiLeadB = ethers.Wallet.createRandom();
    const multiLeadAAddr = sdk.oneTimeAccountAddress(multiLeadA.address, ot2FactoryDesc);
    const multiLeadBAddr = sdk.oneTimeAccountAddress(multiLeadB.address, ot2FactoryDesc);
    await dealUsdc(multiLeadAAddr, 10_000_000n);
    await dealUsdc(multiLeadBAddr, 12_000_000n);
    const multiPayA = await sdk.buildOT2PaymentUserOp({
      generation: ot2Gen,
      leadPrivateKey: ethers.getBytes(multiLeadA.privateKey),
      leadAmount: 10_000_000n,
      recipient: multiFunding4.account,
      validUntil: expiry,
      provider: sdkProvider,
      gas: {
        verificationGasLimit: 400_000n,
        callGasLimit: 400_000n,
        preVerificationGas: 120_000n,
        maxFeePerGas: FEE_50_MWEI,
        maxPriorityFeePerGas: FEE_50_MWEI,
        paymasterVerificationGasLimit: 150_000n,
      },
    });
    const multiPayB = await sdk.buildOT2PaymentUserOp({
      generation: ot2Gen,
      leadPrivateKey: ethers.getBytes(multiLeadB.privateKey),
      leadAmount: 12_000_000n,
      recipient: multiFunding5.account,
      validUntil: expiry,
      provider: sdkProvider,
      gas: {
        verificationGasLimit: 400_000n,
        callGasLimit: 400_000n,
        preVerificationGas: 120_000n,
        maxFeePerGas: FEE_50_MWEI,
        maxPriorityFeePerGas: FEE_50_MWEI,
        paymasterVerificationGasLimit: 150_000n,
      },
    });
    const multiStage1Receipt = await (await entryPoint.handleOps([multiPayA.userOp, multiPayB.userOp], relayer.address)).wait();
    expect(
      sdk.reconcileOT2PaymentReceipt(multiStage1Receipt!, {
        chainId: Number(chainId),
        entryPoint: EP,
        userOpHash: multiPayA.userOpHash,
        lead: multiLeadAAddr,
        contributions: [{ account: multiLeadAAddr, amount: 10_000_000n }],
        token: usdcAddress,
        recipient: multiFunding4.account,
        total: 10_000_000n,
        announcement: null,
      }),
    ).to.include({ status: 'settled', total: 10_000_000n, announced: false });

    const termsD = ethers.keccak256(ethers.toUtf8Bytes('multi-op-escrow-d'));
    const termsE = ethers.keccak256(ethers.toUtf8Bytes('multi-op-escrow-e'));
    const opEscrowD = await sdk.withScopedOneTimePrivateKey(
      { epoch: hirerEpoch, generation: ot2Gen, slot: 0, index: 4 },
      async ({ privateKey }) =>
        sdk.buildOneTimeAccountUserOp({
          stealthPrivateKey: privateKey,
          factory: ot2FactoryDesc,
          entryPoint: EP,
          paymaster: ot2PaymasterAddr,
          provider: sdkProvider,
          calls: [
            { target: usdcAddress, data: erc20Iface.encodeFunctionData('approve', [escrowFactoryAddr, 10_000_000n]) },
            {
              target: escrowFactoryAddr,
              data: escrowFactory.interface.encodeFunctionData('createAndFund', [
                termsD,
                10_000_000n,
                offerDeadline,
                nowTs + 36_000,
                ethers.keccak256(ethers.toUtf8Bytes('quote-multi-d')),
                false,
              ]),
            },
          ],
          gas: {
            verificationGasLimit: 400_000n,
            callGasLimit: 1_500_000n,
            preVerificationGas: 120_000n,
            maxFeePerGas: FEE_50_MWEI,
            maxPriorityFeePerGas: FEE_50_MWEI,
            paymasterVerificationGasLimit: 150_000n,
          },
        }),
    );
    const opEscrowE = await sdk.withScopedOneTimePrivateKey(
      { epoch: hirerEpoch, generation: ot2Gen, slot: 0, index: 5 },
      async ({ privateKey }) =>
        sdk.buildOneTimeAccountUserOp({
          stealthPrivateKey: privateKey,
          factory: ot2FactoryDesc,
          entryPoint: EP,
          paymaster: ot2PaymasterAddr,
          provider: sdkProvider,
          calls: [
            { target: usdcAddress, data: erc20Iface.encodeFunctionData('approve', [escrowFactoryAddr, 12_000_000n]) },
            {
              target: escrowFactoryAddr,
              data: escrowFactory.interface.encodeFunctionData('createAndFund', [
                termsE,
                12_000_000n,
                offerDeadline,
                nowTs + 36_000,
                ethers.keccak256(ethers.toUtf8Bytes('quote-multi-e')),
                false,
              ]),
            },
          ],
          gas: {
            verificationGasLimit: 400_000n,
            callGasLimit: 1_500_000n,
            preVerificationGas: 120_000n,
            maxFeePerGas: FEE_50_MWEI,
            maxPriorityFeePerGas: FEE_50_MWEI,
            paymasterVerificationGasLimit: 150_000n,
          },
        }),
    );
    const multiStage2Receipt = await (await entryPoint.handleOps([opEscrowD.userOp, opEscrowE.userOp], relayer.address)).wait();
    expect(
      sdk.reconcileStage2CreationReceipt(multiStage2Receipt!, {
        chainId: Number(chainId),
        entryPoint: EP,
        userOpHash: opEscrowE.userOpHash,
        fundingAccount: multiFunding5.account,
        token: usdcAddress,
        quotedTotal: 12_000_000n,
        termsHash: termsE,
        extractCreatedEscrow,
      }).status,
    ).to.equal('funded');
    expect(
      sdk.reconcileStage2CreationReceipt(multiStage2Receipt!, {
        chainId: Number(chainId),
        entryPoint: EP,
        userOpHash: opEscrowE.userOpHash,
        fundingAccount: multiFunding5.account,
        token: usdcAddress,
        quotedTotal: 12_000_000n,
        termsHash: termsD,
        extractCreatedEscrow,
      }),
    ).to.include({ status: 'creation_mismatch', reason: 'terms_mismatch' });

    // ── CASE 4: Zero-announcement instalments + refund + production SDK phrase restore ──
    const runScopedCall = async (
      epoch: SdkEpochKeys,
      slot: number,
      index: number,
      target: string,
      data: string,
      metricLabel?: string,
    ) => {
      const built = await sdk.withScopedOneTimePrivateKey({ epoch, generation: ot2Gen, slot, index }, async ({ privateKey }) =>
        sdk.buildOneTimeAccountUserOp({
          stealthPrivateKey: privateKey,
          factory: ot2FactoryDesc,
          entryPoint: EP,
          paymaster: ot2PaymasterAddr,
          provider: sdkProvider,
          calls: [{ target, data }],
          gas: {
            verificationGasLimit: 400_000n,
            callGasLimit: 500_000n,
            preVerificationGas: 120_000n,
            maxFeePerGas: FEE_50_MWEI,
            maxPriorityFeePerGas: FEE_50_MWEI,
            paymasterVerificationGasLimit: 150_000n,
          },
        }),
      );
      if (metricLabel) await submitMeasuredSingleOp(metricLabel, built.userOp, built.userOpHash);
      else await (await entryPoint.handleOps([built.userOp], relayer.address)).wait();
    };

    const postSetupAnnCount = (
      await ethers.provider.getLogs({
        address: ERC5564_ANNOUNCER_SINGLETON,
        topics: [announcerIface.getEvent('Announcement')!.topicHash],
        fromBlock: annFromBlock,
        toBlock: await ethers.provider.getBlockNumber(),
      })
    ).length;

    await runScopedCall(hirerEpoch, 0, 0, escrowAddr, escrow.interface.encodeFunctionData('offer', [worker0.account]));
    await runScopedCall(workerEpoch, 0, 0, escrowAddr, escrow.interface.encodeFunctionData('acceptSimulated', ['0x1234']));
    await runScopedCall(hirerEpoch, 0, 0, escrowAddr, escrow.interface.encodeFunctionData('confirmWindowSimulated', [90_000_000n, 0n]));
    await (await (escrow.connect(relayer) as typeof escrow).release(worker0.account)).wait();
    await runScopedCall(hirerEpoch, 0, 0, escrowAddr, escrow.interface.encodeFunctionData('confirmWindowSimulated', [40_000_000n, 20_000_000n]));
    await (await (escrow.connect(relayer) as typeof escrow).release(worker0.account)).wait();
    await (await (escrow.connect(relayer) as typeof escrow).release(funding0.account)).wait();

    const finalAnnCount = (
      await ethers.provider.getLogs({
        address: ERC5564_ANNOUNCER_SINGLETON,
        topics: [announcerIface.getEvent('Announcement')!.topicHash],
        fromBlock: annFromBlock,
        toBlock: await ethers.provider.getBlockNumber(),
      })
    ).length;
    expect(finalAnnCount).to.equal(postSetupAnnCount);

    const restoredHirer = sdk.deriveHandleEpochKeys(sdk.phraseSeed(HIRER_PHRASE), 0);
    const restoredWorker = sdk.deriveHandleEpochKeys(sdk.phraseSeed(WORKER_PHRASE), 0);

    const hirerWalked = await sdk.walkSelfDerivedAddresses({
      selfDerivationSeed: restoredHirer.selfDerivationSeed,
      metaAddress: restoredHirer.metaAddress,
      factory: ot2FactoryDesc,
      slots: [0],
      gapLimit: 5,
      isUsed: (account) => sdk.isScopedAccountUsedOnChain({ provider: sdkProvider, token: usdcAddress, account }),
    });
    expect(hirerWalked.map((w) => w.index)).to.deep.equal([0, 1, 2, 3, 4, 5]);
    expect(await usdc.balanceOf(hirerWalked[0]!.account)).to.equal(20_000_000n);
    expect(await usdc.balanceOf(hirerWalked[1]!.account)).to.equal(0n);
    expect(await usdc.balanceOf(hirerWalked[2]!.account)).to.equal(20_000_000n);

    const workerWalked = await sdk.walkSelfDerivedAddresses({
      selfDerivationSeed: restoredWorker.selfDerivationSeed,
      metaAddress: restoredWorker.metaAddress,
      factory: ot2FactoryDesc,
      slots: [0],
      gapLimit: 5,
      isUsed: (account) => sdk.isScopedAccountUsedOnChain({ provider: sdkProvider, token: usdcAddress, account }),
    });
    expect(workerWalked.map((w) => w.index)).to.deep.equal([0]);
    expect(await usdc.balanceOf(workerWalked[0]!.account)).to.equal(130_000_000n);

    const workerOut = ethers.Wallet.createRandom().address;
    await runScopedCall(
      restoredWorker,
      0,
      0,
      usdcAddress,
      erc20Iface.encodeFunctionData('transfer', [workerOut, 130_000_000n]),
      'worker_onward_spend_warm',
    );
    expect(await usdc.balanceOf(workerOut)).to.equal(130_000_000n);
    expect(await usdc.balanceOf(genOt1.account)).to.equal(35_000_000n);
    expect(await usdc.balanceOf(genEoa.signer)).to.equal(15_000_000n);

    console.log(
      '[OT2_WORK_RECOVERY_V3]',
      JSON.stringify({
        chainId: Number(chainId),
        forkBlock,
        usdc: usdcAddress,
        minedGapBlocks: 2500,
        rateLimitGetLogsCalls: totalGetLogsCalls,
        metrics,
        hirerRestoredIndices: hirerWalked.map((w) => w.index),
        workerRestoredIndices: workerWalked.map((w) => w.index),
      }),
    );
  });
});
