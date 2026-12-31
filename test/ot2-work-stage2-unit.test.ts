import { expect } from 'chai';
import { ethers } from 'hardhat';
import { setBalance, takeSnapshot, time, type SnapshotRestorer } from '@nomicfoundation/hardhat-network-helpers';

import { p256 } from '@noble/curves/p256';
import type { LogDescription } from 'ethers';

import { ENTRYPOINTS } from '../scripts/lib/entryPoint';

const pack128 = (hi: bigint, lo: bigint) => ethers.toBeHex((hi << 128n) | lo, 32);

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

// Non-fork unit check on MockOT2EntryPoint covering:
// 1. CofferdamOT2Account's 0x01 P-256 single-slot delegate packing, negative validation guards,
//    and end-to-end sponsored delegate execution (`reclaimSimulated` and `offer`) through mock
//    `handleOps` with real op hashes, paymaster sponsorship, and zero account ETH/deposit delta.
//    (NOTE: this 6-selector simulation verifies OT2's packing mechanics only, NOT that every
//    intended CofferdamWorkEscrow role under decision 0110 + 2026-12-12 decision 0130 fits in 8 selectors.)
// 2. Full Assignment §4.3 / §4.4 deadline & reclaim authorization matrix on the SIMULATED
//    Stage-2 Work escrow test double (`MockWorkEscrowStage2Fixture.sol` — NOT production
//    `CofferdamWorkEscrow` ABI): pre-deadline no-offer (non-funder refused, funder succeeds),
//    pre-deadline open-offer early reclaim (funder and non-funder refused), exact-deadline
//    no-offer (non-funder refused, funder succeeds), exact-deadline open-offer (reclaim refused,
//    worker acceptance succeeds), post-acceptance reclaim refused, post-deadline acceptance and
//    offer refused, post-deadline permissionless reclaim (no-offer and offered-unaccepted), and
//    repeated reclaim after closure refused (before and after release).
const EP_ADDR = ENTRYPOINTS['v0.9'].address;

describe('OT2 0x01 P-256 sponsored delegate & simulated Stage-2 deadline/reclaim matrix', function () {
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

  it('verifies 0x01 delegate packing, sponsored handleOps execution, and all simulated Stage-2 deadline & reclaim branches', async function () {
    const [deployer, thirdParty, workerEoa, relayer] = await ethers.getSigners();
    const Token = await ethers.getContractFactory('MockToken');
    const token = await Token.deploy('Mock USD Coin', 'USDC', 6);
    await token.waitForDeployment();

    const Announcer = await ethers.getContractFactory('MockOT2Announcer');
    const announcer = await Announcer.deploy();
    await announcer.waitForDeployment();

    const OT2Factory = await ethers.getContractFactory('CofferdamOT2AccountFactory');
    const ot2Factory = await OT2Factory.deploy(EP_ADDR, await token.getAddress(), await announcer.getAddress());
    await ot2Factory.waitForDeployment();

    const OT2Paymaster = await ethers.getContractFactory('CofferdamOT2Paymaster');
    const ot2Paymaster = await OT2Paymaster.deploy(
      await ot2Factory.getAddress(),
      deployer.address,
      relayer.address,
      ethers.parseEther('0.01'),
    );
    await ot2Paymaster.waitForDeployment();
    const pmAddr = await ot2Paymaster.getAddress();
    const pmData = ethers.concat([pmAddr, ethers.toBeHex(150_000n, 16), ethers.toBeHex(0n, 16)]);

    const EscrowFactory = await ethers.getContractFactory('MockWorkEscrowFactoryDouble');
    const escrowFactory = await EscrowFactory.deploy(await token.getAddress());
    await escrowFactory.waitForDeployment();

    const funderSigner = ethers.Wallet.createRandom();
    await (await ot2Factory.createAccount(funderSigner.address)).wait();
    const funderAddr: string = await ot2Factory.getFunction('getAddress')(funderSigner.address);
    const funderAccount = await ethers.getContractAt('CofferdamOT2Account', funderAddr);
    const ESCROW_AMOUNT = 150_000_000n;
    await (await token.mint(funderAddr, 1_200_000_000n)).wait();

    const mockEp = await ethers.getContractAt('MockOT2EntryPoint', EP_ADDR);
    const mockEpAsRelayer = await ethers.getContractAt('MockOT2EntryPoint', EP_ADDR, relayer);
    const mockEpAsThirdParty = await ethers.getContractAt('MockOT2EntryPoint', EP_ADDR, thirdParty);

    // Fund paymaster deposit, funder ETH, and funder EntryPoint deposit so sponsored delegate ops
    // prove zero account ETH and deposit deltas while charging only the paymaster.
    const initialPmDeposit = ethers.parseEther('0.05');
    const initialFunderEth = ethers.parseEther('1');
    const initialFunderDeposit = ethers.parseEther('0.02');
    const prefund = ethers.parseEther('0.005');
    await (await deployer.sendTransaction({ to: pmAddr, value: initialPmDeposit })).wait();
    await setBalance(funderAddr, initialFunderEth);
    await (await mockEp.depositTo(funderAddr, { value: initialFunderDeposit })).wait();

    const baseTs = (await ethers.provider.getBlock('latest'))!.timestamp;
    const offerDeadline = baseTs + 3600;
    const escrowFactoryAddr = await escrowFactory.getAddress();

    const createEscrow = async (tag: string, deadline: number) => {
      const termsHash = ethers.keccak256(ethers.toUtf8Bytes(tag));
      const batchCallData = funderAccount.interface.encodeFunctionData('executeBatch', [
        [await token.getAddress(), escrowFactoryAddr],
        [0n, 0n],
        [
          token.interface.encodeFunctionData('approve', [escrowFactoryAddr, ESCROW_AMOUNT]),
          escrowFactory.interface.encodeFunctionData('createAndFund', [
            termsHash,
            ESCROW_AMOUNT,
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

    const makeDelegateSelectors = (escrow: Awaited<ReturnType<typeof createEscrow>>) => [
      escrow.interface.getFunction('offer')!.selector,
      escrow.interface.getFunction('reclaimSimulated')!.selector,
      escrow.interface.getFunction('setWitnessSimulated')!.selector,
      escrow.interface.getFunction('deductSimulated')!.selector,
      escrow.interface.getFunction('confirmWindowSimulated')!.selector,
      escrow.interface.getFunction('terminateSimulated')!.selector,
    ];

    const installDelegate = async (
      targetAddr: string,
      key: ReturnType<typeof makeP256Key>,
      selectors: string[],
      expiry: bigint,
    ) => {
      await (
        await mockEp.callAccount(
          funderAddr,
          funderAccount.interface.encodeFunctionData('setDelegate', [key.qx, key.qy, targetAddr, expiry, selectors]),
        )
      ).wait();
    };

    const buildSignedDelegateOp = async (
      callData: string,
      key: ReturnType<typeof makeP256Key>,
      paymasterAndData = pmData,
    ) => {
      const nonce: bigint = await mockEp.getNonce(funderAddr, 0);
      const op = {
        sender: funderAddr,
        nonce,
        initCode: '0x',
        callData,
        accountGasLimits: pack128(500_000n, 500_000n),
        preVerificationGas: 50_000n,
        gasFees: pack128(1n, 1n),
        paymasterAndData,
        signature: '0x',
      };
      const hash: string = await mockEp.getUserOpHash(op);
      op.signature = ethers.concat(['0x01', key.sign(hash)]);
      return { op, hash, nonce };
    };

    // Escrow A: 0x01 delegate packing/isolation + sponsored handleOps pre-offer reclaim + repeated reclaim after closure
    const escrowA = await createEscrow('escrow-a-early-reclaim', offerDeadline);
    const escrowAAddr = await escrowA.getAddress();

    const delegate = makeP256Key();
    const selectors = makeDelegateSelectors(escrowA);
    expect(selectors).to.have.length(6);
    const expiry = BigInt(baseTs + 7200);
    await installDelegate(escrowAAddr, delegate, selectors, expiry);
    expect(await funderAccount.delegateSelectors()).to.deep.equal(selectors);

    const offerAExec = funderAccount.interface.encodeFunctionData('execute', [
      escrowAAddr,
      0n,
      escrowA.interface.encodeFunctionData('offer', [workerEoa.address]),
    ]);
    const reclaimAExec = funderAccount.interface.encodeFunctionData('execute', [
      escrowAAddr,
      0n,
      escrowA.interface.encodeFunctionData('reclaimSimulated', []),
    ]);

    // Validation checks using real EntryPoint op hashes
    const validOfferOp = await buildSignedDelegateOp(offerAExec, delegate);
    const validOfferRes: bigint = await mockEp.callValidateUserOp.staticCall(
      funderAddr,
      validOfferOp.op,
      validOfferOp.hash,
      0n,
    );
    expect(validOfferRes & ((1n << 160n) - 1n)).to.equal(0n);
    expect((validOfferRes >> 160n) & ((1n << 48n) - 1n)).to.equal(expiry);

    // Refused: unsponsored delegate op (empty or zero-address paymaster) even with missingAccountFunds == 0
    for (const unsponsoredPm of ['0x', ethers.ZeroAddress]) {
      const unsponsored = await buildSignedDelegateOp(offerAExec, delegate, unsponsoredPm);
      await expect(
        mockEp.callValidateUserOp.staticCall(funderAddr, unsponsored.op, unsponsored.hash, 0n),
      ).to.be.revertedWithCustomError(funderAccount, 'DelegateCallNotPermitted');
    }

    // Refused: disallowed target (`token.approve`), 0x02 `executeUserOp`, and ERC-1271
    const badApproveExec = funderAccount.interface.encodeFunctionData('execute', [
      await token.getAddress(),
      0n,
      token.interface.encodeFunctionData('approve', [deployer.address, 1n]),
    ]);
    const badApproveOp = await buildSignedDelegateOp(badApproveExec, delegate);
    await expect(
      mockEp.callValidateUserOp.staticCall(funderAddr, badApproveOp.op, badApproveOp.hash, 0n),
    ).to.be.revertedWithCustomError(funderAccount, 'DelegateCallNotPermitted');

    const badPaymentCallData = ethers.concat([funderAccount.interface.getFunction('executeUserOp')!.selector, '0x1234']);
    const badPaymentOp = await buildSignedDelegateOp(badPaymentCallData, delegate);
    await expect(
      mockEp.callValidateUserOp.staticCall(funderAddr, badPaymentOp.op, badPaymentOp.hash, 0n),
    ).to.be.revertedWithCustomError(funderAccount, 'DelegateCallNotPermitted');
    expect(await funderAccount.isValidSignature(validOfferOp.hash, validOfferOp.op.signature)).to.equal('0xffffffff');

    // Case 1 (§4.4): No offer made, BEFORE offerDeadline
    // 1a. Non-funder refused with exact error and zero deltas.
    const funderBalBeforeA = await token.balanceOf(funderAddr);
    await expect((escrowA.connect(thirdParty) as typeof escrowA).reclaimSimulated()).to.be.revertedWithCustomError(
      escrowA,
      'OnlyFunderBeforeDeadline',
    );
    expect(await escrowA.closed()).to.equal(false);
    expect(await escrowA.allocated()).to.equal(0n);
    expect(await escrowA.credits(funderAddr)).to.equal(0n);
    expect(await token.balanceOf(escrowAAddr)).to.equal(ESCROW_AMOUNT);
    expect(await token.balanceOf(funderAddr)).to.equal(funderBalBeforeA);

    // 1b. End-to-end sponsored delegate execution via mock handleOps (with real prefund accounting):
    //     - disallowed target and unsponsored delegate ops revert with zero deltas;
    //     - non-relayer caller reverts NotRelayer with zero deltas;
    //     - sponsored delegate `reclaimSimulated()` succeeds, charging only the paymaster.
    let expectedPmDeposit = initialPmDeposit;
    await (await mockEp.setRequiredPrefund(prefund)).wait();
    try {
      const nonceBeforeNeg = await mockEp.getNonce(funderAddr, 0);
      await expect(mockEpAsRelayer.handleOps([badApproveOp.op], relayer.address)).to.be.revertedWithCustomError(
        funderAccount,
        'DelegateCallNotPermitted',
      );
      const unsponsoredReclaim = await buildSignedDelegateOp(reclaimAExec, delegate, '0x');
      await expect(mockEpAsRelayer.handleOps([unsponsoredReclaim.op], relayer.address)).to.be.revertedWithCustomError(
        funderAccount,
        'DelegateCallNotPermitted',
      );
      const sponsoredReclaimA = await buildSignedDelegateOp(reclaimAExec, delegate);
      await expect(
        mockEpAsThirdParty.handleOps([sponsoredReclaimA.op], relayer.address),
      )
        .to.be.revertedWithCustomError(ot2Paymaster, 'NotRelayer')
        .withArgs(thirdParty.address);
      expect(await mockEp.getNonce(funderAddr, 0)).to.equal(nonceBeforeNeg);
      expect(await mockEp.balanceOf(pmAddr)).to.equal(expectedPmDeposit);
      expect(await ethers.provider.getBalance(funderAddr)).to.equal(initialFunderEth);
      expect(await mockEp.balanceOf(funderAddr)).to.equal(initialFunderDeposit);
      expect(await escrowA.closed()).to.equal(false);

      // Sponsored delegate reclaim succeeds through handleOps.
      await (await mockEpAsRelayer.handleOps([sponsoredReclaimA.op], relayer.address)).wait();
      expectedPmDeposit -= prefund;
      expect(await mockEp.getNonce(funderAddr, 0)).to.equal(nonceBeforeNeg + 1n);
      expect(await mockEp.balanceOf(pmAddr)).to.equal(expectedPmDeposit);
      expect(await ethers.provider.getBalance(funderAddr)).to.equal(initialFunderEth);
      expect(await mockEp.balanceOf(funderAddr)).to.equal(initialFunderDeposit);
      expect(await escrowA.closed()).to.equal(true);
      expect(await escrowA.allocated()).to.equal(ESCROW_AMOUNT);
      expect(await escrowA.credits(funderAddr)).to.equal(ESCROW_AMOUNT);

      // 1c. Repeated reclaim after closure (before release) refused for both non-funder and funder, zero deltas.
      await expect((escrowA.connect(thirdParty) as typeof escrowA).reclaimSimulated()).to.be.revertedWithCustomError(
        escrowA,
        'AlreadyAccepted',
      );
      const repeatReclaimAOp = await buildSignedDelegateOp(reclaimAExec, delegate);
      await expect(mockEpAsRelayer.handleOps([repeatReclaimAOp.op], relayer.address))
        .to.be.revertedWithCustomError(funderAccount, 'CallFailed')
        .withArgs(escrowA.interface.encodeErrorResult('AlreadyAccepted'));
      expect(await escrowA.credits(funderAddr)).to.equal(ESCROW_AMOUNT);
      expect(await token.balanceOf(escrowAAddr)).to.equal(ESCROW_AMOUNT);
      expect(await mockEp.balanceOf(pmAddr)).to.equal(expectedPmDeposit);

      await (await (escrowA.connect(thirdParty) as typeof escrowA).release(funderAddr)).wait();
      expect(await escrowA.credits(funderAddr)).to.equal(0n);
      expect(await token.balanceOf(escrowAAddr)).to.equal(0n);
      expect(await token.balanceOf(funderAddr)).to.equal(funderBalBeforeA + ESCROW_AMOUNT);

      // Repeated reclaim after closure & release still refused with zero deltas.
      await expect((escrowA.connect(thirdParty) as typeof escrowA).reclaimSimulated()).to.be.revertedWithCustomError(
        escrowA,
        'AlreadyAccepted',
      );
      await expect(mockEp.callAccount(funderAddr, reclaimAExec))
        .to.be.revertedWithCustomError(funderAccount, 'CallFailed')
        .withArgs(escrowA.interface.encodeErrorResult('AlreadyAccepted'));
      expect(await escrowA.credits(funderAddr)).to.equal(0n);
      expect(await token.balanceOf(funderAddr)).to.equal(funderBalBeforeA + ESCROW_AMOUNT);

      // Create escrows with well-spaced exact-deadline slots so mined blocks never collide:
      // - escrowOfferedExpired (deadline = offerDeadline): offered via sponsored delegate handleOps;
      //   tested for early funder/non-funder reclaim, exact-deadline non-funder reclaim refusal,
      //   post-deadline accept refusal, post-deadline permissionless reclaim, and repeated reclaim.
      // - escrowOfferedExactFunder (deadline = offerDeadline + 10): offered; tested for exact-deadline
      //   funder reclaim refusal.
      // - escrowNoOfferExactNonFunder (deadline = offerDeadline + 20): never offered; tested for
      //   exact-deadline non-funder reclaim refusal.
      // - escrowNoOfferExactFunder (deadline = offerDeadline + 30): never offered; tested for
      //   exact-deadline funder reclaim success and repeated reclaim refusal.
      // - escrowExact (deadline = offerDeadline + 40): offered; worker accepts at exact deadline,
      //   then post-acceptance reclaim refused both immediately and strictly past deadline.
      // - escrowNoOfferExpired (deadline = offerDeadline): never offered; late funder offer refused,
      //   post-deadline permissionless reclaim succeeds and repeated reclaim refused.
      const deadlineOfferedExactFunder = offerDeadline + 10;
      const deadlineNoOfferExactNonFunder = offerDeadline + 20;
      const deadlineNoOfferExactFunder = offerDeadline + 30;
      const deadlineAcceptExact = offerDeadline + 40;

      const escrowOfferedExpired = await createEscrow('escrow-offered-expired', offerDeadline);
      const escrowOfferedAddr = await escrowOfferedExpired.getAddress();
      const escrowOfferedExactFunder = await createEscrow('escrow-offered-exact-funder', deadlineOfferedExactFunder);
      const escrowOfferedExactFunderAddr = await escrowOfferedExactFunder.getAddress();
      const escrowNoOfferExactNonFunder = await createEscrow(
        'escrow-no-offer-exact-nonfunder',
        deadlineNoOfferExactNonFunder,
      );
      const escrowNoOfferExactNonFunderAddr = await escrowNoOfferExactNonFunder.getAddress();
      const escrowNoOfferExactFunder = await createEscrow('escrow-no-offer-exact-funder', deadlineNoOfferExactFunder);
      const escrowNoOfferExactFunderAddr = await escrowNoOfferExactFunder.getAddress();
      const escrowExact = await createEscrow('escrow-exact-deadline', deadlineAcceptExact);
      const escrowExactAddr = await escrowExact.getAddress();
      const escrowNoOfferExpired = await createEscrow('escrow-no-offer-expired', offerDeadline);
      const escrowNoOfferExpiredAddr = await escrowNoOfferExpired.getAddress();

      // Offer `escrowOfferedExpired` through an end-to-end sponsored delegate op via handleOps.
      await installDelegate(escrowOfferedAddr, delegate, selectors, expiry);
      const offerOfferedExec = funderAccount.interface.encodeFunctionData('execute', [
        escrowOfferedAddr,
        0n,
        escrowOfferedExpired.interface.encodeFunctionData('offer', [workerEoa.address]),
      ]);
      const sponsoredOfferOp = await buildSignedDelegateOp(offerOfferedExec, delegate);
      await (await mockEpAsRelayer.handleOps([sponsoredOfferOp.op], relayer.address)).wait();
      expectedPmDeposit -= prefund;
      expect(await escrowOfferedExpired.worker()).to.equal(workerEoa.address);
      expect(await mockEp.balanceOf(pmAddr)).to.equal(expectedPmDeposit);
      expect(await ethers.provider.getBalance(funderAddr)).to.equal(initialFunderEth);
      expect(await mockEp.balanceOf(funderAddr)).to.equal(initialFunderDeposit);

      // Offer `escrowOfferedExactFunder` and `escrowExact` via funder account.
      for (const [esc, escAddr] of [
        [escrowOfferedExactFunder, escrowOfferedExactFunderAddr],
        [escrowExact, escrowExactAddr],
      ] as const) {
        await (
          await mockEp.callAccount(
            funderAddr,
            funderAccount.interface.encodeFunctionData('execute', [
              escAddr,
              0n,
              esc.interface.encodeFunctionData('offer', [workerEoa.address]),
            ]),
          )
        ).wait();
      }

      // Case 2 (§4.4): Open offer, strictly BEFORE offerDeadline -> early reclaim by funder (via sponsored
      // delegate handleOps) and by non-funder both revert OfferStillOpen with exact args and zero deltas.
      const funderBalBeforeEarlyOpen = await token.balanceOf(funderAddr);
      const reclaimOfferedExec = funderAccount.interface.encodeFunctionData('execute', [
        escrowOfferedAddr,
        0n,
        escrowOfferedExpired.interface.encodeFunctionData('reclaimSimulated', []),
      ]);
      const earlyFunderTs = offerDeadline - 100;
      const nonceBeforeEarly = await mockEp.getNonce(funderAddr, 0);
      const earlyFunderReclaimOp = await buildSignedDelegateOp(reclaimOfferedExec, delegate);
      await time.setNextBlockTimestamp(earlyFunderTs);
      await expect(mockEpAsRelayer.handleOps([earlyFunderReclaimOp.op], relayer.address))
        .to.be.revertedWithCustomError(funderAccount, 'CallFailed')
        .withArgs(escrowOfferedExpired.interface.encodeErrorResult('OfferStillOpen', [offerDeadline, earlyFunderTs]));
      expect(await escrowOfferedExpired.closed()).to.equal(false);
      expect(await escrowOfferedExpired.allocated()).to.equal(0n);
      expect(await escrowOfferedExpired.credits(funderAddr)).to.equal(0n);
      expect(await token.balanceOf(escrowOfferedAddr)).to.equal(ESCROW_AMOUNT);
      expect(await token.balanceOf(funderAddr)).to.equal(funderBalBeforeEarlyOpen);
      expect(await mockEp.getNonce(funderAddr, 0)).to.equal(nonceBeforeEarly);
      expect(await mockEp.balanceOf(pmAddr)).to.equal(expectedPmDeposit);

      const earlyThirdPartyTs = offerDeadline - 50;
      await time.setNextBlockTimestamp(earlyThirdPartyTs);
      await expect((escrowOfferedExpired.connect(thirdParty) as typeof escrowOfferedExpired).reclaimSimulated())
        .to.be.revertedWithCustomError(escrowOfferedExpired, 'OfferStillOpen')
        .withArgs(offerDeadline, earlyThirdPartyTs);
      expect(await escrowOfferedExpired.closed()).to.equal(false);
      expect(await escrowOfferedExpired.credits(funderAddr)).to.equal(0n);
      expect(await token.balanceOf(escrowOfferedAddr)).to.equal(ESCROW_AMOUNT);

      // Case 3 (§4.4): At EXACT block.timestamp == OFFER_DEADLINE (open offer):
      // Reclaim on an open offer reverts OfferStillOpen for both non-funder and funder, zero deltas.
      await time.setNextBlockTimestamp(offerDeadline);
      await expect((escrowOfferedExpired.connect(thirdParty) as typeof escrowOfferedExpired).reclaimSimulated())
        .to.be.revertedWithCustomError(escrowOfferedExpired, 'OfferStillOpen')
        .withArgs(offerDeadline, offerDeadline);
      expect(await escrowOfferedExpired.closed()).to.equal(false);
      expect(await escrowOfferedExpired.credits(funderAddr)).to.equal(0n);
      expect(await token.balanceOf(escrowOfferedAddr)).to.equal(ESCROW_AMOUNT);

      const reclaimOfferedExactFunderExec = funderAccount.interface.encodeFunctionData('execute', [
        escrowOfferedExactFunderAddr,
        0n,
        escrowOfferedExactFunder.interface.encodeFunctionData('reclaimSimulated', []),
      ]);
      await time.setNextBlockTimestamp(deadlineOfferedExactFunder);
      await expect(mockEp.callAccount(funderAddr, reclaimOfferedExactFunderExec))
        .to.be.revertedWithCustomError(funderAccount, 'CallFailed')
        .withArgs(
          escrowOfferedExactFunder.interface.encodeErrorResult('OfferStillOpen', [
            deadlineOfferedExactFunder,
            deadlineOfferedExactFunder,
          ]),
        );
      expect(await escrowOfferedExactFunder.closed()).to.equal(false);
      expect(await escrowOfferedExactFunder.credits(funderAddr)).to.equal(0n);
      expect(await token.balanceOf(escrowOfferedExactFunderAddr)).to.equal(ESCROW_AMOUNT);

      // Case 4 (§4.4): At EXACT block.timestamp == OFFER_DEADLINE (no offer, worker == address(0)):
      // Non-funder reverts OnlyFunderBeforeDeadline (zero deltas); funder reclaim succeeds at exact deadline,
      // and repeated reclaim after closure reverts AlreadyAccepted (zero deltas).
      await time.setNextBlockTimestamp(deadlineNoOfferExactNonFunder);
      await expect(
        (escrowNoOfferExactNonFunder.connect(thirdParty) as typeof escrowNoOfferExactNonFunder).reclaimSimulated(),
      ).to.be.revertedWithCustomError(escrowNoOfferExactNonFunder, 'OnlyFunderBeforeDeadline');
      expect((await ethers.provider.getBlock('latest'))!.timestamp).to.equal(deadlineNoOfferExactNonFunder);
      expect(await escrowNoOfferExactNonFunder.closed()).to.equal(false);
      expect(await escrowNoOfferExactNonFunder.credits(funderAddr)).to.equal(0n);
      expect(await token.balanceOf(escrowNoOfferExactNonFunderAddr)).to.equal(ESCROW_AMOUNT);

      const reclaimNoOfferExactFunderExec = funderAccount.interface.encodeFunctionData('execute', [
        escrowNoOfferExactFunderAddr,
        0n,
        escrowNoOfferExactFunder.interface.encodeFunctionData('reclaimSimulated', []),
      ]);
      await time.setNextBlockTimestamp(deadlineNoOfferExactFunder);
      const exactNoOfferTx = await mockEp.callAccount(funderAddr, reclaimNoOfferExactFunderExec);
      const exactNoOfferReceipt = await exactNoOfferTx.wait();
      const exactNoOfferBlock = await ethers.provider.getBlock(exactNoOfferReceipt!.blockNumber);
      expect(exactNoOfferBlock!.timestamp).to.equal(deadlineNoOfferExactFunder);
      expect(await escrowNoOfferExactFunder.closed()).to.equal(true);
      expect(await escrowNoOfferExactFunder.allocated()).to.equal(ESCROW_AMOUNT);
      expect(await escrowNoOfferExactFunder.credits(funderAddr)).to.equal(ESCROW_AMOUNT);

      await expect(
        (escrowNoOfferExactFunder.connect(thirdParty) as typeof escrowNoOfferExactFunder).reclaimSimulated(),
      ).to.be.revertedWithCustomError(escrowNoOfferExactFunder, 'AlreadyAccepted');
      await expect(mockEp.callAccount(funderAddr, reclaimNoOfferExactFunderExec))
        .to.be.revertedWithCustomError(funderAccount, 'CallFailed')
        .withArgs(escrowNoOfferExactFunder.interface.encodeErrorResult('AlreadyAccepted'));
      expect(await escrowNoOfferExactFunder.credits(funderAddr)).to.equal(ESCROW_AMOUNT);

      // Case 5 (§4.3 / §4.4): At EXACT block.timestamp == escrowExact.OFFER_DEADLINE:
      // Worker acceptance succeeds at exact deadline; reclaim after acceptance reverts AlreadyAccepted
      // for both non-funder and funder with zero deltas (both immediately and strictly past deadline).
      await time.setNextBlockTimestamp(deadlineAcceptExact);
      const acceptTx = await (escrowExact.connect(workerEoa) as typeof escrowExact).acceptSimulated('0x1234');
      const acceptReceipt = await acceptTx.wait();
      const acceptBlock = await ethers.provider.getBlock(acceptReceipt!.blockNumber);
      expect(acceptBlock!.timestamp).to.equal(deadlineAcceptExact);
      expect(await escrowExact.accepted()).to.equal(true);

      const reclaimExactExec = funderAccount.interface.encodeFunctionData('execute', [
        escrowExactAddr,
        0n,
        escrowExact.interface.encodeFunctionData('reclaimSimulated', []),
      ]);
      const funderBalBeforePostAccept = await token.balanceOf(funderAddr);
      await expect((escrowExact.connect(thirdParty) as typeof escrowExact).reclaimSimulated()).to.be.revertedWithCustomError(
        escrowExact,
        'AlreadyAccepted',
      );
      await expect(mockEp.callAccount(funderAddr, reclaimExactExec))
        .to.be.revertedWithCustomError(funderAccount, 'CallFailed')
        .withArgs(escrowExact.interface.encodeErrorResult('AlreadyAccepted'));
      expect(await escrowExact.closed()).to.equal(false);
      expect(await escrowExact.allocated()).to.equal(0n);
      expect(await escrowExact.credits(funderAddr)).to.equal(0n);
      expect(await token.balanceOf(escrowExactAddr)).to.equal(ESCROW_AMOUNT);
      expect(await token.balanceOf(funderAddr)).to.equal(funderBalBeforePostAccept);

      // Case 6 (§4.3 / §4.4): Strictly past all deadlines (block.timestamp > OFFER_DEADLINE):
      // 6a. Worker acceptance on expired escrowOfferedExpired reverts OfferExpired with exact args & zero deltas.
      const pastAcceptTs = offerDeadline + 60;
      await time.setNextBlockTimestamp(pastAcceptTs);
      await expect((escrowOfferedExpired.connect(workerEoa) as typeof escrowOfferedExpired).acceptSimulated('0x1234'))
        .to.be.revertedWithCustomError(escrowOfferedExpired, 'OfferExpired')
        .withArgs(offerDeadline, pastAcceptTs);
      expect(await escrowOfferedExpired.accepted()).to.equal(false);
      expect(await token.balanceOf(escrowOfferedAddr)).to.equal(ESCROW_AMOUNT);

      // 6b. Reclaim after acceptance remains refused even strictly past escrowExact.OFFER_DEADLINE.
      await time.setNextBlockTimestamp(offerDeadline + 65);
      await expect((escrowExact.connect(thirdParty) as typeof escrowExact).reclaimSimulated()).to.be.revertedWithCustomError(
        escrowExact,
        'AlreadyAccepted',
      );
      await time.setNextBlockTimestamp(offerDeadline + 70);
      await expect(mockEp.callAccount(funderAddr, reclaimExactExec))
        .to.be.revertedWithCustomError(funderAccount, 'CallFailed')
        .withArgs(escrowExact.interface.encodeErrorResult('AlreadyAccepted'));
      expect(await escrowExact.closed()).to.equal(false);
      expect(await escrowExact.credits(funderAddr)).to.equal(0n);
      expect(await token.balanceOf(escrowExactAddr)).to.equal(ESCROW_AMOUNT);

      // 6c. Funder `offer` past deadline on escrowNoOfferExpired reverts CallFailed(OfferExpired) with exact args.
      const lateOfferTs = offerDeadline + 75;
      const lateOfferExec = funderAccount.interface.encodeFunctionData('execute', [
        escrowNoOfferExpiredAddr,
        0n,
        escrowNoOfferExpired.interface.encodeFunctionData('offer', [workerEoa.address]),
      ]);
      await time.setNextBlockTimestamp(lateOfferTs);
      await expect(mockEp.callAccount(funderAddr, lateOfferExec))
        .to.be.revertedWithCustomError(funderAccount, 'CallFailed')
        .withArgs(escrowNoOfferExpired.interface.encodeErrorResult('OfferExpired', [offerDeadline, lateOfferTs]));
      expect(await escrowNoOfferExpired.worker()).to.equal(ethers.ZeroAddress);

      // 6d. Permissionless reclaim AFTER expiry when NO offer was ever made (`worker == address(0)`) succeeds,
      //     and repeated reclaim after closure reverts AlreadyAccepted with zero deltas.
      expect(await escrowNoOfferExpired.worker()).to.equal(ethers.ZeroAddress);
      const funderBalBeforeExpiredRelease = await token.balanceOf(funderAddr);
      await (await (escrowNoOfferExpired.connect(thirdParty) as typeof escrowNoOfferExpired).reclaimSimulated()).wait();
      expect(await escrowNoOfferExpired.closed()).to.equal(true);
      expect(await escrowNoOfferExpired.allocated()).to.equal(ESCROW_AMOUNT);
      expect(await escrowNoOfferExpired.credits(funderAddr)).to.equal(ESCROW_AMOUNT);
      await expect(
        (escrowNoOfferExpired.connect(thirdParty) as typeof escrowNoOfferExpired).reclaimSimulated(),
      ).to.be.revertedWithCustomError(escrowNoOfferExpired, 'AlreadyAccepted');
      expect(await escrowNoOfferExpired.credits(funderAddr)).to.equal(ESCROW_AMOUNT);
      await (await (escrowNoOfferExpired.connect(thirdParty) as typeof escrowNoOfferExpired).release(funderAddr)).wait();
      expect(await token.balanceOf(funderAddr)).to.equal(funderBalBeforeExpiredRelease + ESCROW_AMOUNT);

      // 6e. Permissionless reclaim AFTER expiry when an offer was made and never accepted succeeds,
      //     and repeated reclaim after closure reverts AlreadyAccepted with zero deltas.
      await (await (escrowOfferedExpired.connect(thirdParty) as typeof escrowOfferedExpired).reclaimSimulated()).wait();
      expect(await escrowOfferedExpired.closed()).to.equal(true);
      expect(await escrowOfferedExpired.allocated()).to.equal(ESCROW_AMOUNT);
      expect(await escrowOfferedExpired.credits(funderAddr)).to.equal(ESCROW_AMOUNT);
      await expect(
        (escrowOfferedExpired.connect(thirdParty) as typeof escrowOfferedExpired).reclaimSimulated(),
      ).to.be.revertedWithCustomError(escrowOfferedExpired, 'AlreadyAccepted');
      await expect(mockEp.callAccount(funderAddr, reclaimOfferedExec))
        .to.be.revertedWithCustomError(funderAccount, 'CallFailed')
        .withArgs(escrowOfferedExpired.interface.encodeErrorResult('AlreadyAccepted'));
      expect(await escrowOfferedExpired.credits(funderAddr)).to.equal(ESCROW_AMOUNT);
      await (await (escrowOfferedExpired.connect(thirdParty) as typeof escrowOfferedExpired).release(funderAddr)).wait();
      expect(await token.balanceOf(funderAddr)).to.equal(funderBalBeforeExpiredRelease + 2n * ESCROW_AMOUNT);
      await expect(
        (escrowOfferedExpired.connect(thirdParty) as typeof escrowOfferedExpired).reclaimSimulated(),
      ).to.be.revertedWithCustomError(escrowOfferedExpired, 'AlreadyAccepted');
      expect(await escrowOfferedExpired.credits(funderAddr)).to.equal(0n);
      expect(await token.balanceOf(funderAddr)).to.equal(funderBalBeforeExpiredRelease + 2n * ESCROW_AMOUNT);
    } finally {
      await (await mockEp.setRequiredPrefund(0n)).wait();
    }
  });
});
