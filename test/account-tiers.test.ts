import { expect } from 'chai';
import { ethers } from 'hardhat';
import { time } from '@nomicfoundation/hardhat-network-helpers';
import type { Signer } from 'ethers';
import {
  TIER,
  NO_PERMISSION,
  Permission,
  permission,
  permissionHash,
  sessionKey,
  rawPasskey,
  webauthnKey,
  rpIdHash,
  packSig,
  userOp,
} from './helpers/keys';
import {
  CEREMONY_DOMAIN_NAME,
  CEREMONY_DOMAIN_VERSION,
  CEREMONY_TYPES,
  ceremonyDigest,
  ceremonyDomain,
  domainOf,
  signCeremony,
  type CeremonyMessage,
} from './helpers/ceremony';
import CEREMONY_FIXTURE from './fixtures/ceremonyTypes.json';

const ERC1271_MAGIC = '0x1626ba7e';
const ERC1271_FAIL = '0xffffffff';
const SIG_VALIDATION_FAILED = 1n;
const RECOVERY_ID = ethers.MaxUint256;
const PARTNER_ID = ethers.id('offshoresync');
const DAY = 86400n;
// The nullifier registry is only read by hard recovery (account-recovery.test.ts).
const NULLIFIER = ethers.Wallet.createRandom().address;

describe('CofferdamAccount4337 tiers (decisions 0015, 0016)', () => {
  // The account's EntryPoint is a plain signer, so tests can call
  // validateUserOp and the execution functions directly.
  let entryPoint: Signer;
  let epAddr: string;
  let owner: Signer;
  let attester: ReturnType<typeof ethers.Wallet.createRandom>;
  let partnerBackend: ReturnType<typeof ethers.Wallet.createRandom>;
  let moduleRegistry: any;
  let ceremonyRegistry: any;
  let rawPasskeyModule: any;
  let highModule: any;
  let partnerModule: any;
  let managedModule: any;
  let counter: any;
  let counterAddr: string;
  let usdc: any;
  let counterCode: string;
  let INC: string;
  let DEPOSIT: string;

  before(async () => {
    [owner, entryPoint] = await ethers.getSigners();
    epAddr = await entryPoint.getAddress();
    attester = ethers.Wallet.createRandom();
    partnerBackend = ethers.Wallet.createRandom();

    rawPasskeyModule = await (await ethers.getContractFactory('PasskeyAuthority')).deploy();
    highModule = await (await ethers.getContractFactory('WebAuthnPasskeyAuthority')).deploy();
    partnerModule = await (await ethers.getContractFactory('PartnerPasskeyAuthority')).deploy();
    managedModule = await (await ethers.getContractFactory('SessionKeyAuthority')).deploy();

    moduleRegistry = await (await ethers.getContractFactory('CofferdamModuleRegistry')).deploy(
      await owner.getAddress(),
      [rawPasskeyModule, highModule, partnerModule, managedModule].map((m) => m.target as string),
    );
    ceremonyRegistry = await (await ethers.getContractFactory('CofferdamCeremonyAttesterRegistry')).deploy(
      await owner.getAddress(),
      [attester.address],
    );

    counter = await (await ethers.getContractFactory('MockCounter')).deploy();
    counterAddr = await counter.getAddress();
    usdc = await (await ethers.getContractFactory('USDC')).deploy('USD Coin', 'USDC');
    counterCode = ethers.keccak256((await ethers.provider.getCode(counterAddr)) as string);
    INC = counter.interface.getFunction('increment')!.selector;
    DEPOSIT = counter.interface.getFunction('deposit')!.selector;
  });

  async function deployAccount(module: any, config: string, perm: Permission = NO_PERMISSION) {
    const Account = await ethers.getContractFactory('CofferdamAccount4337');
    const account: any = await Account.deploy(epAddr, moduleRegistry, ceremonyRegistry, NULLIFIER, 0n, 3n * DAY, module, config, perm);
    return { account, addr: await account.getAddress() };
  }

  /** Run validateUserOp from the EntryPoint for `callData` signed by `sign`. */
  function validate(account: any, addr: string, authorityId: bigint | number, callData: string, sign: (h: string) => string) {
    const hash = ethers.hexlify(ethers.randomBytes(32));
    const op = userOp(addr, callData, packSig(authorityId, sign(hash)));
    return account.connect(entryPoint).validateUserOp.staticCall(op, hash, 0);
  }

  function enc(account: any, fn: string, args: unknown[]): string {
    return account.interface.encodeFunctionData(fn, args);
  }

  async function partnerGrant(days = 90n): Promise<Permission> {
    return permission([[counterAddr, INC]], { expiry: BigInt(await time.latest()) + days * DAY });
  }

  async function attest(account: any, action: string, newConfig: string, partnerId: string, window?: [bigint, bigint]) {
    const now = BigInt(await time.latest());
    const [notBefore, expiry] = window ?? [now - 60n, now + 600n];
    const nonce = await account.ceremonyNonce();
    const message: CeremonyMessage = {
      account: await account.getAddress(), action, newKeyHash: ethers.keccak256(newConfig), partnerId, nonce, notBefore, expiry,
    };
    const domain = await domainOf(account);
    // The account's own digest is the typed one: encoding drift fails here.
    expect(await account.ceremonyHash(action, message.newKeyHash, partnerId, nonce, notBefore, expiry))
      .to.equal(ceremonyDigest(domain, message));
    return { notBefore, expiry, signature: await signCeremony(attester, domain, message) };
  }

  async function partnerAccount(perm?: Permission) {
    const key = webauthnKey('offshoresync.com');
    const config = key.partnerConfig(PARTNER_ID, partnerBackend.address);
    const { account, addr } = await deployAccount(partnerModule, config, perm ?? (await partnerGrant()));
    return { account, addr, key, config, signAs: (h: string) => key.sign(h) };
  }

  // ── Genesis and the module registry ───────────────────────────────────────

  describe('genesis', () => {
    it('accepts a High passkey with no permission and locks the first-High paths', async () => {
      const { account } = await deployAccount(highModule, webauthnKey().config);
      expect(await account.upgradeLocked()).to.be.true;
      expect(await account.passkeyCount()).to.equal(1);
      await expect(deployAccount(highModule, webauthnKey().config, permission([[counterAddr, INC]])))
        .to.be.revertedWithCustomError(account, 'InvalidPermission');
    });

    it('rejects a module that is not on the registry', async () => {
      const backdoor = await (await ethers.getContractFactory('MockTierModule')).deploy(TIER.High);
      const Account = await ethers.getContractFactory('CofferdamAccount4337');
      await expect(deployAccount(backdoor, '0x'))
        .to.be.revertedWithCustomError(Account, 'ModuleNotAllowed').withArgs(await backdoor.getAddress());
    });

    it('rejects the retired LowUntrusted tier even when listed', async () => {
      const legacy = await (await ethers.getContractFactory('MockTierModule')).deploy(TIER.LowUntrusted);
      await moduleRegistry.allowModule(legacy);
      const Account = await ethers.getContractFactory('CofferdamAccount4337');
      await expect(deployAccount(legacy, '0x'))
        .to.be.revertedWithCustomError(Account, 'TierNotPermitted').withArgs(TIER.LowUntrusted);
    });

    it('rejects zero registries', async () => {
      const Account = await ethers.getContractFactory('CofferdamAccount4337');
      await expect(Account.deploy(epAddr, ethers.ZeroAddress, ceremonyRegistry, NULLIFIER, 0n, 3n * DAY, highModule, webauthnKey().config, NO_PERMISSION))
        .to.be.revertedWithCustomError(Account, 'ZeroAddress');
      await expect(Account.deploy(epAddr, moduleRegistry, ceremonyRegistry, ethers.ZeroAddress, 0n, 3n * DAY, highModule, webauthnKey().config, NO_PERMISSION))
        .to.be.revertedWithCustomError(Account, 'ZeroAddress');
    });

    it('validates a Partner grant: listed calls, zero value, expiring, no token moves', async () => {
      const key = webauthnKey('offshoresync.com');
      const config = key.partnerConfig(PARTNER_ID, partnerBackend.address);
      const expiry = BigInt(await time.latest()) + 90n * DAY;
      const Account = await ethers.getContractFactory('CofferdamAccount4337');
      const transfer = usdc.interface.getFunction('transfer')!.selector;
      const approve = usdc.interface.getFunction('approve')!.selector;
      const bad: Permission[] = [
        NO_PERMISSION, // nothing listed
        permission([[counterAddr, INC]], { expiry: 0n }), // never expires
        permission([[counterAddr, INC]], { expiry, valueCap: 1n }), // value
        permission([[counterAddr, INC]], { expiry: BigInt(await time.latest()) - 1n }), // expired
        permission([[await usdc.getAddress(), transfer]], { expiry }),
        permission([[await usdc.getAddress(), approve]], { expiry }),
        permission([[ethers.ZeroAddress, INC]], { expiry }),
        { ...NO_PERMISSION, targets: [counterAddr], expiry }, // length mismatch
        permission(Array.from({ length: 17 }, () => [counterAddr, INC] as [string, string]), { expiry }),
        // code-hash entries
        permission([], { expiry, code: [[ethers.ZeroHash, INC]] }),
        permission([], { expiry, code: [[ethers.keccak256('0x'), INC]] }), // account without code
        permission([], { expiry, code: [[counterCode, transfer]] }),
        { ...permission([], { expiry, code: [[counterCode, INC]] }), codeSelectors: [] }, // length mismatch
        permission(Array.from({ length: 16 }, () => [counterAddr, INC] as [string, string]), {
          expiry,
          code: [[counterCode, INC]],
        }), // 17 entries in all
      ];
      for (const p of bad) {
        await expect(deployAccount(partnerModule, config, p)).to.be.revertedWithCustomError(Account, 'InvalidPermission');
      }
      const good = permission([[counterAddr, INC]], { expiry });
      const { account } = await deployAccount(partnerModule, config, good);
      expect(await account.upgradeLocked()).to.be.false;
      const stored = await account.getPermission(0);
      expect(stored.targets).to.deep.equal([counterAddr]);
      expect(stored.expiry).to.equal(expiry);
    });

    it('a Managed genesis grant may not carry value, but may be open-ended', async () => {
      const Account = await ethers.getContractFactory('CofferdamAccount4337');
      await expect(deployAccount(managedModule, sessionKey().config, permission([[counterAddr, DEPOSIT]], { valueCap: 1n })))
        .to.be.revertedWithCustomError(Account, 'InvalidPermission');
      const { account } = await deployAccount(managedModule, sessionKey().config, permission([[counterAddr, INC]]));
      expect((await account.getPermission(0)).expiry).to.equal(0n);
    });

    it('emits the permission hash', async () => {
      const p = await partnerGrant();
      const { account } = await partnerAccount(p);
      const events = await account.queryFilter(account.filters.PermissionGranted());
      expect(events[0].args.permissionHash).to.equal(permissionHash(p));
    });
  });

  // ── Partner ──────────────────────────────────────────────────────────────

  describe('Partner passkey', () => {
    it('may make the listed calls, until its grant expires', async () => {
      const p = await partnerGrant();
      const { account, addr, signAs } = await partnerAccount(p);
      const inc = counter.interface.encodeFunctionData('increment');
      const validUntil = p.expiry << 160n;
      expect(await validate(account, addr, 0, enc(account, 'execute', [counterAddr, 0, inc]), signAs)).to.equal(validUntil);
      expect(await validate(account, addr, 0, enc(account, 'executeBatch', [[counterAddr, counterAddr], [0, 0], [inc, inc]]), signAs))
        .to.equal(validUntil);
    });

    it('may not call anything else', async () => {
      const { account, addr, signAs } = await partnerAccount();
      const inc = counter.interface.encodeFunctionData('increment');
      const dep = counter.interface.encodeFunctionData('deposit');
      const transfer = usdc.interface.encodeFunctionData('transfer', [counterAddr, 1]);
      const cases = [
        enc(account, 'execute', [counterAddr, 0, dep]), // unlisted selector
        enc(account, 'execute', [await usdc.getAddress(), 0, transfer]), // unlisted target, token move
        enc(account, 'execute', [counterAddr, 1, inc]), // value
        enc(account, 'execute', [counterAddr, 0, '0x']), // no selector
        enc(account, 'execute', [addr, 0, enc(account, 'revokeAuthority', [0])]), // the account itself
        enc(account, 'executeBatch', [[counterAddr, counterAddr], [0, 0], [inc, dep]]),
      ];
      for (const callData of cases) {
        await expect(validate(account, addr, 0, callData, signAs)).to.be.revertedWithCustomError(account, 'CallNotPermitted');
      }
      const mgmt = [
        enc(account, 'addAuthority', [highModule.target, webauthnKey().config, NO_PERMISSION]),
        enc(account, 'revokeAuthority', [0]),
        '0x',
      ];
      for (const callData of mgmt) {
        await expect(validate(account, addr, 0, callData, signAs))
          .to.be.revertedWithCustomError(account, 'TierNotPermitted').withArgs(TIER.Partner);
      }
    });

    it('returns SIG_VALIDATION_FAILED for a bad signature', async () => {
      const { account, addr } = await partnerAccount();
      const other = webauthnKey('offshoresync.com');
      const inc = counter.interface.encodeFunctionData('increment');
      expect(await validate(account, addr, 0, enc(account, 'execute', [counterAddr, 0, inc]), (h) => other.sign(h)))
        .to.equal(SIG_VALIDATION_FAILED);
    });

    it('rejects an assertion for a different RP', async () => {
      const { account, addr, key } = await partnerAccount();
      const inc = counter.interface.encodeFunctionData('increment');
      const callData = enc(account, 'execute', [counterAddr, 0, inc]);
      expect(await validate(account, addr, 0, callData, (h) => key.sign(h, { signedRpId: 'evil.example' })))
        .to.equal(SIG_VALIDATION_FAILED);
      expect(await validate(account, addr, 0, callData, (h) => key.sign(h, { uv: false }))).to.equal(SIG_VALIDATION_FAILED);
    });

    it('never produces an ERC-1271 signature', async () => {
      const { account, key } = await partnerAccount();
      const digest = ethers.id('permit');
      const sig = packSig(0, key.sign(await account.replaySafeHash(digest)));
      expect(await account.isValidSignature(digest, sig)).to.equal(ERC1271_FAIL);
    });
  });

  // ── Code-hash grants (contracts deployed per job) ─────────────────────────

  describe('code-hash grant', () => {
    it('reaches a contract deployed after the grant, by its code', async () => {
      const expiry = BigInt(await time.latest()) + 90n * DAY;
      const { account, addr, signAs } = await partnerAccount(permission([], { expiry, code: [[counterCode, INC]] }));
      // A "job" contract with the granted code, deployed after the account.
      const later = await (await ethers.getContractFactory('MockCounter')).deploy();
      const inc = counter.interface.encodeFunctionData('increment');
      expect(await validate(account, addr, 0, enc(account, 'execute', [await later.getAddress(), 0, inc]), signAs))
        .to.equal(expiry << 160n);
      const stored = await account.getPermission(0);
      expect(stored.codeHashes).to.deep.equal([counterCode]);
    });

    it('does not reach other code, other selectors or code-less addresses', async () => {
      const expiry = BigInt(await time.latest()) + 90n * DAY;
      const { account, addr, signAs } = await partnerAccount(permission([], { expiry, code: [[counterCode, INC]] }));
      const inc = counter.interface.encodeFunctionData('increment');
      const dep = counter.interface.encodeFunctionData('deposit');
      const cases = [
        enc(account, 'execute', [counterAddr, 0, dep]), // granted code, other selector
        enc(account, 'execute', [await usdc.getAddress(), 0, inc]), // other code
        enc(account, 'execute', [ethers.Wallet.createRandom().address, 0, inc]), // no code
        enc(account, 'execute', [counterAddr, 1, inc]), // value
      ];
      for (const callData of cases) {
        await expect(validate(account, addr, 0, callData, signAs)).to.be.revertedWithCustomError(account, 'CallNotPermitted');
      }
    });

    it("cannot name the account's own code", async () => {
      const { account } = await deployAccount(highModule, webauthnKey().config);
      const own = ethers.keccak256((await ethers.provider.getCode(await account.getAddress())) as string);
      const grant = permission([], { code: [[own, INC]] });
      const addCall = account.interface.encodeFunctionData('addAuthority', [managedModule.target, sessionKey().config, grant]);
      await expect(account.connect(entryPoint).execute(await account.getAddress(), 0, addCall))
        .to.be.revertedWithCustomError(account, 'InvalidPermission');
    });
  });

  // ── Managed ──────────────────────────────────────────────────────────────

  describe('Managed bridge key', () => {
    it('is scoped by its permission like Partner', async () => {
      const key = sessionKey();
      const { account, addr } = await deployAccount(managedModule, key.config, permission([[counterAddr, INC]]));
      const signAs = (h: string) => key.sign(addr, h);
      const inc = counter.interface.encodeFunctionData('increment');
      const dep = counter.interface.encodeFunctionData('deposit');
      expect(await validate(account, addr, 0, enc(account, 'execute', [counterAddr, 0, inc]), signAs)).to.equal(0n);
      await expect(validate(account, addr, 0, enc(account, 'execute', [counterAddr, 0, dep]), signAs))
        .to.be.revertedWithCustomError(account, 'CallNotPermitted');
      await expect(validate(account, addr, 0, enc(account, 'revokeAuthority', [0]), signAs))
        .to.be.revertedWithCustomError(account, 'TierNotPermitted').withArgs(TIER.LowManaged);
    });

    it('may carry value only when High granted it', async () => {
      const high = webauthnKey();
      const { account, addr } = await deployAccount(highModule, high.config);
      const key = sessionKey();
      await account
        .connect(entryPoint)
        .addAuthority(managedModule, key.config, permission([[counterAddr, DEPOSIT]], { valueCap: 100n }));
      const signAs = (h: string) => key.sign(addr, h);
      const dep = counter.interface.encodeFunctionData('deposit');
      expect(await validate(account, addr, 1, enc(account, 'execute', [counterAddr, 100, dep]), signAs)).to.equal(0n);
      await expect(validate(account, addr, 1, enc(account, 'execute', [counterAddr, 101, dep]), signAs))
        .to.be.revertedWithCustomError(account, 'CallNotPermitted');
    });

    it('never produces an ERC-1271 signature', async () => {
      const key = sessionKey();
      const { account, addr } = await deployAccount(managedModule, key.config, permission([[counterAddr, INC]]));
      const digest = ethers.id('permit');
      const sig = packSig(0, key.sign(addr, await account.replaySafeHash(digest)));
      expect(await account.isValidSignature(digest, sig)).to.equal(ERC1271_FAIL);
    });

    it('reports the polis_sso kind', async () => {
      expect(await managedModule.kind()).to.equal(ethers.id('polis_sso'));
      expect(await managedModule.tier()).to.equal(TIER.LowManaged);
    });
  });

  // ── High ─────────────────────────────────────────────────────────────────

  describe('High passkey', () => {
    it('must be a cofferdam.xyz passkey with UV', async () => {
      expect(await highModule.COFFERDAM_RP_ID_HASH()).to.equal(rpIdHash('cofferdam.xyz'));
      const high = webauthnKey();
      const { account, addr } = await deployAccount(highModule, high.config);
      const inc = counter.interface.encodeFunctionData('increment');
      const callData = enc(account, 'execute', [counterAddr, 0, inc]);
      expect(await validate(account, addr, 0, callData, (h) => high.sign(h))).to.equal(0n);
      expect(await validate(account, addr, 0, callData, (h) => high.sign(h, { signedRpId: 'offshoresync.com' })))
        .to.equal(SIG_VALIDATION_FAILED);
      expect(await validate(account, addr, 0, callData, (h) => high.sign(h, { uv: false }))).to.equal(SIG_VALIDATION_FAILED);
    });

    it('may manage authorities, including through a self-call', async () => {
      const high = webauthnKey();
      const { account, addr } = await deployAccount(highModule, high.config);
      const sign = (h: string) => high.sign(h);
      const grant = await partnerGrant();
      const add = enc(account, 'addAuthority', [partnerModule.target, webauthnKey('offshoresync.com').partnerConfig(PARTNER_ID, partnerBackend.address), grant]);
      expect(await validate(account, addr, 0, add, sign)).to.equal(0n);
      expect(await validate(account, addr, 0, enc(account, 'execute', [addr, 0, add]), sign)).to.equal(0n);
      expect(await validate(account, addr, 0, enc(account, 'revokeAuthority', [1]), sign)).to.equal(0n);
    });

    it('may not install an unlisted module', async () => {
      const { account } = await deployAccount(highModule, webauthnKey().config);
      const backdoor = await (await ethers.getContractFactory('MockTierModule')).deploy(TIER.High);
      await expect(account.connect(entryPoint).addAuthority(backdoor, '0x', NO_PERMISSION))
        .to.be.revertedWithCustomError(account, 'ModuleNotAllowed');
    });

    it('caps passkeys at three and never revokes the last one', async () => {
      const { account } = await deployAccount(highModule, webauthnKey().config);
      await expect(account.connect(entryPoint).revokeAuthority(0)).to.be.revertedWithCustomError(account, 'LastHighAuthority');
      await account.connect(entryPoint).addAuthority(highModule, webauthnKey().config, NO_PERMISSION);
      await account.connect(entryPoint).addAuthority(highModule, webauthnKey().config, NO_PERMISSION);
      await expect(account.connect(entryPoint).addAuthority(highModule, webauthnKey().config, NO_PERMISSION))
        .to.be.revertedWithCustomError(account, 'PasskeyCapReached');
      await account.connect(entryPoint).revokeAuthority(0);
      await account.connect(entryPoint).revokeAuthority(1);
      expect(await account.passkeyCount()).to.equal(1);
      await expect(account.connect(entryPoint).revokeAuthority(2)).to.be.revertedWithCustomError(account, 'LastHighAuthority');
      // Revoking an already-inactive passkey is not the last High.
      await account.connect(entryPoint).revokeAuthority(0);
      expect(await account.passkeyCount()).to.equal(1);
    });

    it('signs ERC-1271 over replaySafeHash only, bound to the account', async () => {
      const high = webauthnKey();
      const a = await deployAccount(highModule, high.config);
      const b = await deployAccount(highModule, high.config);
      const digest = ethers.id('permit');
      const { chainId } = await ethers.provider.getNetwork();
      if (process.env.OZ_MEASURE === '1') {
        const receipt = await a.account.deploymentTransaction()!.wait();
        console.log(
          `canonical gas: deploy ${receipt!.gasUsed}, replaySafeHash() ${await a.account.replaySafeHash.estimateGas(digest)}, ` +
          `eip712Domain() ${await a.account.eip712Domain.estimateGas()}`,
        );
      }
      for (const { account, addr } of [a, b]) {
        const d = await account.eip712Domain();
        expect([d.name, d.version, d.chainId, d.verifyingContract]).to.deep.equal([
          'Cofferdam Account', '1', chainId, addr,
        ]);
      }
      expect(await a.account.replaySafeHash(digest)).to.equal(
        ethers.TypedDataEncoder.hash(
          { name: 'Cofferdam Account', version: '1', chainId, verifyingContract: a.addr },
          { CofferdamAccountMessage: [{ name: 'hash', type: 'bytes32' }] },
          { hash: digest },
        ),
      );
      const sigForA = packSig(0, high.sign(await a.account.replaySafeHash(digest)));
      expect(await a.account.isValidSignature(digest, sigForA)).to.equal(ERC1271_MAGIC);
      expect(await b.account.isValidSignature(digest, sigForA)).to.equal(ERC1271_FAIL);
      expect(await a.account.isValidSignature(digest, packSig(0, high.sign(digest)))).to.equal(ERC1271_FAIL);
      expect(await a.account.isValidSignature(digest, '0x01')).to.equal(ERC1271_FAIL);
    });
  });

  // ── First High: three signatures ─────────────────────────────────────────

  describe('enrollFirstHigh', () => {
    async function firstHighArgs(account: any, signerId: number, high: ReturnType<typeof webauthnKey>, partnerId = PARTNER_ID) {
      const challenge = await account.firstHighChallenge(await account.ceremonyNonce());
      const att = await attest(account, await account.ACTION_ENROLL_FIRST_HIGH(), high.config, partnerId);
      return [signerId, highModule.target, high.config, high.sign(challenge), att];
    }

    it('enrols the first High from a Partner account with all three signatures', async () => {
      const { account, addr, signAs } = await partnerAccount();
      const high = webauthnKey();
      const callData = enc(account, 'enrollFirstHigh', await firstHighArgs(account, 0, high));
      expect(await validate(account, addr, 0, callData, signAs)).to.equal(0n);

      await expect(entryPoint.sendTransaction({ to: addr, data: callData }))
        .to.emit(account, 'FirstHighEnrolled').withArgs(0, 1);
      expect(await account.upgradeLocked()).to.be.true;
      expect(await account.passkeyCount()).to.equal(1);
      expect(await account.ceremonyNonce()).to.equal(1);
      expect((await account.getAuthority(0)).active).to.be.true; // Partner keeps its job calls

      // The path is closed for good, and the new High key can act.
      await expect(validate(account, addr, 0, enc(account, 'enrollFirstHigh', await firstHighArgs(account, 0, webauthnKey())), signAs))
        .to.be.revertedWithCustomError(account, 'TierNotPermitted');
      const inc = counter.interface.encodeFunctionData('increment');
      expect(await validate(account, addr, 1, enc(account, 'execute', [counterAddr, 0, inc]), (h) => high.sign(h))).to.equal(0n);
    });

    it('works from a Managed account (partner id 0)', async () => {
      const key = sessionKey();
      const { account, addr } = await deployAccount(managedModule, key.config, permission([[counterAddr, INC]]));
      const callData = enc(account, 'enrollFirstHigh', await firstHighArgs(account, 0, webauthnKey(), ethers.ZeroHash));
      expect(await validate(account, addr, 0, callData, (h) => key.sign(addr, h))).to.equal(0n);
      await expect(entryPoint.sendTransaction({ to: addr, data: callData })).to.emit(account, 'FirstHighEnrolled');
    });

    it('is open to an expired Partner grant, so funds are never stranded', async () => {
      const { account, addr, signAs } = await partnerAccount(await partnerGrant(1n));
      await time.increase(2n * DAY);
      const callData = enc(account, 'enrollFirstHigh', await firstHighArgs(account, 0, webauthnKey()));
      expect(await validate(account, addr, 0, callData, signAs)).to.equal(0n);
      await expect(entryPoint.sendTransaction({ to: addr, data: callData })).to.emit(account, 'FirstHighEnrolled');
    });

    it('must name the signing authority', async () => {
      const { account, addr, signAs } = await partnerAccount();
      const callData = enc(account, 'enrollFirstHigh', await firstHighArgs(account, 1, webauthnKey()));
      await expect(validate(account, addr, 0, callData, signAs)).to.be.revertedWithCustomError(account, 'TierNotPermitted');
    });

    it('needs the Cofferdam co-sign', async () => {
      const { account, addr } = await partnerAccount();
      const high = webauthnKey();
      const args: any[] = await firstHighArgs(account, 0, high);
      const forged = ethers.Wallet.createRandom();
      const message: CeremonyMessage = {
        account: addr, action: await account.ACTION_ENROLL_FIRST_HIGH(), newKeyHash: ethers.keccak256(high.config),
        partnerId: PARTNER_ID, nonce: 0n, notBefore: args[4].notBefore, expiry: args[4].expiry,
      };
      args[4] = { ...args[4], signature: await signCeremony(forged, await domainOf(account), message) };
      await expect(entryPoint.sendTransaction({ to: addr, data: enc(account, 'enrollFirstHigh', args) }))
        .to.be.revertedWithCustomError(account, 'UntrustedCeremonyAttester');
    });

    it('binds the co-sign to the new key and the partner', async () => {
      const { account, addr } = await partnerAccount();
      const high = webauthnKey();
      const other = webauthnKey();
      // Attested for another key.
      const args: any[] = await firstHighArgs(account, 0, high);
      args[4] = await attest(account, await account.ACTION_ENROLL_FIRST_HIGH(), other.config, PARTNER_ID);
      await expect(entryPoint.sendTransaction({ to: addr, data: enc(account, 'enrollFirstHigh', args) }))
        .to.be.revertedWithCustomError(account, 'UntrustedCeremonyAttester');
      // Attested for another partner.
      args[4] = await attest(account, await account.ACTION_ENROLL_FIRST_HIGH(), high.config, ethers.id('other-partner'));
      await expect(entryPoint.sendTransaction({ to: addr, data: enc(account, 'enrollFirstHigh', args) }))
        .to.be.revertedWithCustomError(account, 'UntrustedCeremonyAttester');
      // Attested for another action.
      args[4] = await attest(account, await account.ACTION_REPLACE_PARTNER(), high.config, PARTNER_ID);
      await expect(entryPoint.sendTransaction({ to: addr, data: enc(account, 'enrollFirstHigh', args) }))
        .to.be.revertedWithCustomError(account, 'UntrustedCeremonyAttester');
    });

    describe('the typed attestation (decision 0090 item 5)', () => {
      const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

      /** `firstHighArgs` with the attestation signed by `sign` over `message`. */
      async function argsWith(
        account: any,
        high: ReturnType<typeof webauthnKey>,
        sign: (message: CeremonyMessage) => Promise<string>,
        over: Partial<CeremonyMessage> = {},
      ) {
        const args: any[] = await firstHighArgs(account, 0, high);
        const message: CeremonyMessage = {
          account: await account.getAddress(),
          action: await account.ACTION_ENROLL_FIRST_HIGH(),
          newKeyHash: ethers.keccak256(high.config),
          partnerId: PARTNER_ID,
          nonce: await account.ceremonyNonce(),
          notBefore: args[4].notBefore,
          expiry: args[4].expiry,
          ...over,
        };
        args[4] = { ...args[4], signature: await sign(message) };
        return args;
      }

      function send(account: any, addr: string, args: any[]) {
        return entryPoint.sendTransaction({ to: addr, data: enc(account, 'enrollFirstHigh', args) });
      }

      it('names the registry as verifyingContract, never the account', async () => {
        const { account, addr } = await partnerAccount();
        const { chainId } = await ethers.provider.getNetwork();
        const registry = await ceremonyRegistry.getAddress();
        expect(await account.CEREMONY_TYPEHASH()).to.equal(
          ethers.id('CeremonyAttestation(address account,bytes32 action,bytes32 newKeyHash,bytes32 partnerId,uint256 nonce,uint48 notBefore,uint48 expiry)'),
        );
        expect(await account.ceremonyDomainSeparator()).to.equal(ethers.TypedDataEncoder.hashDomain(ceremonyDomain(chainId, registry)));
        expect(await account.ceremonyDomainSeparator()).to.not.equal(ethers.TypedDataEncoder.hashDomain(ceremonyDomain(chainId, addr)));
      });

      it('pins the shared fixture (cofferdam-sdk identity/ceremony.ts)', async () => {
        for (const v of CEREMONY_FIXTURE.vectors) {
          const domain = ceremonyDomain(BigInt(v.domain.chainId), v.domain.verifyingContract);
          const message: CeremonyMessage = {
            ...v.message, nonce: BigInt(v.message.nonce), notBefore: BigInt(v.message.notBefore), expiry: BigInt(v.message.expiry),
          };
          expect(ethers.TypedDataEncoder.hashDomain(domain)).to.equal(v.domainSeparator);
          expect(ethers.TypedDataEncoder.hashStruct('CeremonyAttestation', CEREMONY_TYPES, message)).to.equal(v.structHash);
          expect(ceremonyDigest(domain, message)).to.equal(v.digest);
        }
        expect(CEREMONY_FIXTURE.typehash).to.equal(await (await partnerAccount()).account.CEREMONY_TYPEHASH());
        expect(CEREMONY_FIXTURE.domain.name).to.equal(CEREMONY_DOMAIN_NAME);
        expect(CEREMONY_FIXTURE.domain.version).to.equal(CEREMONY_DOMAIN_VERSION);
      });

      it('refuses an EIP-191 signature by a listed attester', async () => {
        const { account, addr } = await partnerAccount();
        const high = webauthnKey();
        // personal_sign over the typed digest.
        let args = await argsWith(account, high, async (m) => {
          const h = await account.ceremonyHash(m.action, m.newKeyHash, m.partnerId, m.nonce, m.notBefore, m.expiry);
          return attester.signMessage(ethers.getBytes(h));
        });
        await expect(send(account, addr, args)).to.be.revertedWithCustomError(account, 'UntrustedCeremonyAttester');
        // personal_sign over the earlier generation's ceremonyHash preimage.
        const { chainId } = await ethers.provider.getNetwork();
        args = await argsWith(account, high, (m) => {
          const legacy = ethers.keccak256(
            ethers.AbiCoder.defaultAbiCoder().encode(
              ['bytes32', 'uint256', 'address', 'bytes32', 'bytes32', 'bytes32', 'uint256', 'uint48', 'uint48'],
              [ethers.id('cofferdam-ceremony-v1'), chainId, m.account, m.action, m.newKeyHash, m.partnerId, m.nonce, m.notBefore, m.expiry],
            ),
          );
          return attester.signMessage(ethers.getBytes(legacy));
        });
        await expect(send(account, addr, args)).to.be.revertedWithCustomError(account, 'UntrustedCeremonyAttester');
        // The typed signature itself passes.
        args = await argsWith(account, high, async (m) => signCeremony(attester, await domainOf(account), m));
        await expect(send(account, addr, args)).to.emit(account, 'FirstHighEnrolled');
      });

      it('refuses an attestation made for another account', async () => {
        const a = await partnerAccount();
        const b = await partnerAccount();
        const high = webauthnKey();
        expect(await a.account.ceremonyNonce()).to.equal(await b.account.ceremonyNonce());
        // Signed for A (same registry, chain, key, partner and nonce), sent to B.
        const forA = await argsWith(b.account, high, async (m) => signCeremony(attester, await domainOf(a.account), { ...m, account: a.addr }));
        await expect(send(b.account, b.addr, forA)).to.be.revertedWithCustomError(b.account, 'UntrustedCeremonyAttester');
        // The same attestation is A's: it enrols there.
        const onA: any[] = await firstHighArgs(a.account, 0, high);
        onA[4] = forA[4];
        await expect(send(a.account, a.addr, onA)).to.emit(a.account, 'FirstHighEnrolled');
      });

      it('refuses another domain: chain, name, version, or the account as verifyingContract', async () => {
        const { account, addr } = await partnerAccount();
        const high = webauthnKey();
        const { chainId } = await ethers.provider.getNetwork();
        const registry = await ceremonyRegistry.getAddress();
        for (const domain of [
          ceremonyDomain(chainId + 1n, registry),
          { ...ceremonyDomain(chainId, registry), name: 'Cofferdam Account' },
          { ...ceremonyDomain(chainId, registry), version: '2' },
          ceremonyDomain(chainId, addr),
          { name: CEREMONY_DOMAIN_NAME, version: CEREMONY_DOMAIN_VERSION, chainId },
        ]) {
          const args = await argsWith(account, high, (m) => signCeremony(attester, domain, m));
          await expect(send(account, addr, args)).to.be.revertedWithCustomError(account, 'UntrustedCeremonyAttester');
        }
      });

      it('refuses a malleated (high-s) signature', async () => {
        const { account, addr } = await partnerAccount();
        const high = webauthnKey();
        const args = await argsWith(account, high, async (m) => {
          const sig = ethers.Signature.from(await signCeremony(attester, await domainOf(account), m));
          const highS = ethers.toBeHex(SECP256K1_N - BigInt(sig.s), 32);
          return ethers.concat([sig.r, highS, sig.v === 27 ? '0x1c' : '0x1b']);
        });
        await expect(send(account, addr, args)).to.be.revertedWithCustomError(account, 'UntrustedCeremonyAttester');
      });

      it('refuses an attester the registry removed', async () => {
        const { account, addr } = await partnerAccount();
        const high = webauthnKey();
        const args = await argsWith(account, high, async (m) => signCeremony(attester, await domainOf(account), m));
        await ceremonyRegistry.connect(owner).removeAttester(attester.address);
        try {
          await expect(send(account, addr, args)).to.be.revertedWithCustomError(account, 'UntrustedCeremonyAttester');
        } finally {
          await ceremonyRegistry.connect(owner).addAttester(attester.address);
        }
        await expect(send(account, addr, args)).to.emit(account, 'FirstHighEnrolled');
      });
    });

    it('needs the new key to be a cofferdam.xyz passkey that signed the challenge', async () => {
      const { account, addr } = await partnerAccount();
      const high = webauthnKey();
      const args: any[] = await firstHighArgs(account, 0, high);
      const challenge = await account.firstHighChallenge(0);
      for (const assertion of [
        high.sign(challenge, { signedRpId: 'offshoresync.com' }), // partner RP
        high.sign(challenge, { uv: false }),
        webauthnKey().sign(challenge), // someone else's key
        high.sign(await account.firstHighChallenge(1)), // stale nonce
      ]) {
        args[3] = assertion;
        await expect(entryPoint.sendTransaction({ to: addr, data: enc(account, 'enrollFirstHigh', args) }))
          .to.be.revertedWithCustomError(account, 'InvalidNewKeyAssertion');
      }
      // A non-High module is refused.
      args[1] = partnerModule.target;
      await expect(entryPoint.sendTransaction({ to: addr, data: enc(account, 'enrollFirstHigh', args) }))
        .to.be.revertedWithCustomError(account, 'TierNotPermitted');
    });

    it('honours the attestation window (the 72h cooldown after a recovery)', async () => {
      const { account, addr } = await partnerAccount();
      const high = webauthnKey();
      const now = BigInt(await time.latest());
      const args: any[] = await firstHighArgs(account, 0, high);
      args[4] = await attest(account, await account.ACTION_ENROLL_FIRST_HIGH(), high.config, PARTNER_ID, [now + 72n * 3600n, now + 73n * 3600n]);
      const callData = enc(account, 'enrollFirstHigh', args);
      await expect(entryPoint.sendTransaction({ to: addr, data: callData })).to.be.revertedWithCustomError(account, 'CeremonyNotActive');
      await time.increase(72n * 3600n);
      await expect(entryPoint.sendTransaction({ to: addr, data: callData })).to.emit(account, 'FirstHighEnrolled');

      const late = await partnerAccount();
      const lateArgs: any[] = await firstHighArgs(late.account, 0, high);
      await time.increase(3600n);
      await expect(entryPoint.sendTransaction({ to: late.addr, data: enc(late.account, 'enrollFirstHigh', lateArgs) }))
        .to.be.revertedWithCustomError(account, 'CeremonyNotActive');
    });

    it('is closed on a High-genesis account', async () => {
      const high = webauthnKey();
      const { account, addr } = await deployAccount(highModule, high.config);
      await expect(entryPoint.sendTransaction({ to: addr, data: enc(account, 'enrollFirstHigh', await firstHighArgs(account, 0, webauthnKey())) }))
        .to.be.revertedWithCustomError(account, 'HighAlreadyExists');
    });
  });

  // ── Partner recovery before High ─────────────────────────────────────────

  describe('replacePartnerAuthority (recovery)', () => {
    async function recoveryOp(account: any, oldId: number, newConfig: string, opts: { partner?: any } = {}) {
      const recoveredAt = BigInt(await time.latest());
      const h = await account.partnerRecoveryHash(oldId, ethers.keccak256(newConfig), recoveredAt);
      const recovery = { recoveredAt, signature: await (opts.partner ?? partnerBackend).signMessage(ethers.getBytes(h)) };
      const att = await attest(account, await account.ACTION_REPLACE_PARTNER(), newConfig, PARTNER_ID);
      return enc(account, 'replacePartnerAuthority', [oldId, newConfig, recovery, att]);
    }

    it('re-keys the Partner passkey with partner vouch, new key and Cofferdam co-sign', async () => {
      const p = await partnerGrant();
      const { account, addr } = await partnerAccount(p);
      const newKey = webauthnKey('offshoresync.com');
      const newConfig = newKey.partnerConfig(PARTNER_ID, partnerBackend.address);
      const callData = await recoveryOp(account, 0, newConfig);
      expect(await validate(account, addr, RECOVERY_ID, callData, (h) => newKey.sign(h))).to.equal(0n);

      await expect(entryPoint.sendTransaction({ to: addr, data: callData }))
        .to.emit(account, 'PartnerAuthorityReplaced').withArgs(0, 1);
      expect((await account.getAuthority(0)).active).to.be.false;
      const added = await account.getAuthority(1);
      expect(added.active).to.be.true;
      expect(added.tier).to.equal(TIER.Partner);
      expect(added.config).to.equal(newConfig);
      expect(permissionHash(await account.getPermission(1))).to.equal(permissionHash(p));
      expect(await account.ceremonyNonce()).to.equal(1);

      const inc = counter.interface.encodeFunctionData('increment');
      expect(await validate(account, addr, 1, enc(account, 'execute', [counterAddr, 0, inc]), (h) => newKey.sign(h)))
        .to.equal(p.expiry << 160n);
      // The same recovery cannot run twice.
      await expect(validate(account, addr, RECOVERY_ID, callData, (h) => newKey.sign(h)))
        .to.be.revertedWithCustomError(account, 'InvalidPartnerRecovery');
    });

    it('needs the partner backend key', async () => {
      const { account, addr } = await partnerAccount();
      const newKey = webauthnKey('offshoresync.com');
      const callData = await recoveryOp(account, 0, newKey.partnerConfig(PARTNER_ID, partnerBackend.address), {
        partner: ethers.Wallet.createRandom(),
      });
      await expect(validate(account, addr, RECOVERY_ID, callData, (h) => newKey.sign(h)))
        .to.be.revertedWithCustomError(account, 'InvalidPartnerRecovery');
    });

    it('may not change the partner, its backend key or its RP', async () => {
      const { account, addr } = await partnerAccount();
      const other = ethers.Wallet.createRandom();
      for (const [key, config] of [
        (() => { const k = webauthnKey('offshoresync.com'); return [k, k.partnerConfig(ethers.id('other'), partnerBackend.address)]; })(),
        (() => { const k = webauthnKey('offshoresync.com'); return [k, k.partnerConfig(PARTNER_ID, other.address)]; })(),
        (() => { const k = webauthnKey('evil.example'); return [k, k.partnerConfig(PARTNER_ID, partnerBackend.address)]; })(),
      ] as Array<[ReturnType<typeof webauthnKey>, string]>) {
        const callData = await recoveryOp(account, 0, config);
        await expect(validate(account, addr, RECOVERY_ID, callData, (h) => key.sign(h)))
          .to.be.revertedWithCustomError(account, 'InvalidPartnerRecovery');
      }
    });

    it('needs the new key to sign the userOp', async () => {
      const { account, addr } = await partnerAccount();
      const newKey = webauthnKey('offshoresync.com');
      const callData = await recoveryOp(account, 0, newKey.partnerConfig(PARTNER_ID, partnerBackend.address));
      expect(await validate(account, addr, RECOVERY_ID, callData, (h) => webauthnKey('offshoresync.com').sign(h)))
        .to.equal(SIG_VALIDATION_FAILED);
    });

    it('needs the Cofferdam co-sign', async () => {
      const { account, addr } = await partnerAccount();
      const newConfig = webauthnKey('offshoresync.com').partnerConfig(PARTNER_ID, partnerBackend.address);
      const recoveredAt = BigInt(await time.latest());
      const h = await account.partnerRecoveryHash(0, ethers.keccak256(newConfig), recoveredAt);
      const recovery = { recoveredAt, signature: await partnerBackend.signMessage(ethers.getBytes(h)) };
      const att = await attest(account, await account.ACTION_REPLACE_PARTNER(), newConfig, ethers.id('other'));
      await expect(entryPoint.sendTransaction({ to: addr, data: enc(account, 'replacePartnerAuthority', [0, newConfig, recovery, att]) }))
        .to.be.revertedWithCustomError(account, 'UntrustedCeremonyAttester');
    });

    it('is only for replacePartnerAuthority, and only before High', async () => {
      const { account, addr } = await partnerAccount();
      const newKey = webauthnKey('offshoresync.com');
      const inc = counter.interface.encodeFunctionData('increment');
      await expect(validate(account, addr, RECOVERY_ID, enc(account, 'execute', [counterAddr, 0, inc]), (h) => newKey.sign(h)))
        .to.be.revertedWithCustomError(account, 'InvalidPartnerRecovery');

      const high = webauthnKey();
      const { account: hAcc, addr: hAddr } = await deployAccount(highModule, high.config);
      await hAcc.connect(entryPoint).addAuthority(partnerModule, newKey.partnerConfig(PARTNER_ID, partnerBackend.address), await partnerGrant());
      const callData = await recoveryOp(hAcc, 1, webauthnKey('offshoresync.com').partnerConfig(PARTNER_ID, partnerBackend.address));
      await expect(validate(hAcc, hAddr, RECOVERY_ID, callData, (h) => newKey.sign(h)))
        .to.be.revertedWithCustomError(hAcc, 'HighAlreadyExists');
    });

    it('a Partner may not call it with its own signature', async () => {
      const { account, addr, signAs } = await partnerAccount();
      const callData = await recoveryOp(account, 0, webauthnKey('offshoresync.com').partnerConfig(PARTNER_ID, partnerBackend.address));
      await expect(validate(account, addr, 0, callData, signAs)).to.be.revertedWithCustomError(account, 'TierNotPermitted');
    });
  });

  // ── Registries ───────────────────────────────────────────────────────────

  describe('CofferdamModuleRegistry', () => {
    it('lets only the owner list and delist modules, with a two-step transfer', async () => {
      const [, , stranger] = await ethers.getSigners();
      const reg = await (await ethers.getContractFactory('CofferdamModuleRegistry')).deploy(await owner.getAddress(), []);
      const m = ethers.Wallet.createRandom().address;
      await expect((reg.connect(stranger) as any).allowModule(m)).to.be.revertedWithCustomError(reg, 'NotOwner');
      await expect(reg.allowModule(m)).to.emit(reg, 'ModuleAllowed').withArgs(m);
      await expect(reg.allowModule(m)).to.be.revertedWithCustomError(reg, 'AlreadyAllowed');
      await expect(reg.disallowModule(m)).to.emit(reg, 'ModuleDisallowed').withArgs(m);
      await reg.transferOwnership(await stranger.getAddress());
      expect(await reg.owner()).to.equal(await owner.getAddress());
      await (reg.connect(stranger) as any).acceptOwnership();
      expect(await reg.owner()).to.equal(await stranger.getAddress());
    });

    it('delisting stops new installs but leaves existing authorities working', async () => {
      const reg = await (await ethers.getContractFactory('CofferdamModuleRegistry')).deploy(await owner.getAddress(), [highModule.target]);
      const Account = await ethers.getContractFactory('CofferdamAccount4337');
      const high = webauthnKey();
      const account: any = await Account.deploy(epAddr, reg, ceremonyRegistry, NULLIFIER, 0n, 3n * DAY, highModule, high.config, NO_PERMISSION);
      await reg.disallowModule(highModule);
      const addr = await account.getAddress();
      const inc = counter.interface.encodeFunctionData('increment');
      expect(await validate(account, addr, 0, enc(account, 'execute', [counterAddr, 0, inc]), (h) => high.sign(h))).to.equal(0n);
      await expect(account.connect(entryPoint).addAuthority(highModule, webauthnKey().config, NO_PERMISSION))
        .to.be.revertedWithCustomError(account, 'ModuleNotAllowed');
    });
  });

  describe('CofferdamAccountFactory4337', () => {
    it('pins the registries and the recovery delay, and binds the genesis grant into the address', async () => {
      const Factory = await ethers.getContractFactory('CofferdamAccountFactory4337');
      const factory: any = await Factory.deploy(epAddr, moduleRegistry, ceremonyRegistry, NULLIFIER, 3n * DAY, 600n);
      const key = webauthnKey('offshoresync.com');
      const config = key.partnerConfig(PARTNER_ID, partnerBackend.address);
      const p = await partnerGrant();
      const salt = ethers.id('salt');
      const predicted = await factory.getFunction('getAddress')(partnerModule, config, p, salt);
      const wider = { ...p, targets: [counterAddr, counterAddr], selectors: [INC, DEPOSIT] };
      expect(await factory.getFunction('getAddress')(partnerModule, config, wider, salt)).to.not.equal(predicted);

      await expect(factory.deployAccount(partnerModule, config, p, salt)).to.emit(factory, 'AccountDeployed');
      expect(await ethers.provider.getCode(predicted)).to.not.equal('0x');
      await factory.deployAccount(partnerModule, config, p, salt); // idempotent
      const account = await ethers.getContractAt('CofferdamAccount4337', predicted);
      expect(await account.MODULE_REGISTRY()).to.equal(await moduleRegistry.getAddress());
      expect(await account.CEREMONY_ATTESTERS()).to.equal(await ceremonyRegistry.getAddress());
      expect(await account.NULLIFIER_REGISTRY()).to.equal(NULLIFIER);
      expect(await account.RECOVERY_DELAY()).to.equal(3n * DAY);
      expect(await account.PROBATION_PERIOD()).to.equal(600n);
    });

    it('reassembles the account creation code from its two halves', async () => {
      const Factory = await ethers.getContractFactory('CofferdamAccountFactory4337');
      const factory: any = await Factory.deploy(epAddr, moduleRegistry, ceremonyRegistry, NULLIFIER, 0n, 600n);
      const Account = await ethers.getContractFactory('CofferdamAccount4337');
      expect(await factory.accountCreationCode()).to.equal(Account.bytecode);
      // The halves start with STOP, so calling them does nothing.
      for (const half of [await factory.ACCOUNT_CODE_A(), await factory.ACCOUNT_CODE_B()]) {
        expect((await ethers.provider.getCode(half)).slice(0, 4)).to.equal('0x00');
      }
      // A different delay is a different account address.
      const other: any = await Factory.deploy(epAddr, moduleRegistry, ceremonyRegistry, NULLIFIER, 1n, 600n);
      const high = webauthnKey();
      const salt = ethers.id('salt');
      expect(await other.getFunction('getAddress')(highModule, high.config, NO_PERMISSION, salt))
        .to.not.equal(await factory.getFunction('getAddress')(highModule, high.config, NO_PERMISSION, salt));
    });

    it('rejects a zero nullifier registry', async () => {
      const Factory = await ethers.getContractFactory('CofferdamAccountFactory4337');
      await expect(Factory.deploy(epAddr, moduleRegistry, ceremonyRegistry, ethers.ZeroAddress, 0n, 600n))
        .to.be.revertedWithCustomError(Factory, 'ZeroAddress');
    });
  });

  it('raw P-256 passkeys still work where the registry lists them (test networks)', async () => {
    const pk = rawPasskey();
    const { account, addr } = await deployAccount(rawPasskeyModule, pk.config);
    const inc = counter.interface.encodeFunctionData('increment');
    expect(await validate(account, addr, 0, enc(account, 'execute', [counterAddr, 0, inc]), (h) => pk.sign(h))).to.equal(0n);
  });
});
