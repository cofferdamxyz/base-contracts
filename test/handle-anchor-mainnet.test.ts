import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ethers } from 'hardhat';
import { Wallet } from 'ethers';
import type { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';

import { DEV_KEY_EXCEPTION, SAFE_V141, SAFE_V141_PROXY_CODE_HASH, type SafeFacts } from '../scripts/lib/devKeyException';
import { HANDLE_ANCHOR_MAINNET } from '../scripts/lib/handleAnchor';
import {
  MAINNET_MAX_INITIAL_REGISTRARS,
  deployHandleAnchorMainnet,
  mainnetAnchorDelaysFrom,
  mainnetAnchorSafeFrom,
  mainnetRegistrarsFrom,
  recordHandleAnchorMainnet,
  standbyScheduleCommand,
  type HandleAnchorMainnetDeployment,
} from '../scripts/lib/handleAnchorMainnet';
import { actionTarget } from '../scripts/lib/safeProposal';

// The mainnet path of scripts/deploy-handle-anchor.ts (scripts/lib/handleAnchorMainnet.ts):
// its parameter parsing and every refusal, driven on the in-process network
// behind a provider that reports chain 8453, so nothing is ever deployed here
// (a dry run estimates gas only). The deploy itself and the read-back of every
// pin run on a fork of Base mainnet under a real 2-of-3 Safe:
// test/fork/handle-anchor-mainnet-fork.test.ts (yarn test:fork:anchor).

const DAY = 24n * 3600n;
const CDP = new Wallet(ethers.id('cofferdam-handle-anchor-mainnet-test:cdp')).address;
const STANDBY = new Wallet(ethers.id('cofferdam-handle-anchor-mainnet-test:standby')).address;
const SAFE = Wallet.createRandom().address;
const PHONE = Wallet.createRandom().address;
const KEYSTONE = Wallet.createRandom().address;
const RELAYER = Wallet.createRandom().address;

/** A company Safe's facts as readSafeFacts returns them: v1.4.1 proxy code, 2-of-3, no module. */
const companySafe = (owners: string[], o: Partial<SafeFacts> = {}): SafeFacts => ({
  singleton: SAFE_V141.singletonL2,
  owners,
  threshold: 2n,
  modules: [],
  codeHash: SAFE_V141_PROXY_CODE_HASH,
  ...o,
});

async function refused(p: Promise<unknown> | (() => unknown), re: RegExp): Promise<void> {
  let message = '';
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    message = (e as Error).message;
  }
  expect(message, 'expected a refusal').to.match(re);
}

describe('deploy-handle-anchor on Base mainnet (scripts/lib/handleAnchorMainnet.ts)', function () {
  let deployer: HardhatEthersSigner;
  // The in-process node, reporting chain 8453: the library reads the chain id from the node.
  const mainnetProvider = new Proxy(ethers.provider, {
    get(target, prop, receiver) {
      if (prop === 'getNetwork') return async () => ({ chainId: 8453n, name: 'base' });
      return Reflect.get(target, prop, receiver);
    },
  });

  before(async function () {
    [deployer] = await ethers.getSigners();
  });

  async function run(env: NodeJS.ProcessEnv, o: Partial<Parameters<typeof deployHandleAnchorMainnet>[0]> = {}) {
    return deployHandleAnchorMainnet({
      factory: await ethers.getContractFactory('CofferdamHandleAnchor', deployer),
      deployer,
      provider: mainnetProvider,
      env,
      recorded: { safe: SAFE },
      readSafe: async (a) => (a.toLowerCase() === SAFE.toLowerCase() ? companySafe([deployer.address, PHONE, KEYSTONE]) : null),
      relayers: [RELAYER],
      dryRun: true,
      ...o,
    });
  }

  it("takes decision 0086's delays only, and refuses a Sepolia value left in the environment", function () {
    expect(mainnetAnchorDelaysFrom({})).to.deep.equal({ ...HANDLE_ANCHOR_MAINNET });
    expect(HANDLE_ANCHOR_MAINNET).to.deep.equal({ changeDelay: 72n * 3600n, freezeDuration: 14n * DAY, quarantine: 365n * DAY, safeDelay: 72n * 3600n });
    // Repeating 0086's value is accepted.
    expect(mainnetAnchorDelaysFrom({ HANDLE_SAFE_DELAY_SECONDS: '259200', HANDLE_QUARANTINE_SECONDS: String(365n * DAY) })).to.deep.equal({ ...HANDLE_ANCHOR_MAINNET });
    expect(() => mainnetAnchorDelaysFrom({ HANDLE_CHANGE_DELAY_SECONDS: '600' })).to.throw(/changeDelay 600, not 259200.*unset HANDLE_CHANGE_DELAY_SECONDS/);
    expect(() => mainnetAnchorDelaysFrom({ HANDLE_FREEZE_SECONDS: '1800' })).to.throw(/freezeDuration 1800/);
    expect(() => mainnetAnchorDelaysFrom({ HANDLE_QUARANTINE_SECONDS: String(400n * DAY) })).to.throw(/quarantine 34560000/);
    expect(() => mainnetAnchorDelaysFrom({ HANDLE_SAFE_DELAY_SECONDS: String(73n * 3600n) })).to.throw(/safeDelay 262800/);
    expect(() => mainnetAnchorDelaysFrom({ HANDLE_SAFE_DELAY_SECONDS: '72h' })).to.throw(/whole number/);
  });

  it('takes the CDP registrar first and the sealed standby second, nothing else', function () {
    expect(mainnetRegistrarsFrom({ HANDLE_REGISTRARS: CDP.toLowerCase() })).to.deep.equal([CDP]);
    expect(mainnetRegistrarsFrom({ HANDLE_REGISTRARS: ` ${CDP} , ${STANDBY} ` })).to.deep.equal([CDP, STANDBY]);
    expect(MAINNET_MAX_INITIAL_REGISTRARS).to.equal(2);
    expect(() => mainnetRegistrarsFrom({})).to.throw(/HANDLE_REGISTRARS is required.*CDP handle-registrar/);
    expect(() => mainnetRegistrarsFrom({ HANDLE_REGISTRARS: '  ' })).to.throw(/required/);
    expect(() => mainnetRegistrarsFrom({ HANDLE_REGISTRAR_ADDRESS: CDP, HANDLE_REGISTRARS: CDP })).to.throw(/Sepolia path's variable/);
    expect(() => mainnetRegistrarsFrom({ HANDLE_REGISTRARS: `${CDP},${STANDBY},${RELAYER}` })).to.throw(/lists 3.*through the Safe/);
    expect(() => mainnetRegistrarsFrom({ HANDLE_REGISTRARS: `${CDP},` })).to.throw(/empty entry/);
    expect(() => mainnetRegistrarsFrom({ HANDLE_REGISTRARS: `${CDP},${CDP.toLowerCase()}` })).to.throw(/twice/);
    expect(() => mainnetRegistrarsFrom({ HANDLE_REGISTRARS: 'cdp' })).to.throw(/not an address/);
    expect(() => mainnetRegistrarsFrom({ HANDLE_REGISTRARS: ethers.ZeroAddress })).to.throw(/zero address/);
  });

  it("is owned by the generation's recorded company Safe, which the variables may only repeat", function () {
    expect(mainnetAnchorSafeFrom({}, { safe: SAFE.toLowerCase() })).to.equal(SAFE);
    expect(mainnetAnchorSafeFrom({ REGISTRY_OWNER: SAFE, HANDLE_ANCHOR_SAFE: SAFE.toLowerCase() }, { safe: SAFE, anchorSafe: SAFE })).to.equal(SAFE);
    expect(() => mainnetAnchorSafeFrom({ HANDLE_ANCHOR_SAFE: SAFE }, {})).to.throw(/records no CofferdamSafe/);
    expect(() => mainnetAnchorSafeFrom({ REGISTRY_OWNER: PHONE }, { safe: SAFE })).to.throw(/REGISTRY_OWNER .* is not the generation's recorded CofferdamSafe/);
    expect(() => mainnetAnchorSafeFrom({ HANDLE_ANCHOR_SAFE: PHONE }, { safe: SAFE })).to.throw(/HANDLE_ANCHOR_SAFE/);
    expect(() => mainnetAnchorSafeFrom({ HANDLE_ANCHOR_SAFE: 'safe' }, { safe: SAFE })).to.throw(/not an address/);
    expect(() => mainnetAnchorSafeFrom({}, { safe: SAFE, anchorSafe: PHONE })).to.throw(/records CofferdamHandleAnchorSafe/);
  });

  it('checks everything, predicts the address and estimates the gas on a dry run, and sends nothing', async function () {
    const nonce = await ethers.provider.getTransactionCount(deployer.address);
    const lines: string[] = [];
    expect(await run({ HANDLE_REGISTRARS: `${CDP},${STANDBY}` }, { log: (l) => lines.push(l) })).to.equal(null);
    expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce);
    const out = lines.join('\n');
    expect(out).to.contain(`${CDP} (the CDP handle-registrar), ${STANDBY} (the sealed standby)`);
    expect(out).to.contain(`at the deployer's nonce ${nonce}: ${ethers.getCreateAddress({ from: deployer.address, nonce })}`);
    expect(out).to.match(/without the Safe's 72 hours/);
    expect(out).to.match(/safeDelay: 259200 s/);
    expect(out).to.match(/DRY RUN: the deploy would take about \d+ gas; nothing sent/);
    expect(out).to.match(/HANDLE_ANCHOR_EXPECTED_ADDRESS unset/);
    expect(standbyScheduleCommand('prod-1')).to.equal(
      'GENERATION=prod-1 SAFE_ACTION=anchor-registrar-schedule REGISTRAR=<the sealed standby registrar> yarn safe:propose:base',
    );
    // The address the CDP policy pins, checked before sending.
    const predicted = ethers.getCreateAddress({ from: deployer.address, nonce });
    expect(await run({ HANDLE_REGISTRARS: CDP, HANDLE_ANCHOR_EXPECTED_ADDRESS: predicted.toLowerCase() })).to.equal(null);
  });

  it('refuses before anything is sent: the chain, the dev-key exception, a recorded anchor, the owner, the registrars', async function () {
    const nonce = await ethers.provider.getTransactionCount(deployer.address);
    const env = { HANDLE_REGISTRARS: `${CDP},${STANDBY}` };
    const owners = [deployer.address, PHONE, KEYSTONE];
    const withSafe = (facts: SafeFacts | null) => ({ readSafe: async () => facts });

    // Not chain 8453: the Sepolia path's job.
    await refused(run(env, { provider: ethers.provider }), /chain 8453 only.*chain 31337/);
    // Never the dev key, never a redeploy, never over a recorded anchor.
    await refused(run({ ...env, [DEV_KEY_EXCEPTION.env]: DEV_KEY_EXCEPTION.generation }), /Ledger only, never under the dev-key exception/);
    await refused(run({ ...env, HANDLE_ANCHOR_REDEPLOY: '1' }), /HANDLE_ANCHOR_REDEPLOY is refused/);
    await refused(run(env, { recorded: { safe: SAFE, anchor: RELAYER } }), /already records CofferdamHandleAnchor/);
    // Sepolia's delays, or no registrar.
    await refused(run({ ...env, HANDLE_FREEZE_SECONDS: '1800' }), /freezeDuration 1800/);
    await refused(run({}), /HANDLE_REGISTRARS is required/);
    // No relayer known: the registrar's relayer check would pass empty.
    await refused(run(env, { relayers: [] }), /No relayer to refuse/);
    // The deploy would not create the address the CDP policy pins.
    await refused(run({ ...env, HANDLE_ANCHOR_EXPECTED_ADDRESS: RELAYER }), /is not the address this deploy creates/);
    // A live deploy (not a dry run) names the address the CDP policy was simulated against.
    await refused(run(env, { dryRun: false, requireExpectedAddress: true }), /HANDLE_ANCHOR_EXPECTED_ADDRESS is required on Base mainnet/);
    await refused(run({ ...env, HANDLE_ANCHOR_EXPECTED_ADDRESS: 'anchor' }), /not an address/);
    // The owner: recorded, the company Safe's shape, the deployer among its owners.
    await refused(run(env, { recorded: {} }), /records no CofferdamSafe/);
    await refused(run(env, withSafe(null)), /not a Safe on this chain/);
    await refused(run(env, withSafe(companySafe(owners, { threshold: 1n }))), /threshold 1/);
    await refused(run(env, withSafe(companySafe([deployer.address, PHONE]))), /has 2 owners/);
    await refused(run(env, withSafe(companySafe(owners, { modules: [RELAYER] }))), /modules enabled/);
    await refused(run(env, withSafe(companySafe(owners, { modules: undefined }))), /modules could not be read/);
    await refused(run(env, withSafe(companySafe(owners, { codeHash: ethers.ZeroHash }))), /proxy code/);
    await refused(run(env, withSafe(companySafe(owners, { singleton: RELAYER }))), /not a Safe v1.4.1 proxy/);
    await refused(run(env, withSafe(companySafe([PHONE, KEYSTONE, RELAYER]))), /does not list the deployer/);
    await refused(run(env, withSafe(companySafe([...owners, DEV_KEY_EXCEPTION.signer]))), /CofferdamDev hot wallet/);
    // Each registrar, the standby included: never a Safe owner, the deployer, the dev wallet, the relayer, the Safe, a contract.
    await refused(run({ HANDLE_REGISTRARS: `${CDP},${PHONE}` }), new RegExp(`${PHONE} signs for the Safe`));
    await refused(run({ HANDLE_REGISTRARS: KEYSTONE }), /signs for the Safe/);
    await refused(run({ HANDLE_REGISTRARS: `${CDP},${deployer.address}` }), /is the deployer/);
    await refused(run({ HANDLE_REGISTRARS: DEV_KEY_EXCEPTION.signer }), /CofferdamDev wallet/);
    await refused(run({ HANDLE_REGISTRARS: `${RELAYER},${STANDBY}` }), /plane's relayer/);
    await refused(run({ HANDLE_REGISTRARS: SAFE }), /is the Safe that owns the anchor/);
    const counter = await (await ethers.getContractFactory('MockCounter', deployer)).deploy();
    await counter.waitForDeployment();
    await refused(run({ HANDLE_REGISTRARS: `${CDP},${await counter.getAddress()}` }), /is a contract: a hot key is a plain EOA/);

    // Only the counter above was sent.
    expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce + 1);
  });

  it("records the anchor and the company Safe under the key safe-propose.ts reads first, never replacing an entry", function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-mainnet-'));
    const file = path.join(dir, 'base.prod-test.json');
    fs.writeFileSync(file, JSON.stringify({ CofferdamSafe: { address: SAFE }, CofferdamRelayPaymaster: { address: RELAYER } }, null, 2) + '\n');
    const d: HandleAnchorMainnetDeployment = {
      chainId: 8453n,
      address: Wallet.createRandom().address,
      txHash: ethers.id('tx'),
      blockNumber: 42,
      deployer: deployer.address,
      safe: SAFE,
      registrars: [CDP, STANDBY],
      delays: { ...HANDLE_ANCHOR_MAINNET },
    };
    recordHandleAnchorMainnet(file, d);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(written.CofferdamHandleAnchor).to.deep.equal({ address: d.address, txHash: d.txHash, blockNumber: 42, deployer: deployer.address });
    expect(written.CofferdamHandleAnchorSafe).to.deep.equal({ address: SAFE });
    expect(written.CofferdamSafe).to.deep.equal({ address: SAFE });
    expect(written.CofferdamRelayPaymaster).to.deep.equal({ address: RELAYER });
    // safe-propose.ts's lookup for an anchor action finds the company Safe.
    const target = actionTarget('anchor-registrar-schedule');
    expect(target.key).to.equal('CofferdamHandleAnchor');
    expect(target.safeKeys.map((k) => written[k]?.address).find(Boolean)).to.equal(SAFE);
    // Recording the same again is a no-op; another anchor or another Safe is refused.
    recordHandleAnchorMainnet(file, d);
    expect(() => recordHandleAnchorMainnet(file, { ...d, address: Wallet.createRandom().address })).to.throw(/already records CofferdamHandleAnchor/);
    expect(() => recordHandleAnchorMainnet(file, { ...d, safe: PHONE })).to.throw(/already records CofferdamHandleAnchorSafe/);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).to.deep.equal(written);
    fs.rmSync(dir, { recursive: true });
  });
});
