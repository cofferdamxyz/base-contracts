/// <reference path="../hardhat.dev-passkey.config.ts" />
import { execFileSync } from 'node:child_process';
import { expect } from 'chai';
import { ethers, network } from 'hardhat';
import { webauthnKey, rpIdHash } from './helpers/keys';

describe('Isolated development passkeys', function () {
  it('restricts deployment and separates both relying parties', async function () {
    if (network.name !== 'hardhat' || process.env.BASE_FORK === '1') return this.skip();
    const factory = await ethers.getContractFactory('SepoliaDevPasskeyAuthority');
    if ((await ethers.provider.getNetwork()).chainId !== 84532n) {
      await expect(factory.deploy()).to.be.revertedWithCustomError(factory, 'WrongChain');
      // Run the positive case in CI without changing the ordinary test chain.
      if (process.env.DEV_RP_CHILD) throw new Error('Expected isolated chain 84532');
      execFileSync(process.execPath, [require.resolve('hardhat/internal/cli/cli'), '--config',
        'hardhat.dev-passkey.config.ts', 'test', '--no-compile', __filename], {
        env: { ...process.env, DEV_RP_CHILD: '1' }, timeout: 20000,
      });
      return;
    }
    const dev = await factory.deploy();
    const ordinary = await ethers.deployContract('WebAuthnPasskeyAuthority');
    const rp = 'cofferdam-dev.pages.dev';
    const key = webauthnKey(rp);
    const digest = ethers.id('isolated challenge');
    const valid = key.sign(digest);
    const other = key.sign(digest, { signedRpId: 'cofferdam.xyz' });
    const args = [ethers.ZeroAddress, digest, key.config] as const;
    expect(await dev.DEV_RP_ID_HASH()).to.equal(rpIdHash(rp));
    expect(await dev.isValidSignature(...args, valid)).to.equal(true);
    expect(await ordinary.isValidSignature(...args, valid)).to.equal(false);
    expect(await ordinary.isValidSignature(...args, other)).to.equal(true);
    for (const sig of [other, key.sign(digest, { uv: false }), key.sign(ethers.id('different')),
      key.sign(digest, { signedRpId: 'preview.' + rp }), '0x']) {
      expect(await dev.isValidSignature(...args, sig)).to.equal(false);
    }
    expect(await dev.isValidSignature(ethers.ZeroAddress, digest, '0x', valid)).to.equal(false);
  });
});
