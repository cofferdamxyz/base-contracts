import { expect } from 'chai';
import { ethers } from 'hardhat';

import { ENTRYPOINTS, ENTRYPOINT_V07, ENTRYPOINT_V09, entryPointAt, entryPointRefusal, entryPointVersion } from '../scripts/lib/entryPoint';
import { FactoryPins, generationEntries, generationRefusal, generationSuffix } from '../scripts/lib/accountGeneration';

// The EntryPoint per generation and a new Base Sepolia generation's records
// (workspace decision 0114). The live code is checked on a fork:
// test/fork/entrypoint-v09-fork.test.ts.
describe('EntryPoint per generation (decision 0114)', function () {
  const v07 = ENTRYPOINTS['v0.7'];
  const v09 = ENTRYPOINTS['v0.9'];

  it('defaults new generations to v0.9 and reads ENTRY_POINT_VERSION', function () {
    expect(entryPointVersion(undefined)).to.equal('v0.9');
    expect(entryPointVersion(' v0.7 ')).to.equal('v0.7');
    expect(() => entryPointVersion('v0.8')).to.throw(/expected v0.7 or v0.9/);
    expect(entryPointAt(ENTRYPOINT_V09.toLowerCase())).to.equal(v09);
    expect(entryPointAt(ethers.ZeroAddress)).to.equal(null);
  });

  it('refuses code at the address that is not the recorded release', function () {
    const code = '0x6080604052';
    expect(entryPointRefusal(v09, 84532n, code)).to.match(/hashes to .* not EntryPoint v0.9's/);
    expect(entryPointRefusal(v09, 84532n, '0x')).to.match(/No EntryPoint v0.9/);
    // A chain without a recorded hash: refused, unless there is no EntryPoint and the caller allows it (a local node).
    expect(entryPointRefusal(v09, 31337n, code)).to.match(/No recorded code hash/);
    expect(entryPointRefusal(v09, 31337n, code, { allowAbsent: true })).to.match(/No recorded code hash/);
    expect(entryPointRefusal(v09, 31337n, '0x', { allowAbsent: true })).to.equal(null);
    expect(v09.codeHash['84532']).to.not.equal(v09.codeHash['8453']); // the EIP-712 chain id differs
    expect(v07.codeHash['84532']).to.equal(v07.codeHash['8453']);
  });

  describe('a new Base Sepolia generation', function () {
    const pins: FactoryPins = {
      entryPoint: ENTRYPOINT_V07,
      moduleRegistry: '0x5b437804978116fECe00DC1c983C9aDa24d4A8Ad',
      ceremonyAttesters: '0x44A2B59d5D39f773C2e65469e0Dd3217E53823Af',
      nullifierRegistry: '0xF025204964A355D3125CF15Bd606B8CFc92FbDB6',
      recoveryDelay: 0n,
      probationPeriod: 600n,
    };
    const recorded = {
      CofferdamAccountFactory4337: { address: '0xbfe7c71A3D423316bc8B7C40858eC6B9736847E2' },
      CofferdamPaymaster: { address: '0x706eD953bd3172D8B1B2875ccba1F3eAa1eDB548' },
      CofferdamModuleRegistry: { address: pins.moduleRegistry },
      CofferdamCeremonyAttesterRegistry: { address: pins.ceremonyAttesters },
      NullifierRegistry: { address: pins.nullifierRegistry },
    };

    it('follows a v0.7 generation on the registries its factory pins', function () {
      expect(generationSuffix(v07)).to.equal('V07');
      expect(generationRefusal(recorded, pins, v09)).to.equal(null);
      expect(generationRefusal(recorded, pins, v07)).to.match(/already pins EntryPoint v0.7/);
      expect(generationRefusal(recorded, { ...pins, entryPoint: ethers.ZeroAddress }, v09)).to.match(/not a known EntryPoint/);
      const moved = { ...recorded, NullifierRegistry: { address: '0x0000000000000000000000000000000000000001' } };
      expect(generationRefusal(moved, pins, v09)).to.match(/NullifierRegistry is recorded at/);
      const twice = { ...recorded, CofferdamAccountFactory4337V07: { address: recorded.CofferdamAccountFactory4337.address } };
      expect(generationRefusal(twice, pins, v09)).to.match(/already records a previous v0.7 generation/);
    });

    it('records the new generation under the usual names and the previous one with its suffix', function () {
      const next = '0x00000000000000000000000000000000000000AA';
      const old = recorded.CofferdamAccountFactory4337.address;
      expect(generationEntries(pins, old, next, v09, { CofferdamPaymaster: recorded.CofferdamPaymaster.address })).to.deep.equal({
        CofferdamAccountFactory4337: next,
        EntryPoint: ENTRYPOINT_V09,
        CofferdamAccountFactory4337V07: old,
        EntryPointV07: ENTRYPOINT_V07,
        CofferdamPaymasterV07: recorded.CofferdamPaymaster.address,
      });
      // The next move (v0.9 onward) suffixes the relay paymaster the caller found on v0.9, never the v0.7 stub.
      const relay = '0x00000000000000000000000000000000000000Ab';
      const fromV09 = generationEntries({ ...pins, entryPoint: ENTRYPOINT_V09 }, next, '0x00000000000000000000000000000000000000Cd', v09, { CofferdamRelayPaymaster: relay });
      expect(fromV09).to.include({ CofferdamRelayPaymasterV09: relay, CofferdamAccountFactory4337V09: next });
      expect(fromV09).to.not.have.property('CofferdamPaymasterV09');
    });
  });
});
