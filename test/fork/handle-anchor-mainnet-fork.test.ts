import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { time } from '@nomicfoundation/hardhat-network-helpers';
import { Wallet } from 'ethers';
import type { Signer } from 'ethers';
import { ethers, network } from 'hardhat';
import type { CofferdamHandleAnchor } from '../../typechain-types';

import { SAFE_V141 } from '../../scripts/lib/devKeyException';
import { HANDLE_ANCHOR_MAINNET, handleAnchorDomain, handleId, typesFor } from '../../scripts/lib/handleAnchor';
import { deployHandleAnchorMainnet, recordHandleAnchorMainnet, type HandleAnchorMainnetDeployment } from '../../scripts/lib/handleAnchorMainnet';
import { readSafeFacts } from '../../scripts/lib/safeFacts';
import {
  ProposeAction,
  SAFE_TX_TYPES,
  actionTarget,
  buildSafeCall,
  packSafeSignatures,
  runReadback,
  safeCallTx,
  safeProposeRefusal,
  safeTxDomain,
  safeTxHash,
  safeTxHashParts,
  type SafeProposal,
} from '../../scripts/lib/safeProposal';

// The mainnet path of scripts/deploy-handle-anchor.ts on a fork of Base
// mainnet that keeps chain id 8453 (the constructor's own pin of 0086's
// delays, the real Safe v1.4.1): a 2-of-3 Safe made from three of Hardhat's
// local accounts (the deployer among them, as the Ledger is among the company
// Safe's), the anchor deployed by scripts/lib/handleAnchorMainnet.ts owned by
// it from its first block with the CDP registrar and the sealed standby, every
// pin read back, a claim co-signed by the CDP registrar, and the Safe's
// registrar actions as 2-of-3 proposals: the standby removed at once, and, on
// an anchor deployed without it, scheduled and added after 72 hours.
//
//   BASE_FORK=1 npx hardhat test test/fork/handle-anchor-mainnet-fork.test.ts   (yarn test:fork:anchor)
//
// Nothing reaches Base mainnet: the in-process network forks it locally. No
// key is written anywhere: the Safe's owners are Hardhat's local accounts, the
// registrars keys derived in memory.

const M = HANDLE_ANCHOR_MAINNET;
const key = (seed: string) => new Wallet(ethers.id(`cofferdam-handle-anchor-mainnet-fork:${seed}`));
const compressed = (seed: string) => ethers.SigningKey.computePublicKey(key(seed).signingKey.publicKey, true);
const metaOf = (seed: string) => ethers.concat([compressed(`${seed}:spend`), compressed(`${seed}:view`)]);
const CDP = key('cdp');
const STANDBY = key('standby');
const FAR = 2n ** 48n;

const FACTORY_ABI = ['function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)'];
const SAFE_ABI = [
  'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
  'function nonce() view returns (uint256)',
];

async function rejects(p: Promise<unknown>, re: RegExp): Promise<void> {
  let message = '';
  try {
    await p;
  } catch (e) {
    message = (e as Error).message || 'rejected';
  }
  expect(message, 'expected a refusal').to.match(re);
}

describe('CofferdamHandleAnchor deployed by the mainnet path on a fork of Base mainnet (chain 8453)', function () {
  this.timeout(600_000);

  before(async function () {
    if ((await ethers.provider.getNetwork()).chainId !== 8453n) this.skip();
    await network.provider.send('hardhat_mine', ['0x1']);
  });

  async function createSafe(owners: string[], threshold: number, salt: string): Promise<string> {
    const [deployer] = await ethers.getSigners();
    const init = new ethers.Interface(SAFE_ABI).encodeFunctionData('setup', [
      owners, threshold, ethers.ZeroAddress, '0x', SAFE_V141.fallbackHandler, ethers.ZeroAddress, 0, ethers.ZeroAddress,
    ]);
    const factory = new ethers.Contract(SAFE_V141.proxyFactory, FACTORY_ABI, deployer);
    const saltNonce = BigInt(ethers.id(`cofferdam-handle-anchor-mainnet-fork:${salt}:${ethers.hexlify(ethers.randomBytes(8))}`));
    const predicted: string = await factory.createProxyWithNonce.staticCall(SAFE_V141.singletonL2, init, saltNonce);
    await (await factory.createProxyWithNonce(SAFE_V141.singletonL2, init, saltNonce)).wait();
    return predicted;
  }

  async function setup() {
    const [deployer, phone, keystone, relayer, outsider, spare] = await ethers.getSigners();
    const owners = [deployer, phone, keystone];
    const safe = await createSafe(owners.map((o) => o.address), 2, 'company');
    const deploy = async (env: NodeJS.ProcessEnv, o: Partial<Parameters<typeof deployHandleAnchorMainnet>[0]> = {}) =>
      deployHandleAnchorMainnet({
        factory: await ethers.getContractFactory('CofferdamHandleAnchor', deployer),
        deployer,
        provider: ethers.provider,
        env,
        recorded: { safe },
        readSafe: (a) => readSafeFacts(ethers.provider, a),
        relayers: [relayer.address],
        ...o,
      });
    return { deployer, phone, keystone, relayer, outsider, spare, owners, safe, deploy };
  }
  type Ctx = Awaited<ReturnType<typeof setup>>;

  /** safe-propose.ts's path: build, pre-flight from the Safe, hash, two owners sign, an outsider executes, safe-readback.ts checks. */
  async function propose(c: Ctx, anchor: string, action: ProposeAction, env: NodeJS.ProcessEnv, signers: Signer[] = [c.keystone, c.phone]) {
    const facts = (await readSafeFacts(ethers.provider, c.safe))!;
    expect(safeProposeRefusal(c.safe, facts, c.safe)).to.equal(null);
    const recorded = { CofferdamSafe: { address: c.safe }, CofferdamHandleAnchorSafe: { address: c.safe }, CofferdamHandleAnchor: { address: anchor } };
    expect(actionTarget(action).safeKeys.map((k) => recorded[k as keyof typeof recorded]?.address).find(Boolean)).to.equal(c.safe);
    const built = await buildSafeCall({ action, env, provider: ethers.provider, chainId: 8453n, safe: c.safe, safeFacts: facts, target: anchor, recorded });
    await ethers.provider.call({ from: c.safe, to: built.to, data: built.data, value: built.value });
    const nonce: bigint = await new ethers.Contract(c.safe, SAFE_ABI, ethers.provider).nonce();
    const tx = safeCallTx(built.to, built.value, built.data, nonce);
    const hash = safeTxHash(8453n, c.safe, tx);
    const sigs = await Promise.all(
      signers.map(async (s) => ({ owner: await s.getAddress(), signature: await s.signTypedData(safeTxDomain(8453n, c.safe), SAFE_TX_TYPES, tx) })),
    );
    const sc = new ethers.Contract(c.safe, SAFE_ABI, c.outsider);
    const receipt = await (await sc.execTransaction(tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, packSafeSignatures(hash, sigs))).wait();
    const proposal: SafeProposal = {
      kind: 'cofferdam-safe-proposal-v1', action, describe: built.describe, chainId: '8453', safe: c.safe, nonce: nonce.toString(), safeTxHash: hash,
      domainHash: safeTxHashParts(8453n, c.safe, tx).domainHash, messageHash: safeTxHashParts(8453n, c.safe, tx).messageHash, tx: { to: tx.to, value: tx.value.toString(), data: tx.data, operation: 0 }, checks: built.checks,
    };
    await runReadback(ethers.provider, proposal, receipt.hash);
  }

  it('deploys owned by the 2-of-3 Safe with the CDP registrar and the standby, and reads every pin back', async function () {
    const c = await setup();
    const nonce = await ethers.provider.getTransactionCount(c.deployer.address);
    const lines: string[] = [];
    const mined: HandleAnchorMainnetDeployment[] = [];
    const d = (await c.deploy({ HANDLE_REGISTRARS: `${CDP.address},${STANDBY.address}` }, { log: (l) => lines.push(l), onMined: (m) => mined.push(m) }))!;
    for (const l of lines) console.log(`      ${l}`);
    expect(mined).to.deep.equal([d]);
    expect(d.address).to.equal(ethers.getCreateAddress({ from: c.deployer.address, nonce }));
    expect(lines.join('\n')).to.contain(d.address);
    expect(d.registrars).to.deep.equal([CDP.address, STANDBY.address]);

    // Every pin, read from the chain.
    const anchor = (await ethers.getContractAt('CofferdamHandleAnchor', d.address)) as unknown as CofferdamHandleAnchor;
    expect(await anchor.CHANGE_DELAY()).to.equal(72n * 3600n);
    expect(await anchor.FREEZE_DURATION()).to.equal(14n * 86400n);
    expect(await anchor.QUARANTINE()).to.equal(365n * 86400n);
    expect(await anchor.SAFE_DELAY()).to.equal(72n * 3600n);
    expect([await anchor.CHANGE_DELAY(), await anchor.FREEZE_DURATION(), await anchor.QUARANTINE(), await anchor.SAFE_DELAY()]).to.deep.equal([
      await anchor.MAINNET_CHANGE_DELAY(), await anchor.MAINNET_FREEZE_DURATION(), await anchor.MAINNET_QUARANTINE(), await anchor.MAINNET_SAFE_DELAY(),
    ]);
    expect(await anchor.owner()).to.equal(c.safe);
    expect(await anchor.pendingOwner()).to.equal(ethers.ZeroAddress);
    expect(await anchor.isRegistrar(CDP.address)).to.equal(true);
    expect(await anchor.isRegistrar(STANDBY.address)).to.equal(true);
    for (const s of [c.deployer, c.phone, c.keystone, c.relayer]) expect(await anchor.isRegistrar(s.address)).to.equal(false);
    expect(await anchor.isRegistrar(c.safe)).to.equal(false);
    const added = await anchor.queryFilter(anchor.filters.RegistrarAdded(), d.blockNumber, d.blockNumber);
    expect(added.map((e) => e.args.registrar)).to.deep.equal([CDP.address, STANDBY.address]);
    const transferred = await anchor.queryFilter(anchor.filters.OwnershipTransferred(), d.blockNumber, d.blockNumber);
    expect(transferred.map((e) => [e.args[0], e.args[1]])).to.deep.equal([[ethers.ZeroAddress, c.safe]]);
    const domain = await anchor.eip712Domain();
    expect([domain.name, domain.version, domain.chainId, domain.verifyingContract]).to.deep.equal(['CofferdamHandleAnchor', '1', 8453n, d.address]);
    const facts = (await readSafeFacts(ethers.provider, c.safe))!;
    expect(facts.threshold).to.equal(2n);
    expect(facts.owners).to.have.length(3);
    const tx = await ethers.provider.getTransaction(d.txHash);
    expect(tx?.from).to.equal(c.deployer.address);

    // The deployer and the Safe's owners hold no role on the anchor.
    for (const s of [c.deployer, c.phone]) {
      await expect(anchor.connect(s).removeRegistrar(CDP.address)).to.be.revertedWithCustomError(anchor, 'NotOwner');
    }

    // The generation's file, as the script writes it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-mainnet-fork-'));
    const file = path.join(dir, 'baseFork.anchor-fork.json');
    fs.writeFileSync(file, JSON.stringify({ CofferdamSafe: { address: c.safe } }));
    recordHandleAnchorMainnet(file, d);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(written.CofferdamHandleAnchor).to.deep.equal({ address: d.address, txHash: d.txHash, blockNumber: d.blockNumber, deployer: c.deployer.address });
    expect(written.CofferdamHandleAnchorSafe).to.deep.equal({ address: c.safe });
    fs.rmSync(dir, { recursive: true });

    // The CDP registrar co-signs a claim under the chain-8453 domain; the relayer submits it.
    const id = handleId('ana');
    const owner = key('owner');
    const meta = metaOf('owner');
    const dom = handleAnchorDomain(8453n, d.address);
    const rSig = await CDP.signTypedData(dom, typesFor('RegistrarClaim'), { handleId: id, owner: owner.address, serial: 1n, nonce: 0n, deadline: FAR });
    const oSig = await owner.signTypedData(dom, typesFor('OwnerClaim'), { handleId: id, metaAddress: meta, serial: 1n });
    await (await anchor.connect(c.relayer).claim(id, owner.address, meta, FAR, rSig, oSig)).wait();
    expect((await anchor.resolve(id)).handleOwner).to.equal(owner.address);

    // The standby removed at once by a 2-of-3 proposal (a leak of it is a registrar leak).
    await propose(c, d.address, 'anchor-registrar-remove', { REGISTRAR: STANDBY.address });
    expect(await anchor.isRegistrar(STANDBY.address)).to.equal(false);
    expect(await anchor.isRegistrar(CDP.address)).to.equal(true);
  });

  it('without a standby at deploy, the printed Safe action lists it after the 72-hour timelock', async function () {
    const c = await setup();
    const d = (await c.deploy({ HANDLE_REGISTRARS: CDP.address }))!;
    const anchor = (await ethers.getContractAt('CofferdamHandleAnchor', d.address)) as unknown as CofferdamHandleAnchor;
    expect(await anchor.isRegistrar(CDP.address)).to.equal(true);
    expect(await anchor.isRegistrar(STANDBY.address)).to.equal(false);
    await propose(c, d.address, 'anchor-registrar-schedule', { REGISTRAR: STANDBY.address, RELAYER_ADDRESS: c.relayer.address });
    await rejects(propose(c, d.address, 'anchor-registrar-add', { REGISTRAR: STANDBY.address, RELAYER_ADDRESS: c.relayer.address }), /revert/i);
    await time.increase(M.safeDelay);
    await propose(c, d.address, 'anchor-registrar-add', { REGISTRAR: STANDBY.address, RELAYER_ADDRESS: c.relayer.address }, [c.deployer, c.keystone]);
    expect(await anchor.isRegistrar(STANDBY.address)).to.equal(true);
  });

  it('refuses on the fork before anything is sent: a Safe owner as registrar, a Safe of the wrong shape, Sepolia delays', async function () {
    const c = await setup();
    const nonce = await ethers.provider.getTransactionCount(c.deployer.address);
    await rejects(c.deploy({ HANDLE_REGISTRARS: `${CDP.address},${c.keystone.address}` }), /signs for the Safe/);
    await rejects(c.deploy({ HANDLE_REGISTRARS: c.relayer.address }), /plane's relayer/);
    await rejects(c.deploy({ HANDLE_REGISTRARS: CDP.address, HANDLE_SAFE_DELAY_SECONDS: '600' }), /safeDelay 600/);
    await rejects(c.deploy({ HANDLE_REGISTRARS: `${CDP.address},${SAFE_V141.proxyFactory}` }), /is a contract: a hot key is a plain EOA/);
    // An EOA carrying an EIP-7702 delegation (the designator 0xef0100 ‖ delegate, set on a fresh address; on Base mainnet
    // the public test keys' accounts are delegated like this, which the Ledger dry run of 2026-11-28 met).
    const delegated = ethers.Wallet.createRandom().address;
    await network.provider.send('hardhat_setCode', [delegated, '0xef0100' + '8a'.repeat(20)]);
    await rejects(c.deploy({ HANDLE_REGISTRARS: `${CDP.address},${delegated}` }), /carries an EIP-7702 delegation/);
    const nonceAfterChecks = await ethers.provider.getTransactionCount(c.deployer.address);
    expect(nonceAfterChecks).to.equal(nonce);

    // A 1-of-1 Safe, and a 2-of-3 Safe without the deployer, recorded as the company Safe.
    const lone = await createSafe([c.deployer.address], 1, 'lone');
    await rejects(c.deploy({ HANDLE_REGISTRARS: CDP.address }, { recorded: { safe: lone } }), /has 1 owners/);
    const other = await createSafe([c.phone.address, c.keystone.address, c.spare.address], 2, 'other');
    await rejects(c.deploy({ HANDLE_REGISTRARS: CDP.address }, { recorded: { safe: other } }), /does not list the deployer/);
    // An EOA recorded as the Safe.
    await rejects(c.deploy({ HANDLE_REGISTRARS: CDP.address }, { recorded: { safe: c.phone.address } }), /not a Safe on this chain/);
    // Only the two Safes above were sent.
    expect(await ethers.provider.getTransactionCount(c.deployer.address)).to.equal(nonceAfterChecks + 2);

    // The constructor's own pin, under the script: any other delay reverts on chain 8453.
    const Anchor = await ethers.getContractFactory('CofferdamHandleAnchor');
    await expect(Anchor.deploy(c.safe, 600, M.freezeDuration, M.quarantine, M.safeDelay, [CDP.address])).to.be.revertedWithCustomError(Anchor, 'MainnetDelayMismatch');
  });
});
