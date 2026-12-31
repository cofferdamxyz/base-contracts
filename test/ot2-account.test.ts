import { expect } from 'chai';
import { ethers } from 'hardhat';
import {
  impersonateAccount,
  setBalance,
  setCode,
  stopImpersonatingAccount,
  takeSnapshot,
  time,
  type SnapshotRestorer,
} from '@nomicfoundation/hardhat-network-helpers';
import { p256 } from '@noble/curves/p256';

import { ENTRYPOINT_V09 } from '../scripts/lib/entryPoint';

const MAX_VALID_TIMESTAMP = 0x7fffffffffffn;
const BIT47_FLAG = 0x800000000000n;
const pack128 = (hi: bigint, lo: bigint) => ethers.toBeHex((hi << 128n) | lo, 32);
type Wallet = ReturnType<typeof ethers.Wallet.createRandom>;

describe('CofferdamOT2Account, Factory & Paymaster (non-fork unit checks)', function () {
  let snapshot: SnapshotRestorer;

  before(async function () {
    snapshot = await takeSnapshot();
    const mockEp = await (await ethers.getContractFactory('MockOT2EntryPoint')).deploy();
    const runtime = await ethers.provider.getCode(await mockEp.getAddress());
    await setCode(ENTRYPOINT_V09, runtime);
  });

  after(async function () {
    await snapshot.restore();
  });

  async function deployFixture() {
    const [owner, relayer, recipient, outsider] = await ethers.getSigners();
    const token = await (await ethers.getContractFactory('MockToken')).deploy('Mock USD Coin', 'USDC', 6);
    const announcer = await (await ethers.getContractFactory('MockOT2Announcer')).deploy();
    const factory = await (await ethers.getContractFactory('CofferdamOT2AccountFactory')).deploy(
      ENTRYPOINT_V09,
      await token.getAddress(),
      await announcer.getAddress(),
    );
    const paymaster = await (await ethers.getContractFactory('CofferdamOT2Paymaster')).deploy(
      await factory.getAddress(),
      owner.address,
      relayer.address,
      ethers.parseEther('0.01'),
    );
    const entryPoint = await ethers.getContractAt('MockOT2EntryPoint', ENTRYPOINT_V09, relayer);
    const Account = await ethers.getContractFactory('CofferdamOT2Account');
    return { owner, relayer, recipient, outsider, token, announcer, factory, paymaster, entryPoint, Account };
  }

  function makeP256Key() {
    const priv = p256.utils.randomPrivateKey();
    const pub = p256.getPublicKey(priv, false);
    return {
      qx: ethers.hexlify(pub.slice(1, 33)),
      qy: ethers.hexlify(pub.slice(33, 65)),
      sign(digest: string): string {
        const sig = p256.sign(ethers.getBytes(digest), priv, { lowS: true });
        return ethers.concat([ethers.toBeHex(sig.r, 32), ethers.toBeHex(sig.s, 32)]);
      },
    };
  }

  async function deployOutsideFactoryClone(
    deployer: Awaited<ReturnType<typeof ethers.getSigners>>[number],
    implementation: string,
  ): Promise<string> {
    const initCode = ethers.concat([
      '0x3d602d80600a3d3981f3363d3d373d3d3d363d73',
      implementation,
      '0x5af43d82803e903d91602b57fd5bf3',
    ]);
    const tx = await deployer.sendTransaction({ data: initCode });
    const receipt = await tx.wait();
    expect(receipt?.contractAddress).to.be.a('string');
    return receipt!.contractAddress!;
  }

  async function initializeCloneAsFactory(
    fx: Awaited<ReturnType<typeof deployFixture>>,
    cloneAddr: string,
    signerAddr: string,
  ): Promise<void> {
    const factoryAddr = await fx.factory.getAddress();
    await impersonateAccount(factoryAddr);
    await setBalance(factoryAddr, ethers.parseEther('1'));
    try {
      const factorySigner = await ethers.getSigner(factoryAddr);
      await fx.Account.attach(cloneAddr).connect(factorySigner).getFunction('initialize')(signerAddr);
    } finally {
      await stopImpersonatingAccount(factoryAddr);
    }
  }

  async function buildPaymentOp(
    fx: Awaited<ReturnType<typeof deployFixture>>,
    lead: Wallet,
    peers: { signer: Wallet; amount: bigint }[],
    opts: {
      sender?: string;
      token?: string;
      leadAmount?: bigint;
      total?: bigint;
      expiry?: bigint;
      ephemeralKey?: string;
      metadata?: string;
      announce?: boolean;
      nonce?: bigint;
      paymasterAndData?: string;
      recipient?: string;
      reversePeers?: boolean;
      // Applied only to what each peer signs, never to the plan the lead signs.
      peerSigns?: { signer?: Wallet; amount?: bigint; recipient?: string; lead?: string; verifyingContract?: string };
    } = {},
  ) {
    const leadAddress: string = opts.sender ?? await fx.factory.getFunction('getAddress')(lead.address);
    const sorted = [...peers].sort((a, b) => {
      const lhs = BigInt(a.signer.address);
      const rhs = BigInt(b.signer.address);
      return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
    });
    if (opts.reversePeers) sorted.reverse();
    const tokenAddr = opts.token ?? await fx.token.getAddress();
    const recipient = opts.recipient ?? fx.recipient.address;
    const leadAmount = opts.leadAmount ?? 50_000_000n;
    const total = opts.total ?? leadAmount + sorted.reduce((acc, p) => acc + p.amount, 0n);
    const expiry = opts.expiry ?? BigInt((await ethers.provider.getBlock('latest'))!.timestamp + 3600);
    const ephemeralKey = opts.ephemeralKey ?? (opts.announce ? ethers.Wallet.createRandom().signingKey.compressedPublicKey : '0x');
    const metadata = opts.metadata ?? (opts.announce
      ? ethers.solidityPacked(['uint8', 'bytes4', 'address', 'uint256'], [0x01, '0xa9059cbb', tokenAddr, total])
      : '0x');
    const fields = ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'address', 'uint256', 'uint256', 'uint48', 'tuple(address signer,uint256 amount)[]', 'bytes', 'bytes'],
      [tokenAddr, recipient, total, leadAmount, expiry, sorted.map((p) => [p.signer.address, p.amount]), ephemeralKey, metadata],
    );
    const callData = ethers.concat([fx.Account.interface.getFunction('executeUserOp')!.selector, fields]);
    const initCode = (await ethers.provider.getCode(leadAddress)) === '0x'
      ? ethers.concat([await fx.factory.getAddress(), fx.factory.interface.encodeFunctionData('createAccount', [lead.address])])
      : '0x';
    const op = {
      sender: leadAddress,
      nonce: opts.nonce ?? await fx.entryPoint.getNonce(leadAddress, 0),
      initCode,
      callData,
      accountGasLimits: pack128(500_000n, 500_000n),
      preVerificationGas: 50_000n,
      gasFees: pack128(1n, 1n),
      paymasterAndData: opts.paymasterAndData ?? ethers.concat([await fx.paymaster.getAddress(), ethers.toBeHex(150_000n, 16), ethers.toBeHex(0n, 16)]),
      signature: '0x',
    };
    const hash: string = await fx.entryPoint.getUserOpHash(op);
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const primary = lead.signingKey.sign(hash);
    const peerSigs = await Promise.all(sorted.map(async (p) => {
      const peerAddress: string = await fx.factory.getFunction('getAddress')(p.signer.address);
      return (opts.peerSigns?.signer ?? p.signer).signTypedData(
        { name: 'Cofferdam Contribution', version: '1', chainId, verifyingContract: opts.peerSigns?.verifyingContract ?? peerAddress },
        { Contribution: [
          { name: 'userOpHash', type: 'bytes32' },
          { name: 'lead', type: 'address' },
          { name: 'token', type: 'address' },
          { name: 'recipient', type: 'address' },
          { name: 'amount', type: 'uint256' },
        ] },
        {
          userOpHash: hash,
          lead: opts.peerSigns?.lead ?? leadAddress,
          token: await fx.token.getAddress(),
          recipient: opts.peerSigns?.recipient ?? recipient,
          amount: opts.peerSigns?.amount ?? p.amount,
        },
      );
    }));
    op.signature = ethers.concat(['0x02', primary.r, primary.s, ethers.toBeHex(primary.v, 1), ...peerSigs]);
    return { op, hash, leadAddress, expiry, ephemeralKey, metadata };
  }

  it('bounds setDelegate expiry against block.timestamp and EntryPoint v0.9 bit-47 BLOCK_RANGE_FLAG (I-1)', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    await fx.factory.createAccount(lead.address);
    const accountAddress: string = await fx.factory.getFunction('getAddress')(lead.address);
    const account = fx.Account.attach(accountAddress);
    const counter = await (await ethers.getContractFactory('MockCounter')).deploy();
    const sel = counter.interface.getFunction('increment')!.selector;
    const key = makeP256Key();
    const now = BigInt((await ethers.provider.getBlock('latest'))!.timestamp);

    for (const badExpiry of [0n, now, BIT47_FLAG, BIT47_FLAG + 100n]) {
      const data = fx.Account.interface.encodeFunctionData('setDelegate', [
        key.qx, key.qy, await counter.getAddress(), badExpiry, [sel],
      ]);
      await expect(fx.entryPoint.callAccount(accountAddress, data)).to.be.revertedWithCustomError(
        account, 'InvalidDelegateExpiry',
      );
    }

    const okData = fx.Account.interface.encodeFunctionData('setDelegate', [
      key.qx, key.qy, await counter.getAddress(), MAX_VALID_TIMESTAMP, [sel],
    ]);
    await fx.entryPoint.callAccount(accountAddress, okData);
    expect((await account.getFunction('delegate')()).expiry).to.equal(MAX_VALID_TIMESTAMP);
  });

  it('enforces validateUserOp mode symmetry (0x00 rejects executeUserOp) and packs validUntil - 1 for 0x02 (I-2)', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    const wrong = ethers.Wallet.createRandom();
    await fx.factory.createAccount(lead.address);
    const { op, hash, leadAddress, expiry } = await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n });
    const account = fx.Account.attach(leadAddress);

    // 0x00 cannot target executeUserOp
    const sig00 = lead.signingKey.sign(hash);
    const mode00Op = { ...op, signature: ethers.concat(['0x00', sig00.r, sig00.s, ethers.toBeHex(sig00.v, 1)]) };
    await expect(fx.entryPoint.callValidateUserOp(leadAddress, mode00Op, hash, 0n))
      .to.be.revertedWithCustomError(account, 'InvalidPayment');

    // 0x02 returns (validUntil - 1) << 160 on valid lead signature
    const validData = await fx.entryPoint.callValidateUserOp.staticCall(leadAddress, op, hash, 0n);
    expect(validData).to.equal((expiry - 1n) << 160n);

    // 0x02 returns SIG_VALIDATION_FAILED | ((validUntil - 1) << 160) on wrong lead signature
    const badSig = wrong.signingKey.sign(hash);
    const wrongLeadOp = { ...op, signature: ethers.concat(['0x02', badSig.r, badSig.s, ethers.toBeHex(badSig.v, 1)]) };
    const invalidData = await fx.entryPoint.callValidateUserOp.staticCall(leadAddress, wrongLeadOp, hash, 0n);
    expect(invalidData).to.equal(1n | ((expiry - 1n) << 160n));

    // Short callData reverts in validateUserOp
    const shortOp = { ...op, callData: fx.Account.interface.getFunction('executeUserOp')!.selector };
    await expect(fx.entryPoint.callValidateUserOp(leadAddress, shortOp, hash, 0n))
      .to.be.revertedWithCustomError(account, 'InvalidPaymentSignature');

    // validUntil <= 1 or > MAX_VALID_TIMESTAMP reverts in validateUserOp
    for (const badValidUntil of [0n, 1n, BIT47_FLAG]) {
      const built = await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n, expiry: badValidUntil });
      await expect(fx.entryPoint.callValidateUserOp(leadAddress, built.op, built.hash, 0n))
        .to.be.revertedWithCustomError(account, 'InvalidPayment');
    }
  });

  it('enforces Option A ERC-5564 metadata (1-byte viewTag or canonical 57-byte ERC-20 metadata) (I-3)', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    const leadAddress: string = await fx.factory.getFunction('getAddress')(lead.address);
    const announcerAddr = await fx.announcer.getAddress();
    const announcementTopic = fx.announcer.interface.getEvent('Announcement')!.topicHash;
    const account = fx.Account.attach(leadAddress);
    await fx.token.mint(leadAddress, 200_000_000n);

    const assertSingleNewAnnouncement = async (
      receipt: Awaited<ReturnType<Awaited<ReturnType<typeof fx.entryPoint.handleOps>>['wait']>>,
      prevCount: number,
      expectedEphemeralKey: string,
      expectedMetadata: string,
    ): Promise<number> => {
      const allAnnouncements = await fx.announcer.queryFilter(fx.announcer.filters.Announcement());
      expect(allAnnouncements.length - prevCount).to.equal(1);
      const receiptAnnouncements = (receipt?.logs ?? []).filter(
        (log: { address: string; topics: readonly string[] }) =>
          log.address.toLowerCase() === announcerAddr.toLowerCase() &&
          log.topics[0] === announcementTopic,
      );
      expect(receiptAnnouncements).to.have.length(1);
      const parsed = fx.announcer.interface.parseLog(receiptAnnouncements[0]);
      expect(parsed).to.not.equal(null);
      expect(parsed!.args.schemeId).to.equal(1n);
      expect(parsed!.args.stealthAddress).to.equal(fx.recipient.address);
      expect(parsed!.args.caller).to.equal(leadAddress);
      expect(parsed!.args.ephemeralPubKey).to.equal(expectedEphemeralKey);
      expect(parsed!.args.metadata).to.equal(expectedMetadata);
      return allAnnouncements.length;
    };

    let announcementCount = (await fx.announcer.queryFilter(fx.announcer.filters.Announcement())).length;
    expect(announcementCount).to.equal(0);

    // 1-byte viewTag succeeds and emits exactly one new Announcement with the expected metadata bytes.
    const oneByte = await buildPaymentOp(fx, lead, [], { leadAmount: 20_000_000n, announce: true, metadata: '0xab' });
    const oneByteReceipt = await (await fx.entryPoint.handleOps([oneByte.op], fx.relayer.address)).wait();
    expect(await fx.token.balanceOf(leadAddress)).to.equal(180_000_000n);
    expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(20_000_000n);
    announcementCount = await assertSingleNewAnnouncement(
      oneByteReceipt,
      announcementCount,
      oneByte.ephemeralKey,
      '0xab',
    );
    // ACTIVE_PAYMENT_SLOT was already cleared before ANNOUNCER.announce ran (N-1)
    expect(await fx.announcer.lastActivePaymentHash()).to.equal(ethers.ZeroHash);

    // Canonical 57-byte ERC-5564 ERC-20 metadata succeeds and emits exactly one new Announcement with expected bytes.
    const expectedCanonicalMetadata = ethers.solidityPacked(
      ['uint8', 'bytes4', 'address', 'uint256'],
      [0x01, '0xa9059cbb', await fx.token.getAddress(), 30_000_000n],
    );
    expect(ethers.dataLength(expectedCanonicalMetadata)).to.equal(57);
    const canonical = await buildPaymentOp(fx, lead, [], { leadAmount: 30_000_000n, announce: true });
    expect(canonical.metadata).to.equal(expectedCanonicalMetadata);
    const canonicalReceipt = await (await fx.entryPoint.handleOps([canonical.op], fx.relayer.address)).wait();
    expect(await fx.token.balanceOf(leadAddress)).to.equal(150_000_000n);
    expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(50_000_000n);
    announcementCount = await assertSingleNewAnnouncement(
      canonicalReceipt,
      announcementCount,
      canonical.ephemeralKey,
      expectedCanonicalMetadata,
    );
    expect(await fx.announcer.lastActivePaymentHash()).to.equal(ethers.ZeroHash);

    // Arbitrary 3-byte, oversized 513-byte, spoofed-token 57-byte, and spoofed-amount 57-byte revert
    const spoofToken = ethers.solidityPacked(
      ['uint8', 'bytes4', 'address', 'uint256'],
      [0x01, '0xa9059cbb', fx.outsider.address, 10_000_000n],
    );
    const spoofAmount = ethers.solidityPacked(
      ['uint8', 'bytes4', 'address', 'uint256'],
      [0x01, '0xa9059cbb', await fx.token.getAddress(), 99_000_000n],
    );
    const oversized = `0x01${'aa'.repeat(512)}`;
    for (const badMetadata of ['0x01abcd', oversized, spoofToken, spoofAmount]) {
      const bad = await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n, announce: true, metadata: badMetadata });
      await expect(fx.entryPoint.handleOps([bad.op], fx.relayer.address))
        .to.be.revertedWithCustomError(account, 'InvalidPayment');
      expect(await fx.token.balanceOf(leadAddress)).to.equal(150_000_000n);
      expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(50_000_000n);
      expect((await fx.announcer.queryFilter(fx.announcer.filters.Announcement())).length).to.equal(announcementCount);
    }
  });

  it('tracks per-hash peer consumption across two UserOps in one handleOps bundle (N-1)', async function () {
    const fx = await deployFixture();
    const lead1 = ethers.Wallet.createRandom();
    const lead2 = ethers.Wallet.createRandom();
    const sharedPeer = ethers.Wallet.createRandom();
    const lead1Addr: string = await fx.factory.getFunction('getAddress')(lead1.address);
    const lead2Addr: string = await fx.factory.getFunction('getAddress')(lead2.address);
    const peerAddr: string = await fx.factory.getFunction('getAddress')(sharedPeer.address);

    await fx.token.mint(lead1Addr, 50_000_000n);
    await fx.token.mint(lead2Addr, 50_000_000n);
    await fx.token.mint(peerAddr, 50_000_000n);

    const first = await buildPaymentOp(fx, lead1, [{ signer: sharedPeer, amount: 25_000_000n }], { leadAmount: 50_000_000n });
    const second = await buildPaymentOp(fx, lead2, [{ signer: sharedPeer, amount: 15_000_000n }], { leadAmount: 50_000_000n });

    await fx.entryPoint.handleOps([first.op, second.op], fx.relayer.address);
    expect(await fx.token.balanceOf(peerAddr)).to.equal(10_000_000n);
    expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(140_000_000n);
  });

  // The fork suite (OT2_FORK=1, Mac only) holds the adversarial payment cases. These keep the
  // peer authorization boundary in the default `yarn test` run, on the mock EntryPoint.
  it('never debits a peer without its own signature over the exact live plan', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    const peer = ethers.Wallet.createRandom();
    const forger = ethers.Wallet.createRandom();
    const leadAddr: string = await fx.factory.getFunction('getAddress')(lead.address);
    const peerAddr: string = await fx.factory.getFunction('getAddress')(peer.address);
    const forgerAddr: string = await fx.factory.getFunction('getAddress')(forger.address);
    const account = fx.Account.attach(leadAddr);
    const peerAccount = fx.Account.attach(peerAddr);
    await fx.token.mint(leadAddr, 100_000_000n);
    await fx.token.mint(peerAddr, 50_000_000n);
    const plan = [{ signer: peer, amount: 25_000_000n }];
    const untouched = async (leadBalance: bigint, peerBalance: bigint, received: bigint) => {
      expect(await fx.token.balanceOf(leadAddr)).to.equal(leadBalance);
      expect(await fx.token.balanceOf(peerAddr)).to.equal(peerBalance);
      expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(received);
    };

    // The lead signs a plan that debits the peer; the peer signed something else or nothing.
    for (const peerSigns of [
      { signer: forger },
      { amount: 24_999_999n },
      { recipient: fx.outsider.address },
      { lead: forgerAddr },
    ]) {
      const bad = await buildPaymentOp(fx, lead, plan, { peerSigns });
      await expect(fx.entryPoint.handleOps([bad.op], fx.relayer.address))
        .to.be.revertedWithCustomError(account, 'InvalidPaymentSignature');
      await untouched(100_000_000n, 50_000_000n, 0n);
    }

    // A genuine peer signature is useless outside the lead's live payment operation.
    await fx.factory.createAccount(lead.address);
    await fx.factory.createAccount(peer.address);
    const genuine = await buildPaymentOp(fx, lead, plan);
    const peerSignature = ethers.dataSlice(genuine.op.signature, 66);
    await expect(peerAccount.connect(fx.outsider).getFunction('contribute')(fx.recipient.address, 25_000_000n, peerSignature))
      .to.be.revertedWithCustomError(account, 'InvalidPaymentContext');
    const viaExecute = fx.Account.interface.encodeFunctionData('execute', [
      peerAddr, 0n, fx.Account.interface.encodeFunctionData('contribute', [fx.recipient.address, 25_000_000n, peerSignature]),
    ]);
    // The nested error matters: without the live-context guard this would fail later, on the signature.
    await expect(fx.entryPoint.callAccount(leadAddr, viaExecute))
      .to.be.revertedWithCustomError(account, 'CallFailed')
      .withArgs(fx.Account.interface.encodeErrorResult('InvalidPaymentContext'));
    await untouched(100_000_000n, 50_000_000n, 0n);

    // The signed plan settles exactly once.
    await fx.entryPoint.handleOps([genuine.op], fx.relayer.address);
    await untouched(50_000_000n, 25_000_000n, 75_000_000n);
    await expect(fx.entryPoint.handleOps([genuine.op], fx.relayer.address)).to.be.revertedWith('AA25 invalid account nonce');

    // The same peer signature cannot be carried into the lead's next operation.
    const next = await buildPaymentOp(fx, lead, plan);
    expect(next.hash).to.not.equal(genuine.hash);
    const carried = { ...next.op, signature: ethers.concat([ethers.dataSlice(next.op.signature, 0, 66), peerSignature]) };
    await expect(fx.entryPoint.handleOps([carried], fx.relayer.address))
      .to.be.revertedWithCustomError(account, 'InvalidPaymentSignature');
    await untouched(50_000_000n, 25_000_000n, 75_000_000n);
  });

  it('rejects malformed peer plans without changing balances', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    const peerA = ethers.Wallet.createRandom();
    const peerB = ethers.Wallet.createRandom();
    const leadAddr: string = await fx.factory.getFunction('getAddress')(lead.address);
    const peerAAddr: string = await fx.factory.getFunction('getAddress')(peerA.address);
    const peerBAddr: string = await fx.factory.getFunction('getAddress')(peerB.address);
    const account = fx.Account.attach(leadAddr);
    for (const funded of [leadAddr, peerAAddr, peerBAddr]) await fx.token.mint(funded, 100_000_000n);
    const a = { signer: peerA, amount: 10_000_000n };
    const b = { signer: peerB, amount: 10_000_000n };

    const malformed = [
      await buildPaymentOp(fx, lead, [a, a]),
      await buildPaymentOp(fx, lead, [a, b], { reversePeers: true }),
      await buildPaymentOp(fx, lead, [{ signer: lead, amount: 10_000_000n }]),
      await buildPaymentOp(fx, lead, [{ signer: peerA, amount: 0n }]),
      await buildPaymentOp(fx, lead, [a], { total: 60_000_001n }),
      await buildPaymentOp(fx, lead, [a], { recipient: peerAAddr }),
      await buildPaymentOp(fx, lead, [a], { recipient: leadAddr }),
    ];
    for (const bad of malformed) {
      await expect(fx.entryPoint.handleOps([bad.op], fx.relayer.address))
        .to.be.revertedWithCustomError(account, 'InvalidPayment');
    }
    for (const funded of [leadAddr, peerAAddr, peerBAddr]) {
      expect(await fx.token.balanceOf(funded)).to.equal(100_000_000n);
    }
    expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(0n);
  });

  it('rejects trailing paymasterData or non-zero paymasterPostOpGasLimit on CofferdamOT2Paymaster (N-3)', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    await fx.factory.createAccount(lead.address);
    const pmAddr = await fx.paymaster.getAddress();

    const trailingBytes = ethers.concat([pmAddr, ethers.toBeHex(150_000n, 16), ethers.toBeHex(0n, 16), '0xdead']);
    const nonZeroPostOp = ethers.concat([pmAddr, ethers.toBeHex(150_000n, 16), ethers.toBeHex(1n, 16)]);

    for (const badPmData of [trailingBytes, nonZeroPostOp]) {
      const built = await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n, paymasterAndData: badPmData });
      await expect(fx.entryPoint.callValidatePaymaster(pmAddr, built.op, built.hash, 1n))
        .to.be.revertedWithCustomError(fx.paymaster, 'InvalidPaymasterData');
    }
  });

  it('enforces canonical factory derivation in Paymaster.isOT2Account without reverting on no or foreign code (H1)', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    const counterfactualAddr: string = await fx.factory.getFunction('getAddress')(ethers.Wallet.createRandom().address);
    await fx.factory.createAccount(lead.address);
    const canonicalAddr: string = await fx.factory.getFunction('getAddress')(lead.address);
    const implAddr: string = await fx.factory.IMPLEMENTATION();
    const cloneCodeHash: string = await fx.factory.CLONE_RUNTIME_CODE_HASH();
    const pmAddr = await fx.paymaster.getAddress();

    // Canonical factory clone is accepted.
    expect(await fx.paymaster.isOT2Account(canonicalAddr)).to.equal(true);
    const canonicalOp = await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n });
    const [ctx, valid] = await fx.entryPoint.callValidatePaymaster.staticCall(pmAddr, canonicalOp.op, canonicalOp.hash, 1n);
    expect(ctx).to.equal('0x');
    expect(valid).to.equal(0n);

    // No code and foreign code return false (never revert) and are refused by paymaster validation.
    for (const foreignOrEmpty of [
      ethers.ZeroAddress,
      fx.outsider.address,
      counterfactualAddr,
      await fx.token.getAddress(),
      await fx.announcer.getAddress(),
      await fx.factory.getAddress(),
      implAddr,
    ]) {
      expect(await fx.paymaster.isOT2Account(foreignOrEmpty)).to.equal(false);
      const fakeOp = { ...canonicalOp.op, sender: foreignOrEmpty };
      await expect(fx.entryPoint.callValidatePaymaster(pmAddr, fakeOp, canonicalOp.hash, 1n))
        .to.be.revertedWithCustomError(fx.paymaster, 'NotOT2Account')
        .withArgs(foreignOrEmpty);
    }

    // Uninitialized clone deployed outside the factory with identical ERC-1167 runtime code is refused.
    const uninitClone = await deployOutsideFactoryClone(fx.outsider, implAddr);
    expect(ethers.keccak256(await ethers.provider.getCode(uninitClone))).to.equal(cloneCodeHash);
    expect(await fx.Account.attach(uninitClone).getFunction('signer')()).to.equal(ethers.ZeroAddress);
    expect(await fx.paymaster.isOT2Account(uninitClone)).to.equal(false);
    await expect(fx.entryPoint.callValidatePaymaster(pmAddr, { ...canonicalOp.op, sender: uninitClone }, canonicalOp.hash, 1n))
      .to.be.revertedWithCustomError(fx.paymaster, 'NotOT2Account')
      .withArgs(uninitClone);

    // Same-runtime clone deployed outside the factory with a non-zero signer() is also refused.
    const nonFactoryClone = await deployOutsideFactoryClone(fx.outsider, implAddr);
    await initializeCloneAsFactory(fx, nonFactoryClone, lead.address);
    expect(ethers.keccak256(await ethers.provider.getCode(nonFactoryClone))).to.equal(cloneCodeHash);
    expect(await fx.Account.attach(nonFactoryClone).getFunction('signer')()).to.equal(lead.address);
    expect(nonFactoryClone.toLowerCase()).to.not.equal(canonicalAddr.toLowerCase());
    expect(await fx.paymaster.isOT2Account(nonFactoryClone)).to.equal(false);
    await expect(fx.entryPoint.callValidatePaymaster(pmAddr, { ...canonicalOp.op, sender: nonFactoryClone }, canonicalOp.hash, 1n))
      .to.be.revertedWithCustomError(fx.paymaster, 'NotOT2Account')
      .withArgs(nonFactoryClone);
  });

  it('enforces peer count and signature layout in validateUserOp for 0x02 payments (H2)', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    await fx.factory.createAccount(lead.address);
    const leadAddr: string = await fx.factory.getFunction('getAddress')(lead.address);
    const account = fx.Account.attach(leadAddr);

    const peer1 = ethers.Wallet.createRandom();
    const peer2 = ethers.Wallet.createRandom();
    const dummySig = '0x' + '11'.repeat(65);

    // Missing peer signature (2 peers, 1 peer sig; and 1 peer, 0 peer sigs) fails in validation.
    const twoPeer = await buildPaymentOp(fx, lead, [
      { signer: peer1, amount: 10_000_000n },
      { signer: peer2, amount: 15_000_000n },
    ]);
    const missingOnePeerSig = { ...twoPeer.op, signature: ethers.dataSlice(twoPeer.op.signature, 0, 66 + 65) };
    await expect(fx.entryPoint.callValidateUserOp(leadAddr, missingOnePeerSig, twoPeer.hash, 0n))
      .to.be.revertedWithCustomError(account, 'InvalidPaymentSignature');

    const onePeer = await buildPaymentOp(fx, lead, [{ signer: peer1, amount: 10_000_000n }]);
    const missingOnlyPeerSig = { ...onePeer.op, signature: ethers.dataSlice(onePeer.op.signature, 0, 66) };
    await expect(fx.entryPoint.callValidateUserOp(leadAddr, missingOnlyPeerSig, onePeer.hash, 0n))
      .to.be.revertedWithCustomError(account, 'InvalidPaymentSignature');

    // Extra peer signature (1 peer, 2 peer sigs; and 0 peers, 1 peer sig) fails in validation.
    const extraPeerSig = { ...onePeer.op, signature: ethers.concat([onePeer.op.signature, dummySig]) };
    await expect(fx.entryPoint.callValidateUserOp(leadAddr, extraPeerSig, onePeer.hash, 0n))
      .to.be.revertedWithCustomError(account, 'InvalidPaymentSignature');

    const zeroPeer = await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n });
    const extraOnZeroPeers = { ...zeroPeer.op, signature: ethers.concat([zeroPeer.op.signature, dummySig]) };
    await expect(fx.entryPoint.callValidateUserOp(leadAddr, extraOnZeroPeers, zeroPeer.hash, 0n))
      .to.be.revertedWithCustomError(account, 'InvalidPaymentSignature');

    // 33 peers (> MAX_PEERS) fails in validation with InvalidPayment, both with 33 peer sigs and with 0 peer sigs.
    const peers33 = Array.from({ length: 33 }, () => ({ signer: ethers.Wallet.createRandom(), amount: 1_000_000n }));
    const tooMany = await buildPaymentOp(fx, lead, peers33, { leadAmount: 10_000_000n });
    await expect(fx.entryPoint.callValidateUserOp(leadAddr, tooMany.op, tooMany.hash, 0n))
      .to.be.revertedWithCustomError(account, 'InvalidPayment');
    const tooManyShortSig = { ...tooMany.op, signature: ethers.dataSlice(tooMany.op.signature, 0, 66) };
    await expect(fx.entryPoint.callValidateUserOp(leadAddr, tooManyShortSig, tooMany.hash, 0n))
      .to.be.revertedWithCustomError(account, 'InvalidPayment');

    // Exact MAX_PEERS (32) with matching 66 + 65*32 signature passes validation.
    const peers32 = peers33.slice(0, 32);
    const maxPeers = await buildPaymentOp(fx, lead, peers32, { leadAmount: 10_000_000n });
    const maxRes = await fx.entryPoint.callValidateUserOp.staticCall(leadAddr, maxPeers.op, maxPeers.hash, 0n);
    expect(maxRes).to.equal((maxPeers.expiry - 1n) << 160n);

    // Malformed peersOffset (< 256 or past end) and truncated peers tail fail in validation with InvalidPayment.
    const replaceWord = (callData: string, wordIndex: number, value: bigint) => {
      const start = 4 + wordIndex * 32;
      return ethers.concat([
        ethers.dataSlice(callData, 0, start),
        ethers.toBeHex(value, 32),
        ethers.dataSlice(callData, start + 32),
      ]);
    };
    const lowOffsetOp = { ...onePeer.op, callData: replaceWord(onePeer.op.callData, 5, 128n) };
    await expect(fx.entryPoint.callValidateUserOp(leadAddr, lowOffsetOp, onePeer.hash, 0n))
      .to.be.revertedWithCustomError(account, 'InvalidPayment');

    const oobOffsetOp = { ...onePeer.op, callData: replaceWord(onePeer.op.callData, 5, 100_000n) };
    await expect(fx.entryPoint.callValidateUserOp(leadAddr, oobOffsetOp, onePeer.hash, 0n))
      .to.be.revertedWithCustomError(account, 'InvalidPayment');

    const truncatedPeersTail = {
      ...twoPeer.op,
      callData: ethers.dataSlice(twoPeer.op.callData, 0, 4 + 256 + 32 + 64), // claims 2 peers, only 1 peer fits
    };
    await expect(fx.entryPoint.callValidateUserOp(leadAddr, truncatedPeersTail, twoPeer.hash, 0n))
      .to.be.revertedWithCustomError(account, 'InvalidPayment');

    // Well-formed wrong peer signature still passes validation (founder decision: relayer must simulate first)
    // and reverts only during execution.
    const wrongPeerSig = await buildPaymentOp(fx, lead, [{ signer: peer1, amount: 10_000_000n }], {
      peerSigns: { signer: peer2 },
    });
    const wrongPeerVal = await fx.entryPoint.callValidateUserOp.staticCall(leadAddr, wrongPeerSig.op, wrongPeerSig.hash, 0n);
    expect(wrongPeerVal).to.equal((wrongPeerSig.expiry - 1n) << 160n);
    await expect(fx.entryPoint.handleOps([wrongPeerSig.op], fx.relayer.address))
      .to.be.revertedWithCustomError(account, 'InvalidPaymentSignature');
  });

  it('verifies same-bundle delegate revoke and replace ordering via handleOps with real op hashes (M8)', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    await fx.factory.createAccount(lead.address);
    const leadAddr: string = await fx.factory.getFunction('getAddress')(lead.address);
    const account = fx.Account.attach(leadAddr);
    const counter = await (await ethers.getContractFactory('MockCounter')).deploy();
    const counterAddr = await counter.getAddress();
    const incSel = counter.interface.getFunction('increment')!.selector;
    const incExec = fx.Account.interface.encodeFunctionData('execute', [
      counterAddr,
      0n,
      counter.interface.encodeFunctionData('increment'),
    ]);
    const expiry = BigInt((await ethers.provider.getBlock('latest'))!.timestamp + 3600);
    const pmData = ethers.concat([await fx.paymaster.getAddress(), ethers.toBeHex(150_000n, 16), ethers.toBeHex(0n, 16)]);

    const buildSignedOp = async (
      nonce: bigint,
      callData: string,
      signer: { kind: 'primary' } | { kind: 'delegate'; key: ReturnType<typeof makeP256Key> },
    ) => {
      const op = {
        sender: leadAddr,
        nonce,
        initCode: '0x',
        callData,
        accountGasLimits: pack128(500_000n, 500_000n),
        preVerificationGas: 50_000n,
        gasFees: pack128(1n, 1n),
        paymasterAndData: pmData,
        signature: '0x',
      };
      const hash: string = await fx.entryPoint.getUserOpHash(op);
      if (signer.kind === 'primary') {
        const s = lead.signingKey.sign(hash);
        op.signature = ethers.concat(['0x00', s.r, s.s, ethers.toBeHex(s.v, 1)]);
      } else {
        op.signature = ethers.concat(['0x01', signer.key.sign(hash)]);
      }
      return { op, hash };
    };

    const installDelegate = async (key: ReturnType<typeof makeP256Key>) => {
      const data = fx.Account.interface.encodeFunctionData('setDelegate', [key.qx, key.qy, counterAddr, expiry, [incSel]]);
      await fx.entryPoint.callAccount(leadAddr, data);
    };

    // 1a. Revoke BEFORE delegate op in the same bundle: both validate first, so delegate op still executes.
    const d1 = makeP256Key();
    await installDelegate(d1);
    let nonce: bigint = await fx.entryPoint.getNonce(leadAddr, 0);
    const revoke1 = await buildSignedOp(nonce, fx.Account.interface.encodeFunctionData('revokeDelegate'), { kind: 'primary' });
    const del1 = await buildSignedOp(nonce + 1n, incExec, { kind: 'delegate', key: d1 });
    await fx.entryPoint.handleOps([revoke1.op, del1.op], fx.relayer.address);
    expect(await counter.value()).to.equal(1n);
    expect((await account.getFunction('delegate')()).target).to.equal(ethers.ZeroAddress);

    // Subsequent bundle with revoked delegate fails validation.
    nonce = await fx.entryPoint.getNonce(leadAddr, 0);
    const afterRevoke1 = await buildSignedOp(nonce, incExec, { kind: 'delegate', key: d1 });
    await expect(fx.entryPoint.handleOps([afterRevoke1.op], fx.relayer.address))
      .to.be.revertedWithCustomError(account, 'NoActiveDelegate');

    // 1b. Delegate op BEFORE revoke in the same bundle: both execute and delegate is revoked afterwards.
    await installDelegate(d1);
    nonce = await fx.entryPoint.getNonce(leadAddr, 0);
    const del2 = await buildSignedOp(nonce, incExec, { kind: 'delegate', key: d1 });
    const revoke2 = await buildSignedOp(nonce + 1n, fx.Account.interface.encodeFunctionData('revokeDelegate'), { kind: 'primary' });
    await fx.entryPoint.handleOps([del2.op, revoke2.op], fx.relayer.address);
    expect(await counter.value()).to.equal(2n);
    expect((await account.getFunction('delegate')()).target).to.equal(ethers.ZeroAddress);

    nonce = await fx.entryPoint.getNonce(leadAddr, 0);
    const afterRevoke2 = await buildSignedOp(nonce, incExec, { kind: 'delegate', key: d1 });
    await expect(fx.entryPoint.handleOps([afterRevoke2.op], fx.relayer.address))
      .to.be.revertedWithCustomError(account, 'NoActiveDelegate');

    // 2a. Replace BEFORE old-delegate op in the same bundle: old-delegate op was validated first so it still executes.
    const d2 = makeP256Key();
    await installDelegate(d1);
    nonce = await fx.entryPoint.getNonce(leadAddr, 0);
    const replaceData = fx.Account.interface.encodeFunctionData('setDelegate', [d2.qx, d2.qy, counterAddr, expiry, [incSel]]);
    const replace1 = await buildSignedOp(nonce, replaceData, { kind: 'primary' });
    const oldDel1 = await buildSignedOp(nonce + 1n, incExec, { kind: 'delegate', key: d1 });
    await fx.entryPoint.handleOps([replace1.op, oldDel1.op], fx.relayer.address);
    expect(await counter.value()).to.equal(3n);
    expect((await account.getFunction('delegate')()).qx).to.equal(d2.qx);

    // Subsequent bundle: old delegate fails validation (AA24), new delegate succeeds.
    nonce = await fx.entryPoint.getNonce(leadAddr, 0);
    const staleAfterReplace1 = await buildSignedOp(nonce, incExec, { kind: 'delegate', key: d1 });
    await expect(fx.entryPoint.handleOps([staleAfterReplace1.op], fx.relayer.address))
      .to.be.revertedWithCustomError(fx.entryPoint, 'FailedOp')
      .withArgs(0n, 'AA24 signature error');
    const newDel1 = await buildSignedOp(nonce, incExec, { kind: 'delegate', key: d2 });
    await fx.entryPoint.handleOps([newDel1.op], fx.relayer.address);
    expect(await counter.value()).to.equal(4n);

    // 2b. Old-delegate op BEFORE replace in the same bundle: both execute, then only new delegate validates.
    const d3 = makeP256Key();
    await installDelegate(d1);
    nonce = await fx.entryPoint.getNonce(leadAddr, 0);
    const replaceToD3 = fx.Account.interface.encodeFunctionData('setDelegate', [d3.qx, d3.qy, counterAddr, expiry, [incSel]]);
    const oldDel2 = await buildSignedOp(nonce, incExec, { kind: 'delegate', key: d1 });
    const replace2 = await buildSignedOp(nonce + 1n, replaceToD3, { kind: 'primary' });
    await fx.entryPoint.handleOps([oldDel2.op, replace2.op], fx.relayer.address);
    expect(await counter.value()).to.equal(5n);
    expect((await account.getFunction('delegate')()).qx).to.equal(d3.qx);

    nonce = await fx.entryPoint.getNonce(leadAddr, 0);
    const staleAfterReplace2 = await buildSignedOp(nonce, incExec, { kind: 'delegate', key: d1 });
    await expect(fx.entryPoint.handleOps([staleAfterReplace2.op], fx.relayer.address))
      .to.be.revertedWithCustomError(fx.entryPoint, 'FailedOp')
      .withArgs(0n, 'AA24 signature error');
    const newDel2 = await buildSignedOp(nonce, incExec, { kind: 'delegate', key: d3 });
    await fx.entryPoint.handleOps([newDel2.op], fx.relayer.address);
    expect(await counter.value()).to.equal(6n);
  });

  it('rejects unauthorized initialize, repeated initialize, and zero signer', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    await fx.factory.createAccount(lead.address);
    const canonicalAddr: string = await fx.factory.getFunction('getAddress')(lead.address);
    const implAddr: string = await fx.factory.IMPLEMENTATION();
    const factoryAddr = await fx.factory.getAddress();

    const canonical = fx.Account.attach(canonicalAddr);
    const impl = fx.Account.attach(implAddr);
    const uninitClone = await deployOutsideFactoryClone(fx.outsider, implAddr);
    const uninit = fx.Account.attach(uninitClone);

    // Factory refuses zero signer on both getAddress and createAccount.
    await expect(fx.factory.getFunction('getAddress')(ethers.ZeroAddress))
      .to.be.revertedWithCustomError(fx.factory, 'ZeroAddress');
    await expect(fx.factory.createAccount(ethers.ZeroAddress))
      .to.be.revertedWithCustomError(fx.factory, 'ZeroAddress');

    // Unauthorized callers cannot initialize either an uninitialized clone or a deployed clone.
    await expect(uninit.connect(fx.outsider).getFunction('initialize')(lead.address))
      .to.be.revertedWithCustomError(uninit, 'NotFactory');
    await expect(canonical.connect(fx.outsider).getFunction('initialize')(lead.address))
      .to.be.revertedWithCustomError(canonical, 'NotFactory');

    // Even the factory cannot re-initialize a canonical clone or the locked implementation, nor initialize with zero signer.
    await impersonateAccount(factoryAddr);
    await setBalance(factoryAddr, ethers.parseEther('1'));
    try {
      const factorySigner = await ethers.getSigner(factoryAddr);
      await expect(canonical.connect(factorySigner).getFunction('initialize')(ethers.Wallet.createRandom().address))
        .to.be.revertedWithCustomError(canonical, 'AlreadyInitialized');
      await expect(impl.connect(factorySigner).getFunction('initialize')(ethers.Wallet.createRandom().address))
        .to.be.revertedWithCustomError(impl, 'AlreadyInitialized');
      await expect(uninit.connect(factorySigner).getFunction('initialize')(ethers.ZeroAddress))
        .to.be.revertedWithCustomError(uninit, 'ZeroAddress');
    } finally {
      await stopImpersonatingAccount(factoryAddr);
    }
  });

  it('rejects non-EntryPoint calls to validateUserOp, execute, executeBatch, executeUserOp, and delegate admin', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    await fx.factory.createAccount(lead.address);
    const leadAddr: string = await fx.factory.getFunction('getAddress')(lead.address);
    const account = fx.Account.attach(leadAddr);
    const counter = await (await ethers.getContractFactory('MockCounter')).deploy();
    const counterAddr = await counter.getAddress();
    const incData = counter.interface.encodeFunctionData('increment');
    const incSel = counter.interface.getFunction('increment')!.selector;
    const key = makeP256Key();
    const expiry = BigInt((await ethers.provider.getBlock('latest'))!.timestamp + 3600);
    const { op, hash } = await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n });

    await expect(account.connect(fx.outsider).getFunction('validateUserOp')(op, hash, 0n))
      .to.be.revertedWithCustomError(account, 'NotEntryPoint');
    await expect(account.connect(fx.outsider).getFunction('execute')(counterAddr, 0n, incData))
      .to.be.revertedWithCustomError(account, 'NotEntryPoint');
    await expect(account.connect(fx.outsider).getFunction('executeBatch')([counterAddr], [0n], [incData]))
      .to.be.revertedWithCustomError(account, 'NotEntryPoint');
    await expect(account.connect(fx.outsider).getFunction('executeUserOp')(op, hash))
      .to.be.revertedWithCustomError(account, 'NotEntryPoint');
    await expect(account.connect(fx.outsider).getFunction('setDelegate')(key.qx, key.qy, counterAddr, expiry, [incSel]))
      .to.be.revertedWithCustomError(account, 'NotEntryPointOrSelf');
    await expect(account.connect(fx.outsider).getFunction('revokeDelegate')())
      .to.be.revertedWithCustomError(account, 'NotEntryPointOrSelf');
  });

  it('rejects contribute with wrong live hash, non-canonical lead, and reused live hash', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    const peer = ethers.Wallet.createRandom();
    await fx.factory.createAccount(lead.address);
    await fx.factory.createAccount(peer.address);
    const leadAddr: string = await fx.factory.getFunction('getAddress')(lead.address);
    const peerAddr: string = await fx.factory.getFunction('getAddress')(peer.address);
    const implAddr: string = await fx.factory.IMPLEMENTATION();
    const account = fx.Account.attach(leadAddr);
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const tokenAddr = await fx.token.getAddress();
    await fx.token.mint(leadAddr, 100_000_000n);
    await fx.token.mint(peerAddr, 100_000_000n);

    const signPeer = (hash: string, leadAccount: string, amount: bigint) =>
      peer.signTypedData(
        { name: 'Cofferdam Contribution', version: '1', chainId, verifyingContract: peerAddr },
        {
          Contribution: [
            { name: 'userOpHash', type: 'bytes32' },
            { name: 'lead', type: 'address' },
            { name: 'token', type: 'address' },
            { name: 'recipient', type: 'address' },
            { name: 'amount', type: 'uint256' },
          ],
        },
        { userOpHash: hash, lead: leadAccount, token: tokenAddr, recipient: fx.recipient.address, amount },
      );

    // 1. Wrong live hash: inside handleOps, EntryPoint.getCurrentUserOpHash() is non-zero,
    //    but a 0x00 execute() op never sets lead.activePaymentHash() to that hash.
    const pmData = ethers.concat([await fx.paymaster.getAddress(), ethers.toBeHex(150_000n, 16), ethers.toBeHex(0n, 16)]);
    const dummyPeerSig = '0x' + '22'.repeat(65);
    const execContribute = fx.Account.interface.encodeFunctionData('execute', [
      peerAddr,
      0n,
      fx.Account.interface.encodeFunctionData('contribute', [fx.recipient.address, 25_000_000n, dummyPeerSig]),
    ]);
    const wrongLiveOp = {
      sender: leadAddr,
      nonce: await fx.entryPoint.getNonce(leadAddr, 0),
      initCode: '0x',
      callData: execContribute,
      accountGasLimits: pack128(500_000n, 500_000n),
      preVerificationGas: 50_000n,
      gasFees: pack128(1n, 1n),
      paymasterAndData: pmData,
      signature: '0x',
    };
    const wrongLiveHash: string = await fx.entryPoint.getUserOpHash(wrongLiveOp);
    const leadSig = lead.signingKey.sign(wrongLiveHash);
    wrongLiveOp.signature = ethers.concat(['0x00', leadSig.r, leadSig.s, ethers.toBeHex(leadSig.v, 1)]);
    await expect(fx.entryPoint.handleOps([wrongLiveOp], fx.relayer.address))
      .to.be.revertedWithCustomError(account, 'CallFailed')
      .withArgs(fx.Account.interface.encodeErrorResult('InvalidPaymentContext'));

    // 2. Non-canonical lead: same-runtime clones deployed outside the factory (both uninitialized and
    //    initialized with a non-zero signer) are rejected by contribute's canonical-address guard.
    const cloneCodeHash: string = await fx.factory.CLONE_RUNTIME_CODE_HASH();
    const uninitClone = await deployOutsideFactoryClone(fx.outsider, implAddr);
    const fakeInitClone = await deployOutsideFactoryClone(fx.outsider, implAddr);
    await initializeCloneAsFactory(fx, fakeInitClone, lead.address);
    await fx.token.mint(fakeInitClone, 100_000_000n);
    expect(ethers.keccak256(await ethers.provider.getCode(uninitClone))).to.equal(cloneCodeHash);
    expect(ethers.keccak256(await ethers.provider.getCode(fakeInitClone))).to.equal(cloneCodeHash);
    expect(fakeInitClone.toLowerCase()).to.not.equal(leadAddr.toLowerCase());
    expect(await fx.Account.attach(uninitClone).getFunction('signer')()).to.equal(ethers.ZeroAddress);
    expect(await fx.Account.attach(fakeInitClone).getFunction('signer')()).to.equal(lead.address);

    // 2a. Uninitialized foreign clone fails validation with NotInitialized and cannot invoke contribute.
    const sigForUninit = await signPeer(ethers.keccak256('0x1234'), uninitClone, 25_000_000n);
    const uninitContributeCall = fx.Account.interface.encodeFunctionData('execute', [
      peerAddr,
      0n,
      fx.Account.interface.encodeFunctionData('contribute', [fx.recipient.address, 25_000_000n, sigForUninit]),
    ]);
    await expect(fx.entryPoint.callAccount(uninitClone, uninitContributeCall))
      .to.be.revertedWithCustomError(account, 'CallFailed')
      .withArgs(fx.Account.interface.encodeErrorResult('InvalidPaymentContext'));
    expect(await fx.token.balanceOf(leadAddr)).to.equal(100_000_000n);
    expect(await fx.token.balanceOf(peerAddr)).to.equal(100_000_000n);
    expect(await fx.token.balanceOf(fakeInitClone)).to.equal(100_000_000n);
    expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(0n);

    // 2b. Initialized foreign clone exercised through a real unsponsored 0x02 handleOps payment:
    //     validation succeeds, EntryPoint establishes a live getCurrentUserOpHash(), fakeInitClone sets
    //     ACTIVE_PAYMENT_SLOT == opHash, and peer provides a valid EIP-712 Contribution signature bound
    //     to fakeInitClone. Rejection therefore isolates IOT2Factory(FACTORY).getAddress(leadSigner) != lead.
    const fakeLeadBuilt = await buildPaymentOp(fx, lead, [{ signer: peer, amount: 25_000_000n }], {
      sender: fakeInitClone,
      leadAmount: 50_000_000n,
      paymasterAndData: '0x',
    });
    expect(
      await fx.entryPoint.callValidateUserOp.staticCall(fakeInitClone, fakeLeadBuilt.op, fakeLeadBuilt.hash, 0n),
    ).to.equal((fakeLeadBuilt.expiry - 1n) << 160n);
    await expect(fx.entryPoint.handleOps([fakeLeadBuilt.op], fx.relayer.address))
      .to.be.revertedWithCustomError(account, 'InvalidPaymentContext');
    expect(await fx.token.balanceOf(fakeInitClone)).to.equal(100_000_000n);
    expect(await fx.token.balanceOf(leadAddr)).to.equal(100_000_000n);
    expect(await fx.token.balanceOf(peerAddr)).to.equal(100_000_000n);
    expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(0n);

    // 2c. Canonical success control: identical unsponsored 0x02 payment from the canonical factory clone succeeds.
    const canonicalLeadBuilt = await buildPaymentOp(fx, lead, [{ signer: peer, amount: 25_000_000n }], {
      leadAmount: 50_000_000n,
      paymasterAndData: '0x',
    });
    await fx.entryPoint.handleOps([canonicalLeadBuilt.op], fx.relayer.address);
    expect(await fx.token.balanceOf(fakeInitClone)).to.equal(100_000_000n);
    expect(await fx.token.balanceOf(leadAddr)).to.equal(50_000_000n);
    expect(await fx.token.balanceOf(peerAddr)).to.equal(75_000_000n);
    expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(75_000_000n);

    // 3. Reused live hash within the same transaction: while EntryPoint.getCurrentUserOpHash()
    //    remains live during ANNOUNCER.announce(), a re-entered executeUserOp with the exact
    //    same opHash hits peer's CONSUMED_PAYMENT_SLOT[opHash] and reverts InvalidPaymentContext.
    const recipientBeforeReentry = await fx.token.balanceOf(fx.recipient.address);
    const reentrantAnnouncerAddr = ethers.Wallet.createRandom().address;
    await setCode(reentrantAnnouncerAddr, '0x00');
    const reentrantFactory = await (await ethers.getContractFactory('CofferdamOT2AccountFactory')).deploy(
      ENTRYPOINT_V09,
      tokenAddr,
      reentrantAnnouncerAddr,
    );
    const reentrantPaymaster = await (await ethers.getContractFactory('CofferdamOT2Paymaster')).deploy(
      await reentrantFactory.getAddress(),
      fx.owner.address,
      fx.relayer.address,
      ethers.parseEther('0.01'),
    );
    const rFx = { ...fx, factory: reentrantFactory, paymaster: reentrantPaymaster };
    const rLead = ethers.Wallet.createRandom();
    const rPeer = ethers.Wallet.createRandom();
    const rLeadAddr: string = await reentrantFactory.getFunction('getAddress')(rLead.address);
    const rPeerAddr: string = await reentrantFactory.getFunction('getAddress')(rPeer.address);
    await fx.token.mint(rLeadAddr, 100_000_000n);
    await fx.token.mint(rPeerAddr, 100_000_000n);

    const buildReentrantAnnouncerCode = (payload: string) => {
      const len = ethers.dataLength(payload);
      // 1-shot TLOAD(0) guard; calls ENTRYPOINT_V09 with payload and bubbles revert data.
      const prefix = ethers.concat([
        '0x5f5c60385760015f5d61',
        ethers.toBeHex(len, 2),
        '0x603a5f395f5f61',
        ethers.toBeHex(len, 2),
        '0x5f5f73',
        ENTRYPOINT_V09,
        '0x5af16038573d5f5f3e3d5ffd5b00',
      ]);
      expect(ethers.dataLength(prefix)).to.equal(0x3a);
      return ethers.concat([prefix, payload]);
    };

    const reusedBuilt = await buildPaymentOp(rFx, rLead, [{ signer: rPeer, amount: 25_000_000n }], {
      leadAmount: 30_000_000n,
      announce: true,
      metadata: '0x01',
    });
    const reenterCall = fx.entryPoint.interface.encodeFunctionData('callAccount', [
      rLeadAddr,
      fx.Account.interface.encodeFunctionData('executeUserOp', [reusedBuilt.op, reusedBuilt.hash]),
    ]);
    await setCode(reentrantAnnouncerAddr, buildReentrantAnnouncerCode(reenterCall));

    await expect(fx.entryPoint.handleOps([reusedBuilt.op], fx.relayer.address))
      .to.be.revertedWithCustomError(account, 'InvalidPaymentContext');
    expect(await fx.token.balanceOf(rLeadAddr)).to.equal(100_000_000n);
    expect(await fx.token.balanceOf(rPeerAddr)).to.equal(100_000_000n);
    expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(recipientBeforeReentry);

    // Control check: with no peer, the same reentrant announcer successfully executes the
    // second executeUserOp(op, hash) and transfers 2 * leadAmount, proving the peer revert
    // above came specifically from CONSUMED_PAYMENT_SLOT[opHash].
    const controlBuilt = await buildPaymentOp(rFx, rLead, [], {
      leadAmount: 30_000_000n,
      announce: true,
      metadata: '0x01',
    });
    const controlReenterCall = fx.entryPoint.interface.encodeFunctionData('callAccount', [
      rLeadAddr,
      fx.Account.interface.encodeFunctionData('executeUserOp', [controlBuilt.op, controlBuilt.hash]),
    ]);
    await setCode(reentrantAnnouncerAddr, buildReentrantAnnouncerCode(controlReenterCall));
    await fx.entryPoint.handleOps([controlBuilt.op], fx.relayer.address);
    expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(recipientBeforeReentry + 60_000_000n);
  });

  it('rejects zero lead amount, zero recipient, wrong token, and bad ephemeral key in payment settlement', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    const peer = ethers.Wallet.createRandom();
    const leadAddr: string = await fx.factory.getFunction('getAddress')(lead.address);
    const peerAddr: string = await fx.factory.getFunction('getAddress')(peer.address);
    const account = fx.Account.attach(leadAddr);
    const otherToken = await (await ethers.getContractFactory('MockToken')).deploy('Other', 'OTH', 6);
    await fx.token.mint(leadAddr, 100_000_000n);
    await fx.token.mint(peerAddr, 100_000_000n);

    const cases = [
      // Zero lead amount (with peer and lead-only)
      await buildPaymentOp(fx, lead, [{ signer: peer, amount: 10_000_000n }], { leadAmount: 0n }),
      await buildPaymentOp(fx, lead, [], { leadAmount: 0n }),
      // Zero recipient
      await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n, recipient: ethers.ZeroAddress }),
      // Wrong token
      await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n, token: await otherToken.getAddress() }),
      // Bad ephemeral keys (empty with metadata, wrong lengths, wrong compressed-pubkey prefixes)
      await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n, ephemeralKey: '0x', metadata: '0x01' }),
      await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n, ephemeralKey: '0x02' + 'aa'.repeat(31), metadata: '0x01' }),
      await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n, ephemeralKey: '0x02' + 'aa'.repeat(33), metadata: '0x01' }),
      await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n, ephemeralKey: '0x00' + 'aa'.repeat(32), metadata: '0x01' }),
      await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n, ephemeralKey: '0x01' + 'aa'.repeat(32), metadata: '0x01' }),
      await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n, ephemeralKey: '0x04' + 'aa'.repeat(32), metadata: '0x01' }),
      // Valid ephemeral key paired with empty metadata
      await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n, ephemeralKey: '0x03' + 'aa'.repeat(32), metadata: '0x' }),
    ];

    for (const bad of cases) {
      await expect(fx.entryPoint.handleOps([bad.op], fx.relayer.address))
        .to.be.revertedWithCustomError(account, 'InvalidPayment');
    }
    expect(await fx.token.balanceOf(leadAddr)).to.equal(100_000_000n);
    expect(await fx.token.balanceOf(peerAddr)).to.equal(100_000_000n);
    expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(0n);
  });

  it('enforces paymaster admin authorization, cost cap boundary, short data, relayer code check, and disabled renounce', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    await fx.factory.createAccount(lead.address);
    const pmAddr = await fx.paymaster.getAddress();
    const tokenAddr = await fx.token.getAddress();
    const PaymasterFactory = await ethers.getContractFactory('CofferdamOT2Paymaster');

    // Fund paymaster deposit via receive() and verify owner withdraw guards.
    await fx.owner.sendTransaction({ to: pmAddr, value: ethers.parseEther('0.05') });
    expect(await fx.entryPoint.balanceOf(pmAddr)).to.equal(ethers.parseEther('0.05'));
    const pmAsOwner = fx.paymaster.connect(fx.owner);
    await expect(pmAsOwner.getFunction('withdrawTo')(ethers.ZeroAddress, 1n))
      .to.be.revertedWithCustomError(fx.paymaster, 'ZeroAddress');

    // Unauthorized admin & withdraw calls from both outsider and relayer revert with OwnableUnauthorizedAccount.
    for (const unauthorized of [fx.outsider, fx.relayer]) {
      const pm = fx.paymaster.connect(unauthorized);
      await expect(pm.getFunction('withdrawTo')(unauthorized.address, 1n))
        .to.be.revertedWithCustomError(fx.paymaster, 'OwnableUnauthorizedAccount')
        .withArgs(unauthorized.address);
      await expect(pm.getFunction('setRelayer')(ethers.Wallet.createRandom().address))
        .to.be.revertedWithCustomError(fx.paymaster, 'OwnableUnauthorizedAccount')
        .withArgs(unauthorized.address);
      await expect(pm.getFunction('setMaxCostPerOp')(ethers.parseEther('0.001')))
        .to.be.revertedWithCustomError(fx.paymaster, 'OwnableUnauthorizedAccount')
        .withArgs(unauthorized.address);
      await expect(pm.getFunction('setPaused')(true))
        .to.be.revertedWithCustomError(fx.paymaster, 'OwnableUnauthorizedAccount')
        .withArgs(unauthorized.address);
      await expect(pm.getFunction('transferOwnership')(unauthorized.address))
        .to.be.revertedWithCustomError(fx.paymaster, 'OwnableUnauthorizedAccount')
        .withArgs(unauthorized.address);
      await expect(pm.getFunction('renounceOwnership')())
        .to.be.revertedWithCustomError(fx.paymaster, 'OwnableUnauthorizedAccount')
        .withArgs(unauthorized.address);
    }

    // Owner withdraw succeeds.
    await pmAsOwner.getFunction('withdrawTo')(fx.owner.address, ethers.parseEther('0.02'));
    expect(await fx.entryPoint.balanceOf(pmAddr)).to.equal(ethers.parseEther('0.03'));

    // Renounce ownership is permanently disabled even for the owner.
    await expect(pmAsOwner.getFunction('renounceOwnership')())
      .to.be.revertedWithCustomError(fx.paymaster, 'RenounceDisabled');
    expect(await fx.paymaster.owner()).to.equal(fx.owner.address);

    // Cap bounds: zero and above ceiling rejected; exact cap accepted; cap + 1 rejected.
    await expect(pmAsOwner.getFunction('setMaxCostPerOp')(0n))
      .to.be.revertedWithCustomError(fx.paymaster, 'ZeroMaxCost');
    const aboveCeiling = ethers.parseEther('0.01') + 1n;
    await expect(pmAsOwner.getFunction('setMaxCostPerOp')(aboveCeiling))
      .to.be.revertedWithCustomError(fx.paymaster, 'CostCeilingExceeded')
      .withArgs(aboveCeiling);

    const cap = ethers.parseEther('0.005');
    await expect(pmAsOwner.getFunction('setMaxCostPerOp')(cap))
      .to.emit(fx.paymaster, 'MaxCostPerOpChanged')
      .withArgs(ethers.parseEther('0.01'), cap);

    const built = await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n });
    const [ctx, valid] = await fx.entryPoint.callValidatePaymaster.staticCall(pmAddr, built.op, built.hash, cap);
    expect(ctx).to.equal('0x');
    expect(valid).to.equal(0n);
    await expect(fx.entryPoint.callValidatePaymaster(pmAddr, built.op, built.hash, cap + 1n))
      .to.be.revertedWithCustomError(fx.paymaster, 'MaxCostExceeded')
      .withArgs(cap + 1n, cap);

    // Short paymasterAndData (< 52 bytes) is rejected.
    for (const shortPmData of [pmAddr, ethers.concat([pmAddr, '0x' + '00'.repeat(31)])]) {
      const shortBuilt = await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n, paymasterAndData: shortPmData });
      await expect(fx.entryPoint.callValidatePaymaster(pmAddr, shortBuilt.op, shortBuilt.hash, 1n))
        .to.be.revertedWithCustomError(fx.paymaster, 'InvalidPaymasterData');
    }

    // Relayer with code is rejected in constructor, setRelayer, and runtime validation (e.g. EIP-7702 delegation).
    await expect(PaymasterFactory.deploy(await fx.factory.getAddress(), fx.owner.address, tokenAddr, cap))
      .to.be.revertedWithCustomError(fx.paymaster, 'InvalidRelayer');
    await expect(pmAsOwner.getFunction('setRelayer')(tokenAddr))
      .to.be.revertedWithCustomError(fx.paymaster, 'InvalidRelayer');

    const eip7702Designator = '0xef0100' + '11'.repeat(20);
    await setCode(fx.relayer.address, eip7702Designator);
    try {
      await expect(fx.entryPoint.callValidatePaymaster(pmAddr, built.op, built.hash, 1n))
        .to.be.revertedWithCustomError(fx.paymaster, 'NotRelayer')
        .withArgs(fx.relayer.address);
    } finally {
      await setCode(fx.relayer.address, '0x');
    }
  });

  it('enforces sponsored delegate validation (paymaster != 0 && missingAccountFunds == 0, including prefunded accounts) while signer and payment modes still pay', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    await fx.factory.createAccount(lead.address);
    const leadAddr: string = await fx.factory.getFunction('getAddress')(lead.address);
    const pmAddr = await fx.paymaster.getAddress();
    const pmData = ethers.concat([pmAddr, ethers.toBeHex(150_000n, 16), ethers.toBeHex(0n, 16)]);
    const zeroPmData52 = ethers.concat([ethers.ZeroAddress, ethers.toBeHex(150_000n, 16), ethers.toBeHex(0n, 16)]);
    const shortPmData19 = '0x' + '11'.repeat(19);
    const account = fx.Account.attach(leadAddr);
    const counter = await (await ethers.getContractFactory('MockCounter')).deploy();
    const counterAddr = await counter.getAddress();
    const incSel = counter.interface.getFunction('increment')!.selector;
    const incExec = fx.Account.interface.encodeFunctionData('execute', [
      counterAddr,
      0n,
      counter.interface.encodeFunctionData('increment'),
    ]);
    const key = makeP256Key();
    const wrongDelegateKey = makeP256Key();
    const expiry = BigInt((await ethers.provider.getBlock('latest'))!.timestamp + 3600);
    await fx.entryPoint.callAccount(
      leadAddr,
      fx.Account.interface.encodeFunctionData('setDelegate', [key.qx, key.qy, counterAddr, expiry, [incSel]]),
    );

    const initialEth = ethers.parseEther('1');
    const fee = ethers.parseEther('0.005');
    await setBalance(leadAddr, initialEth);
    expect(await fx.entryPoint.balanceOf(leadAddr)).to.equal(0n);

    const buildOp = async (
      callData: string,
      paymasterAndData: string,
      nonce = 0n,
    ) => {
      const op = {
        sender: leadAddr,
        nonce,
        initCode: '0x',
        callData,
        accountGasLimits: pack128(500_000n, 500_000n),
        preVerificationGas: 50_000n,
        gasFees: pack128(1n, 1n),
        paymasterAndData,
        signature: '0x',
      };
      const hash: string = await fx.entryPoint.getUserOpHash(op);
      return { op, hash };
    };

    const assertZeroDeltas = async (expectedEth: bigint, expectedDeposit: bigint) => {
      expect(await ethers.provider.getBalance(leadAddr)).to.equal(expectedEth);
      expect(await fx.entryPoint.balanceOf(leadAddr)).to.equal(expectedDeposit);
    };

    // --- All four combinations of (paymaster present/absent) x (missingAccountFunds == 0 / > 0) ---

    // Combo 1 & 2: Paymaster absent (empty, < 20 bytes, 20-byte zero address, 52-byte zero paymaster)
    // with BOTH missingAccountFunds > 0 AND missingAccountFunds == 0 -> DelegateCallNotPermitted.
    for (const absentPm of ['0x', shortPmData19, ethers.ZeroAddress, zeroPmData52]) {
      const { op, hash } = await buildOp(incExec, absentPm);
      const validSig = ethers.concat(['0x01', key.sign(hash)]);
      const badSig = ethers.concat(['0x01', wrongDelegateKey.sign(hash)]);
      const shortSig = '0x01' + 'aa'.repeat(63);
      for (const missingFunds of [fee, 0n]) {
        for (const sig of [validSig, badSig, shortSig]) {
          await expect(fx.entryPoint.callValidateUserOp(leadAddr, { ...op, signature: sig }, hash, missingFunds))
            .to.be.revertedWithCustomError(account, 'DelegateCallNotPermitted');
        }
        await assertZeroDeltas(initialEth, 0n);
      }
    }

    // Combo 3: Paymaster present (52-byte and 20-byte nonzero) + missingAccountFunds > 0 ->
    // reverts DelegateCallNotPermitted before any delegate load, signature check or payment.
    for (const presentPm of [pmData, pmAddr]) {
      const { op, hash } = await buildOp(incExec, presentPm);
      const validSig = ethers.concat(['0x01', key.sign(hash)]);
      const badSig = ethers.concat(['0x01', wrongDelegateKey.sign(hash)]);
      const shortSig = '0x01' + 'aa'.repeat(63);
      for (const sig of [validSig, badSig, shortSig]) {
        await expect(fx.entryPoint.callValidateUserOp(leadAddr, { ...op, signature: sig }, hash, fee))
          .to.be.revertedWithCustomError(account, 'DelegateCallNotPermitted');
      }
      await assertZeroDeltas(initialEth, 0n);
    }

    // Combo 4: Paymaster present (52-byte and 20-byte boundary) + missingAccountFunds == 0 -> passes validation.
    for (const presentPm of [pmData, pmAddr]) {
      const { op, hash } = await buildOp(incExec, presentPm);
      const validDelegateOp = { ...op, signature: ethers.concat(['0x01', key.sign(hash)]) };
      const delegateVal = await fx.entryPoint.callValidateUserOp.staticCall(leadAddr, validDelegateOp, hash, 0n);
      expect(delegateVal).to.equal(expiry << 160n);
      await (await fx.entryPoint.callValidateUserOp(leadAddr, validDelegateOp, hash, 0n)).wait();
      await assertZeroDeltas(initialEth, 0n);
    }

    // --- Prefunded account via handleOps with MockOT2EntryPoint deposit accounting ---
    const initialDeposit = fee * 2n;
    await fx.entryPoint.depositTo(leadAddr, { value: initialDeposit });
    await fx.owner.sendTransaction({ to: pmAddr, value: fee * 2n });
    expect(await fx.entryPoint.balanceOf(leadAddr)).to.equal(initialDeposit);
    expect(await fx.entryPoint.balanceOf(pmAddr)).to.equal(fee * 2n);

    await fx.entryPoint.getFunction('setRequiredPrefund')(fee);
    try {
      // Prefunded account (deposit covers requiredPrefund so handleOps passes missingAccountFunds == 0),
      // no paymaster -> delegate op MUST still be rejected with DelegateCallNotPermitted and zero deltas.
      for (const unsponsoredPm of ['0x', zeroPmData52]) {
        const nonce: bigint = await fx.entryPoint.getNonce(leadAddr, 0);
        const { op, hash } = await buildOp(incExec, unsponsoredPm, nonce);
        const delegateOp = { ...op, signature: ethers.concat(['0x01', key.sign(hash)]) };
        await expect(fx.entryPoint.handleOps([delegateOp], fx.relayer.address))
          .to.be.revertedWithCustomError(account, 'DelegateCallNotPermitted');
        await assertZeroDeltas(initialEth, initialDeposit);
        expect(await counter.value()).to.equal(0n);
        expect(await fx.entryPoint.getNonce(leadAddr, 0)).to.equal(nonce);
      }

      // Positive control on the same prefunded account: unsponsored primary signer (0x00) op succeeds,
      // debits the EntryPoint deposit by `fee`, and leaves account ETH unchanged.
      {
        const nonce: bigint = await fx.entryPoint.getNonce(leadAddr, 0);
        const { op, hash } = await buildOp(incExec, '0x', nonce);
        const s = lead.signingKey.sign(hash);
        const signerOp = { ...op, signature: ethers.concat(['0x00', s.r, s.s, ethers.toBeHex(s.v, 1)]) };
        await fx.entryPoint.handleOps([signerOp], fx.relayer.address);
        expect(await counter.value()).to.equal(1n);
        await assertZeroDeltas(initialEth, initialDeposit - fee);
      }

      // Positive control on the same prefunded account: sponsored delegate (0x01) op succeeds,
      // debits only the paymaster deposit by `fee`, and leaves account ETH and deposit untouched.
      {
        const nonce: bigint = await fx.entryPoint.getNonce(leadAddr, 0);
        const { op, hash } = await buildOp(incExec, pmData, nonce);
        const sponsoredDelegateOp = { ...op, signature: ethers.concat(['0x01', key.sign(hash)]) };
        await fx.entryPoint.handleOps([sponsoredDelegateOp], fx.relayer.address);
        expect(await counter.value()).to.equal(2n);
        await assertZeroDeltas(initialEth, initialDeposit - fee);
        expect(await fx.entryPoint.balanceOf(pmAddr)).to.equal(fee);
      }
    } finally {
      await fx.entryPoint.getFunction('setRequiredPrefund')(0n);
    }

    const depositAfterHandleOps = initialDeposit - fee;

    // --- Positive prefund controls: signer (0x00) and explicitly unsponsored payment (0x02) still pay ---
    {
      const { op, hash } = await buildOp(incExec, '0x');
      const s = lead.signingKey.sign(hash);
      const signerOp = { ...op, signature: ethers.concat(['0x00', s.r, s.s, ethers.toBeHex(s.v, 1)]) };
      expect(await fx.entryPoint.callValidateUserOp.staticCall(leadAddr, signerOp, hash, fee)).to.equal(0n);
      await (await fx.entryPoint.callValidateUserOp(leadAddr, signerOp, hash, fee)).wait();
      await assertZeroDeltas(initialEth - fee, depositAfterHandleOps + fee);

      // Signer op with missingAccountFunds exceeding account ETH balance reverts DepositFailed.
      await expect(fx.entryPoint.callValidateUserOp(leadAddr, signerOp, hash, initialEth + 1n))
        .to.be.revertedWithCustomError(account, 'DepositFailed');
    }

    {
      const paymentBuilt = await buildPaymentOp(fx, lead, [], {
        leadAmount: 10_000_000n,
        paymasterAndData: '0x',
      });
      expect(paymentBuilt.op.paymasterAndData).to.equal('0x');
      expect(await fx.entryPoint.callValidateUserOp.staticCall(leadAddr, paymentBuilt.op, paymentBuilt.hash, fee))
        .to.equal((paymentBuilt.expiry - 1n) << 160n);
      await (await fx.entryPoint.callValidateUserOp(leadAddr, paymentBuilt.op, paymentBuilt.hash, fee)).wait();
      await assertZeroDeltas(initialEth - 2n * fee, depositAfterHandleOps + 2n * fee);
    }

    // --- Gate runs before delegate load: with no active delegate installed ---
    await fx.entryPoint.callAccount(leadAddr, fx.Account.interface.encodeFunctionData('revokeDelegate'));
    const ethBeforeRevokeChecks = initialEth - 2n * fee;
    const depositBeforeRevokeChecks = depositAfterHandleOps + 2n * fee;

    // Unsponsored (both missingFunds == 0 and > 0) and sponsored with missingFunds > 0 revert
    // DelegateCallNotPermitted before loading _delegate; only sponsored + missingFunds == 0 reaches NoActiveDelegate.
    const { op: unsponsoredNoDel, hash: unsponsoredNoDelHash } = await buildOp(incExec, '0x');
    const unsponsoredNoDelSigned = {
      ...unsponsoredNoDel,
      signature: ethers.concat(['0x01', key.sign(unsponsoredNoDelHash)]),
    };
    await expect(fx.entryPoint.callValidateUserOp(leadAddr, unsponsoredNoDelSigned, unsponsoredNoDelHash, 0n))
      .to.be.revertedWithCustomError(account, 'DelegateCallNotPermitted');
    await expect(fx.entryPoint.callValidateUserOp(leadAddr, unsponsoredNoDelSigned, unsponsoredNoDelHash, fee))
      .to.be.revertedWithCustomError(account, 'DelegateCallNotPermitted');

    const { op: sponsoredNoDel, hash: sponsoredNoDelHash } = await buildOp(incExec, pmData);
    const sponsoredNoDelSigned = {
      ...sponsoredNoDel,
      signature: ethers.concat(['0x01', key.sign(sponsoredNoDelHash)]),
    };
    await expect(fx.entryPoint.callValidateUserOp(leadAddr, sponsoredNoDelSigned, sponsoredNoDelHash, fee))
      .to.be.revertedWithCustomError(account, 'DelegateCallNotPermitted');
    await assertZeroDeltas(ethBeforeRevokeChecks, depositBeforeRevokeChecks);

    await expect(fx.entryPoint.callValidateUserOp(leadAddr, sponsoredNoDelSigned, sponsoredNoDelHash, 0n))
      .to.be.revertedWithCustomError(account, 'NoActiveDelegate');
    await assertZeroDeltas(ethBeforeRevokeChecks, depositBeforeRevokeChecks);
  });

  it('enforces factory constructor guards, idempotent createAccount, and CLONE_RUNTIME_CODE_HASH', async function () {
    const fx = await deployFixture();
    const Factory = await ethers.getContractFactory('CofferdamOT2AccountFactory');
    const Paymaster = await ethers.getContractFactory('CofferdamOT2Paymaster');
    const tokenAddr = await fx.token.getAddress();
    const announcerAddr = await fx.announcer.getAddress();

    // Zero dependency addresses revert ZeroAddress.
    await expect(Factory.deploy(ethers.ZeroAddress, tokenAddr, announcerAddr))
      .to.be.revertedWithCustomError(Factory, 'ZeroAddress');
    await expect(Factory.deploy(ENTRYPOINT_V09, ethers.ZeroAddress, announcerAddr))
      .to.be.revertedWithCustomError(Factory, 'ZeroAddress');
    await expect(Factory.deploy(ENTRYPOINT_V09, tokenAddr, ethers.ZeroAddress))
      .to.be.revertedWithCustomError(Factory, 'ZeroAddress');

    // Wrong EntryPoint (even with deployed runtime code) reverts InvalidGeneration.
    const wrongEpContract = await (await ethers.getContractFactory('MockOT2EntryPoint')).deploy();
    await expect(Factory.deploy(await wrongEpContract.getAddress(), tokenAddr, announcerAddr))
      .to.be.revertedWithCustomError(Factory, 'InvalidGeneration');
    const ENTRYPOINT_V07 = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';
    const epRuntime = await ethers.provider.getCode(ENTRYPOINT_V09);
    await setCode(ENTRYPOINT_V07, epRuntime);
    try {
      await expect(Factory.deploy(ENTRYPOINT_V07, tokenAddr, announcerAddr))
        .to.be.revertedWithCustomError(Factory, 'InvalidGeneration');
    } finally {
      await setCode(ENTRYPOINT_V07, '0x');
    }

    // Dependency addresses without code revert InvalidGeneration.
    await expect(Factory.deploy(ENTRYPOINT_V09, fx.outsider.address, announcerAddr))
      .to.be.revertedWithCustomError(Factory, 'InvalidGeneration');
    await expect(Factory.deploy(ENTRYPOINT_V09, tokenAddr, fx.outsider.address))
      .to.be.revertedWithCustomError(Factory, 'InvalidGeneration');
    await setCode(ENTRYPOINT_V09, '0x');
    try {
      await expect(Factory.deploy(ENTRYPOINT_V09, tokenAddr, announcerAddr))
        .to.be.revertedWithCustomError(Factory, 'InvalidGeneration');
    } finally {
      await setCode(ENTRYPOINT_V09, epRuntime);
    }

    // Paymaster rejects codeless factory, factory with wrong EntryPoint, and factory with zero code hash.
    const cap = ethers.parseEther('0.005');
    await expect(Paymaster.deploy(fx.outsider.address, fx.owner.address, fx.relayer.address, cap))
      .to.be.revertedWithCustomError(Paymaster, 'InvalidFactory');
    const BadFactory = await ethers.getContractFactory('MockOT2BadFactory');
    const wrongEpFactory = await BadFactory.deploy(await wrongEpContract.getAddress(), await fx.factory.CLONE_RUNTIME_CODE_HASH());
    await expect(Paymaster.deploy(await wrongEpFactory.getAddress(), fx.owner.address, fx.relayer.address, cap))
      .to.be.revertedWithCustomError(Paymaster, 'InvalidFactory');
    const zeroHashFactory = await BadFactory.deploy(ENTRYPOINT_V09, ethers.ZeroHash);
    await expect(Paymaster.deploy(await zeroHashFactory.getAddress(), fx.owner.address, fx.relayer.address, cap))
      .to.be.revertedWithCustomError(Paymaster, 'InvalidFactory');

    // createAccount called twice is idempotent and returns the exact same address.
    const signer = ethers.Wallet.createRandom();
    const predicted: string = await fx.factory.getFunction('getAddress')(signer.address);
    expect(await ethers.provider.getCode(predicted)).to.equal('0x');

    expect(await fx.factory.createAccount.staticCall(signer.address)).to.equal(predicted);
    const firstTx = await fx.factory.createAccount(signer.address);
    await expect(firstTx)
      .to.emit(fx.factory, 'OneTimeAccountDeployed')
      .withArgs(predicted, signer.address);
    const account = fx.Account.attach(predicted);
    expect(await account.getFunction('signer')()).to.equal(signer.address);

    // Second call returns the same address and emits no deployment event.
    expect(await fx.factory.createAccount.staticCall(signer.address)).to.equal(predicted);
    const secondTx = await fx.factory.createAccount(signer.address);
    const secondReceipt = await secondTx.wait();
    expect(secondReceipt?.logs.length).to.equal(0);
    expect(await account.getFunction('signer')()).to.equal(signer.address);

    // Clone runtime code hash equals CLONE_RUNTIME_CODE_HASH (and matches CREATE2 INIT_CODE_HASH).
    const runtimeCode = await ethers.provider.getCode(predicted);
    expect(ethers.dataLength(runtimeCode)).to.equal(45);
    const expectedCodeHash: string = await fx.factory.CLONE_RUNTIME_CODE_HASH();
    expect(ethers.keccak256(runtimeCode)).to.equal(expectedCodeHash);
    expect(await fx.paymaster.CLONE_RUNTIME_CODE_HASH()).to.equal(expectedCodeHash);

    const salt = ethers.zeroPadValue(signer.address, 32);
    const initCodeHash: string = await fx.factory.INIT_CODE_HASH();
    expect(ethers.getCreate2Address(await fx.factory.getAddress(), salt, initCodeHash)).to.equal(predicted);
  });

  it('handles non-standard and adversarial ERC-20 tokens (return false, void return, fee-on-transfer, blocked transfer)', async function () {
    const base = await deployFixture();
    const Factory = await ethers.getContractFactory('CofferdamOT2AccountFactory');
    const Paymaster = await ethers.getContractFactory('CofferdamOT2Paymaster');

    const setupWithToken = async (customToken: Awaited<ReturnType<typeof base.token.waitForDeployment>>) => {
      const tokenAddr = await customToken.getAddress();
      const announcer = await (await ethers.getContractFactory('MockOT2Announcer')).deploy();
      const factory = await Factory.deploy(ENTRYPOINT_V09, tokenAddr, await announcer.getAddress());
      const paymaster = await Paymaster.deploy(
        await factory.getAddress(),
        base.owner.address,
        base.relayer.address,
        ethers.parseEther('0.01'),
      );
      const fx = { ...base, token: customToken, announcer, factory, paymaster };
      const lead = ethers.Wallet.createRandom();
      const peer = ethers.Wallet.createRandom();
      const leadAddr: string = await factory.getFunction('getAddress')(lead.address);
      const peerAddr: string = await factory.getFunction('getAddress')(peer.address);
      const account = base.Account.attach(leadAddr);
      return { fx, tokenAddr, lead, peer, leadAddr, peerAddr, account };
    };

    const countAnn = async (announcer: typeof base.announcer) =>
      (await announcer.queryFilter(announcer.filters.Announcement())).length;

    // 1. Token returning false on transfer -> SafeERC20FailedOperation(token).
    {
      const retFalse = await (await ethers.getContractFactory('MockOT2ReturnFalseToken')).deploy();
      const s = await setupWithToken(retFalse as unknown as typeof base.token);
      await retFalse.mint(s.leadAddr, 50_000_000n);
      await retFalse.mint(s.peerAddr, 25_000_000n);
      const built = await buildPaymentOp(s.fx, s.lead, [{ signer: s.peer, amount: 25_000_000n }], {
        leadAmount: 50_000_000n,
        announce: true,
      });

      // Peer transfer returns false.
      await retFalse.setFailSender(s.peerAddr, true);
      await expect(s.fx.entryPoint.handleOps([built.op], s.fx.relayer.address))
        .to.be.revertedWithCustomError(s.account, 'SafeERC20FailedOperation')
        .withArgs(s.tokenAddr);
      expect(await retFalse.balanceOf(s.leadAddr)).to.equal(50_000_000n);
      expect(await retFalse.balanceOf(s.peerAddr)).to.equal(25_000_000n);
      expect(await retFalse.balanceOf(s.fx.recipient.address)).to.equal(0n);
      expect(await countAnn(s.fx.announcer)).to.equal(0);

      // Lead transfer returns false (peer transfer must roll back atomically).
      await retFalse.setFailSender(s.peerAddr, false);
      await retFalse.setFailSender(s.leadAddr, true);
      await expect(s.fx.entryPoint.handleOps([built.op], s.fx.relayer.address))
        .to.be.revertedWithCustomError(s.account, 'SafeERC20FailedOperation')
        .withArgs(s.tokenAddr);
      expect(await retFalse.balanceOf(s.leadAddr)).to.equal(50_000_000n);
      expect(await retFalse.balanceOf(s.peerAddr)).to.equal(25_000_000n);
      expect(await retFalse.balanceOf(s.fx.recipient.address)).to.equal(0n);
      expect(await countAnn(s.fx.announcer)).to.equal(0);
    }

    // 2. Token returning nothing (USDT-style void return): honest transfer succeeds; silent no-op reverts InexactTransfer.
    {
      const voidToken = await (await ethers.getContractFactory('MockOT2VoidReturnToken')).deploy();
      const s = await setupWithToken(voidToken as unknown as typeof base.token);
      await voidToken.mint(s.leadAddr, 50_000_000n);
      await voidToken.mint(s.peerAddr, 25_000_000n);
      const built = await buildPaymentOp(s.fx, s.lead, [{ signer: s.peer, amount: 25_000_000n }], {
        leadAmount: 50_000_000n,
        announce: true,
      });

      // Silent no-op void return is caught by exact balance-delta checks.
      await voidToken.setSilentNoop(true);
      await expect(s.fx.entryPoint.handleOps([built.op], s.fx.relayer.address))
        .to.be.revertedWithCustomError(s.account, 'InexactTransfer');
      expect(await voidToken.balanceOf(s.leadAddr)).to.equal(50_000_000n);
      expect(await voidToken.balanceOf(s.peerAddr)).to.equal(25_000_000n);
      expect(await voidToken.balanceOf(s.fx.recipient.address)).to.equal(0n);
      expect(await countAnn(s.fx.announcer)).to.equal(0);

      // Honest void-return transfer succeeds end-to-end.
      await voidToken.setSilentNoop(false);
      await s.fx.entryPoint.handleOps([built.op], s.fx.relayer.address);
      expect(await voidToken.balanceOf(s.leadAddr)).to.equal(0n);
      expect(await voidToken.balanceOf(s.peerAddr)).to.equal(0n);
      expect(await voidToken.balanceOf(s.fx.recipient.address)).to.equal(75_000_000n);
      expect(await countAnn(s.fx.announcer)).to.equal(1);
    }

    // 3a. Receiver-shortfall fee-on-transfer token (MockFeeToken, 1% burn) -> InexactTransfer.
    {
      const feeToken = await (await ethers.getContractFactory('MockFeeToken')).deploy();
      const s = await setupWithToken(feeToken as unknown as typeof base.token);
      await feeToken.mint(s.leadAddr, 50_000_000n);
      await feeToken.mint(s.peerAddr, 25_000_000n);

      const multi = await buildPaymentOp(s.fx, s.lead, [{ signer: s.peer, amount: 25_000_000n }], {
        leadAmount: 50_000_000n,
        announce: true,
      });
      await expect(s.fx.entryPoint.handleOps([multi.op], s.fx.relayer.address))
        .to.be.revertedWithCustomError(s.account, 'InexactTransfer');

      const leadOnly = await buildPaymentOp(s.fx, s.lead, [], { leadAmount: 50_000_000n, announce: true });
      await expect(s.fx.entryPoint.handleOps([leadOnly.op], s.fx.relayer.address))
        .to.be.revertedWithCustomError(s.account, 'InexactTransfer');

      expect(await feeToken.balanceOf(s.leadAddr)).to.equal(50_000_000n);
      expect(await feeToken.balanceOf(s.peerAddr)).to.equal(25_000_000n);
      expect(await feeToken.balanceOf(s.fx.recipient.address)).to.equal(0n);
      expect(await countAnn(s.fx.announcer)).to.equal(0);
    }

    // 3b. Sender-extra-debit fee-on-transfer token (debits amount + 1 for configured sender) ->
    //     isolates the peer debit check in `contribute` from the lead debit check in `_settle` (M24).
    {
      const senderFee = await (await ethers.getContractFactory('MockOT2SenderFeeToken')).deploy();
      const s = await setupWithToken(senderFee as unknown as typeof base.token);
      await senderFee.mint(s.leadAddr, 50_000_001n);
      await senderFee.mint(s.peerAddr, 25_000_001n);

      const multi = await buildPaymentOp(s.fx, s.lead, [{ signer: s.peer, amount: 25_000_000n }], {
        leadAmount: 50_000_000n,
        announce: true,
      });

      // Peer-only extra debit while lead transfers exact amount -> caught by `contribute` check.
      await senderFee.getFunction('setFeeSender')(s.peerAddr, true);
      await senderFee.getFunction('setFeeSender')(s.leadAddr, false);
      await expect(s.fx.entryPoint.handleOps([multi.op], s.fx.relayer.address))
        .to.be.revertedWithCustomError(s.account, 'InexactTransfer');
      expect(await senderFee.balanceOf(s.leadAddr)).to.equal(50_000_001n);
      expect(await senderFee.balanceOf(s.peerAddr)).to.equal(25_000_001n);
      expect(await senderFee.balanceOf(s.fx.recipient.address)).to.equal(0n);
      expect(await countAnn(s.fx.announcer)).to.equal(0);

      // Lead-only extra debit after exact peer transfer -> caught by `_settle` check and rolls back peer transfer.
      await senderFee.getFunction('setFeeSender')(s.peerAddr, false);
      await senderFee.getFunction('setFeeSender')(s.leadAddr, true);
      await expect(s.fx.entryPoint.handleOps([multi.op], s.fx.relayer.address))
        .to.be.revertedWithCustomError(s.account, 'InexactTransfer');
      expect(await senderFee.balanceOf(s.leadAddr)).to.equal(50_000_001n);
      expect(await senderFee.balanceOf(s.peerAddr)).to.equal(25_000_001n);
      expect(await senderFee.balanceOf(s.fx.recipient.address)).to.equal(0n);
      expect(await countAnn(s.fx.announcer)).to.equal(0);

      const leadOnly = await buildPaymentOp(s.fx, s.lead, [], { leadAmount: 50_000_000n, announce: true });
      await expect(s.fx.entryPoint.handleOps([leadOnly.op], s.fx.relayer.address))
        .to.be.revertedWithCustomError(s.account, 'InexactTransfer');
      expect(await senderFee.balanceOf(s.leadAddr)).to.equal(50_000_001n);
      expect(await senderFee.balanceOf(s.peerAddr)).to.equal(25_000_001n);
      expect(await senderFee.balanceOf(s.fx.recipient.address)).to.equal(0n);
      expect(await countAnn(s.fx.announcer)).to.equal(0);

      // Control: with neither sender flagged, the exact same multi-source op settles cleanly.
      await senderFee.getFunction('setFeeSender')(s.leadAddr, false);
      await s.fx.entryPoint.handleOps([multi.op], s.fx.relayer.address);
      expect(await senderFee.balanceOf(s.leadAddr)).to.equal(1n);
      expect(await senderFee.balanceOf(s.peerAddr)).to.equal(1n);
      expect(await senderFee.balanceOf(s.fx.recipient.address)).to.equal(75_000_000n);
      expect(await countAnn(s.fx.announcer)).to.equal(1);
    }

    // 4. Token that blocks transfers (blocklist revert) -> exact TransferBlocked(from, to) bubbles and rolls back.
    {
      const blockedToken = await (await ethers.getContractFactory('MockOT2BlockedToken')).deploy();
      const s = await setupWithToken(blockedToken as unknown as typeof base.token);
      await blockedToken.mint(s.leadAddr, 50_000_000n);
      await blockedToken.mint(s.peerAddr, 25_000_000n);
      const built = await buildPaymentOp(s.fx, s.lead, [{ signer: s.peer, amount: 25_000_000n }], {
        leadAmount: 50_000_000n,
        announce: true,
      });

      // Peer blocked.
      await blockedToken.setBlocked(s.peerAddr, true);
      await expect(s.fx.entryPoint.handleOps([built.op], s.fx.relayer.address))
        .to.be.revertedWithCustomError(blockedToken, 'TransferBlocked')
        .withArgs(s.peerAddr, s.fx.recipient.address);

      // Lead blocked (peer transfer must roll back).
      await blockedToken.setBlocked(s.peerAddr, false);
      await blockedToken.setBlocked(s.leadAddr, true);
      await expect(s.fx.entryPoint.handleOps([built.op], s.fx.relayer.address))
        .to.be.revertedWithCustomError(blockedToken, 'TransferBlocked')
        .withArgs(s.leadAddr, s.fx.recipient.address);

      // Recipient blocked (reverts on first transfer from peer).
      await blockedToken.setBlocked(s.leadAddr, false);
      await blockedToken.setBlocked(s.fx.recipient.address, true);
      await expect(s.fx.entryPoint.handleOps([built.op], s.fx.relayer.address))
        .to.be.revertedWithCustomError(blockedToken, 'TransferBlocked')
        .withArgs(s.peerAddr, s.fx.recipient.address);

      expect(await blockedToken.balanceOf(s.leadAddr)).to.equal(50_000_000n);
      expect(await blockedToken.balanceOf(s.peerAddr)).to.equal(25_000_000n);
      expect(await blockedToken.balanceOf(s.fx.recipient.address)).to.equal(0n);
      expect(await countAnn(s.fx.announcer)).to.equal(0);
    }
  });

  it('rejects invalid delegate configuration and calls (invalid key, wrong target, selector limits, nonzero value, mixed batch, expired validity)', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    await fx.factory.createAccount(lead.address);
    const leadAddr: string = await fx.factory.getFunction('getAddress')(lead.address);
    const account = fx.Account.attach(leadAddr);
    const counter = await (await ethers.getContractFactory('MockCounter')).deploy();
    const otherCounter = await (await ethers.getContractFactory('MockCounter')).deploy();
    const counterAddr = await counter.getAddress();
    const otherCounterAddr = await otherCounter.getAddress();
    const incSel = counter.interface.getFunction('increment')!.selector;
    const incCall = counter.interface.encodeFunctionData('increment');
    const key = makeP256Key();
    const wrongKey = makeP256Key();
    const now = BigInt((await ethers.provider.getBlock('latest'))!.timestamp);
    const validExpiry = now + 3600n;

    // 1. Invalid P-256 keys rejected by setDelegate with InvalidDelegateKey.
    const P256_P = '0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff';
    const flippedQy = ethers.toBeHex(BigInt(key.qy) ^ 1n, 32);
    for (const [qx, qy] of [
      [ethers.ZeroHash, ethers.ZeroHash],
      [ethers.toBeHex(1n, 32), ethers.toBeHex(1n, 32)],
      [key.qx, flippedQy],
      [P256_P, ethers.toBeHex(1n, 32)],
    ]) {
      const data = fx.Account.interface.encodeFunctionData('setDelegate', [qx, qy, counterAddr, validExpiry, [incSel]]);
      await expect(fx.entryPoint.callAccount(leadAddr, data))
        .to.be.revertedWithCustomError(account, 'InvalidDelegateKey');
    }

    // 2. Wrong targets (zero address and self) rejected by setDelegate with InvalidDelegateTarget.
    for (const badTarget of [ethers.ZeroAddress, leadAddr]) {
      const data = fx.Account.interface.encodeFunctionData('setDelegate', [key.qx, key.qy, badTarget, validExpiry, [incSel]]);
      await expect(fx.entryPoint.callAccount(leadAddr, data))
        .to.be.revertedWithCustomError(account, 'InvalidDelegateTarget');
    }

    // 3. Selector limits: empty, > MAX_DELEGATE_SELECTORS (9), and zero selector revert InvalidDelegateSelectors.
    const nineSelectors = Array.from({ length: 9 }, (_, i) => ethers.toBeHex(0x11111111 + i, 4));
    for (const badSelectors of [[], nineSelectors, [incSel, '0x00000000']]) {
      const data = fx.Account.interface.encodeFunctionData('setDelegate', [key.qx, key.qy, counterAddr, validExpiry, badSelectors]);
      await expect(fx.entryPoint.callAccount(leadAddr, data))
        .to.be.revertedWithCustomError(account, 'InvalidDelegateSelectors');
    }

    // Positive boundary: exact MAX_DELEGATE_SELECTORS (8) installs and validates 1st and 8th selectors.
    const eightSelectors = [incSel, ...Array.from({ length: 7 }, (_, i) => ethers.toBeHex(0x22222221 + i, 4))];
    await fx.entryPoint.callAccount(
      leadAddr,
      fx.Account.interface.encodeFunctionData('setDelegate', [key.qx, key.qy, counterAddr, validExpiry, eightSelectors]),
    );
    expect(await account.getFunction('delegateSelectors')()).to.deep.equal(eightSelectors);

    const pmData = ethers.concat([await fx.paymaster.getAddress(), ethers.toBeHex(150_000n, 16), ethers.toBeHex(0n, 16)]);
    const buildDelegateOp = async (
      callData: string,
      opts: { sigOverride?: (hash: string) => string; nonce?: bigint } = {},
    ) => {
      const op = {
        sender: leadAddr,
        nonce: opts.nonce ?? await fx.entryPoint.getNonce(leadAddr, 0),
        initCode: '0x',
        callData,
        accountGasLimits: pack128(500_000n, 500_000n),
        preVerificationGas: 50_000n,
        gasFees: pack128(1n, 1n),
        paymasterAndData: pmData,
        signature: '0x',
      };
      const hash: string = await fx.entryPoint.getUserOpHash(op);
      op.signature = opts.sigOverride ? opts.sigOverride(hash) : ethers.concat(['0x01', key.sign(hash)]);
      return { op, hash };
    };

    const eighthSelExec = fx.Account.interface.encodeFunctionData('execute', [counterAddr, 0n, eightSelectors[7]]);
    const eighthOp = await buildDelegateOp(eighthSelExec);
    expect(await fx.entryPoint.callValidateUserOp.staticCall(leadAddr, eighthOp.op, eighthOp.hash, 0n))
      .to.equal(validExpiry << 160n);

    // Narrow delegate to [incSel] with a near expiry for call restriction & expiry checks.
    const nearExpiry = BigInt((await ethers.provider.getBlock('latest'))!.timestamp) + 120n;
    await fx.entryPoint.callAccount(
      leadAddr,
      fx.Account.interface.encodeFunctionData('setDelegate', [key.qx, key.qy, counterAddr, nearExpiry, [incSel]]),
    );

    // 4. Wrong target, disallowed/short selector, nonzero value, and mixed/malformed batches -> DelegateCallNotPermitted.
    const forbiddenCallDatas = [
      // Wrong target
      fx.Account.interface.encodeFunctionData('execute', [otherCounterAddr, 0n, incCall]),
      fx.Account.interface.encodeFunctionData('execute', [leadAddr, 0n, fx.Account.interface.encodeFunctionData('revokeDelegate')]),
      // Selector outside allowlist & short inner calldata
      fx.Account.interface.encodeFunctionData('execute', [counterAddr, 0n, '0xdeadbeef']),
      fx.Account.interface.encodeFunctionData('execute', [counterAddr, 0n, '0x']),
      fx.Account.interface.encodeFunctionData('execute', [counterAddr, 0n, '0x1234']),
      // Disallowed outer calls & short outer calldata
      fx.Account.interface.encodeFunctionData('revokeDelegate'),
      '0x1234',
      // Nonzero value
      fx.Account.interface.encodeFunctionData('execute', [counterAddr, 1n, incCall]),
      fx.Account.interface.encodeFunctionData('executeBatch', [[counterAddr], [1n], [incCall]]),
      // Mixed batches (valid first call, invalid second call)
      fx.Account.interface.encodeFunctionData('executeBatch', [[counterAddr, otherCounterAddr], [0n, 0n], [incCall, incCall]]),
      fx.Account.interface.encodeFunctionData('executeBatch', [[counterAddr, counterAddr], [0n, 0n], [incCall, '0xdeadbeef']]),
      fx.Account.interface.encodeFunctionData('executeBatch', [[counterAddr, counterAddr], [0n, 1n], [incCall, incCall]]),
      // Empty batch and mismatched batch array lengths
      fx.Account.interface.encodeFunctionData('executeBatch', [[], [], []]),
      fx.Account.interface.encodeFunctionData('executeBatch', [[counterAddr], [0n, 0n], [incCall]]),
    ];
    for (const badCallData of forbiddenCallDatas) {
      const bad = await buildDelegateOp(badCallData);
      await expect(fx.entryPoint.callValidateUserOp(leadAddr, bad.op, bad.hash, 0n))
        .to.be.revertedWithCustomError(account, 'DelegateCallNotPermitted');
    }

    // Positive control: pure valid batch executes via handleOps.
    const validBatch = await buildDelegateOp(
      fx.Account.interface.encodeFunctionData('executeBatch', [[counterAddr, counterAddr], [0n, 0n], [incCall, incCall]]),
    );
    await fx.entryPoint.handleOps([validBatch.op], fx.relayer.address);
    expect(await counter.value()).to.equal(2n);

    // Invalid signature kind (empty and unknown 0x03) -> InvalidSignatureKind.
    const validExec = fx.Account.interface.encodeFunctionData('execute', [counterAddr, 0n, incCall]);
    for (const badSig of ['0x', '0x03' + 'aa'.repeat(65)]) {
      const badKind = await buildDelegateOp(validExec, { sigOverride: () => badSig });
      await expect(fx.entryPoint.callValidateUserOp(leadAddr, badKind.op, badKind.hash, 0n))
        .to.be.revertedWithCustomError(account, 'InvalidSignatureKind');
    }

    // Bad P-256 signature length (64 / 66 bytes) and wrong P-256 key -> SIG_VALIDATION_FAILED (1) & AA24.
    for (const sigOverride of [
      () => '0x01' + 'aa'.repeat(63),
      () => '0x01' + 'aa'.repeat(65),
      (hash: string) => ethers.concat(['0x01', wrongKey.sign(hash)]),
    ]) {
      const badSigOp = await buildDelegateOp(validExec, { sigOverride });
      expect(await fx.entryPoint.callValidateUserOp.staticCall(leadAddr, badSigOp.op, badSigOp.hash, 0n)).to.equal(1n);
      await expect(fx.entryPoint.handleOps([badSigOp.op], fx.relayer.address))
        .to.be.revertedWithCustomError(fx.entryPoint, 'FailedOp')
        .withArgs(0n, 'AA24 signature error');
    }

    // 5. Expired validity boundary: succeeds at exact block.timestamp == expiry, fails at expiry + 1 with AA22.
    await time.setNextBlockTimestamp(nearExpiry);
    const atExpiryOp = await buildDelegateOp(validExec);
    await fx.entryPoint.handleOps([atExpiryOp.op], fx.relayer.address);
    expect(await counter.value()).to.equal(3n);

    await time.setNextBlockTimestamp(nearExpiry + 1n);
    const expiredOp = await buildDelegateOp(validExec);
    await expect(fx.entryPoint.handleOps([expiredOp.op], fx.relayer.address))
      .to.be.revertedWithCustomError(fx.entryPoint, 'FailedOp')
      .withArgs(0n, 'AA22 expired or not due');
    expect(await counter.value()).to.equal(3n);
  });

  it('enforces paymaster pending-owner collision, ownership acceptance and cancellation, and zero-cost validation', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    await fx.factory.createAccount(lead.address);
    const pmAddr = await fx.paymaster.getAddress();
    const pmAsOwner = fx.paymaster.connect(fx.owner);
    const built = await buildPaymentOp(fx, lead, [], { leadAmount: 10_000_000n });

    // 1. Validation with zero cost succeeds and still enforces pause and relayer guards.
    const [ctx0, valid0] = await fx.entryPoint.callValidatePaymaster.staticCall(pmAddr, built.op, built.hash, 0n);
    expect(ctx0).to.equal('0x');
    expect(valid0).to.equal(0n);

    for (const wrongOrigin of [fx.outsider, fx.owner]) {
      await expect(
        fx.entryPoint.connect(wrongOrigin).getFunction('callValidatePaymaster')(pmAddr, built.op, built.hash, 0n),
      )
        .to.be.revertedWithCustomError(fx.paymaster, 'NotRelayer')
        .withArgs(wrongOrigin.address);
    }

    await pmAsOwner.getFunction('setPaused')(true);
    await expect(fx.entryPoint.callValidatePaymaster(pmAddr, built.op, built.hash, 0n))
      .to.be.revertedWithCustomError(fx.paymaster, 'SponsorshipPaused');
    await pmAsOwner.getFunction('setPaused')(false);

    // 2. Direct owner/relayer collision guards.
    await expect(pmAsOwner.getFunction('transferOwnership')(fx.relayer.address))
      .to.be.revertedWithCustomError(fx.paymaster, 'InvalidRelayer');
    await expect(pmAsOwner.getFunction('setRelayer')(fx.owner.address))
      .to.be.revertedWithCustomError(fx.paymaster, 'InvalidRelayer');
    await expect(pmAsOwner.getFunction('setRelayer')(ethers.ZeroAddress))
      .to.be.revertedWithCustomError(fx.paymaster, 'InvalidRelayer');

    // 3. Pending-owner collision: setRelayer(pendingOwner) reverts InvalidRelayer.
    await expect(pmAsOwner.getFunction('transferOwnership')(fx.outsider.address))
      .to.emit(fx.paymaster, 'OwnershipTransferStarted')
      .withArgs(fx.owner.address, fx.outsider.address);
    expect(await fx.paymaster.pendingOwner()).to.equal(fx.outsider.address);
    expect(await fx.paymaster.owner()).to.equal(fx.owner.address);

    await expect(pmAsOwner.getFunction('setRelayer')(fx.outsider.address))
      .to.be.revertedWithCustomError(fx.paymaster, 'InvalidRelayer');
    await expect(fx.paymaster.connect(fx.relayer).getFunction('acceptOwnership')())
      .to.be.revertedWithCustomError(fx.paymaster, 'OwnableUnauthorizedAccount')
      .withArgs(fx.relayer.address);

    // 4. Ownership cancellation via transferOwnership(address(0)): clears pendingOwner and unblocks setRelayer.
    await pmAsOwner.getFunction('transferOwnership')(ethers.ZeroAddress);
    expect(await fx.paymaster.pendingOwner()).to.equal(ethers.ZeroAddress);
    expect(await fx.paymaster.owner()).to.equal(fx.owner.address);

    await expect(fx.paymaster.connect(fx.outsider).getFunction('acceptOwnership')())
      .to.be.revertedWithCustomError(fx.paymaster, 'OwnableUnauthorizedAccount')
      .withArgs(fx.outsider.address);

    await expect(pmAsOwner.getFunction('setRelayer')(fx.outsider.address))
      .to.emit(fx.paymaster, 'RelayerChanged')
      .withArgs(fx.relayer.address, fx.outsider.address);
    await pmAsOwner.getFunction('setRelayer')(fx.relayer.address);

    // 5. Ownership acceptance: transfers control to new owner, revokes old owner, and enforces new owner/relayer separation.
    const nextOwner = fx.recipient;
    await pmAsOwner.getFunction('transferOwnership')(nextOwner.address);
    await expect(fx.paymaster.connect(nextOwner).getFunction('acceptOwnership')())
      .to.emit(fx.paymaster, 'OwnershipTransferred')
      .withArgs(fx.owner.address, nextOwner.address);
    expect(await fx.paymaster.owner()).to.equal(nextOwner.address);
    expect(await fx.paymaster.pendingOwner()).to.equal(ethers.ZeroAddress);

    await expect(pmAsOwner.getFunction('setPaused')(true))
      .to.be.revertedWithCustomError(fx.paymaster, 'OwnableUnauthorizedAccount')
      .withArgs(fx.owner.address);

    const pmAsNewOwner = fx.paymaster.connect(nextOwner);
    await expect(pmAsNewOwner.getFunction('setRelayer')(nextOwner.address))
      .to.be.revertedWithCustomError(fx.paymaster, 'InvalidRelayer');
    await expect(pmAsNewOwner.getFunction('setRelayer')(fx.owner.address))
      .to.emit(fx.paymaster, 'RelayerChanged')
      .withArgs(fx.relayer.address, fx.owner.address);
    await expect(pmAsNewOwner.getFunction('setPaused')(true))
      .to.emit(fx.paymaster, 'PausedSet')
      .withArgs(true);
    await pmAsNewOwner.getFunction('setPaused')(false);
  });

  it('settles a full 33-source payment (lead + MAX_PEERS=32 peers) end-to-end and rejects 33 peers in validation', async function () {
    const fx = await deployFixture();
    const lead = ethers.Wallet.createRandom();
    const leadAddr: string = await fx.factory.getFunction('getAddress')(lead.address);
    const account = fx.Account.attach(leadAddr);

    // Create 33 distinct peer wallets.
    const peerWallets: Wallet[] = [];
    const seen = new Set<string>([lead.address.toLowerCase()]);
    while (peerWallets.length < 33) {
      const candidate = ethers.Wallet.createRandom();
      const key = candidate.address.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        peerWallets.push(candidate);
      }
    }

    const leadAmount = 10_000_000n;
    const peers32 = peerWallets.slice(0, 32).map((signer, i) => ({
      signer,
      amount: BigInt(i + 1) * 1_000_000n,
    }));
    const expectedTotal = leadAmount + peers32.reduce((acc, p) => acc + p.amount, 0n);

    // Mint exact balances to all 33 counterfactual accounts (predeploy 1 peer to cover mixed deployment state).
    await fx.token.mint(leadAddr, leadAmount);
    const peerAddrs: string[] = [];
    for (let i = 0; i < peers32.length; i++) {
      const addr: string = await fx.factory.getFunction('getAddress')(peers32[i].signer.address);
      peerAddrs.push(addr);
      await fx.token.mint(addr, peers32[i].amount);
    }
    await fx.factory.createAccount(peers32[0].signer.address);

    const maxOp = await buildPaymentOp(fx, lead, peers32, { leadAmount, announce: true });
    await fx.entryPoint.handleOps([maxOp.op], fx.relayer.address);

    expect(await account.getFunction('MAX_PEERS')()).to.equal(32n);
    expect(await fx.token.balanceOf(leadAddr)).to.equal(0n);
    for (const addr of peerAddrs) {
      expect(await fx.token.balanceOf(addr)).to.equal(0n);
      expect(await fx.paymaster.isOT2Account(addr)).to.equal(true);
    }
    expect(await fx.paymaster.isOT2Account(leadAddr)).to.equal(true);
    expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(expectedTotal);
    expect(await fx.announcer.lastActivePaymentHash()).to.equal(ethers.ZeroHash);
    const announcements = await fx.announcer.queryFilter(fx.announcer.filters.Announcement());
    expect(announcements.length).to.equal(1);

    // 33 peers (34 sources) is rejected in validation (and handleOps) with InvalidPayment().
    const peers33 = peerWallets.map((signer, i) => ({ signer, amount: BigInt(i + 1) * 1_000_000n }));
    const overLimit = await buildPaymentOp(fx, lead, peers33, { leadAmount, announce: true });
    await expect(fx.entryPoint.callValidateUserOp(leadAddr, overLimit.op, overLimit.hash, 0n))
      .to.be.revertedWithCustomError(account, 'InvalidPayment');
    await expect(fx.entryPoint.handleOps([overLimit.op], fx.relayer.address))
      .to.be.revertedWithCustomError(account, 'InvalidPayment');

    // Validation checks peer count and signature layout only: a wrong peer EIP-712 domain passes validation
    // and reverts with InvalidPaymentSignature() in execution.
    await fx.token.mint(leadAddr, leadAmount);
    await fx.token.mint(peerAddrs[0], 1_000_000n);
    const badDomainOp = await buildPaymentOp(fx, lead, [peers32[0]], {
      leadAmount,
      peerSigns: { verifyingContract: leadAddr },
    });
    expect(await fx.entryPoint.callValidateUserOp.staticCall(leadAddr, badDomainOp.op, badDomainOp.hash, 0n))
      .to.equal((badDomainOp.expiry - 1n) << 160n);
    await expect(fx.entryPoint.handleOps([badDomainOp.op], fx.relayer.address))
      .to.be.revertedWithCustomError(account, 'InvalidPaymentSignature');
  });
});
