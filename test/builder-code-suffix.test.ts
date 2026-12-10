import { expect } from 'chai';
import { ethers } from 'hardhat';
import { time } from '@nomicfoundation/hardhat-network-helpers';
import type { Signer } from 'ethers';
import { NO_PERMISSION, TIER, permission, webauthnKey, packSig, userOp } from './helpers/keys';

// An ERC-8021 attribution suffix (workspace decision 0122) is appended to a
// UserOperation's callData, after the ABI-encoded `execute`/`executeBatch`
// call. The account must read the call exactly as without it: the tier policy
// in `validateUserOp` decodes `callData[4:]`, and the EntryPoint then calls the
// account with the same bytes. Solidity's ABI decoder ignores bytes past the
// encoded arguments, so nothing changes; these tests hold that.

// Schema 0 for `bc_b7k3p9da`: the codes, their length, the schema id and the
// 16-byte marker (Base's documentation gives this exact suffix).
const SUFFIX = '62635f62376b33703964610b0080218021802180218021802180218021';
// The account's probation for a High added by a High (decision 0023).
const PROBATION = 3n * 86400n;
const NULLIFIER = ethers.Wallet.createRandom().address;
const PARTNER_ID = ethers.id('offshoresync');

describe('CofferdamAccount4337 with an ERC-8021 builder-code suffix (decision 0122)', () => {
  let entryPoint: Signer;
  let epAddr: string;
  let owner: Signer;
  let moduleRegistry: any;
  let ceremonyRegistry: any;
  let highModule: any;
  let partnerModule: any;
  let counter: any;
  let counterAddr: string;
  let INC: string;

  const withSuffix = (callData: string) => callData + SUFFIX;

  before(async () => {
    [owner, entryPoint] = await ethers.getSigners();
    epAddr = await entryPoint.getAddress();
    highModule = await (await ethers.getContractFactory('WebAuthnPasskeyAuthority')).deploy();
    partnerModule = await (await ethers.getContractFactory('PartnerPasskeyAuthority')).deploy();
    moduleRegistry = await (await ethers.getContractFactory('CofferdamModuleRegistry')).deploy(
      await owner.getAddress(),
      [highModule.target as string, partnerModule.target as string],
    );
    ceremonyRegistry = await (await ethers.getContractFactory('CofferdamCeremonyAttesterRegistry')).deploy(await owner.getAddress(), []);
    counter = await (await ethers.getContractFactory('MockCounter')).deploy();
    counterAddr = await counter.getAddress();
    INC = counter.interface.getFunction('increment')!.selector;
  });

  async function deployAccount(module: any, config: string, perm = NO_PERMISSION) {
    const Account = await ethers.getContractFactory('CofferdamAccount4337');
    const account: any = await Account.deploy(epAddr, moduleRegistry, ceremonyRegistry, NULLIFIER, 0n, PROBATION, module, config, perm);
    return { account, addr: await account.getAddress() };
  }

  function validate(account: any, addr: string, callData: string, sign: (h: string) => string, authorityId = 0) {
    const hash = ethers.hexlify(ethers.randomBytes(32));
    return account.connect(entryPoint).validateUserOp.staticCall(userOp(addr, callData, packSig(authorityId, sign(hash))), hash, 0);
  }

  const enc = (account: any, fn: string, args: unknown[]) => account.interface.encodeFunctionData(fn, args);
  const inc = () => counter.interface.encodeFunctionData('increment');

  it('the suffix ends with the ERC-8021 marker', () => {
    expect(SUFFIX.endsWith('80218021802180218021802180218021')).to.be.true;
  });

  it('a High passkey validates a suffixed call and self-call', async () => {
    const high = webauthnKey();
    const { account, addr } = await deployAccount(highModule, high.config);
    const sign = (h: string) => high.sign(h);
    const call = enc(account, 'execute', [counterAddr, 0, inc()]);
    expect(await validate(account, addr, withSuffix(call), sign)).to.equal(0n);
    const add = enc(account, 'addAuthority', [highModule.target, webauthnKey().config, NO_PERMISSION]);
    expect(await validate(account, addr, withSuffix(enc(account, 'execute', [addr, 0, add])), sign)).to.equal(0n);
  });

  it('a probationary High is still held back on a suffixed self-call, and only there', async () => {
    const { account, addr } = await deployAccount(highModule, webauthnKey().config);
    const second = webauthnKey();
    await account.connect(entryPoint).addAuthority(highModule, second.config, NO_PERMISSION); // id 1, on probation
    const validAfter = (BigInt(await time.latest()) + PROBATION) << 208n;
    const sign = (h: string) => second.sign(h);
    const revoke = enc(account, 'revokeAuthority', [0]);
    expect(await validate(account, addr, withSuffix(enc(account, 'execute', [addr, 0, revoke])), sign, 1)).to.equal(validAfter);
    expect(await validate(account, addr, withSuffix(enc(account, 'executeBatch', [[counterAddr, addr], [0, 0], [inc(), revoke]])), sign, 1))
      .to.equal(validAfter);
    expect(await validate(account, addr, withSuffix(enc(account, 'execute', [counterAddr, 0, inc()])), sign, 1)).to.equal(0n);
  });

  it('a Partner grant still allows its listed calls, and nothing else, with the suffix', async () => {
    const backend = ethers.Wallet.createRandom();
    const key = webauthnKey('offshoresync.com');
    const grant = permission([[counterAddr, INC]], { expiry: BigInt(await time.latest()) + 90n * 86400n });
    const { account, addr } = await deployAccount(partnerModule, key.partnerConfig(PARTNER_ID, backend.address), grant);
    const sign = (h: string) => key.sign(h);
    const validUntil = grant.expiry << 160n;
    expect(await validate(account, addr, withSuffix(enc(account, 'execute', [counterAddr, 0, inc()])), sign)).to.equal(validUntil);
    expect(await validate(account, addr, withSuffix(enc(account, 'executeBatch', [[counterAddr, counterAddr], [0, 0], [inc(), inc()]])), sign))
      .to.equal(validUntil);
    const dep = counter.interface.encodeFunctionData('deposit');
    await expect(validate(account, addr, withSuffix(enc(account, 'execute', [counterAddr, 0, dep])), sign))
      .to.be.revertedWithCustomError(account, 'CallNotPermitted');
    await expect(validate(account, addr, withSuffix(enc(account, 'revokeAuthority', [0])), sign))
      .to.be.revertedWithCustomError(account, 'TierNotPermitted').withArgs(TIER.Partner);
  });

  it('runs suffixed execute and executeBatch calls from the EntryPoint', async () => {
    const { account, addr } = await deployAccount(highModule, webauthnKey().config);
    const before = await counter.value();
    await (await entryPoint.sendTransaction({ to: addr, data: withSuffix(enc(account, 'execute', [counterAddr, 0, inc()])) })).wait();
    expect(await counter.value()).to.equal(before + 1n);
    await (await entryPoint.sendTransaction({
      to: addr,
      data: withSuffix(enc(account, 'executeBatch', [[counterAddr, counterAddr], [0, 0], [inc(), inc()]])),
    })).wait();
    expect(await counter.value()).to.equal(before + 3n);
  });
});
