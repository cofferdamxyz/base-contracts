import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import { config } from 'hardhat';

import { deploymentsPath, readDeployments, refuseRecordedGeneration, writeDeployments } from '../scripts/lib/deployments';
import { DEV_KEY_EXCEPTION, SAFE_V141, SAFE_V141_PROXY_CODE_HASH } from '../scripts/lib/devKeyException';
import { productionOwnerRefusal, productionSafeSetupRefusal } from '../scripts/lib/productionSafe';
import { REHEARSAL_FORK_NETWORK, REHEARSAL_NETWORK, rehearsalRefusal } from '../scripts/lib/rehearsal';

// The Base Sepolia rehearsal (decision 0101 item 7): its own networks and its
// own deployments file, so it never writes Base Sepolia's live one.

const SEPOLIA = 84532n;
const MAINNET = 8453n;
const A = '0x' + '11'.repeat(20);
const B = '0x' + '22'.repeat(20);
const DEV = DEV_KEY_EXCEPTION.signer;

describe('the Base Sepolia rehearsal (scripts/lib/rehearsal.ts)', function () {
  const saved = process.env.GENERATION;
  const GEN = 'rehearsal-unit-test';
  const file = () => deploymentsPath(REHEARSAL_FORK_NETWORK, SEPOLIA);
  afterEach(function () {
    process.env.GENERATION = GEN;
    fs.rmSync(file(), { force: true });
    if (saved === undefined) delete process.env.GENERATION;
    else process.env.GENERATION = saved;
  });

  it('keeps its own file per GENERATION, never baseSepolia.json', function () {
    process.env.GENERATION = GEN;
    for (const net of [REHEARSAL_NETWORK, REHEARSAL_FORK_NETWORK]) {
      expect(path.basename(deploymentsPath(net, SEPOLIA))).to.equal(`${net}.${GEN}.json`);
    }
    process.env.GENERATION = 'zkp-test-1';
    expect(path.basename(deploymentsPath('baseSepolia', SEPOLIA)), 'the live file is unchanged').to.equal('baseSepolia.json');
    delete process.env.GENERATION;
    expect(path.basename(deploymentsPath('baseSepolia', SEPOLIA))).to.equal('baseSepolia.json');
  });

  it('needs a rehearsal-* GENERATION on its networks, on chain 84532', function () {
    for (const gen of [undefined, '', 'zkp-test-1', 'rehearsal', 'rehearsal-', 'rehearsal-A', 'rehearsal-../x', 'handles']) {
      if (gen === undefined) delete process.env.GENERATION;
      else process.env.GENERATION = gen;
      expect(() => deploymentsPath(REHEARSAL_NETWORK, SEPOLIA), String(gen)).to.throw(/set GENERATION to the rehearsal's name/);
    }
    process.env.GENERATION = GEN;
    expect(() => deploymentsPath(REHEARSAL_NETWORK, MAINNET)).to.throw(/the node is chain 8453/);
  });

  it('refuses its GENERATION on every other network, Base mainnet included', function () {
    process.env.GENERATION = GEN;
    for (const [net, chain] of [['baseSepolia', SEPOLIA], ['localhost', SEPOLIA], ['hardhat', 31337n], ['base', MAINNET], ['baseFork', MAINNET], ['baseDevTest', MAINNET]] as const) {
      expect(() => deploymentsPath(net, chain), net).to.throw(/never on/);
      expect(() => writeDeployments(net, chain, { CofferdamSafe: A }), net).to.throw(/never on/);
      expect(() => readDeployments(net, chain), net).to.throw(/never on/);
    }
    expect(rehearsalRefusal('base', MAINNET, 'prod-1')).to.equal(null);
    expect(rehearsalRefusal('baseSepolia', SEPOLIA, undefined)).to.equal(null);
  });

  it('writes an entry once', function () {
    process.env.GENERATION = GEN;
    writeDeployments(REHEARSAL_FORK_NETWORK, SEPOLIA, { CofferdamSafe: A });
    expect(readDeployments(REHEARSAL_FORK_NETWORK, SEPOLIA).CofferdamSafe.address).to.equal(A);
    expect(() => writeDeployments(REHEARSAL_FORK_NETWORK, SEPOLIA, { CofferdamSafe: B })).to.throw(/never changes/);
    expect(() => refuseRecordedGeneration(REHEARSAL_FORK_NETWORK, SEPOLIA, ['CofferdamSafe'])).to.throw(/already records CofferdamSafe/);
    expect(() => refuseRecordedGeneration(REHEARSAL_FORK_NETWORK, SEPOLIA, ['EscrowFactory'])).to.not.throw();
  });

  it('holds no private key on its networks', function () {
    expect(config.networks[REHEARSAL_NETWORK].accounts).to.equal('remote');
    expect(config.networks[REHEARSAL_NETWORK].chainId).to.equal(84532);
    expect(config.networks[REHEARSAL_FORK_NETWORK].accounts).to.equal('remote');
    expect((config.networks[REHEARSAL_FORK_NETWORK] as { url: string }).url).to.match(/^http:\/\/127\.0\.0\.1:/);
  });

  it('takes the company Safe’s shape, the CofferdamDev wallet allowed there and nowhere else', function () {
    const safe = { singleton: SAFE_V141.singletonL2, owners: [A, B, DEV], threshold: 2n, modules: [], codeHash: SAFE_V141_PROXY_CODE_HASH };
    const C = '0x' + '33'.repeat(20);
    expect(productionSafeSetupRefusal([A, B, DEV], 2n)).to.match(/never owns the company Safe/);
    expect(productionSafeSetupRefusal([A, B, DEV], 2n, { devWalletAllowed: true })).to.equal(null);
    expect(productionSafeSetupRefusal([A, DEV], 2n, { devWalletAllowed: true })).to.match(/exactly 3 owners/);
    expect(productionSafeSetupRefusal([A, B, DEV], 1n, { devWalletAllowed: true })).to.match(/threshold is 2/);
    expect(productionOwnerRefusal(C, safe)).to.match(/not the company Safe/);
    expect(productionOwnerRefusal(C, safe, { deployer: A, recordedSafe: C, devWalletAllowed: true })).to.equal(null);
    expect(productionOwnerRefusal(C, safe, { deployer: C, devWalletAllowed: true })).to.match(/does not list the deployer/);
    expect(productionOwnerRefusal(C, { ...safe, threshold: 1n }, { devWalletAllowed: true })).to.match(/threshold 1 over 3/);
  });
});
