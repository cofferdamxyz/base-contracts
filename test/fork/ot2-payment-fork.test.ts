import { expect } from 'chai';
import { ethers, network } from 'hardhat';
import type { LogDescription } from 'ethers';
import { p256 } from '@noble/curves/p256';

import { ENTRYPOINTS, SENDER_CREATOR_V09, entryPointRefusal } from '../../scripts/lib/entryPoint';

const EP = ENTRYPOINTS['v0.9'].address;
const ANNOUNCER = '0x55649E01B5Df198D18D95b5cc5051630cfD45564';
const EP_ABI = [
  'function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address beneficiary)',
  'function getUserOpHash((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) op) view returns (bytes32)',
  'function getNonce(address sender, uint192 key) view returns (uint256)',
  'function senderCreator() view returns (address)',
  'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)',
];
const pack128 = (hi: bigint, lo: bigint) => ethers.toBeHex((hi << 128n) | lo, 32);
const transferAmount = 75_000_000n;
type Wallet = ReturnType<typeof ethers.Wallet.createRandom>;

describe('OT2 one-operation settlement and OZ Paymaster on a pinned Base Sepolia fork', function () {
  this.timeout(600_000);

  before(async function () {
    if (process.env.OT2_FORK !== '1') this.skip();
    if (network.name !== 'rehearsalFork' || (await ethers.provider.getNetwork()).chainId !== 84532n) {
      throw new Error('OT2_FORK requires an isolated Base Sepolia rehearsalFork');
    }
    expect(entryPointRefusal(ENTRYPOINTS['v0.9'], 84532n, await ethers.provider.getCode(EP))).to.equal(null);
  });

  async function setup(realAnnouncer = false) {
    const [owner, , outsider, relayer, recipient] = await ethers.getSigners();
    expect(await ethers.provider.getCode(relayer.address)).to.equal('0x');
    const token = await (await ethers.getContractFactory('MockToken')).deploy('Mock USD Coin', 'USDC', 6);
    const announcer = await (await ethers.getContractFactory('MockOT2Announcer')).deploy();
    if (realAnnouncer) expect(await ethers.provider.getCode(ANNOUNCER)).to.not.equal('0x');
    const factory = await (await ethers.getContractFactory('CofferdamOT2AccountFactory')).deploy(
      EP, await token.getAddress(), realAnnouncer ? ANNOUNCER : await announcer.getAddress(),
    );
    const paymaster = await (await ethers.getContractFactory('CofferdamOT2Paymaster')).deploy(
      await factory.getAddress(), owner.address, relayer.address, ethers.parseEther('0.01'),
    );
    await owner.sendTransaction({ to: await paymaster.getAddress(), value: ethers.parseEther('0.1') });
    const entryPoint = new ethers.Contract(EP, EP_ABI, relayer);
    expect(await entryPoint.senderCreator()).to.equal(SENDER_CREATOR_V09);
    return { owner, outsider, relayer, recipient, token, announcer, factory, paymaster, entryPoint };
  }

  async function signedPayment(
    s: Awaited<ReturnType<typeof setup>>,
    lead: Wallet,
    peers: { signer: Wallet; amount: bigint }[],
    opts: { leadAmount?: bigint; total?: bigint; announce?: boolean; metadata?: string; expiry?: bigint; paymaster?: string } = {},
  ) {
    const leadAddress: string = await s.factory.getFunction('getAddress')(lead.address);
    const sorted = [...peers].sort((a, b) => a.signer.address.toLowerCase().localeCompare(b.signer.address.toLowerCase()));
    const Account = await ethers.getContractFactory('CofferdamOT2Account');
    const leadAmount = opts.leadAmount ?? 50_000_000n;
    const total = opts.total ?? transferAmount;
    const ephemeral = opts.announce ? ethers.Wallet.createRandom().signingKey.compressedPublicKey : '0x';
    const metadata = opts.metadata ?? (opts.announce
      ? ethers.solidityPacked(['uint8', 'bytes4', 'address', 'uint256'], [0x01, '0xa9059cbb', await s.token.getAddress(), total])
      : '0x');
    const fields = ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'address', 'uint256', 'uint256', 'uint48', 'tuple(address signer,uint256 amount)[]', 'bytes', 'bytes'],
      [await s.token.getAddress(), s.recipient.address, total, leadAmount,
        opts.expiry ?? BigInt((await ethers.provider.getBlock('latest'))!.timestamp + 3600),
        sorted.map((p) => [p.signer.address, p.amount]), ephemeral, metadata],
    );
    const callData = ethers.concat([Account.interface.getFunction('executeUserOp')!.selector, fields]);
    const initCode = (await ethers.provider.getCode(leadAddress)) === '0x'
      ? ethers.concat([await s.factory.getAddress(), s.factory.interface.encodeFunctionData('createAccount', [lead.address])])
      : '0x';
    const fee = ethers.parseUnits('0.05', 'gwei');
    const op = {
      sender: leadAddress,
      nonce: await s.entryPoint.getNonce(leadAddress, 0),
      initCode,
      callData,
      accountGasLimits: pack128(6_000_000n, 7_000_000n),
      preVerificationGas: 90_000n,
      gasFees: pack128(fee, fee),
      paymasterAndData: ethers.concat([opts.paymaster ?? await s.paymaster.getAddress(), ethers.toBeHex(150_000n, 16), ethers.toBeHex(0n, 16)]),
      signature: '0x',
    };
    const hash: string = await s.entryPoint.getUserOpHash(op);
    const primary = lead.signingKey.sign(hash);
    const peerSignatures = await Promise.all(sorted.map(async (p) => {
      const peerAddress: string = await s.factory.getFunction('getAddress')(p.signer.address);
      return p.signer.signTypedData(
        { name: 'Cofferdam Contribution', version: '1', chainId: 84532, verifyingContract: peerAddress },
        { Contribution: [
          { name: 'userOpHash', type: 'bytes32' },
          { name: 'lead', type: 'address' },
          { name: 'token', type: 'address' },
          { name: 'recipient', type: 'address' },
          { name: 'amount', type: 'uint256' },
        ] },
        { userOpHash: hash, lead: leadAddress, token: await s.token.getAddress(), recipient: s.recipient.address, amount: p.amount },
      );
    }));
    op.signature = ethers.concat(['0x02', primary.r, primary.s, ethers.toBeHex(primary.v, 1), ...peerSignatures]);
    return { op, hash, leadAddress, peers: sorted, Account };
  }

  async function send(s: Awaited<ReturnType<typeof setup>>, op: unknown) {
    const receipt = await (await s.entryPoint.handleOps([op], s.relayer.address, { gasLimit: 16_000_000 })).wait();
    const events: LogDescription[] = receipt!.logs
      .filter((log: { address: string }) => log.address.toLowerCase() === EP.toLowerCase())
      .map((log: { topics: string[]; data: string }) => s.entryPoint.interface.parseLog(log))
      .filter((log: LogDescription | null): log is LogDescription => log !== null);
    const event = events.find((log) => log.name === 'UserOperationEvent');
    expect(event, 'UserOperationEvent').not.to.equal(undefined);
    return { receipt, event: event! };
  }

  async function fund(
    s: Awaited<ReturnType<typeof setup>>,
    lead: Wallet,
    peers: { signer: Wallet; amount: bigint }[],
    leadBalance: bigint = 50_000_000n,
  ) {
    const leadAddress: string = await s.factory.getFunction('getAddress')(lead.address);
    await s.token.mint(leadAddress, leadBalance);
    for (const p of peers) {
      const peerAddress: string = await s.factory.getFunction('getAddress')(p.signer.address);
      await s.token.mint(peerAddress, 50_000_000n);
    }
  }

  it('preserves the independently checked payment encoding and contribution digest vectors', async function () {
    const a = (digit: string) => `0x${digit.repeat(40)}`;
    const Account = await ethers.getContractFactory('CofferdamOT2Account');
    const selector = Account.interface.getFunction('executeUserOp')!.selector;
    expect(selector).to.equal('0x8dd7712f');
    const fields = ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'address', 'uint256', 'uint256', 'uint48', 'tuple(address signer,uint256 amount)[]', 'bytes', 'bytes'],
      [a('1'), a('2'), 75_000_000n, 50_000_000n, 2_000_000_000n, [[a('3'), 25_000_000n]], '0x', '0x'],
    );
    expect(ethers.keccak256(ethers.concat([selector, fields]))).to.equal(
      '0x50b709ecb1a1a84a5deda809273617068c0b1df369660fab55f0328ce10b3f2d',
    );
    expect(ethers.TypedDataEncoder.hash(
      { name: 'Cofferdam Contribution', version: '1', chainId: 84532, verifyingContract: a('4') },
      { Contribution: [
        { name: 'userOpHash', type: 'bytes32' }, { name: 'lead', type: 'address' },
        { name: 'token', type: 'address' }, { name: 'recipient', type: 'address' },
        { name: 'amount', type: 'uint256' },
      ] },
      { userOpHash: `0x${'aa'.repeat(32)}`, lead: a('5'), token: a('1'), recipient: a('2'), amount: 25_000_000n },
    )).to.equal('0xa6d74fe43eaf694ae57f6f08c43d0769c819ca8cd079a9fbbf4a453d8936246f');
  });

  it('moves 50+25 directly from two independent clones and announces once', async function () {
    const s = await setup();
    const lead = ethers.Wallet.createRandom();
    const peer = ethers.Wallet.createRandom();
    const { op, leadAddress, peers } = await signedPayment(s, lead, [{ signer: peer, amount: 25_000_000n }], { announce: true });
    await fund(s, lead, [{ signer: peer, amount: 25_000_000n }]);
    const peerAddress = await s.factory.getFunction('getAddress')(peer.address);
    expect(await s.paymaster.isOT2Account(leadAddress)).to.equal(false);
    const { event, receipt } = await send(s, op);
    expect(event.args.success).to.equal(true);
    expect(event.args.paymaster).to.equal(await s.paymaster.getAddress());
    expect(await s.token.balanceOf(leadAddress)).to.equal(0n);
    expect(await s.token.balanceOf(peerAddress)).to.equal(25_000_000n);
    expect(await s.token.balanceOf(s.recipient.address)).to.equal(transferAmount);
    expect(await s.paymaster.isOT2Account(leadAddress)).to.equal(true);
    expect(await s.paymaster.isOT2Account(peerAddress)).to.equal(true);
    const deployedLead = await ethers.getContractAt('CofferdamOT2Account', leadAddress);
    const deployedPeer = await ethers.getContractAt('CofferdamOT2Account', peerAddress);
    expect((await deployedPeer.eip712Domain()).verifyingContract).to.equal(peerAddress);
    expect((await deployedLead.eip712Domain()).verifyingContract).to.equal(leadAddress);
    const statement = ethers.id('external ERC-1271 statement');
    expect(await deployedPeer.isValidSignature(statement, peer.signingKey.sign(statement).serialized)).to.equal('0x1626ba7e');
    await expect(deployedPeer.contribute(s.recipient.address, 1, '0x')).to.be.revertedWithCustomError(
      deployedPeer, 'InvalidPaymentContext',
    );
    expect(peers).to.have.length(1);
    const announce = receipt!.logs
      .filter((log: { address: string }) => log.address.toLowerCase() === (s.announcer.target as string).toLowerCase())
      .map((log: { topics: string[]; data: string }) => s.announcer.interface.parseLog(log))
      .filter((log: LogDescription | null): log is LogDescription => log !== null);
    expect(announce).to.have.length(1);
    expect(announce[0].args.stealthAddress).to.equal(s.recipient.address);
    if (process.env.OT2_GAS === '1') console.log(`OT2 two-source sponsored gas ${receipt!.gasUsed}`);
  });

  it('uses the same payment path with no peers and no announcement', async function () {
    const s = await setup();
    const lead = ethers.Wallet.createRandom();
    const { op, leadAddress } = await signedPayment(s, lead, [], { leadAmount: transferAmount });
    await fund(s, lead, [], transferAmount);
    const { event, receipt } = await send(s, op);
    expect(event.args.success).to.equal(true);
    expect(await s.token.balanceOf(leadAddress)).to.equal(0n);
    expect(await s.token.balanceOf(s.recipient.address)).to.equal(transferAmount);
    expect(receipt!.logs.filter((log: { address: string }) => log.address.toLowerCase() === (s.announcer.target as string).toLowerCase())).to.have.length(0);
    if (process.env.OT2_GAS === '1') console.log(`OT2 one-source sponsored gas ${receipt!.gasUsed}`);
  });

  it('announces a settled payment through the actual ERC-5564 announcer on Base Sepolia', async function () {
    const s = await setup(true);
    const lead = ethers.Wallet.createRandom();
    const { op, leadAddress } = await signedPayment(s, lead, [], { leadAmount: transferAmount, announce: true });
    await fund(s, lead, [], transferAmount);
    const { event, receipt } = await send(s, op);
    expect(event.args.success).to.equal(true);
    expect(await s.token.balanceOf(leadAddress)).to.equal(0n);
    const announcement = receipt!.logs
      .filter((log: { address: string }) => log.address.toLowerCase() === ANNOUNCER.toLowerCase())
      .map((log: { topics: string[]; data: string }) => s.announcer.interface.parseLog(log));
    expect(announcement).to.have.length(1);
    expect(announcement[0]!.args.stealthAddress).to.equal(s.recipient.address);
    expect(announcement[0]!.args.caller).to.equal(leadAddress);

    // 1-byte viewTag-only metadata also succeeds on the real ERC-5564 announcer,
    // while spoofed 57-byte metadata (wrong amount) reverts with no token debit.
    const lead2 = ethers.Wallet.createRandom();
    const { op: op1B, leadAddress: lead2Address } = await signedPayment(s, lead2, [], {
      leadAmount: transferAmount, announce: true, metadata: '0x01',
    });
    await fund(s, lead2, [], transferAmount);
    expect((await send(s, op1B)).event.args.success).to.equal(true);
    expect(await s.token.balanceOf(lead2Address)).to.equal(0n);

    const lead3 = ethers.Wallet.createRandom();
    const spoofed = ethers.solidityPacked(['uint8', 'bytes4', 'address', 'uint256'], [0x01, '0xa9059cbb', await s.token.getAddress(), 1n]);
    const { op: opSpoof, leadAddress: lead3Address } = await signedPayment(s, lead3, [], {
      leadAmount: transferAmount, announce: true, metadata: spoofed,
    });
    await fund(s, lead3, [], transferAmount);
    expect((await send(s, opSpoof)).event.args.success).to.equal(false);
    expect(await s.token.balanceOf(lead3Address)).to.equal(transferAmount);
  });

  it('rolls back when a peer lacks the signed amount', async function () {
    const s = await setup();
    const lead = ethers.Wallet.createRandom();
    const peer = ethers.Wallet.createRandom();
    const { op, leadAddress } = await signedPayment(s, lead, [{ signer: peer, amount: 25_000_000n }]);
    const peerAddress = await s.factory.getFunction('getAddress')(peer.address);
    await s.token.mint(leadAddress, 50_000_000n);
    await s.token.mint(peerAddress, 24_000_000n);
    const { event } = await send(s, op);
    expect(event.args.success).to.equal(false);
    expect(await s.token.balanceOf(leadAddress)).to.equal(50_000_000n);
    expect(await s.token.balanceOf(peerAddress)).to.equal(24_000_000n);
    expect(await s.token.balanceOf(s.recipient.address)).to.equal(0n);
  });

  it('rolls back every debit and announcement on a failed last step', async function () {
    const s = await setup();
    const lead = ethers.Wallet.createRandom();
    const peer = ethers.Wallet.createRandom();
    const { op, leadAddress } = await signedPayment(s, lead, [{ signer: peer, amount: 25_000_000n }], { announce: true });
    const peerAddress = await s.factory.getFunction('getAddress')(peer.address);
    await fund(s, lead, [{ signer: peer, amount: 25_000_000n }]);
    await s.announcer.setReject(true);
    const { event, receipt } = await send(s, op);
    expect(event.args.success).to.equal(false);
    expect(await s.token.balanceOf(leadAddress)).to.equal(50_000_000n);
    expect(await s.token.balanceOf(peerAddress)).to.equal(50_000_000n);
    expect(await s.token.balanceOf(s.recipient.address)).to.equal(0n);
    expect(receipt!.logs.filter((log: { address: string }) => log.address.toLowerCase() === (s.announcer.target as string).toLowerCase())).to.have.length(0);
    // EntryPoint deployment and nonce can survive a failed execution.
    expect(await s.entryPoint.getNonce(leadAddress, 0)).to.equal(1n);
  });

  it('cannot replay a settled plan or change the signed recipient', async function () {
    const s = await setup();
    const lead = ethers.Wallet.createRandom();
    const { op, leadAddress } = await signedPayment(s, lead, [], { leadAmount: transferAmount });
    await fund(s, lead, [], 2n * transferAmount);
    const { event } = await send(s, op);
    expect(event.args.success).to.equal(true);
    await expect(s.entryPoint.handleOps.staticCall([op], s.relayer.address, { gasLimit: 16_000_000 })).to.be.reverted;
    const changed = { ...op, nonce: 1n, callData: ethers.concat([
      ethers.dataSlice(op.callData, 0, 4),
      ethers.AbiCoder.defaultAbiCoder().encode(
        ['address', 'address', 'uint256', 'uint256', 'uint48', 'tuple(address signer,uint256 amount)[]', 'bytes', 'bytes'],
        [await s.token.getAddress(), s.outsider.address, transferAmount, transferAmount,
          BigInt((await ethers.provider.getBlock('latest'))!.timestamp + 3600), [], '0x', '0x'],
      ),
    ]) };
    await expect(s.entryPoint.handleOps.staticCall([changed], s.relayer.address, { gasLimit: 16_000_000 })).to.be.reverted;
    expect(await s.token.balanceOf(leadAddress)).to.equal(transferAmount);
    expect(await s.token.balanceOf(s.recipient.address)).to.equal(transferAmount);
    expect(await s.token.balanceOf(s.outsider.address)).to.equal(0n);
  });

  it('rejects a forged contribution without touching either funded source', async function () {
    const s = await setup();
    const lead = ethers.Wallet.createRandom();
    const peer = ethers.Wallet.createRandom();
    const { op, leadAddress } = await signedPayment(s, lead, [{ signer: peer, amount: 25_000_000n }]);
    await fund(s, lead, [{ signer: peer, amount: 25_000_000n }]);
    const peerAddress = await s.factory.getFunction('getAddress')(peer.address);
    const forged = ethers.Wallet.createRandom().signingKey.sign(ethers.id('not the payment'));
    op.signature = ethers.concat([ethers.dataSlice(op.signature, 0, 66), forged.serialized]);
    const { event } = await send(s, op);
    expect(event.args.success).to.equal(false);
    expect(await s.token.balanceOf(leadAddress)).to.equal(50_000_000n);
    expect(await s.token.balanceOf(peerAddress)).to.equal(50_000_000n);
    expect(await s.token.balanceOf(s.recipient.address)).to.equal(0n);
  });

  it('rejects a contribution signed for a different chain', async function () {
    const s = await setup();
    const lead = ethers.Wallet.createRandom();
    const peer = ethers.Wallet.createRandom();
    const { op, hash, leadAddress } = await signedPayment(s, lead, [{ signer: peer, amount: 25_000_000n }]);
    const peerAddress = await s.factory.getFunction('getAddress')(peer.address);
    const wrongChain = await peer.signTypedData(
      { name: 'Cofferdam Contribution', version: '1', chainId: 8453, verifyingContract: peerAddress },
      { Contribution: [
        { name: 'userOpHash', type: 'bytes32' }, { name: 'lead', type: 'address' },
        { name: 'token', type: 'address' }, { name: 'recipient', type: 'address' },
        { name: 'amount', type: 'uint256' },
      ] },
      { userOpHash: hash, lead: leadAddress, token: await s.token.getAddress(), recipient: s.recipient.address, amount: 25_000_000n },
    );
    op.signature = ethers.concat([ethers.dataSlice(op.signature, 0, 66), wrongChain]);
    await fund(s, lead, [{ signer: peer, amount: 25_000_000n }]);
    const { event } = await send(s, op);
    expect(event.args.success).to.equal(false);
    expect(await s.token.balanceOf(leadAddress)).to.equal(50_000_000n);
    expect(await s.token.balanceOf(peerAddress)).to.equal(50_000_000n);
  });

  it('rejects duplicate peers, an incorrect total and expired plans before any debit', async function () {
    const s = await setup();
    for (const option of ['duplicate', 'total', 'expiry'] as const) {
      const lead = ethers.Wallet.createRandom();
      const peer = ethers.Wallet.createRandom();
      const parts = option === 'duplicate'
        ? [{ signer: peer, amount: 10_000_000n }, { signer: peer, amount: 15_000_000n }]
        : [{ signer: peer, amount: 25_000_000n }];
      const opts = option === 'total' ? { total: 74_000_000n }
        : option === 'expiry' ? { expiry: BigInt((await ethers.provider.getBlock('latest'))!.timestamp) } : {};
      const { op, leadAddress } = await signedPayment(s, lead, parts, opts);
      await fund(s, lead, [{ signer: peer, amount: 25_000_000n }]);
      if (option === 'expiry') {
        // EntryPoint v0.9 rejects expired payment ops in validation (AA22),
        // without deploying the counterfactual lead, burning its nonce or charging the paymaster.
        await expect(s.entryPoint.handleOps([op], s.relayer.address, { gasLimit: 16_000_000 })).to.be.reverted;
        expect(await s.entryPoint.getNonce(leadAddress, 0)).to.equal(0n);
        expect(await ethers.provider.getCode(leadAddress)).to.equal('0x');
      } else {
        const { event } = await send(s, op);
        expect(event.args.success, option).to.equal(false);
      }
      expect(await s.token.balanceOf(leadAddress)).to.equal(50_000_000n);
      expect(await s.token.balanceOf(s.recipient.address)).to.equal(0n);
    }
  });

  it('settles nine distinct sources inside one operation, not nine UserOperations', async function () {
    const s = await setup();
    const lead = ethers.Wallet.createRandom();
    const peers = Array.from({ length: 8 }, (_, index) => ({
      signer: ethers.Wallet.createRandom(),
      amount: index === 7 ? 4_000_000n : 3_000_000n,
    }));
    const { op, leadAddress } = await signedPayment(s, lead, peers);
    await fund(s, lead, peers);
    const { event, receipt } = await send(s, op);
    expect(event.args.success).to.equal(true);
    expect(await s.token.balanceOf(leadAddress)).to.equal(0n);
    expect(await s.token.balanceOf(s.recipient.address)).to.equal(transferAmount);
    if (process.env.OT2_GAS === '1') console.log(`OT2 nine-source sponsored gas ${receipt!.gasUsed}`);
  });

  it('measures 16 and 33 sources against the outer transaction limit on this fork', async function () {
    for (const peerCount of [15, 32]) {
      const s = await setup();
      const lead = ethers.Wallet.createRandom();
      const perPeer = 25_000_000n / BigInt(peerCount);
      const peers = Array.from({ length: peerCount }, (_, index) => ({
        signer: ethers.Wallet.createRandom(),
        amount: index === peerCount - 1 ? 25_000_000n - perPeer * BigInt(peerCount - 1) : perPeer,
      }));
      const { op } = await signedPayment(s, lead, peers);
      await fund(s, lead, peers);
      const { event, receipt } = await send(s, op);
      expect(event.args.success, `${peerCount + 1} sources`).to.equal(true);
      expect(await s.token.balanceOf(s.recipient.address)).to.equal(transferAmount);
      expect(receipt!.gasUsed).to.be.lessThan(16_777_216n);
      if (process.env.OT2_GAS === '1') console.log(`OT2 ${peerCount + 1}-source sponsored gas ${receipt!.gasUsed}`);
    }
  });

  it('accepts a previously deployed peer in the same signed plan', async function () {
    const s = await setup();
    const lead = ethers.Wallet.createRandom();
    const peer = ethers.Wallet.createRandom();
    await s.factory.createAccount(peer.address);
    const { op, leadAddress } = await signedPayment(s, lead, [{ signer: peer, amount: 25_000_000n }]);
    await fund(s, lead, [{ signer: peer, amount: 25_000_000n }]);
    const { event } = await send(s, op);
    expect(event.args.success).to.equal(true);
    expect(await s.token.balanceOf(leadAddress)).to.equal(0n);
    expect(await s.token.balanceOf(s.recipient.address)).to.equal(transferAmount);
  });

  it('keeps the paymaster private, capped and restricted to its own generation', async function () {
    const s = await setup();
    const oldFactory = await (await ethers.getContractFactory('CofferdamOneTimeAccountFactory')).deploy(EP);
    const oldSigner = ethers.Wallet.createRandom();
    await oldFactory.createAccount(oldSigner.address);
    const oldAddress = await oldFactory.getFunction('getAddress')(oldSigner.address);
    expect(await s.paymaster.isOT2Account(oldAddress)).to.equal(false);
    await expect(s.paymaster.connect(s.outsider).getFunction('setPaused')(true)).to.be.reverted;
    await expect(s.paymaster.connect(s.outsider).getFunction('withdrawTo')(s.outsider.address, 1)).to.be.reverted;
    await expect(s.paymaster.validatePaymasterUserOp(
      { sender: oldAddress, nonce: 0, initCode: '0x', callData: '0x',
        accountGasLimits: ethers.ZeroHash, preVerificationGas: 0, gasFees: ethers.ZeroHash,
        paymasterAndData: '0x', signature: '0x' },
      ethers.ZeroHash, 1,
    )).to.be.revertedWithCustomError(s.paymaster, 'PaymasterUnauthorized');
    await expect(s.paymaster.setRelayer(s.owner.address)).to.be.revertedWithCustomError(s.paymaster, 'InvalidRelayer');
    await expect(s.paymaster.transferOwnership(s.relayer.address)).to.be.revertedWithCustomError(s.paymaster, 'InvalidRelayer');
    await expect(s.paymaster.setRelayer(await s.factory.getAddress())).to.be.revertedWithCustomError(s.paymaster, 'InvalidRelayer');
    await expect(s.paymaster.setMaxCostPerOp(ethers.parseEther('0.011'))).to.be.revertedWithCustomError(s.paymaster, 'CostCeilingExceeded');
    await expect(s.paymaster.renounceOwnership()).to.be.revertedWithCustomError(s.paymaster, 'RenounceDisabled');
    await (await s.paymaster.setPaused(true)).wait();
    expect(await s.paymaster.paused()).to.equal(true);
    await (await s.paymaster.setPaused(false)).wait();
    await (await s.paymaster.setMaxCostPerOp(1n)).wait();
    const lead = ethers.Wallet.createRandom();
    const { op } = await signedPayment(s, lead, [], { leadAmount: transferAmount });
    await fund(s, lead, [], transferAmount);
    await expect(s.entryPoint.handleOps.staticCall([op], s.relayer.address, { gasLimit: 16_000_000 })).to.be.reverted;
  });

  it('retains the escrow delegate for ordinary calls but excludes it from payment mode', async function () {
    const s = await setup();
    const lead = ethers.Wallet.createRandom();
    await s.factory.createAccount(lead.address);
    const accountAddress = await s.factory.getFunction('getAddress')(lead.address);
    const Account = await ethers.getContractFactory('CofferdamOT2Account');
    const account = Account.attach(accountAddress);
    const counter = await (await ethers.getContractFactory('MockCounter')).deploy();
    const secret = p256.utils.randomPrivateKey();
    const pub = p256.getPublicKey(secret, false);
    const qx = ethers.hexlify(pub.slice(1, 33));
    const qy = ethers.hexlify(pub.slice(33, 65));
    const expiry = BigInt((await ethers.provider.getBlock('latest'))!.timestamp + 3600);
    const setDelegate = Account.interface.encodeFunctionData('setDelegate', [
      qx, qy, await counter.getAddress(), expiry, [counter.interface.getFunction('increment')!.selector],
    ]);
    await expect(account.setDelegate(qx, qy, await counter.getAddress(), expiry, [
      counter.interface.getFunction('increment')!.selector,
    ])).to.be.revertedWithCustomError(account, 'NotEntryPointOrSelf');
    const { op: install } = await signedPayment(s, lead, [], { leadAmount: transferAmount });
    install.callData = Account.interface.encodeFunctionData('execute', [accountAddress, 0, setDelegate]);
    const primary = lead.signingKey.sign(await s.entryPoint.getUserOpHash(install));
    install.signature = ethers.concat(['0x00', primary.serialized]);
    expect((await send(s, install)).event.args.success).to.equal(true);
    expect((await account.delegate()).target).to.equal(await counter.getAddress());

    const { op: payment } = await signedPayment(s, lead, [], { leadAmount: transferAmount });
    const sig = p256.sign(ethers.getBytes(await s.entryPoint.getUserOpHash(payment)), secret, { lowS: true });
    payment.signature = ethers.concat(['0x01', ethers.toBeHex(sig.r, 32), ethers.toBeHex(sig.s, 32)]);
    await expect(s.entryPoint.handleOps.staticCall([payment], s.relayer.address, { gasLimit: 16_000_000 })).to.be.reverted;
    expect(await counter.value()).to.equal(0n);
  });

  it('compares OZ and legacy sponsors on separate OT2 clones without sharing their deposit', async function () {
    const s = await setup();
    const legacy = await (await ethers.getContractFactory('CofferdamRelayPaymaster')).deploy(
      EP, s.owner.address, s.relayer.address, ethers.parseEther('0.01'),
      await s.factory.CLONE_RUNTIME_CODE_HASH(), 45, [],
    );
    await s.owner.sendTransaction({ to: await legacy.getAddress(), value: ethers.parseEther('0.1') });
    const gas: bigint[] = [];
    for (const paymaster of [s.paymaster, legacy]) {
      const lead = ethers.Wallet.createRandom();
      const peer = ethers.Wallet.createRandom();
      const { op } = await signedPayment(s, lead, [{ signer: peer, amount: 25_000_000n }], {
        paymaster: await paymaster.getAddress(),
      });
      await fund(s, lead, [{ signer: peer, amount: 25_000_000n }]);
      const { event, receipt } = await send(s, op);
      expect(event.args.success).to.equal(true);
      gas.push(receipt!.gasUsed);
    }
    expect(await s.token.balanceOf(s.recipient.address)).to.equal(2n * transferAmount);
    if (process.env.OT2_GAS === '1') console.log(`OT2 two-source sponsor sample OZ ${gas[0]}, legacy ${gas[1]}`);
  });
});
