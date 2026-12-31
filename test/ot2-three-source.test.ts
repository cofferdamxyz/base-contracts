import assert from 'node:assert/strict';
import { expect } from 'chai';
import type { Contract, HDNodeWallet, Log } from 'ethers';
import { ethers } from 'hardhat';
import {
  setCode,
  SnapshotRestorer,
  takeSnapshot,
  time,
} from '@nomicfoundation/hardhat-network-helpers';
import { ENTRYPOINT_V09 } from '../scripts/lib/entryPoint';

// Standalone Hardhat unit test for OT2 three-source payments using
// MockOT2EntryPoint (runtime ethers factories by string only; no generated
// typechain imports).
//
// MockOT2EntryPoint differences from canonical EntryPoint v0.9:
// - Reverts bubble directly through the handleOps transaction: validation reverts
//   are not wrapped in FailedOpWithRevert, and execution-phase reverts are not
//   caught in innerHandleOp. On canonical EntryPoint v0.9, an execution-phase
//   revert rolls back the inner executeUserOp frame (all token transfers, peer
//   deployments made during _settle, and announcements) while keeping the lead's
//   initCode deployment, consuming the lead nonce, and charging gas to the
//   paymaster; tx-wide rollback of the lead's initCode deployment asserted here
//   is mock-only.
// - Custom op hash: MockOT2EntryPoint.getUserOpHash uses keccak256(abi.encode(...))
//   rather than EntryPoint v0.9's EIP-712 PackedUserOperation hash.
// - Configurable prefund (requiredPrefund defaults to 0): this suite leaves
//   requiredPrefund at 0, so handleOps passes maxCost = 1 wei to
//   validatePaymasterUserOp, performs no prefund check or balanceOf debit, and
//   does not pay the beneficiary. When requiredPrefund > 0 (exercised in
//   test/ot2-account.test.ts), handleOps computes missingAccountFunds for
//   unsponsored ops, passes requiredPrefund as maxCost for sponsored ops, debits
//   balanceOf, and pays the beneficiary. In both modes it omits canonical gas
//   metering, postOp / post-operation accounting, full paymaster-data parsing,
//   and paymaster validation-data checks (see MockOT2EntryPoint.sol).
//
// Trust boundaries:
// - EntryPoint v0.9 (ENTRYPOINT_V09) <-> CofferdamOT2Account & CofferdamOT2Paymaster.
// - Authorized relayer (tx.origin) & pause state <-> CofferdamOT2Paymaster sponsorship check.
// - Lead stealth signer (ECDSA over userOpHash, signature kind 0x02) -> proposes op.
// - Each peer stealth signer (EIP-712 Contribution scoped to predicted peer account
//   and local chainId) -> authorizes only its individual contribution inside the lead's
//   live payment context (ACTIVE_PAYMENT_SLOT == getCurrentUserOpHash()).
// - External announcer (MockOT2Announcer) -> invoked only after ACTIVE_PAYMENT_SLOT is
//   cleared; rejection rolls back all transfers, peer deployments, and announcements
//   (tx-wide rollback of the lead's initCode deployment is mock-only; see above).
//
// Invariants verified:
// - Conservation: total === leadAmount + sum(peer.amount); happy path drains all
//   three accounts to 0, credits recipient exact total, emits exactly 1 canonical Announcement.
// - Atomicity: every negative case reverts with the exact contract custom error or
//   revert reason (never a catch-all exception handler), leaves all three source
//   accounts and recipient balances unchanged, preserves peer deployment state, and
//   emits 0 Announcements (preserving the lead's undeployed initCode state on
//   execution-phase reverts is mock-only because MockOT2EntryPoint bubbles reverts).
// - Ordering & uniqueness: peers strictly ascending by signer address (uint160),
//   distinct from lead, and distinct from recipient.
// - Signature binding & framing: peer Contribution binds userOpHash, lead (predicted
//   account), token, recipient, individual amount, chainId, and domain verifyingContract
//   (peer account); signature length matches 1 + 65 * (1 + peers.length).
// - Liveness & replay protection: deadline strictly greater than block.timestamp
//   enforced; spent ops and peer signatures cannot be replayed or called out-of-band.
// - Deterministic addressing: synthetic wallets restored from phrase predict the
//   same counterfactual/deployed account addresses after spend (no secrets logged).

interface PackedUserOperation {
  sender: string;
  nonce: bigint;
  initCode: string;
  callData: string;
  accountGasLimits: string;
  preVerificationGas: bigint;
  gasFees: string;
  paymasterAndData: string;
  signature: string;
}

interface PeerParticipant {
  wallet: HDNodeWallet;
  account: string;
  amount: bigint;
}

interface ContributionPayload {
  userOpHash: string;
  lead: string;
  token: string;
  recipient: string;
  amount: bigint;
}

interface SignedOpBundle {
  op: PackedUserOperation;
  userOpHash: string;
  leadSig: string;
  peerSigs: string[];
  ephemeralPubKey: string;
  metadata: string;
}

type ExpectedRevert =
  | {
      kind: 'customError';
      contract: Contract;
      name: string;
      args?: readonly unknown[];
    }
  | {
      kind: 'reason';
      reason: string;
    };

const CONTRIBUTION_TYPES = {
  Contribution: [
    { name: 'userOpHash', type: 'bytes32' },
    { name: 'lead', type: 'address' },
    { name: 'token', type: 'address' },
    { name: 'recipient', type: 'address' },
    { name: 'amount', type: 'uint256' },
  ],
};

const ERC20_TRANSFER_SELECTOR = '0xa9059cbb';
const OT2_MULTI_SOURCE_SIG_KIND = '0x02';
const LEAD_AMOUNT = 40_000_000n;
const PEER_0_AMOUNT = 25_000_000n;
const PEER_1_AMOUNT = 35_000_000n;
const TOTAL_AMOUNT = LEAD_AMOUNT + PEER_0_AMOUNT + PEER_1_AMOUNT;

function pack128(high: bigint | number, low: bigint | number): string {
  const mask = (1n << 128n) - 1n;
  const hi = BigInt(high) & mask;
  const lo = BigInt(low) & mask;
  return ethers.toBeHex((hi << 128n) | lo, 32);
}

function compareAddressAsc(a: string, b: string): number {
  const lhs = BigInt(a);
  const rhs = BigInt(b);
  if (lhs < rhs) return -1;
  if (lhs > rhs) return 1;
  return 0;
}

function createThreeDistinctWallets(): [HDNodeWallet, HDNodeWallet, HDNodeWallet] {
  const wallets: HDNodeWallet[] = [];
  const seen = new Set<string>();
  while (wallets.length < 3) {
    const candidate = ethers.Wallet.createRandom();
    const key = candidate.address.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      wallets.push(candidate);
    }
  }
  return [wallets[0], wallets[1], wallets[2]];
}

describe('OT2 Three-Source Payment', function () {
  let snapshot: SnapshotRestorer;

  beforeEach(async function () {
    snapshot = await takeSnapshot();
  });

  afterEach(async function () {
    await snapshot.restore();
  });

  async function setupFixture(opts: { leadMint?: bigint } = {}) {
    const [, owner, relayer, recipient, attacker] = await ethers.getSigners();

    const MockEPFactory = await ethers.getContractFactory('MockOT2EntryPoint');
    const epImpl = await MockEPFactory.deploy();
    await epImpl.waitForDeployment();
    const epRuntime = await ethers.provider.getCode(await epImpl.getAddress());
    expect(epRuntime).to.not.equal('0x');
    await setCode(ENTRYPOINT_V09, epRuntime);

    const token = (await (
      await ethers.getContractFactory('MockToken')
    ).deploy('Mock USD Coin', 'USDC', 6)) as unknown as Contract;
    await token.waitForDeployment();
    const tokenAddr = await token.getAddress();

    const announcer = (await (
      await ethers.getContractFactory('MockOT2Announcer')
    ).deploy()) as unknown as Contract;
    await announcer.waitForDeployment();
    const announcerAddr = await announcer.getAddress();

    const factory = (await (
      await ethers.getContractFactory('CofferdamOT2AccountFactory')
    ).deploy(ENTRYPOINT_V09, tokenAddr, announcerAddr)) as unknown as Contract;
    await factory.waitForDeployment();
    const factoryAddr = await factory.getAddress();

    const paymaster = (await (
      await ethers.getContractFactory('CofferdamOT2Paymaster')
    ).deploy(
      factoryAddr,
      owner.address,
      relayer.address,
      ethers.parseEther('0.01'),
    )) as unknown as Contract;
    await paymaster.waitForDeployment();
    const paymasterAddr = await paymaster.getAddress();

    const ep = (await ethers.getContractAt(
      'MockOT2EntryPoint',
      ENTRYPOINT_V09,
      relayer,
    )) as unknown as Contract;

    const accountFactory = await ethers.getContractFactory('CofferdamOT2Account');
    const executeUserOpFn = accountFactory.interface.getFunction('executeUserOp');
    if (!executeUserOpFn) {
      throw new Error('CofferdamOT2Account ABI missing executeUserOp');
    }
    const executeUserOpSelector = executeUserOpFn.selector;

    const predictAccount = async (signerAddress: string): Promise<string> =>
      (await factory.getFunction('getAddress')(signerAddress)) as string;

    const [lead, rawPeerA, rawPeerB] = createThreeDistinctWallets();
    const sortedPeerWallets = [rawPeerA, rawPeerB].sort((a, b) =>
      compareAddressAsc(a.address, b.address),
    );

    const leadAccount = await predictAccount(lead.address);
    const account = accountFactory.attach(leadAccount) as unknown as Contract;
    const peers: [PeerParticipant, PeerParticipant] = [
      {
        wallet: sortedPeerWallets[0],
        account: await predictAccount(sortedPeerWallets[0].address),
        amount: PEER_0_AMOUNT,
      },
      {
        wallet: sortedPeerWallets[1],
        account: await predictAccount(sortedPeerWallets[1].address),
        amount: PEER_1_AMOUNT,
      },
    ];
    const peer0Account = accountFactory.attach(peers[0].account) as unknown as Contract;

    // Predeploy one peer; keep lead and the other peer counterfactual (empty code).
    await (await factory.createAccount(peers[0].wallet.address)).wait();

    expect(await ethers.provider.getCode(leadAccount)).to.equal('0x');
    expect(await ethers.provider.getCode(peers[0].account)).to.not.equal('0x');
    expect(await ethers.provider.getCode(peers[1].account)).to.equal('0x');

    // Mint exact respective USDC balances to all three predicted accounts.
    await (await token.mint(leadAccount, opts.leadMint ?? LEAD_AMOUNT)).wait();
    await (await token.mint(peers[0].account, peers[0].amount)).wait();
    await (await token.mint(peers[1].account, peers[1].amount)).wait();

    const { chainId } = await ethers.provider.getNetwork();

    return {
      owner,
      relayer,
      recipient,
      attacker,
      token,
      tokenAddr,
      announcer,
      announcerAddr,
      factory,
      factoryAddr,
      paymaster,
      paymasterAddr,
      ep,
      account,
      peer0Account,
      executeUserOpSelector,
      predictAccount,
      lead,
      leadAccount,
      peers,
      chainId,
    };
  }

  type Fixture = Awaited<ReturnType<typeof setupFixture>>;

  async function countAnnouncements(announcer: Contract): Promise<number> {
    const logs = await announcer.queryFilter(announcer.filters.Announcement());
    return logs.length;
  }

  async function readBalances(ctx: Fixture): Promise<{
    lead: bigint;
    peer0: bigint;
    peer1: bigint;
    recipient: bigint;
  }> {
    const [lead, peer0, peer1, recipient] = await Promise.all([
      ctx.token.balanceOf(ctx.leadAccount) as Promise<bigint>,
      ctx.token.balanceOf(ctx.peers[0].account) as Promise<bigint>,
      ctx.token.balanceOf(ctx.peers[1].account) as Promise<bigint>,
      ctx.token.balanceOf(ctx.recipient.address) as Promise<bigint>,
    ]);
    return { lead, peer0, peer1, recipient };
  }

  async function readCodePresence(ctx: Fixture): Promise<{
    lead: boolean;
    peer0: boolean;
    peer1: boolean;
  }> {
    const [leadCode, peer0Code, peer1Code] = await Promise.all([
      ethers.provider.getCode(ctx.leadAccount),
      ethers.provider.getCode(ctx.peers[0].account),
      ethers.provider.getCode(ctx.peers[1].account),
    ]);
    return {
      lead: leadCode !== '0x',
      peer0: peer0Code !== '0x',
      peer1: peer1Code !== '0x',
    };
  }

  async function signPeerContribution(
    ctx: Fixture,
    peer: PeerParticipant,
    payload: ContributionPayload,
    domainOverrides: { verifyingContract?: string; chainId?: bigint } = {},
  ): Promise<string> {
    const domain = {
      name: 'Cofferdam Contribution',
      version: '1',
      chainId: domainOverrides.chainId ?? ctx.chainId,
      verifyingContract: domainOverrides.verifyingContract ?? peer.account,
    };
    return peer.wallet.signTypedData(domain, CONTRIBUTION_TYPES, payload);
  }

  async function buildSignedOp(
    ctx: Fixture,
    overrides: {
      total?: bigint;
      leadAmount?: bigint;
      recipient?: string;
      deadline?: bigint;
      peers?: PeerParticipant[];
      initCode?: string;
      nonce?: bigint;
      leadSigner?: HDNodeWallet;
      peerSigOverride?: (
        index: number,
        peer: PeerParticipant,
        userOpHash: string,
        defaultPayload: ContributionPayload,
      ) => Promise<string>;
      signatureBuilder?: (leadSig: string, peerSigs: string[]) => string;
    } = {},
  ): Promise<SignedOpBundle> {
    const opPeers = overrides.peers ?? [...ctx.peers];
    const leadAmount = overrides.leadAmount ?? LEAD_AMOUNT;
    const recipient = overrides.recipient ?? ctx.recipient.address;
    const total =
      overrides.total ??
      leadAmount + opPeers.reduce((acc, peer) => acc + peer.amount, 0n);
    const deadline = overrides.deadline ?? BigInt((await time.latest()) + 3600);
    const ephemeralPubKey = ethers.Wallet.createRandom().signingKey.compressedPublicKey;
    const metadata = ethers.solidityPacked(
      ['uint8', 'bytes4', 'address', 'uint256'],
      [1, ERC20_TRANSFER_SELECTOR, ctx.tokenAddr, total],
    );

    const encodedArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      [
        'address',
        'address',
        'uint256',
        'uint256',
        'uint48',
        'tuple(address signer, uint256 amount)[]',
        'bytes',
        'bytes',
      ],
      [
        ctx.tokenAddr,
        recipient,
        total,
        leadAmount,
        deadline,
        opPeers.map((peer) => ({ signer: peer.wallet.address, amount: peer.amount })),
        ephemeralPubKey,
        metadata,
      ],
    );
    const callData = ethers.concat([ctx.executeUserOpSelector, encodedArgs]);

    const nonce: bigint =
      overrides.nonce ?? ((await ctx.ep.getNonce(ctx.leadAccount, 0)) as bigint);
    const initCode =
      overrides.initCode ??
      ethers.concat([
        ctx.factoryAddr,
        ctx.factory.interface.encodeFunctionData('createAccount', [ctx.lead.address]),
      ]);
    const paymasterAndData = ethers.concat([
      ctx.paymasterAddr,
      ethers.toBeHex(150_000n, 16),
      ethers.toBeHex(0n, 16),
    ]);

    const unsignedOp: PackedUserOperation = {
      sender: ctx.leadAccount,
      nonce,
      initCode,
      callData,
      accountGasLimits: pack128(500_000, 500_000),
      preVerificationGas: 50_000n,
      gasFees: pack128(1, 1),
      paymasterAndData,
      signature: '0x',
    };

    const userOpHash = (await ctx.ep.getUserOpHash(unsignedOp)) as string;
    const leadWallet = overrides.leadSigner ?? ctx.lead;
    const leadSig = leadWallet.signingKey.sign(userOpHash).serialized;

    const peerSigs: string[] = [];
    for (let i = 0; i < opPeers.length; i++) {
      const peer = opPeers[i];
      const defaultPayload: ContributionPayload = {
        userOpHash,
        lead: ctx.leadAccount,
        token: ctx.tokenAddr,
        recipient,
        amount: peer.amount,
      };
      const sig = overrides.peerSigOverride
        ? await overrides.peerSigOverride(i, peer, userOpHash, defaultPayload)
        : await signPeerContribution(ctx, peer, defaultPayload);
      peerSigs.push(sig);
    }

    const signature = overrides.signatureBuilder
      ? overrides.signatureBuilder(leadSig, peerSigs)
      : ethers.concat([OT2_MULTI_SOURCE_SIG_KIND, leadSig, ...peerSigs]);
    return {
      op: { ...unsignedOp, signature },
      userOpHash,
      leadSig,
      peerSigs,
      ephemeralPubKey,
      metadata,
    };
  }

  // Strictly assert a real EVM revert naming the exact custom error (and args
  // where applicable) or Solidity revert reason from the contract source.
  // Never swallows JS, ABI, or provider exceptions.
  async function expectRevertedOp(
    ctx: Fixture,
    op: PackedUserOperation,
    expected: ExpectedRevert,
    options: { epCaller?: Contract; beneficiary?: string } = {},
  ): Promise<void> {
    const beforeBalances = await readBalances(ctx);
    const beforeAnnouncements = await countAnnouncements(ctx.announcer);
    const beforeCodes = await readCodePresence(ctx);
    const caller = options.epCaller ?? ctx.ep;
    const beneficiary = options.beneficiary ?? ctx.relayer.address;

    const assertion = expect(caller.handleOps([op], beneficiary));
    if (expected.kind === 'customError') {
      const customAssertion = assertion.to.be.revertedWithCustomError(
        expected.contract,
        expected.name,
      );
      if (expected.args !== undefined) {
        await customAssertion.withArgs(...expected.args);
      } else {
        await customAssertion;
      }
    } else {
      await assertion.to.be.revertedWith(expected.reason);
    }

    const afterBalances = await readBalances(ctx);
    expect(afterBalances.lead).to.equal(beforeBalances.lead);
    expect(afterBalances.peer0).to.equal(beforeBalances.peer0);
    expect(afterBalances.peer1).to.equal(beforeBalances.peer1);
    expect(afterBalances.recipient).to.equal(beforeBalances.recipient);

    const afterAnnouncements = await countAnnouncements(ctx.announcer);
    expect(afterAnnouncements).to.equal(beforeAnnouncements);

    // Peer deployment rollback holds on both the mock and canonical EntryPoint v0.9
    // (peer clones are deployed inside executeUserOp). Lead initCode rollback on
    // execution-phase reverts is mock-only because MockOT2EntryPoint bubbles reverts
    // instead of catching them in innerHandleOp.
    const afterCodes = await readCodePresence(ctx);
    expect(afterCodes.lead).to.equal(beforeCodes.lead);
    expect(afterCodes.peer0).to.equal(beforeCodes.peer0);
    expect(afterCodes.peer1).to.equal(beforeCodes.peer1);
  }

  describe('Happy path and deterministic recovery', function () {
    it('executes a three-source payment, drains all accounts, credits exact total, emits one canonical Announcement, and preserves phrase-restored addresses', async function () {
      const ctx = await setupFixture();
      const { op, ephemeralPubKey, metadata } = await buildSignedOp(ctx);

      const announcementsBefore = await countAnnouncements(ctx.announcer);
      const tx = await ctx.ep.handleOps([op], ctx.relayer.address);
      const receipt = await tx.wait();
      expect(receipt?.status).to.equal(1);

      const balances = await readBalances(ctx);
      expect(balances.lead).to.equal(0n);
      expect(balances.peer0).to.equal(0n);
      expect(balances.peer1).to.equal(0n);
      expect(balances.recipient).to.equal(TOTAL_AMOUNT);
      expect(await ctx.ep.getNonce(ctx.leadAccount, 0)).to.equal(1n);

      const announcementsAfter = await countAnnouncements(ctx.announcer);
      expect(announcementsAfter - announcementsBefore).to.equal(1);

      const announcementTopic = ctx.announcer.interface.getEvent('Announcement')?.topicHash;
      expect(announcementTopic).to.be.a('string');
      const receiptAnnouncements = (receipt?.logs ?? []).filter(
        (log: Log) =>
          log.address.toLowerCase() === ctx.announcerAddr.toLowerCase() &&
          log.topics[0] === announcementTopic,
      );
      expect(receiptAnnouncements.length).to.equal(1);

      const parsedAnnouncement = ctx.announcer.interface.parseLog(receiptAnnouncements[0]);
      expect(parsedAnnouncement).to.not.equal(null);
      expect(parsedAnnouncement!.args.schemeId).to.equal(1n);
      expect(parsedAnnouncement!.args.stealthAddress).to.equal(ctx.recipient.address);
      expect(parsedAnnouncement!.args.caller).to.equal(ctx.leadAccount);
      expect(parsedAnnouncement!.args.ephemeralPubKey).to.equal(ephemeralPubKey);
      expect(parsedAnnouncement!.args.metadata).to.equal(metadata);
      // ACTIVE_PAYMENT_SLOT must already be cleared before the external announcer call.
      expect(await ctx.announcer.lastActivePaymentHash()).to.equal(ethers.ZeroHash);

      // Lead and previously undeployed peer now have deployed OT2 clone runtime code.
      expect(await ethers.provider.getCode(ctx.leadAccount)).to.not.equal('0x');
      expect(await ethers.provider.getCode(ctx.peers[0].account)).to.not.equal('0x');
      expect(await ethers.provider.getCode(ctx.peers[1].account)).to.not.equal('0x');
      expect(await ctx.paymaster.isOT2Account(ctx.leadAccount)).to.equal(true);
      expect(await ctx.paymaster.isOT2Account(ctx.peers[0].account)).to.equal(true);
      expect(await ctx.paymaster.isOT2Account(ctx.peers[1].account)).to.equal(true);

      // Restoring each synthetic wallet from its mnemonic phrase predicts the
      // exact same account address after spend (no keys or phrases logged).
      for (const participant of [
        { wallet: ctx.lead, expectedAccount: ctx.leadAccount },
        { wallet: ctx.peers[0].wallet, expectedAccount: ctx.peers[0].account },
        { wallet: ctx.peers[1].wallet, expectedAccount: ctx.peers[1].account },
      ]) {
        expect(participant.wallet.mnemonic).to.not.equal(null);
        const restored = ethers.Wallet.fromPhrase(participant.wallet.mnemonic!.phrase);
        expect(restored.address).to.equal(participant.wallet.address);
        expect(await ctx.predictAccount(restored.address)).to.equal(participant.expectedAccount);
      }
    });
  });

  describe('Atomicity and rollback', function () {
    it('rolls back all transfers, peer deployments, and Announcements when announcer rejects (lead initCode rollback is mock-only)', async function () {
      const ctx = await setupFixture();
      await (await ctx.announcer.setReject(true)).wait();

      const { op } = await buildSignedOp(ctx);
      await expectRevertedOp(ctx, op, {
        kind: 'reason',
        reason: 'announcement rejected',
      });
    });

    it('rolls back both peer transfers and peer deployments when lead lacks balance for the final transfer (lead initCode rollback is mock-only)', async function () {
      const shortLeadBalance = LEAD_AMOUNT - 1n;
      const ctx = await setupFixture({ leadMint: shortLeadBalance });

      const { op } = await buildSignedOp(ctx);
      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.token,
        name: 'ERC20InsufficientBalance',
        args: [ctx.leadAccount, shortLeadBalance, LEAD_AMOUNT],
      });
    });
  });

  describe('Peer authorization and signature binding', function () {
    it('rejects a peer signature over the wrong contribution amount', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx, {
        peerSigOverride: async (index, peer, _hash, defaultPayload) => {
          if (index === 0) {
            return signPeerContribution(ctx, peer, {
              ...defaultPayload,
              amount: peer.amount + 1n,
            });
          }
          return signPeerContribution(ctx, peer, defaultPayload);
        },
      });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPaymentSignature',
      });
    });

    it('rejects a peer signature bound to a different userOpHash', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx, {
        peerSigOverride: async (index, peer, userOpHash, defaultPayload) => {
          if (index === 1) {
            return signPeerContribution(ctx, peer, {
              ...defaultPayload,
              userOpHash: ethers.keccak256(userOpHash),
            });
          }
          return signPeerContribution(ctx, peer, defaultPayload);
        },
      });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPaymentSignature',
      });
    });

    it('rejects a peer signature bound to the lead EOA instead of the predicted lead account', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx, {
        peerSigOverride: async (index, peer, _hash, defaultPayload) => {
          if (index === 0) {
            return signPeerContribution(ctx, peer, {
              ...defaultPayload,
              lead: ctx.lead.address,
            });
          }
          return signPeerContribution(ctx, peer, defaultPayload);
        },
      });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPaymentSignature',
      });
    });

    it('rejects a peer signature bound to the wrong token address', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx, {
        peerSigOverride: async (index, peer, _hash, defaultPayload) => {
          if (index === 0) {
            return signPeerContribution(ctx, peer, {
              ...defaultPayload,
              token: ctx.attacker.address,
            });
          }
          return signPeerContribution(ctx, peer, defaultPayload);
        },
      });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPaymentSignature',
      });
    });

    it('rejects a peer signature bound to the wrong recipient address', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx, {
        peerSigOverride: async (index, peer, _hash, defaultPayload) => {
          if (index === 1) {
            return signPeerContribution(ctx, peer, {
              ...defaultPayload,
              recipient: ctx.attacker.address,
            });
          }
          return signPeerContribution(ctx, peer, defaultPayload);
        },
      });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPaymentSignature',
      });
    });

    it('rejects a peer signature whose EIP-712 verifyingContract is not that peer account', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx, {
        peerSigOverride: async (index, peer, _hash, defaultPayload) => {
          if (index === 0) {
            return signPeerContribution(ctx, peer, defaultPayload, {
              verifyingContract: ctx.leadAccount,
            });
          }
          return signPeerContribution(ctx, peer, defaultPayload);
        },
      });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPaymentSignature',
      });
    });

    it('rejects a peer signature bound to the wrong EIP-712 chainId', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx, {
        peerSigOverride: async (index, peer, _hash, defaultPayload) => {
          if (index === 0) {
            return signPeerContribution(ctx, peer, defaultPayload, {
              chainId: ctx.chainId + 1n,
            });
          }
          return signPeerContribution(ctx, peer, defaultPayload);
        },
      });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPaymentSignature',
      });
    });

    it('rejects swapped peer signatures between the two peers even when contribution amounts are equal', async function () {
      const ctx = await setupFixture();
      const equalPeers: PeerParticipant[] = [
        { ...ctx.peers[0], amount: PEER_0_AMOUNT },
        { ...ctx.peers[1], amount: PEER_0_AMOUNT },
      ];
      const { op } = await buildSignedOp(ctx, {
        peers: equalPeers,
        signatureBuilder: (leadSig, peerSigs) =>
          ethers.concat([OT2_MULTI_SOURCE_SIG_KIND, leadSig, peerSigs[1], peerSigs[0]]),
      });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPaymentSignature',
      });
    });

    it('rejects direct out-of-band contribute() with a genuine peer signature outside a live lead payment', async function () {
      const ctx = await setupFixture();
      const { peerSigs } = await buildSignedOp(ctx);
      const beforeBalances = await readBalances(ctx);
      const beforeAnnouncements = await countAnnouncements(ctx.announcer);

      const peer0AsAttacker = ctx.peer0Account.connect(ctx.attacker) as unknown as Contract;
      await expect(
        peer0AsAttacker.contribute(ctx.recipient.address, ctx.peers[0].amount, peerSigs[0]),
      ).to.be.revertedWithCustomError(ctx.account, 'InvalidPaymentContext');

      const afterBalances = await readBalances(ctx);
      expect(afterBalances).to.deep.equal(beforeBalances);
      expect(await countAnnouncements(ctx.announcer)).to.equal(beforeAnnouncements);
    });

    it('rejects an op signed by an unauthorized lead wallet', async function () {
      const ctx = await setupFixture();
      const wrongLead = ethers.Wallet.createRandom();
      const { op } = await buildSignedOp(ctx, { leadSigner: wrongLead });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.ep,
        name: 'FailedOp',
        args: [0n, 'AA24 signature error'],
      });
    });
  });

  describe('Peer ordering, duplicates, conservation, framing, expiry, replay, and relayer boundary', function () {
    it('rejects unsorted peers (descending signer order)', async function () {
      const ctx = await setupFixture();
      const descendingPeers: PeerParticipant[] = [ctx.peers[1], ctx.peers[0]];
      const { op } = await buildSignedOp(ctx, { peers: descendingPeers });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPayment',
      });
    });

    it('rejects duplicate peer signers even when amounts and signatures are otherwise valid', async function () {
      const ctx = await setupFixture();
      const halfPeer0 = ctx.peers[0].amount / 2n;
      const duplicatePeers: PeerParticipant[] = [
        { ...ctx.peers[0], amount: halfPeer0 },
        { ...ctx.peers[0], amount: ctx.peers[0].amount - halfPeer0 },
      ];
      const duplicateTotal = LEAD_AMOUNT + ctx.peers[0].amount;
      const { op } = await buildSignedOp(ctx, {
        peers: duplicatePeers,
        total: duplicateTotal,
      });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPayment',
      });
    });

    it('rejects listing the lead signer as a peer', async function () {
      const ctx = await setupFixture();
      const leadAsPeer: PeerParticipant = {
        wallet: ctx.lead,
        account: ctx.leadAccount,
        amount: 10_000_000n,
      };
      const peersWithLead = [leadAsPeer, ctx.peers[0]].sort((a, b) =>
        compareAddressAsc(a.wallet.address, b.wallet.address),
      );
      const { op } = await buildSignedOp(ctx, {
        leadAmount: LEAD_AMOUNT - leadAsPeer.amount,
        peers: peersWithLead,
      });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPayment',
      });
    });

    it('rejects setting a peer account as the payment recipient', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx, {
        recipient: ctx.peers[1].account,
      });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPayment',
      });
    });

    it('rejects when total is less than leadAmount + sum(peer.amount)', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx, { total: TOTAL_AMOUNT - 1n });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPayment',
      });
    });

    it('rejects when total is greater than leadAmount + sum(peer.amount)', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx, { total: TOTAL_AMOUNT + 1n });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPayment',
      });
    });

    it('rejects a multi-source signature missing a peer signature in validateUserOp', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx, {
        signatureBuilder: (leadSig, peerSigs) =>
          ethers.concat([OT2_MULTI_SOURCE_SIG_KIND, leadSig, peerSigs[0]]),
      });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPaymentSignature',
      });
    });

    it('rejects a multi-source signature with non-65-byte-aligned trailing bytes in validateUserOp', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx, {
        signatureBuilder: (leadSig, peerSigs) =>
          ethers.concat([OT2_MULTI_SOURCE_SIG_KIND, leadSig, ...peerSigs, '0xff']),
      });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPaymentSignature',
      });
    });

    it('rejects an expired deadline', async function () {
      const ctx = await setupFixture();
      const expiredDeadline = BigInt((await time.latest()) - 1);
      const { op } = await buildSignedOp(ctx, { deadline: expiredDeadline });

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.ep,
        name: 'FailedOp',
        args: [0n, 'AA22 expired or not due'],
      });
    });

    it('rejects a deadline equal to the execution block timestamp', async function () {
      const ctx = await setupFixture();
      const exactBlockTs = (await time.latest()) + 60;
      const { op } = await buildSignedOp(ctx, { deadline: BigInt(exactBlockTs) });
      await time.setNextBlockTimestamp(exactBlockTs);

      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.ep,
        name: 'FailedOp',
        args: [0n, 'AA22 expired or not due'],
      });
    });

    it('rejects replaying a previously executed op even after accounts are re-funded', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx);

      const firstTx = await ctx.ep.handleOps([op], ctx.relayer.address);
      const firstReceipt = await firstTx.wait();
      expect(firstReceipt?.status).to.equal(1);
      expect(await countAnnouncements(ctx.announcer)).to.equal(1);

      // Re-fund all three accounts so replay cannot fail merely due to zero balances.
      await (await ctx.token.mint(ctx.leadAccount, LEAD_AMOUNT)).wait();
      await (await ctx.token.mint(ctx.peers[0].account, ctx.peers[0].amount)).wait();
      await (await ctx.token.mint(ctx.peers[1].account, ctx.peers[1].amount)).wait();

      await expectRevertedOp(ctx, op, {
        kind: 'reason',
        reason: 'AA25 invalid account nonce',
      });
    });

    it('rejects replaying peer Contribution signatures onto a fresh op with a new nonce', async function () {
      const ctx = await setupFixture();
      const first = await buildSignedOp(ctx);

      const firstTx = await ctx.ep.handleOps([first.op], ctx.relayer.address);
      const firstReceipt = await firstTx.wait();
      expect(firstReceipt?.status).to.equal(1);
      expect(await countAnnouncements(ctx.announcer)).to.equal(1);

      // Re-fund all three accounts so only peer userOpHash binding blocks the spend.
      await (await ctx.token.mint(ctx.leadAccount, LEAD_AMOUNT)).wait();
      await (await ctx.token.mint(ctx.peers[0].account, ctx.peers[0].amount)).wait();
      await (await ctx.token.mint(ctx.peers[1].account, ctx.peers[1].amount)).wait();

      const nextNonce = (await ctx.ep.getNonce(ctx.leadAccount, 0)) as bigint;
      expect(nextNonce).to.not.equal(first.op.nonce);

      const replayedPeersOp = await buildSignedOp(ctx, {
        nonce: nextNonce,
        initCode: '0x',
        peerSigOverride: async (index) => first.peerSigs[index],
      });
      expect(replayedPeersOp.userOpHash).to.not.equal(first.userOpHash);

      await expectRevertedOp(ctx, replayedPeersOp.op, {
        kind: 'customError',
        contract: ctx.account,
        name: 'InvalidPaymentSignature',
      });
    });

    it('rejects submission from a non-relayer caller (paymaster relayer boundary)', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx);
      const epAsAttacker = ctx.ep.connect(ctx.attacker) as unknown as Contract;

      await expectRevertedOp(
        ctx,
        op,
        {
          kind: 'customError',
          contract: ctx.paymaster,
          name: 'NotRelayer',
          args: [ctx.attacker.address],
        },
        {
          epCaller: epAsAttacker,
          beneficiary: ctx.attacker.address,
        },
      );
    });

    it('rejects submission when paymaster sponsorship is paused', async function () {
      const ctx = await setupFixture();
      const paymasterAsOwner = ctx.paymaster.connect(ctx.owner) as unknown as Contract;
      await (await paymasterAsOwner.setPaused(true)).wait();

      const { op } = await buildSignedOp(ctx);
      await expectRevertedOp(ctx, op, {
        kind: 'customError',
        contract: ctx.paymaster,
        name: 'SponsorshipPaused',
      });
    });
  });

  describe('Revert assertion harness regressions', function () {
    it('fails on ABI encoding errors instead of treating client exceptions as EVM reverts', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx);
      const abiMalformedOp: PackedUserOperation = { ...op, callData: '0x123' };

      await assert.rejects(
        () =>
          expectRevertedOp(ctx, abiMalformedOp, {
            kind: 'customError',
            contract: ctx.account,
            name: 'InvalidPayment',
          }),
        (err: unknown) => {
          expect(err).to.be.instanceOf(Error);
          expect((err as { code?: string }).code).to.equal('INVALID_ARGUMENT');
          return true;
        },
      );
    });

    it('fails when the contract reverts with a different custom error than expected', async function () {
      const ctx = await setupFixture();
      const { op } = await buildSignedOp(ctx, { total: TOTAL_AMOUNT - 1n });

      await assert.rejects(
        () =>
          expectRevertedOp(ctx, op, {
            kind: 'customError',
            contract: ctx.account,
            name: 'InvalidPaymentSignature',
          }),
        /Expected transaction to be reverted with custom error 'InvalidPaymentSignature', but it reverted with custom error 'InvalidPayment'/,
      );
    });
  });
});
