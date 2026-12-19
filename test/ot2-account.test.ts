import { expect } from 'chai';
import { ethers } from 'hardhat';
import { setCode, takeSnapshot, type SnapshotRestorer } from '@nomicfoundation/hardhat-network-helpers';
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
    };
  }

  async function buildPaymentOp(
    fx: Awaited<ReturnType<typeof deployFixture>>,
    lead: Wallet,
    peers: { signer: Wallet; amount: bigint }[],
    opts: {
      leadAmount?: bigint;
      total?: bigint;
      expiry?: bigint;
      ephemeralKey?: string;
      metadata?: string;
      announce?: boolean;
      nonce?: bigint;
      paymasterAndData?: string;
    } = {},
  ) {
    const leadAddress: string = await fx.factory.getFunction('getAddress')(lead.address);
    const sorted = [...peers].sort((a, b) => a.signer.address.toLowerCase().localeCompare(b.signer.address.toLowerCase()));
    const leadAmount = opts.leadAmount ?? 50_000_000n;
    const total = opts.total ?? leadAmount + sorted.reduce((acc, p) => acc + p.amount, 0n);
    const expiry = opts.expiry ?? BigInt((await ethers.provider.getBlock('latest'))!.timestamp + 3600);
    const ephemeralKey = opts.ephemeralKey ?? (opts.announce ? ethers.Wallet.createRandom().signingKey.compressedPublicKey : '0x');
    const metadata = opts.metadata ?? (opts.announce
      ? ethers.solidityPacked(['uint8', 'bytes4', 'address', 'uint256'], [0x01, '0xa9059cbb', await fx.token.getAddress(), total])
      : '0x');
    const fields = ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'address', 'uint256', 'uint256', 'uint48', 'tuple(address signer,uint256 amount)[]', 'bytes', 'bytes'],
      [await fx.token.getAddress(), fx.recipient.address, total, leadAmount, expiry, sorted.map((p) => [p.signer.address, p.amount]), ephemeralKey, metadata],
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
      return p.signer.signTypedData(
        { name: 'Cofferdam Contribution', version: '1', chainId, verifyingContract: peerAddress },
        { Contribution: [
          { name: 'userOpHash', type: 'bytes32' },
          { name: 'lead', type: 'address' },
          { name: 'token', type: 'address' },
          { name: 'recipient', type: 'address' },
          { name: 'amount', type: 'uint256' },
        ] },
        { userOpHash: hash, lead: leadAddress, token: await fx.token.getAddress(), recipient: fx.recipient.address, amount: p.amount },
      );
    }));
    op.signature = ethers.concat(['0x02', primary.r, primary.s, ethers.toBeHex(primary.v, 1), ...peerSigs]);
    return { op, hash, leadAddress, expiry };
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
    const account = fx.Account.attach(leadAddress);
    await fx.token.mint(leadAddress, 200_000_000n);

    // 1-byte viewTag succeeds
    const oneByte = await buildPaymentOp(fx, lead, [], { leadAmount: 20_000_000n, announce: true, metadata: '0xab' });
    await fx.entryPoint.handleOps([oneByte.op], fx.relayer.address);
    expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(20_000_000n);
    // ACTIVE_PAYMENT_SLOT was already cleared before ANNOUNCER.announce ran (N-1)
    expect(await fx.announcer.lastActivePaymentHash()).to.equal(ethers.ZeroHash);

    // Canonical 57-byte ERC-5564 ERC-20 metadata succeeds
    const canonical = await buildPaymentOp(fx, lead, [], { leadAmount: 30_000_000n, announce: true });
    await fx.entryPoint.handleOps([canonical.op], fx.relayer.address);
    expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(50_000_000n);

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
    }
    expect(await fx.token.balanceOf(fx.recipient.address)).to.equal(50_000_000n);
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
});
