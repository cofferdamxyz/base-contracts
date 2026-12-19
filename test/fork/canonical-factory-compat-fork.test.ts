import { expect } from 'chai';
import { ethers, network } from 'hardhat';

import { NO_PERMISSION } from '../helpers/keys';
import { accountCodeFingerprint } from '../../scripts/lib/paymaster';

// A deployed factory stores its original account creation code in data
// contracts; a new checkout must never derive historical addresses from its
// current CofferdamAccount4337 artifact.
const HISTORICAL_FACTORY = '0x925E02964EE5F18A05B6Ee720bD8029919A1343E';
const HISTORICAL_MODULE = '0xd62c4deDeD3E2fEF52c8733aa1c899C7714a87C5';

describe('historical canonical factory across compiler generations (Sepolia fork)', function () {
  this.timeout(600_000);

  before(async function () {
    if (network.name !== 'rehearsalFork' || (await ethers.provider.getNetwork()).chainId !== 84532n) this.skip();
  });

  it('uses on-chain creation bytes, not this build artifact, to predict a historical account', async function () {
    const factory = await ethers.getContractAt('CofferdamAccountFactory4337', HISTORICAL_FACTORY);
    const Account = await ethers.getContractFactory('CofferdamAccount4337');
    const config = ethers.AbiCoder.defaultAbiCoder().encode(
      ['bytes32', 'bytes32'], [ethers.toBeHex(1, 32), ethers.toBeHex(2, 32)],
    );
    const args = [
      await factory.ENTRY_POINT(), await factory.MODULE_REGISTRY(), await factory.CEREMONY_ATTESTERS(),
      await factory.NULLIFIER_REGISTRY(), await factory.RECOVERY_DELAY(), await factory.PROBATION_PERIOD(),
      HISTORICAL_MODULE, config, NO_PERMISSION,
    ];
    const salt = ethers.id('historical-canonical-oz57-compat');
    const stored = await factory.accountCreationCode();
    expect(stored).to.not.equal('0x');
    const historicalHash = ethers.keccak256(ethers.concat([stored, Account.interface.encodeDeploy(args)]));
    const predicted = ethers.getCreate2Address(HISTORICAL_FACTORY, salt, historicalHash);
    expect(await factory.getFunction('getAddress')(HISTORICAL_MODULE, args[7], NO_PERMISSION, salt)).to.equal(predicted);

    const localHash = ethers.keccak256(ethers.concat([Account.bytecode, Account.interface.encodeDeploy(args)]));
    if (localHash === historicalHash) {
      expect(Account.bytecode).to.equal(stored);
    } else {
      expect(ethers.getCreate2Address(HISTORICAL_FACTORY, salt, localHash)).to.not.equal(predicted);
    }
    if (process.env.OZ_MEASURE === '1') {
      console.log(`historical canonical: storedInitHash ${historicalHash}, localInitHash ${localHash}, address ${predicted}`);
    }
  });

  it('accepts a matching fingerprint and refuses stale immutable offsets', async function () {
    const Factory = await ethers.getContractFactory('CofferdamAccountFactory4337');
    const old = await ethers.getContractAt('CofferdamAccountFactory4337', HISTORICAL_FACTORY);
    if ((await old.accountCreationCode()) !== (await ethers.getContractFactory('CofferdamAccount4337')).bytecode) {
      let refusal = '';
      try {
        await accountCodeFingerprint(HISTORICAL_FACTORY, HISTORICAL_MODULE);
      } catch (error) {
        refusal = (error as Error).message;
      }
      expect(refusal).to.match(/Expected 2 per-account words|differs outside its immutables/);
      return;
    }
    const historical = await accountCodeFingerprint(HISTORICAL_FACTORY, HISTORICAL_MODULE);
    const fresh = await Factory.deploy(
      await old.ENTRY_POINT(), await old.MODULE_REGISTRY(), await old.CEREMONY_ATTESTERS(),
      await old.NULLIFIER_REGISTRY(), await old.RECOVERY_DELAY(), await old.PROBATION_PERIOD(),
    );
    const current = await accountCodeFingerprint(await fresh.getAddress(), HISTORICAL_MODULE);
    expect(historical.codeHash).to.equal(current.codeHash);
    expect(historical.codeSize).to.equal(current.codeSize);
  });
});
