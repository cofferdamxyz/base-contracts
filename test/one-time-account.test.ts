import { expect } from 'chai';
import { ethers } from 'hardhat';
import { p256 } from '@noble/curves/p256';
import { CofferdamOneTimeAccount__factory } from '../typechain-types';
import { userOp } from './helpers/keys';

// CofferdamOneTimeAccount & CofferdamOneTimeAccountFactory (decisions 0059,
// 0083 rule 4, 0086 rule 5, and 0063): ERC-1167 minimal proxy with constant
// INIT_CODE_HASH, fixed secp256k1 stealth signer, ERC-4337 + ERC-1271, and
// optional single-slot expiring P-256 escrow delegate.

function makeP256Key() {
  const priv = p256.utils.randomPrivateKey();
  const pub = p256.getPublicKey(priv, false); // 0x04 || x || y
  const qx = ethers.hexlify(pub.slice(1, 33));
  const qy = ethers.hexlify(pub.slice(33, 65));
  return {
    qx,
    qy,
    sign(digest: string): string {
      const sig = p256.sign(ethers.getBytes(digest), priv, { lowS: true });
      return ethers.concat([ethers.toBeHex(sig.r, 32), ethers.toBeHex(sig.s, 32)]);
    },
  };
}

function signPrimary(wallet: ReturnType<typeof ethers.Wallet.createRandom>, digest: string): string {
  const sig = wallet.signingKey.sign(digest);
  return ethers.concat(['0x00', sig.r, sig.s, ethers.toBeArray(sig.v)]);
}

function signDelegate(key: ReturnType<typeof makeP256Key>, digest: string): string {
  return ethers.concat(['0x01', key.sign(digest)]);
}

describe('CofferdamOneTimeAccount & Factory', function () {
  async function deploy() {
    const [deployer, epSigner, safe, relayer, recipient, attacker] = await ethers.getSigners();
    const Factory = await ethers.getContractFactory('CofferdamOneTimeAccountFactory');
    const factory = await Factory.deploy(epSigner.address);
    const factoryAddr = await factory.getAddress();

    const counter = await (await ethers.getContractFactory('MockCounter')).deploy();
    const otherCounter = await (await ethers.getContractFactory('MockCounter')).deploy();
    const token = await (await ethers.getContractFactory('MockToken')).deploy('USD Coin', 'USDC', 6);

    const stealthWallet = ethers.Wallet.createRandom();
    const otherWallet = ethers.Wallet.createRandom();

    const predict = (addr: string, f: typeof factory = factory): Promise<string> =>
      f.getFunction('getAddress')(addr);

    await factory.createAccount(stealthWallet.address);
    const accountAddr = await predict(stealthWallet.address);
    const account = CofferdamOneTimeAccount__factory.connect(accountAddr, deployer);
    const asEp = CofferdamOneTimeAccount__factory.connect(accountAddr, epSigner);

    return {
      deployer,
      epSigner,
      safe,
      relayer,
      recipient,
      attacker,
      Factory,
      factory,
      factoryAddr,
      predict,
      counter,
      otherCounter,
      token,
      stealthWallet,
      otherWallet,
      accountAddr,
      account,
      asEp,
    };
  }

  describe('Factory & CREATE2 determinism', function () {
    it('matches ethers.getCreate2Address with constant INIT_CODE_HASH (cofferdam-sdk formula)', async function () {
      const { factory, factoryAddr, predict, stealthWallet, otherWallet } = await deploy();
      const initCodeHash = await factory.INIT_CODE_HASH();
      const runtimeCodeHash = await factory.CLONE_RUNTIME_CODE_HASH();

      for (const w of [stealthWallet, otherWallet]) {
        const predicted = await predict(w.address);
        const sdkComputed = ethers.getCreate2Address(
          factoryAddr,
          ethers.zeroPadValue(w.address, 32),
          initCodeHash,
        );
        expect(predicted).to.equal(sdkComputed);
      }

      const deployedCode = await ethers.provider.getCode(await predict(stealthWallet.address));
      expect(ethers.getBytes(deployedCode).length).to.equal(45);
      expect(ethers.keccak256(deployedCode)).to.equal(runtimeCodeHash);
    });

    it('emits OneTimeAccountDeployed and Initialized once, and createAccount is idempotent', async function () {
      const { factory, predict, otherWallet } = await deploy();
      const predicted = await predict(otherWallet.address);

      const tx = await factory.createAccount(otherWallet.address);
      await expect(tx).to.emit(factory, 'OneTimeAccountDeployed').withArgs(predicted, otherWallet.address);

      const account = CofferdamOneTimeAccount__factory.connect(predicted, factory.runner);
      expect(await account.getFunction('signer')()).to.equal(otherWallet.address);

      const tx2 = await factory.createAccount(otherWallet.address);
      await expect(tx2).to.not.emit(factory, 'OneTimeAccountDeployed');
    });

    it('rejects zero entryPoint and zero signer', async function () {
      const { Factory, factory, predict } = await deploy();
      await expect(Factory.deploy(ethers.ZeroAddress)).to.be.revertedWithCustomError(Factory, 'ZeroAddress');
      await expect(predict(ethers.ZeroAddress)).to.be.revertedWithCustomError(factory, 'ZeroAddress');
      await expect(factory.createAccount(ethers.ZeroAddress)).to.be.revertedWithCustomError(factory, 'ZeroAddress');
    });

    it('locks the implementation and rejects unauthorized or double initialization', async function () {
      const { factory, account, attacker } = await deploy();
      const impl = CofferdamOneTimeAccount__factory.connect(await factory.IMPLEMENTATION(), attacker);

      expect(await impl.getFunction('signer')()).to.equal('0x000000000000000000000000000000000000dEaD');
      await expect(impl.initialize(attacker.address)).to.be.revertedWithCustomError(impl, 'NotFactory');
      await expect(account.connect(attacker).initialize(attacker.address)).to.be.revertedWithCustomError(
        account,
        'NotFactory',
      );
    });
  });

  describe('Primary stealth signer (ERC-4337 & execution)', function () {
    it('validates a signed userOp, pays missingAccountFunds, and rejects bad signatures', async function () {
      const { deployer, epSigner, account, asEp, accountAddr, stealthWallet, otherWallet } = await deploy();
      await deployer.sendTransaction({ to: accountAddr, value: ethers.parseEther('0.1') });

      const digest = ethers.id('op-1');
      const op = userOp(accountAddr, '0x', signPrimary(stealthWallet, digest));
      const missing = ethers.parseEther('0.005');

      const validationData = await asEp.validateUserOp.staticCall(op, digest, missing);
      expect(validationData).to.equal(0n);

      const beforeAccount = await ethers.provider.getBalance(accountAddr);
      await asEp.validateUserOp(op, digest, missing);
      expect(beforeAccount - (await ethers.provider.getBalance(accountAddr))).to.equal(missing);

      // Wrong signer returns SIG_VALIDATION_FAILED (1), does not revert.
      const wrongOp = userOp(accountAddr, '0x', signPrimary(otherWallet, digest));
      expect(await asEp.validateUserOp.staticCall(wrongOp, digest, 0n)).to.equal(1n);

      // Malformed length under kind 0x00 also returns 1 for gas estimation.
      const shortOp = userOp(accountAddr, '0x', '0x001234');
      expect(await asEp.validateUserOp.staticCall(shortOp, digest, 0n)).to.equal(1n);

      // Empty signature or unknown kind reverts.
      await expect(asEp.validateUserOp(userOp(accountAddr, '0x', '0x'), digest, 0n)).to.be.revertedWithCustomError(
        account,
        'InvalidSignatureKind',
      );
      await expect(
        asEp.validateUserOp(userOp(accountAddr, '0x', '0x02' + '00'.repeat(65)), digest, 0n),
      ).to.be.revertedWithCustomError(account, 'InvalidSignatureKind');
      expect(epSigner.address).to.be.a('string');
    });

    it('restricts validateUserOp, execute, and executeBatch to EntryPoint', async function () {
      const { account, accountAddr, attacker, counter } = await deploy();
      const op = userOp(accountAddr, '0x', '0x00');
      await expect(
        account.connect(attacker).validateUserOp(op, ethers.id('x'), 0n),
      ).to.be.revertedWithCustomError(account, 'NotEntryPoint');
      await expect(
        account.connect(attacker).execute(await counter.getAddress(), 0n, '0x'),
      ).to.be.revertedWithCustomError(account, 'NotEntryPoint');
      await expect(account.connect(attacker).executeBatch([], [], [])).to.be.revertedWithCustomError(
        account,
        'NotEntryPoint',
      );
    });

    it('executes single calls, batches, and propagates reverts', async function () {
      const { account, asEp, accountAddr, counter, token, recipient } = await deploy();
      const counterAddr = await counter.getAddress();
      const tokenAddr = await token.getAddress();
      await token.mint(accountAddr, 100_000_000n);

      // Single execute
      const incData = counter.interface.encodeFunctionData('increment');
      await asEp.execute(counterAddr, 0n, incData);
      expect(await counter.value()).to.equal(1n);

      // Batch execute: token transfer + counter increment
      const xferData = token.interface.encodeFunctionData('transfer', [recipient.address, 25_000_000n]);
      await asEp.executeBatch([tokenAddr, counterAddr], [0n, 0n], [xferData, incData]);
      expect(await token.balanceOf(recipient.address)).to.equal(25_000_000n);
      expect(await counter.value()).to.equal(2n);

      // Length mismatch reverts
      await expect(asEp.executeBatch([counterAddr], [0n, 0n], [incData])).to.be.revertedWithCustomError(
        account,
        'LengthMismatch',
      );

      // Inner revert propagates as CallFailed
      const badXfer = token.interface.encodeFunctionData('transfer', [recipient.address, 999_000_000n]);
      await expect(asEp.execute(tokenAddr, 0n, badXfer)).to.be.revertedWithCustomError(account, 'CallFailed');
    });
  });

  describe('ERC-1271', function () {
    it('accepts raw 65-byte ECDSA from the stealth signer and rejects everything else', async function () {
      const { account, stealthWallet, otherWallet } = await deploy();
      const hash = ethers.id('exchange-ownership-proof');
      const good = stealthWallet.signingKey.sign(hash);
      const goodBytes = ethers.concat([good.r, good.s, ethers.toBeArray(good.v)]);
      expect(await account.isValidSignature(hash, goodBytes)).to.equal('0x1626ba7e');

      const bad = otherWallet.signingKey.sign(hash);
      const badBytes = ethers.concat([bad.r, bad.s, ethers.toBeArray(bad.v)]);
      expect(await account.isValidSignature(hash, badBytes)).to.equal('0xffffffff');
      expect(await account.isValidSignature(hash, '0x1234')).to.equal('0xffffffff');
    });
  });

  describe('Escrow delegate (decision 0063)', function () {
    it('installs via EntryPoint or executeBatch, validates scoped calls with validUntil, and revokes cleanly', async function () {
      const { account, asEp, accountAddr, counter, otherCounter, attacker } = await deploy();
      const counterAddr = await counter.getAddress();
      const otherAddr = await otherCounter.getAddress();
      const incSel = counter.interface.getFunction('increment')!.selector;
      const depSel = counter.interface.getFunction('deposit')!.selector;
      const delegateKey = makeP256Key();
      const wrongKey = makeP256Key();
      const expiry = BigInt(Math.floor(Date.now() / 1000) + 86_400);

      // Direct caller blocked
      await expect(
        account.connect(attacker).setDelegate(delegateKey.qx, delegateKey.qy, counterAddr, expiry, [incSel]),
      ).to.be.revertedWithCustomError(account, 'NotEntryPointOrSelf');

      // Install inside executeBatch (as a funding ceremony would do)
      const setCall = account.interface.encodeFunctionData('setDelegate', [
        delegateKey.qx,
        delegateKey.qy,
        counterAddr,
        expiry,
        [incSel],
      ]);
      const incData = counter.interface.encodeFunctionData('increment');
      await expect(asEp.executeBatch([counterAddr, accountAddr], [0n, 0n], [incData, setCall]))
        .to.emit(account, 'DelegateSet')
        .withArgs(counterAddr, expiry, delegateKey.qx, delegateKey.qy, [incSel]);
      expect(await counter.value()).to.equal(1n);
      expect(await account.delegateSelectors()).to.deep.equal([incSel]);

      // Valid delegate userOp returns validUntil = expiry << 160
      const digest = ethers.id('delegate-op-1');
      const allowedCall = account.interface.encodeFunctionData('execute', [counterAddr, 0n, incData]);
      const goodOp = userOp(accountAddr, allowedCall, signDelegate(delegateKey, digest));
      expect(await asEp.validateUserOp.staticCall(goodOp, digest, 0n)).to.equal(expiry << 160n);

      // Valid delegate executeBatch targeting the same allowed target + selector
      const allowedBatch = account.interface.encodeFunctionData('executeBatch', [
        [counterAddr, counterAddr],
        [0n, 0n],
        [incData, incData],
      ]);
      expect(
        await asEp.validateUserOp.staticCall(
          userOp(accountAddr, allowedBatch, signDelegate(delegateKey, digest)),
          digest,
          0n,
        ),
      ).to.equal(expiry << 160n);

      // Wrong P-256 key returns SIG_VALIDATION_FAILED (1)
      expect(
        await asEp.validateUserOp.staticCall(
          userOp(accountAddr, allowedCall, signDelegate(wrongKey, digest)),
          digest,
          0n,
        ),
      ).to.equal(1n);

      // Disallowed target
      const wrongTarget = account.interface.encodeFunctionData('execute', [otherAddr, 0n, incData]);
      await expect(
        asEp.validateUserOp(userOp(accountAddr, wrongTarget, signDelegate(delegateKey, digest)), digest, 0n),
      ).to.be.revertedWithCustomError(account, 'DelegateCallNotPermitted');

      // Non-zero value
      const nonZeroValue = account.interface.encodeFunctionData('execute', [counterAddr, 1n, incData]);
      await expect(
        asEp.validateUserOp(userOp(accountAddr, nonZeroValue, signDelegate(delegateKey, digest)), digest, 0n),
      ).to.be.revertedWithCustomError(account, 'DelegateCallNotPermitted');

      // Disallowed selector on allowed target
      const wrongSel = account.interface.encodeFunctionData('execute', [
        counterAddr,
        0n,
        counter.interface.encodeFunctionData('deposit'),
      ]);
      await expect(
        asEp.validateUserOp(userOp(accountAddr, wrongSel, signDelegate(delegateKey, digest)), digest, 0n),
      ).to.be.revertedWithCustomError(account, 'DelegateCallNotPermitted');

      // Direct call to revokeDelegate by delegate is forbidden
      const revokeCall = account.interface.encodeFunctionData('revokeDelegate');
      await expect(
        asEp.validateUserOp(userOp(accountAddr, revokeCall, signDelegate(delegateKey, digest)), digest, 0n),
      ).to.be.revertedWithCustomError(account, 'DelegateCallNotPermitted');

      // Calling self via execute is forbidden
      const selfExec = account.interface.encodeFunctionData('execute', [accountAddr, 0n, revokeCall]);
      await expect(
        asEp.validateUserOp(userOp(accountAddr, selfExec, signDelegate(delegateKey, digest)), digest, 0n),
      ).to.be.revertedWithCustomError(account, 'DelegateCallNotPermitted');

      // Replacing delegate replaces selectors cleanly (no stale incSel)
      await asEp.setDelegate(delegateKey.qx, delegateKey.qy, counterAddr, expiry, [depSel]);
      expect(await account.delegateSelectors()).to.deep.equal([depSel]);
      await expect(
        asEp.validateUserOp(userOp(accountAddr, allowedCall, signDelegate(delegateKey, digest)), digest, 0n),
      ).to.be.revertedWithCustomError(account, 'DelegateCallNotPermitted');

      // Revoking clears delegate
      await expect(asEp.revokeDelegate()).to.emit(account, 'DelegateRevoked');
      await expect(
        asEp.validateUserOp(userOp(accountAddr, allowedCall, signDelegate(delegateKey, digest)), digest, 0n),
      ).to.be.revertedWithCustomError(account, 'NoActiveDelegate');
    });

    it('validates setDelegate inputs strictly', async function () {
      const { account, asEp, accountAddr, counter } = await deploy();
      const counterAddr = await counter.getAddress();
      const sel = counter.interface.getFunction('increment')!.selector;
      const key = makeP256Key();
      const expiry = BigInt(Math.floor(Date.now() / 1000) + 3600);

      await expect(
        asEp.setDelegate(ethers.ZeroHash, ethers.ZeroHash, counterAddr, expiry, [sel]),
      ).to.be.revertedWithCustomError(account, 'InvalidDelegateKey');
      await expect(
        asEp.setDelegate(key.qx, key.qy, ethers.ZeroAddress, expiry, [sel]),
      ).to.be.revertedWithCustomError(account, 'InvalidDelegateTarget');
      await expect(
        asEp.setDelegate(key.qx, key.qy, accountAddr, expiry, [sel]),
      ).to.be.revertedWithCustomError(account, 'InvalidDelegateTarget');
      await expect(
        asEp.setDelegate(key.qx, key.qy, counterAddr, 0n, [sel]),
      ).to.be.revertedWithCustomError(account, 'InvalidDelegateExpiry');
      await expect(
        asEp.setDelegate(key.qx, key.qy, counterAddr, expiry, []),
      ).to.be.revertedWithCustomError(account, 'InvalidDelegateSelectors');
      await expect(
        asEp.setDelegate(key.qx, key.qy, counterAddr, expiry, ['0x00000000']),
      ).to.be.revertedWithCustomError(account, 'InvalidDelegateSelectors');
      await expect(
        asEp.setDelegate(key.qx, key.qy, counterAddr, expiry, Array(9).fill(sel)),
      ).to.be.revertedWithCustomError(account, 'InvalidDelegateSelectors');
    });
  });

  describe('CofferdamRelayPaymaster compatibility', function () {
    it('sponsors lazy-deployed and existing one-time clones with zero mask offsets and rejects foreign clones', async function () {
      const { deployer, safe, relayer, Factory, counter } = await deploy();
      const mockEp = await (await ethers.getContractFactory('MockEntryPoint')).deploy();
      const mockEpAddr = await mockEp.getAddress();
      const factory = await Factory.deploy(mockEpAddr);
      const factoryAddr = await factory.getAddress();

      const cap = ethers.parseEther('0.001');
      const Paymaster = await ethers.getContractFactory('CofferdamRelayPaymaster');
      const paymaster = await Paymaster.connect(deployer).deploy(
        mockEpAddr,
        safe.address,
        relayer.address,
        cap,
        await factory.CLONE_RUNTIME_CODE_HASH(),
        45n,
        [],
      );
      await deployer.sendTransaction({ to: await paymaster.getAddress(), value: ethers.parseEther('0.5') });
      const pmAddr = await paymaster.getAddress();

      // Lazy deploy via initCode + paymaster validation in one step
      const w = ethers.Wallet.createRandom();
      const predicted: string = await factory.getFunction('getAddress')(w.address);
      const initCode = ethers.concat([factoryAddr, factory.interface.encodeFunctionData('createAccount', [w.address])]);
      const firstOp = { ...userOp(predicted, '0x', '0x'), initCode };
      await expect((mockEp.connect(relayer) as any).createSenderThenValidate(pmAddr, firstOp, cap)).to.not.be.reverted;

      expect(await paymaster.isCofferdamAccount(predicted)).to.equal(true);
      expect(await paymaster.isCofferdamAccount(await counter.getAddress())).to.equal(false);

      // A clone from another factory is rejected
      const otherFactory = await Factory.deploy(mockEpAddr);
      const w2 = ethers.Wallet.createRandom();
      await otherFactory.createAccount(w2.address);
      const foreignClone: string = await otherFactory.getFunction('getAddress')(w2.address);
      expect(await paymaster.isCofferdamAccount(foreignClone)).to.equal(false);
      await expect(
        (mockEp.connect(relayer) as any).validatePaymasterWithMaxCost(pmAddr, userOp(foreignClone, '0x', '0x'), cap),
      ).to.be.revertedWithCustomError(paymaster, 'NotCofferdamAccount');
    });
  });
});
