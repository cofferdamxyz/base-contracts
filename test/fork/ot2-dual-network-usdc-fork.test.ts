import { expect } from 'chai';
import { ethers, network } from 'hardhat';
import type { HDNodeWallet, LogDescription } from 'ethers';

import { isLocalFork } from '../../scripts/lib/chain';
import { SAFE_V141 } from '../../scripts/lib/devKeyException';
import { ENTRYPOINTS } from '../../scripts/lib/entryPoint';
import { ERC5564_ANNOUNCER_SINGLETON, OFFICIAL_USDC_BY_CHAIN } from '../../scripts/lib/ot2Deploy';

// Dual-network real-USDC OT2 benchmark & failure-rollback matrix (decision 0141, Slice 4).
//
// Runs identically on pinned local forks of BOTH Base networks:
//   - Base Sepolia (84532): REHEARSAL_FORK_PORT=18545 OT2_DUAL_FORK_TEST=1 npx hardhat test test/fork/ot2-dual-network-usdc-fork.test.ts --network rehearsalFork
//   - Base mainnet (8453):  BASE_FORK_PORT=18546      OT2_DUAL_FORK_TEST=1 npx hardhat test test/fork/ot2-dual-network-usdc-fork.test.ts --network baseFork
//
// Refuses any non-fork RPC or live network. Uses real Circle FiatTokenV2_2 USDC,
// real upstream EntryPoint v0.9, real ERC-5564 Announcer, real Safe v1.4.1 2-of-3,
// and real OP-Stack GasPriceOracle (`getL1Fee`).

const EP = ENTRYPOINTS['v0.9'].address;
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F';
const USDC_BALANCE_SLOT = 9n;
const RELAY_DEFAULT_MAX_PHASE_GAS = 5_000_000n;
const RELAY_DEFAULT_MAX_PREFUND = ethers.parseEther('0.002');
const SAMPLE_FEE_50_MWEI = ethers.parseUnits('0.05', 'gwei');

const EP_ABI = [
  'function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address beneficiary)',
  'function getUserOpHash((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) op) view returns (bytes32)',
  'function getNonce(address sender, uint192 key) view returns (uint256)',
  'function balanceOf(address paymaster) view returns (uint256)',
  'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)',
  'event UserOperationRevertReason(bytes32 indexed userOpHash, address indexed sender, uint256 nonce, bytes revertReason)',
];
const ORACLE_ABI = ['function getL1Fee(bytes memory _data) view returns (uint256)'];
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
];
const ANNOUNCER_ABI = [
  'event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)',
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

const CONTRIBUTION_TYPES = {
  Contribution: [
    { name: 'userOpHash', type: 'bytes32' },
    { name: 'lead', type: 'address' },
    { name: 'token', type: 'address' },
    { name: 'recipient', type: 'address' },
    { name: 'amount', type: 'uint256' },
  ],
};

const pack128 = (hi: bigint, lo: bigint) => ethers.toBeHex((hi << 128n) | lo, 32);

describe('OT2 dual-network real-USDC benchmark and failure matrix (Base Sepolia & Base mainnet forks)', function () {
  this.timeout(600_000);

  let chainId = 0n;
  let forkBlock: number | null = null;
  let usdcAddress = '';

  before(async function () {
    if (process.env.OT2_DUAL_FORK_TEST !== '1') this.skip();
    if (!(await isLocalFork())) {
      throw new Error('OT2_DUAL_FORK_TEST refuses non-fork networks');
    }
    if (network.name !== 'rehearsalFork' && network.name !== 'baseFork') {
      throw new Error(`OT2_DUAL_FORK_TEST requires rehearsalFork or baseFork, got ${network.name}`);
    }
    chainId = (await ethers.provider.getNetwork()).chainId;
    const expected = OFFICIAL_USDC_BY_CHAIN[chainId.toString()];
    if (!expected) throw new Error(`Unsupported chainId ${chainId.toString()}`);
    usdcAddress = expected;

    try {
      const info = (await ethers.provider.send('anvil_nodeInfo', [])) as {
        forkConfig?: { forkBlockNumber?: number | string };
      };
      if (info?.forkConfig?.forkBlockNumber !== undefined) {
        forkBlock = Number(info.forkConfig.forkBlockNumber);
      }
    } catch {
      forkBlock = await ethers.provider.getBlockNumber();
    }
  });

  async function setupStack() {
    const [deployer, owner2, owner3, relayer] = await ethers.getSigners();
    for (const [label, addr] of [
      ['EntryPoint v0.9', EP],
      ['ERC-5564 Announcer', ERC5564_ANNOUNCER_SINGLETON],
      ['GasPriceOracle', GAS_PRICE_ORACLE],
      ['Circle USDC', usdcAddress],
      ['Safe v1.4.1 ProxyFactory', SAFE_V141.proxyFactory],
    ] as const) {
      expect(await ethers.provider.getCode(addr), `${label} missing code`).to.not.equal('0x');
    }

    const usdc = new ethers.Contract(usdcAddress, ERC20_ABI, ethers.provider);
    expect(Number(await usdc.decimals())).to.equal(6);

    // Deploy 2-of-3 Safe v1.4.1 on the fork
    const safeIface = new ethers.Interface(SAFE_ABI);
    const init = safeIface.encodeFunctionData('setup', [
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
    const safeAddress: string = await safeFactory.createProxyWithNonce.staticCall(SAFE_V141.singleton, init, saltNonce);
    await (await safeFactory.createProxyWithNonce(SAFE_V141.singleton, init, saltNonce)).wait();

    const Factory = await ethers.getContractFactory('CofferdamOT2AccountFactory', deployer);
    const factory = await Factory.deploy(EP, usdcAddress, ERC5564_ANNOUNCER_SINGLETON);
    await factory.waitForDeployment();
    const factoryAddr = await factory.getAddress();

    const Paymaster = await ethers.getContractFactory('CofferdamOT2Paymaster', deployer);
    const paymaster = await Paymaster.deploy(factoryAddr, safeAddress, relayer.address, ethers.parseEther('0.01'));
    await paymaster.waitForDeployment();
    const paymasterAddr = await paymaster.getAddress();

    const safe = new ethers.Contract(safeAddress, SAFE_ABI, relayer);
    const safeExec = async (target: string, value: bigint, data: string) => {
      const hash = await safe.getTransactionHash(
        target, value, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, await safe.nonce(),
      );
      for (const s of [deployer, owner2]) {
        await (await (safe.connect(s) as typeof safe).approveHash(hash)).wait();
      }
      const sigs = ethers.concat(
        [deployer.address, owner2.address]
          .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
          .map((owner) => ethers.concat([ethers.zeroPadValue(owner, 32), ethers.ZeroHash, '0x01'])),
      );
      await (await safe.execTransaction(
        target, value, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, sigs,
      )).wait();
    };

    // Fund paymaster EntryPoint deposit via 2-of-3 Safe
    await (await deployer.sendTransaction({ to: safeAddress, value: ethers.parseEther('0.25') })).wait();
    await safeExec(paymasterAddr, ethers.parseEther('0.25'), '0x');

    const entryPoint = new ethers.Contract(EP, EP_ABI, relayer);
    const oracle = new ethers.Contract(GAS_PRICE_ORACLE, ORACLE_ABI, ethers.provider);
    const Account = await ethers.getContractFactory('CofferdamOT2Account');

    const dealCircleUsdc = async (who: string, amount: bigint) => {
      const slot = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [who, USDC_BALANCE_SLOT]));
      await ethers.provider.send('anvil_setStorageAt', [usdcAddress, slot, ethers.toBeHex(amount, 32)]);
      const actual: bigint = await usdc.balanceOf(who);
      expect(actual, `FiatTokenV2_2 slot ${USDC_BALANCE_SLOT} mismatch on chain ${chainId}`).to.equal(amount);
    };

    return { relayer, factory, factoryAddr, paymasterAddr, entryPoint, usdc, oracle, Account, dealCircleUsdc };
  }

  async function buildSignedPaymentOp(params: {
    stack: Awaited<ReturnType<typeof setupStack>>;
    lead: HDNodeWallet;
    leadAmount: bigint;
    peers: { wallet: HDNodeWallet; amount: bigint }[];
    recipient: string;
    validUntil: bigint;
    metadata?: string;
    ephemeral?: string;
  }) {
    const { stack, lead, leadAmount, recipient, validUntil } = params;
    const sortedPeers = [...params.peers].sort((a, b) =>
      BigInt(a.wallet.address) < BigInt(b.wallet.address) ? -1 : 1,
    );
    const leadAddress: string = await stack.factory.getFunction('getAddress')(lead.address);
    const total = leadAmount + sortedPeers.reduce((s, p) => s + p.amount, 0n);
    const ephemeral = params.ephemeral ?? ethers.Wallet.createRandom().signingKey.compressedPublicKey;
    const metadata =
      params.metadata ??
      ethers.solidityPacked(['uint8', 'bytes4', 'address', 'uint256'], [0x42, '0xa9059cbb', usdcAddress, total]);

    const fields = ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'address', 'uint256', 'uint256', 'uint48', 'tuple(address signer,uint256 amount)[]', 'bytes', 'bytes'],
      [
        usdcAddress,
        recipient,
        total,
        leadAmount,
        validUntil,
        sortedPeers.map((p) => [p.wallet.address, p.amount]),
        ephemeral,
        metadata,
      ],
    );
    const callData = ethers.concat([stack.Account.interface.getFunction('executeUserOp')!.selector, fields]);
    const needsDeploy = (await ethers.provider.getCode(leadAddress)) === '0x';
    const initCode = needsDeploy
      ? ethers.concat([stack.factoryAddr, stack.factory.interface.encodeFunctionData('createAccount', [lead.address])])
      : '0x';

    const verificationGasLimit = 500_000n + BigInt(sortedPeers.length) * 60_000n;
    const callGasLimit = 300_000n + BigInt(sortedPeers.length) * 135_000n;
    const preVerificationGas = 150_000n;
    const pmVerGas = 150_000n;
    const fee = SAMPLE_FEE_50_MWEI;
    const nonce: bigint = await stack.entryPoint.getNonce(leadAddress, 0n);

    const unsigned = {
      sender: leadAddress,
      nonce,
      initCode,
      callData,
      accountGasLimits: pack128(verificationGasLimit, callGasLimit),
      preVerificationGas,
      gasFees: pack128(fee, fee),
      paymasterAndData: ethers.solidityPacked(['address', 'uint128', 'uint128'], [stack.paymasterAddr, pmVerGas, 0n]),
      signature: '0x',
    };

    const userOpHash: string = await stack.entryPoint.getUserOpHash(unsigned);
    const leadSig = lead.signingKey.sign(userOpHash).serialized;
    const peerSigs: string[] = [];
    for (const p of sortedPeers) {
      const peerAddress: string = await stack.factory.getFunction('getAddress')(p.wallet.address);
      const sig = await p.wallet.signTypedData(
        { name: 'Cofferdam Contribution', version: '1', chainId, verifyingContract: peerAddress },
        CONTRIBUTION_TYPES,
        { userOpHash, lead: leadAddress, token: usdcAddress, recipient, amount: p.amount },
      );
      peerSigs.push(sig);
    }

    const op = { ...unsigned, signature: ethers.concat(['0x02', leadSig, ...peerSigs]) };
    return { op, userOpHash, leadAddress, total, verificationGasLimit, callGasLimit, preVerificationGas, pmVerGas };
  }

  it('benchmarks 1, 2 (50+25=75), 8, 9, 16, and 33 lazy real-USDC sources with L1 data fees', async function () {
    const stack = await setupStack();
    const announcerIface = new ethers.Interface(ANNOUNCER_ABI);
    const epIface = new ethers.Interface(EP_ABI);
    const latest = await ethers.provider.getBlock('latest');
    const expiry = BigInt(latest!.timestamp + 3600);
    const rows: Record<string, unknown>[] = [];

    for (const count of [1, 2, 8, 9, 16, 33]) {
      const recipient = ethers.Wallet.createRandom().address;
      const lead = ethers.Wallet.createRandom();
      const leadAddr: string = await stack.factory.getFunction('getAddress')(lead.address);
      const peers: { wallet: HDNodeWallet; addr: string; funded: bigint; amount: bigint }[] = [];

      const leadFunded = count === 2 ? 50_000_000n : 10_000_000n;
      const leadSpend = count === 2 ? 50_000_000n : 10_000_000n;
      await stack.dealCircleUsdc(leadAddr, leadFunded);

      for (let i = 1; i < count; i++) {
        const w = ethers.Wallet.createRandom();
        const addr: string = await stack.factory.getFunction('getAddress')(w.address);
        const funded = count === 2 ? 50_000_000n : 10_000_000n;
        const amount = count === 2 ? 25_000_000n : 10_000_000n;
        await stack.dealCircleUsdc(addr, funded);
        peers.push({ wallet: w, addr, funded, amount });
      }

      const built = await buildSignedPaymentOp({
        stack,
        lead,
        leadAmount: leadSpend,
        peers: peers.map((p) => ({ wallet: p.wallet, amount: p.amount })),
        recipient,
        validUntil: expiry,
      });

      const handleOpsData = epIface.encodeFunctionData('handleOps', [[built.op], stack.relayer.address]);
      const unsignedTx = ethers.Transaction.from({
        type: 2,
        chainId,
        nonce: 0,
        maxPriorityFeePerGas: SAMPLE_FEE_50_MWEI,
        maxFeePerGas: SAMPLE_FEE_50_MWEI,
        gasLimit: built.verificationGasLimit + built.callGasLimit + built.preVerificationGas + built.pmVerGas,
        to: EP,
        value: 0n,
        data: handleOpsData,
      }).unsignedSerialized;
      const l1DataFeeWei: bigint = await stack.oracle.getL1Fee(unsignedTx);

      const tx = await stack.entryPoint.handleOps([built.op], stack.relayer.address);
      const receipt = await tx.wait();
      const minedBlock = await ethers.provider.getBlock(receipt!.blockNumber);
      const baseFeeWei = minedBlock?.baseFeePerGas ?? 0n;

      const uoEv = receipt!.logs
        .filter((l: { address: string }) => l.address.toLowerCase() === EP.toLowerCase())
        .map((l: { topics: string[]; data: string }) => {
          try {
            return epIface.parseLog(l);
          } catch {
            return null;
          }
        })
        .find((p: LogDescription | null) => p?.name === 'UserOperationEvent');
      expect(uoEv?.args.success, `count=${count} UserOperationEvent.success`).to.equal(true);
      expect(uoEv?.args.userOpHash).to.equal(built.userOpHash);

      const anns = receipt!.logs
        .filter((l: { address: string }) => l.address.toLowerCase() === ERC5564_ANNOUNCER_SINGLETON.toLowerCase())
        .map((l: { topics: string[]; data: string }) => announcerIface.parseLog(l))
        .filter((p: LogDescription | null) => p?.name === 'Announcement');
      expect(anns, `count=${count} announcements`).to.have.length(1);

      expect(await stack.usdc.balanceOf(recipient)).to.equal(built.total);
      expect(await stack.usdc.balanceOf(leadAddr)).to.equal(leadFunded - leadSpend);
      for (const p of peers) {
        expect(await stack.usdc.balanceOf(p.addr)).to.equal(p.funded - p.amount);
      }

      const prefundAt50Mwei =
        (built.verificationGasLimit + built.callGasLimit + built.preVerificationGas + built.pmVerGas) * SAMPLE_FEE_50_MWEI;
      const row = {
        chainId: Number(chainId),
        forkBlock,
        sources: count,
        l2GasUsed: Number(receipt!.gasUsed),
        actualGasUsed: Number(uoEv!.args.actualGasUsed),
        actualGasCostWei: uoEv!.args.actualGasCost.toString(),
        txBytes: (unsignedTx.length - 2) / 2,
        baseFeeWei: baseFeeWei.toString(),
        l1DataFeeWei: l1DataFeeWei.toString(),
        fitsDefault5MGasPolicy:
          built.verificationGasLimit <= RELAY_DEFAULT_MAX_PHASE_GAS &&
          built.callGasLimit <= RELAY_DEFAULT_MAX_PHASE_GAS,
        fits2FinneyPrefundAt50Mwei: prefundAt50Mwei <= RELAY_DEFAULT_MAX_PREFUND,
      };
      rows.push(row);
    }

    console.log(`OT2_DUAL_FORK_BENCHMARK=${JSON.stringify(rows)}`);
    expect(rows).to.have.length(6);
  });

  it('enforces atomic rollback on first-peer, last-peer, bad-metadata, expired AA22, and duplicate AA25 retry', async function () {
    const stack = await setupStack();
    const epIface = new ethers.Interface(EP_ABI);
    const announcerIface = new ethers.Interface(ANNOUNCER_ABI);
    const nowTs = (await ethers.provider.getBlock('latest'))!.timestamp;
    const expiry = BigInt(nowTs + 3600);

    const parseOutcome = (receipt: { logs: { address: string; topics: string[]; data: string }[] }) => {
      const uoEv = receipt.logs
        .filter((l) => l.address.toLowerCase() === EP.toLowerCase())
        .map((l) => {
          try {
            return epIface.parseLog(l);
          } catch {
            return null;
          }
        })
        .find((p) => p?.name === 'UserOperationEvent');
      const anns = receipt.logs
        .filter((l) => l.address.toLowerCase() === ERC5564_ANNOUNCER_SINGLETON.toLowerCase())
        .map((l) => announcerIface.parseLog(l))
        .filter((p) => p?.name === 'Announcement');
      return { success: Boolean(uoEv?.args.success), announcements: anns.length };
    };

    // 1. First peer short by 1 micro-USDC -> atomic rollback, zero movement, zero announcement
    {
      const recipient = ethers.Wallet.createRandom().address;
      const lead = ethers.Wallet.createRandom();
      const peer = ethers.Wallet.createRandom();
      const leadAddr: string = await stack.factory.getFunction('getAddress')(lead.address);
      const peerAddr: string = await stack.factory.getFunction('getAddress')(peer.address);
      await stack.dealCircleUsdc(leadAddr, 50_000_000n);
      await stack.dealCircleUsdc(peerAddr, 24_999_999n); // short by 1
      const built = await buildSignedPaymentOp({
        stack,
        lead,
        leadAmount: 50_000_000n,
        peers: [{ wallet: peer, amount: 25_000_000n }],
        recipient,
        validUntil: expiry,
      });
      const receipt = await (await stack.entryPoint.handleOps([built.op], stack.relayer.address)).wait();
      expect(parseOutcome(receipt!)).to.deep.equal({ success: false, announcements: 0 });
      expect(await stack.usdc.balanceOf(recipient)).to.equal(0n);
      expect(await stack.usdc.balanceOf(leadAddr)).to.equal(50_000_000n);
      expect(await stack.usdc.balanceOf(peerAddr)).to.equal(24_999_999n);
    }

    // 2. Last peer (4th peer in a 5-source payment) short by 1 after peers 0..2 transferred -> full rollback
    {
      const recipient = ethers.Wallet.createRandom().address;
      const lead = ethers.Wallet.createRandom();
      const leadAddr: string = await stack.factory.getFunction('getAddress')(lead.address);
      await stack.dealCircleUsdc(leadAddr, 10_000_000n);
      const rawPeers = Array.from({ length: 4 }, () => ethers.Wallet.createRandom()).sort((a, b) =>
        BigInt(a.address) < BigInt(b.address) ? -1 : 1,
      );
      const peerAddrs: string[] = [];
      for (let i = 0; i < rawPeers.length; i++) {
        const addr: string = await stack.factory.getFunction('getAddress')(rawPeers[i]!.address);
        peerAddrs.push(addr);
        await stack.dealCircleUsdc(addr, i === rawPeers.length - 1 ? 9_999_999n : 10_000_000n);
      }
      const built = await buildSignedPaymentOp({
        stack,
        lead,
        leadAmount: 10_000_000n,
        peers: rawPeers.map((w) => ({ wallet: w, amount: 10_000_000n })),
        recipient,
        validUntil: expiry,
      });
      const receipt = await (await stack.entryPoint.handleOps([built.op], stack.relayer.address)).wait();
      expect(parseOutcome(receipt!)).to.deep.equal({ success: false, announcements: 0 });
      expect(await stack.usdc.balanceOf(recipient)).to.equal(0n);
      expect(await stack.usdc.balanceOf(leadAddr)).to.equal(10_000_000n);
      for (let i = 0; i < peerAddrs.length; i++) {
        expect(await stack.usdc.balanceOf(peerAddrs[i]!)).to.equal(i === peerAddrs.length - 1 ? 9_999_999n : 10_000_000n);
      }
    }

    // 3. Invalid 2-byte announcement metadata -> rejected (InvalidAnnouncementMetadata), zero token movement
    {
      const recipient = ethers.Wallet.createRandom().address;
      const lead = ethers.Wallet.createRandom();
      const leadAddr: string = await stack.factory.getFunction('getAddress')(lead.address);
      await stack.dealCircleUsdc(leadAddr, 10_000_000n);
      const built = await buildSignedPaymentOp({
        stack,
        lead,
        leadAmount: 10_000_000n,
        peers: [],
        recipient,
        validUntil: expiry,
        metadata: '0x0102', // forbidden under Option A (must be 1B or 57B)
      });
      const receipt = await (await stack.entryPoint.handleOps([built.op], stack.relayer.address)).wait();
      expect(parseOutcome(receipt!)).to.deep.equal({ success: false, announcements: 0 });
      expect(await stack.usdc.balanceOf(recipient)).to.equal(0n);
      expect(await stack.usdc.balanceOf(leadAddr)).to.equal(10_000_000n);
    }

    // 4. Expired validUntil -> rejected in validation (AA22) before execution
    {
      const recipient = ethers.Wallet.createRandom().address;
      const lead = ethers.Wallet.createRandom();
      const leadAddr: string = await stack.factory.getFunction('getAddress')(lead.address);
      await stack.dealCircleUsdc(leadAddr, 10_000_000n);
      const built = await buildSignedPaymentOp({
        stack,
        lead,
        leadAmount: 10_000_000n,
        peers: [],
        recipient,
        validUntil: BigInt(nowTs - 10),
      });
      let errMsg = '';
      try {
        await stack.entryPoint.handleOps.staticCall([built.op], stack.relayer.address);
      } catch (e) {
        errMsg = (e as Error).message || String(e);
      }
      expect(errMsg).to.match(/AA22/);
      expect(await stack.usdc.balanceOf(recipient)).to.equal(0n);
    }

    // 5. Duplicate submission / pending retry -> second send reverts AA25, total credited stays 75 USDC
    {
      const recipient = ethers.Wallet.createRandom().address;
      const lead = ethers.Wallet.createRandom();
      const peer = ethers.Wallet.createRandom();
      const leadAddr: string = await stack.factory.getFunction('getAddress')(lead.address);
      const peerAddr: string = await stack.factory.getFunction('getAddress')(peer.address);
      await stack.dealCircleUsdc(leadAddr, 100_000_000n);
      await stack.dealCircleUsdc(peerAddr, 100_000_000n);
      const built = await buildSignedPaymentOp({
        stack,
        lead,
        leadAmount: 50_000_000n,
        peers: [{ wallet: peer, amount: 25_000_000n }],
        recipient,
        validUntil: expiry,
      });
      const firstReceipt = await (await stack.entryPoint.handleOps([built.op], stack.relayer.address)).wait();
      expect(parseOutcome(firstReceipt!)).to.deep.equal({ success: true, announcements: 1 });
      expect(await stack.usdc.balanceOf(recipient)).to.equal(75_000_000n);

      let dupErr = '';
      try {
        await stack.entryPoint.handleOps.staticCall([built.op], stack.relayer.address);
      } catch (e) {
        dupErr = (e as Error).message || String(e);
      }
      expect(dupErr).to.match(/AA25/);
      expect(await stack.usdc.balanceOf(recipient)).to.equal(75_000_000n);
    }
  });
});
