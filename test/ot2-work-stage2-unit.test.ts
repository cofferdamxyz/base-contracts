import { expect } from 'chai';
import { ethers } from 'hardhat';
import { takeSnapshot, time, type SnapshotRestorer } from '@nomicfoundation/hardhat-network-helpers';

import { p256 } from '@noble/curves/p256';
import type { LogDescription } from 'ethers';

import { ENTRYPOINTS } from '../scripts/lib/entryPoint';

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

// Non-fork unit check of:
// 1. CofferdamOT2Account's 0x01 P-256 single-slot delegate packing/enforcement mechanics
//    (NOTE: this 6-selector simulation verifies OT2's packing mechanics only, NOT that every
//    intended CofferdamWorkEscrow role under decision 0110 + 2026-12-12 decision 0130 fits in 8 selectors).
// 2. Complete Assignment §4.3 / §4.4 deadline & reclaim authorization matrix on the
//    SIMULATED Stage-2 Work escrow test double (`MockWorkEscrowStage2Fixture.sol`).
const EP_ADDR = ENTRYPOINTS['v0.9'].address;

describe('OT2 0x01 P-256 delegate mechanics & Assignment §4.4 deadline/reclaim matrix on simulated double', function () {
  let snapshot: SnapshotRestorer;

  beforeEach(async function () {
    snapshot = await takeSnapshot();
    const MockEP = await ethers.getContractFactory('MockOT2EntryPoint');
    const deployedMock = await MockEP.deploy();
    await deployedMock.waitForDeployment();
    const code = await ethers.provider.getCode(await deployedMock.getAddress());
    await ethers.provider.send('hardhat_setCode', [EP_ADDR, code]);
  });

  afterEach(async function () {
    await snapshot.restore();
  });

  it('verifies 0x01 delegate packing/isolation and complete Assignment §4.4 reclaim & acceptance deadline boundaries', async function () {
    const [deployer, thirdParty, workerEoa] = await ethers.getSigners();
    const Token = await ethers.getContractFactory('MockToken');
    const token = await Token.deploy('Mock USD Coin', 'USDC', 6);
    await token.waitForDeployment();

    const Announcer = await ethers.getContractFactory('MockOT2Announcer');
    const announcer = await Announcer.deploy();
    await announcer.waitForDeployment();

    const OT2Factory = await ethers.getContractFactory('CofferdamOT2AccountFactory');
    const ot2Factory = await OT2Factory.deploy(EP_ADDR, await token.getAddress(), await announcer.getAddress());
    await ot2Factory.waitForDeployment();

    const EscrowFactory = await ethers.getContractFactory('MockWorkEscrowFactoryDouble');
    const escrowFactory = await EscrowFactory.deploy(await token.getAddress());
    await escrowFactory.waitForDeployment();

    const funderSigner = ethers.Wallet.createRandom();
    await (await ot2Factory.createAccount(funderSigner.address)).wait();
    const funderAddr: string = await ot2Factory.getFunction('getAddress')(funderSigner.address);
    const funderAccount = await ethers.getContractAt('CofferdamOT2Account', funderAddr);
    await (await token.mint(funderAddr, 600_000_000n)).wait();

    const mockEp = await ethers.getContractAt('MockOT2EntryPoint', EP_ADDR);
    const baseTs = (await ethers.provider.getBlock('latest'))!.timestamp;
    const offerDeadline = baseTs + 3600;
    const escrowFactoryAddr = await escrowFactory.getAddress();

    const createEscrow = async (tag: string, deadline: number) => {
      const termsHash = ethers.keccak256(ethers.toUtf8Bytes(tag));
      const batchCallData = funderAccount.interface.encodeFunctionData('executeBatch', [
        [await token.getAddress(), escrowFactoryAddr],
        [0n, 0n],
        [
          token.interface.encodeFunctionData('approve', [escrowFactoryAddr, 150_000_000n]),
          escrowFactory.interface.encodeFunctionData('createAndFund', [
            termsHash,
            150_000_000n,
            deadline,
            baseTs + 10_000,
            ethers.keccak256(ethers.toUtf8Bytes(`quote-${tag}`)),
            false,
          ]),
        ],
      ]);
      const tx = await mockEp.callAccount(funderAddr, batchCallData);
      const receipt = await tx.wait();
      const createdLog = receipt!.logs
        .filter((l: { address: string }) => l.address.toLowerCase() === escrowFactoryAddr.toLowerCase())
        .map((l: { topics: readonly string[]; data: string }) => escrowFactory.interface.parseLog(l))
        .find((p: LogDescription | null) => p?.name === 'WorkEscrowCreated');
      expect(createdLog).to.not.be.undefined;
      return ethers.getContractAt('MockWorkEscrowDouble', createdLog!.args.escrow as string);
    };

    // Escrow A: 0x01 delegate mechanics + pre-offer funder-only reclaim BEFORE offerDeadline
    const escrowA = await createEscrow('escrow-a-early-reclaim', offerDeadline);
    const escrowAAddr = await escrowA.getAddress();

    const delegate = makeP256Key();
    const selectors = [
      escrowA.interface.getFunction('offer')!.selector,
      escrowA.interface.getFunction('reclaimSimulated')!.selector,
      escrowA.interface.getFunction('setWitnessSimulated')!.selector,
      escrowA.interface.getFunction('deductSimulated')!.selector,
      escrowA.interface.getFunction('confirmWindowSimulated')!.selector,
      escrowA.interface.getFunction('terminateSimulated')!.selector,
    ];
    expect(selectors).to.have.length(6);
    const expiry = BigInt(baseTs + 7200);
    await (
      await mockEp.callAccount(
        funderAddr,
        funderAccount.interface.encodeFunctionData('setDelegate', [
          delegate.qx,
          delegate.qy,
          escrowAAddr,
          expiry,
          selectors,
        ]),
      )
    ).wait();
    expect(await funderAccount.delegateSelectors()).to.deep.equal(selectors);

    const opHash = ethers.keccak256(ethers.toUtf8Bytes('delegate-op-hash'));
    const delegateSig = ethers.concat(['0x01', delegate.sign(opHash)]);
    const buildOp = (callData: string) => ({
      sender: funderAddr,
      nonce: 0n,
      initCode: '0x',
      callData,
      accountGasLimits: ethers.ZeroHash,
      preVerificationGas: 0n,
      gasFees: ethers.ZeroHash,
      paymasterAndData: '0x',
      signature: delegateSig,
    });

    // Allowed: delegate calls `offer` & early `reclaimSimulated` on `escrowAAddr` with value == 0
    const offerExec = funderAccount.interface.encodeFunctionData('execute', [
      escrowAAddr,
      0n,
      escrowA.interface.encodeFunctionData('offer', [workerEoa.address]),
    ]);
    const validOfferRes: bigint = await mockEp.callValidateUserOp.staticCall(funderAddr, buildOp(offerExec), opHash, 0n);
    expect(validOfferRes & ((1n << 160n) - 1n)).to.equal(0n);
    expect((validOfferRes >> 160n) & ((1n << 48n) - 1n)).to.equal(expiry);

    const reclaimExec = funderAccount.interface.encodeFunctionData('execute', [
      escrowAAddr,
      0n,
      escrowA.interface.encodeFunctionData('reclaimSimulated', []),
    ]);
    expect((await mockEp.callValidateUserOp.staticCall(funderAddr, buildOp(reclaimExec), opHash, 0n)) & ((1n << 160n) - 1n)).to.equal(0n);

    // Refused: token approve, 0x02 executeUserOp, ERC-1271
    const badApprove = funderAccount.interface.encodeFunctionData('execute', [
      await token.getAddress(),
      0n,
      token.interface.encodeFunctionData('approve', [deployer.address, 1n]),
    ]);
    await expect(
      mockEp.callValidateUserOp.staticCall(funderAddr, buildOp(badApprove), opHash, 0n),
    ).to.be.revertedWithCustomError(funderAccount, 'DelegateCallNotPermitted');
    const badPayment = ethers.concat([funderAccount.interface.getFunction('executeUserOp')!.selector, '0x1234']);
    await expect(
      mockEp.callValidateUserOp.staticCall(funderAddr, buildOp(badPayment), opHash, 0n),
    ).to.be.revertedWithCustomError(funderAccount, 'DelegateCallNotPermitted');
    expect(await funderAccount.isValidSignature(opHash, delegateSig)).to.equal('0xffffffff');

    // Case 1 (§4.4): No offer made, BEFORE offerDeadline -> non-funder refused, funder succeeds
    await expect(
      (escrowA.connect(thirdParty) as typeof escrowA).reclaimSimulated(),
    ).to.be.revertedWithCustomError(escrowA, 'OnlyFunderBeforeDeadline');
    await (await mockEp.callAccount(funderAddr, reclaimExec)).wait();
    expect(await escrowA.credits(funderAddr)).to.equal(150_000_000n);
    await (await (escrowA.connect(thirdParty) as typeof escrowA).release(funderAddr)).wait();

    // Create 3 escrows to test exact deadline boundaries cleanly without colliding block timestamps:
    // - escrowExact (deadline = offerDeadline + 1): offered, accepted at EXACT block.timestamp == offerDeadline + 1
    // - escrowNoOfferExpired (deadline = offerDeadline): NEVER offered (`worker == address(0)`), reclaimed permissionlessly at > offerDeadline
    // - escrowOfferedExpired (deadline = offerDeadline): offered, reclaim refused at EXACT offerDeadline, accept refused at > offerDeadline, permissionless reclaim succeeds
    const escrowExact = await createEscrow('escrow-exact-deadline', offerDeadline + 1);
    const escrowNoOfferExpired = await createEscrow('escrow-no-offer-expired', offerDeadline);
    const escrowOfferedExpired = await createEscrow('escrow-offered-expired', offerDeadline);

    for (const esc of [escrowExact, escrowOfferedExpired]) {
      await (
        await mockEp.callAccount(
          funderAddr,
          funderAccount.interface.encodeFunctionData('execute', [
            await esc.getAddress(),
            0n,
            esc.interface.encodeFunctionData('offer', [workerEoa.address]),
          ]),
        )
      ).wait();
    }

    // Case 2 (§4.4): At EXACT block.timestamp == offerDeadline:
    // Reclaim on an open offer MUST STILL revert `OfferStillOpen` (deadline is inclusive for acceptance)
    await time.setNextBlockTimestamp(offerDeadline);
    await expect(
      (escrowOfferedExpired.connect(thirdParty) as typeof escrowOfferedExpired).reclaimSimulated(),
    ).to.be.revertedWithCustomError(escrowOfferedExpired, 'OfferStillOpen');

    // At EXACT block.timestamp == offerDeadline + 1 (which equals escrowExact.OFFER_DEADLINE):
    // - Worker acceptance on escrowExact MUST SUCCEED at its exact OFFER_DEADLINE
    await time.setNextBlockTimestamp(offerDeadline + 1);
    const acceptTx = await (escrowExact.connect(workerEoa) as typeof escrowExact).acceptSimulated('0x1234');
    const acceptReceipt = await acceptTx.wait();
    const acceptBlock = await ethers.provider.getBlock(acceptReceipt!.blockNumber);
    expect(acceptBlock!.timestamp).to.equal(offerDeadline + 1);
    expect(await escrowExact.accepted()).to.equal(true);

    // Case 3 (§4.3 / §4.4): Strictly past offerDeadline (current timestamp >= offerDeadline + 1):
    // 3a. Worker acceptance on escrowOfferedExpired MUST revert `OfferExpired`
    await expect(
      (escrowOfferedExpired.connect(workerEoa) as typeof escrowOfferedExpired).acceptSimulated('0x1234'),
    ).to.be.revertedWithCustomError(escrowOfferedExpired, 'OfferExpired');
    // 3b. Funder `offer` past deadline MUST revert `CallFailed(OfferExpired)`
    const lateOfferExec = funderAccount.interface.encodeFunctionData('execute', [
      await escrowNoOfferExpired.getAddress(),
      0n,
      escrowNoOfferExpired.interface.encodeFunctionData('offer', [workerEoa.address]),
    ]);
    let lateOfferErr = '';
    try {
      await mockEp.callAccount.staticCall(funderAddr, lateOfferExec);
    } catch (e: unknown) {
      lateOfferErr = (e as { data?: string }).data ?? '';
    }
    const parsedLate = funderAccount.interface.parseError(lateOfferErr);
    expect(parsedLate?.name).to.equal('CallFailed');
    expect(escrowNoOfferExpired.interface.parseError(parsedLate!.args[0] as string)?.name).to.equal('OfferExpired');

    // 3c. Permissionless reclaim AFTER expiry when NO offer was ever made (`worker == address(0)`) MUST SUCCEED
    expect(await escrowNoOfferExpired.worker()).to.equal(ethers.ZeroAddress);
    await (await (escrowNoOfferExpired.connect(thirdParty) as typeof escrowNoOfferExpired).reclaimSimulated()).wait();
    expect(await escrowNoOfferExpired.credits(funderAddr)).to.equal(150_000_000n);
    await (await (escrowNoOfferExpired.connect(thirdParty) as typeof escrowNoOfferExpired).release(funderAddr)).wait();

    // 3d. Permissionless reclaim AFTER expiry when an offer was made and never accepted MUST SUCCEED
    await (await (escrowOfferedExpired.connect(thirdParty) as typeof escrowOfferedExpired).reclaimSimulated()).wait();
    expect(await escrowOfferedExpired.credits(funderAddr)).to.equal(150_000_000n);
    await (await (escrowOfferedExpired.connect(thirdParty) as typeof escrowOfferedExpired).release(funderAddr)).wait();
  });
});
