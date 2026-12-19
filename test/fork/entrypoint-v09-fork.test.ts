import { expect } from 'chai';
import { ethers, network } from 'hardhat';
import type { Contract, LogDescription, Signer } from 'ethers';

import { ENTRYPOINTS, ENTRYPOINT_V07, ENTRYPOINT_V09, SENDER_CREATOR_V09, entryPointRefusal } from '../../scripts/lib/entryPoint';
import { accountCodeFingerprint } from '../../scripts/lib/paymaster';
import { NO_PERMISSION, packSig, webauthnKey } from '../helpers/keys';

// Workspace decision 0114, on a local fork of Base mainnet (8453) or Sepolia (84532)
// (the real EntryPoints v0.7 and v0.9, preinstalled there):
//
//   - the v0.9 code at its address is the release recorded in
//     scripts/lib/entryPoint.ts, its SenderCreator the release's;
//   - a v0.9 generation (factory, CofferdamRelayPaymaster and
//     CofferdamPaymaster pinning v0.9) deploys an account from initCode, and a
//     second op from the now-deployed sender with the same initCode runs too:
//     v0.9 ignores it (`IgnoredInitCode`), so nothing in the account or the
//     paymasters assumes initCode means a first op;
//   - decision 0025 Layer A: a v0.7 account, sponsored by its own
//     generation's paymaster through v0.7, moves a token and ETH in one
//     executeBatch to the address the same passkey derives in the v0.9
//     generation, which then spends through v0.9. Each generation's paymaster
//     refuses the other's accounts, and an EntryPoint cannot drive an account
//     that pins the other one.
//
//   BASE_FORK=1 yarn test:fork:ep09
//   REHEARSAL_FORK_PORT=18545 yarn hardhat test test/fork/entrypoint-v09-fork.test.ts --network rehearsalFork
//
// No transaction reaches either public network.

const CAP = ethers.parseEther('0.01');
const EP_ABI = [
  'function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address beneficiary)',
  'function getUserOpHash((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) op) view returns (bytes32)',
  'function getNonce(address sender, uint192 key) view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function senderCreator() view returns (address)',
  'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)',
  'event IgnoredInitCode(bytes32 indexed userOpHash, address indexed sender, address factory)',
  'error FailedOp(uint256 opIndex, string reason)',
  'error FailedOpWithRevert(uint256 opIndex, string reason, bytes inner)',
];

const pack128 = (hi: bigint, lo: bigint) => ethers.toBeHex((hi << 128n) | lo, 32);

type Key = ReturnType<typeof webauthnKey>;

describe('EntryPoint v0.9 generation and the Layer A move on a pinned Base fork', function () {
  this.timeout(600_000);

  before(async function () {
    const chainId = (await ethers.provider.getNetwork()).chainId;
    if (!((network.name === 'hardhat' && chainId === 8453n) || (network.name === 'rehearsalFork' && chainId === 84532n))) {
      this.skip();
    }
    if (network.name === 'hardhat') await network.provider.send('hardhat_mine', ['0x1']);
  });

  /** One generation: a factory and both paymasters pinning `entryPoint`, over shared registries. */
  async function generation(entryPoint: string, shared: { highModule: string; moduleRegistry: string; ceremonyRegistry: string }, relayer: Signer) {
    const [deployer] = await ethers.getSigners();
    const nullifierRegistry = ethers.Wallet.createRandom().address; // read only by hard recovery
    const factory = await (await ethers.getContractFactory('CofferdamAccountFactory4337')).deploy(
      entryPoint, shared.moduleRegistry, shared.ceremonyRegistry, nullifierRegistry, 0n, 600n,
    );
    const fp = await accountCodeFingerprint(await factory.getAddress(), shared.highModule);
    const relayPaymaster = await (await ethers.getContractFactory('CofferdamRelayPaymaster')).deploy(
      entryPoint, deployer.address, await relayer.getAddress(), CAP, fp.codeHash, fp.codeSize, fp.maskOffsets,
    );
    const paymaster = await (await ethers.getContractFactory('CofferdamPaymaster')).deploy(
      entryPoint, await relayer.getAddress(), fp.codeHash, fp.codeSize, fp.maskOffsets,
    );
    for (const p of [relayPaymaster, paymaster]) {
      await deployer.sendTransaction({ to: await p.getAddress(), value: ethers.parseEther('0.1') });
    }
    return { entryPoint: new ethers.Contract(entryPoint, EP_ABI, relayer), factory, relayPaymaster, paymaster };
  }

  async function setup() {
    const [, relayer, outsider] = await ethers.getSigners();
    const highModule = await (await ethers.getContractFactory('WebAuthnPasskeyAuthority')).deploy();
    const [deployer] = await ethers.getSigners();
    const moduleRegistry = await (await ethers.getContractFactory('CofferdamModuleRegistry')).deploy(deployer.address, [await highModule.getAddress()]);
    const ceremonyRegistry = await (await ethers.getContractFactory('CofferdamCeremonyAttesterRegistry')).deploy(deployer.address, []);
    const shared = {
      highModule: await highModule.getAddress(),
      moduleRegistry: await moduleRegistry.getAddress(),
      ceremonyRegistry: await ceremonyRegistry.getAddress(),
    };
    const v07 = await generation(ENTRYPOINT_V07, shared, relayer);
    const v09 = await generation(ENTRYPOINT_V09, shared, relayer);
    return { relayer, outsider, shared, v07, v09 };
  }
  type Ctx = Awaited<ReturnType<typeof setup>>;
  type Gen = Ctx['v09'];

  /** The address `key` + `salt` derive in `gen`, and the initCode that deploys it. */
  async function derive(c: Ctx, gen: Gen, key: Key, salt: string) {
    const sender: string = await gen.factory.getFunction('getAddress')(c.shared.highModule, key.config, NO_PERMISSION, salt);
    const initCode = ethers.concat([
      await gen.factory.getAddress(),
      gen.factory.interface.encodeFunctionData('deployAccount', [c.shared.highModule, key.config, NO_PERMISSION, salt]),
    ]);
    return { sender, initCode };
  }

  /** A signed op from `sender` through `gen`, sponsored by `paymaster`. */
  async function op(gen: Gen, paymaster: Contract, key: Key, sender: string, initCode: string, callData: string) {
    const fee = ethers.parseUnits('0.1', 'gwei');
    const o = {
      sender,
      nonce: (await gen.entryPoint.getNonce(sender, 0)) as bigint,
      initCode,
      callData,
      accountGasLimits: pack128(initCode === '0x' ? 2_000_000n : 6_000_000n, 300_000n), // the account's creation code is large
      preVerificationGas: 60_000n,
      gasFees: pack128(fee, fee),
      paymasterAndData: ethers.concat([await paymaster.getAddress(), ethers.toBeHex(150_000n, 16), ethers.toBeHex(0n, 16)]),
      signature: '0x',
    };
    o.signature = packSig(0, key.sign(await gen.entryPoint.getUserOpHash(o)));
    return o;
  }

  /** The EntryPoint's refusal reason with the inner error's name, or 'accepted'. */
  async function refusal(gen: Gen, from: Signer, o: unknown, inner: { interface: Contract['interface'] }): Promise<string> {
    try {
      await (gen.entryPoint.connect(from) as Contract).handleOps.staticCall([o], await from.getAddress(), { gasLimit: 10_000_000n });
    } catch (e) {
      const data = (e as { data?: string }).data;
      const parsed = data && ethers.dataLength(data) >= 4 ? gen.entryPoint.interface.parseError(data) : null;
      if (!parsed) return `unparsed: ${(e as Error).message}`;
      if (parsed.name === 'FailedOpWithRevert') {
        if (ethers.dataLength(parsed.args.inner) < 4) return String(parsed.args.reason);
        const err = inner.interface.parseError(parsed.args.inner);
        return `${parsed.args.reason}: ${err ? err.name : parsed.args.inner}`;
      }
      return String(parsed.args.reason);
    }
    return 'accepted';
  }

  async function send(gen: Gen, relayer: Signer, o: unknown) {
    const receipt = await (await (gen.entryPoint.connect(relayer) as Contract).handleOps([o], await relayer.getAddress(), { gasLimit: 10_000_000n })).wait();
    const events: LogDescription[] = receipt!.logs
      .filter((l: { address: string }) => l.address.toLowerCase() === (gen.entryPoint.target as string).toLowerCase())
      .map((l: { topics: string[]; data: string }) => gen.entryPoint.interface.parseLog(l))
      .filter((e: LogDescription | null): e is LogDescription => e !== null);
    return { receipt, events };
  }

  const Account = () => ethers.getContractFactory('CofferdamAccount4337');

  it("is the recorded EntryPoint v0.9 release at its address, with the release's SenderCreator", async function () {
    const chainId = (await ethers.provider.getNetwork()).chainId;
    for (const release of Object.values(ENTRYPOINTS)) {
      expect(entryPointRefusal(release, chainId, await ethers.provider.getCode(release.address))).to.equal(null);
    }
    const ep = new ethers.Contract(ENTRYPOINT_V09, EP_ABI, ethers.provider);
    expect(await ep.senderCreator()).to.equal(SENDER_CREATOR_V09);
    // Other code at the address is refused.
    expect(entryPointRefusal(ENTRYPOINTS['v0.9'], chainId, await ethers.provider.getCode(ENTRYPOINT_V07))).to.match(/hashes to/);
  });

  for (const which of ['relayPaymaster', 'paymaster'] as const) {
    it(`deploys from initCode through v0.9, then ignores the initCode of a deployed sender (${which === 'paymaster' ? 'CofferdamPaymaster' : 'CofferdamRelayPaymaster'})`, async function () {
      const c = await setup();
      const pm = c.v09[which];
      const key = webauthnKey();
      const { sender, initCode } = await derive(c, c.v09, key, ethers.hexlify(ethers.randomBytes(32)));
      const counter = await (await ethers.getContractFactory('MockCounter')).deploy();
      const call = (await Account()).interface.encodeFunctionData('execute', [
        await counter.getAddress(), 0n, counter.interface.encodeFunctionData('increment'),
      ]);

      const first = await op(c.v09, pm, key, sender, initCode, call);
      expect(await refusal(c.v09, c.outsider, first, pm)).to.equal('AA33 reverted: NotRelayer');
      const a = await send(c.v09, c.relayer, first);
      expect(a.events.find((e) => e.name === 'UserOperationEvent')!.args.success).to.equal(true);
      expect(await ethers.provider.getCode(sender)).to.not.equal('0x');
      expect(await (await ethers.getContractAt('CofferdamAccount4337', sender)).ENTRY_POINT()).to.equal(ENTRYPOINT_V09);

      // The same initCode on the deployed sender: v0.7 would fail it (AA10); v0.9 ignores it and runs the op.
      const second = await op(c.v09, pm, key, sender, initCode, call);
      const b = await send(c.v09, c.relayer, second);
      const ignored = b.events.find((e) => e.name === 'IgnoredInitCode');
      expect(ignored, 'IgnoredInitCode').to.not.equal(undefined);
      expect(ignored!.args.sender).to.equal(sender);
      expect(b.events.find((e) => e.name === 'UserOperationEvent')!.args.success).to.equal(true);
      expect(await counter.value()).to.equal(2n);
    });
  }

  it('moves a v0.7 account’s balances to its v0.9 address in one sponsored executeBatch (decision 0025 Layer A)', async function () {
    const c = await setup();
    const key = webauthnKey();
    const salt = ethers.hexlify(ethers.randomBytes(32));
    const old = await derive(c, c.v07, key, salt);
    const next = await derive(c, c.v09, key, salt);
    expect(next.sender).to.not.equal(old.sender);

    // The previous generation's account exists and holds a token and ETH.
    const token = await (await ethers.getContractFactory('MockToken')).deploy('Mock USD Coin', 'mUSDC', 6);
    await token.mint(old.sender, 680_000_000n);
    const [funder] = await ethers.getSigners();
    await funder.sendTransaction({ to: old.sender, value: ethers.parseEther('0.002') });
    const A = await Account();
    const noop = A.interface.encodeFunctionData('execute', [old.sender, 0n, '0x']);
    await send(c.v07, c.relayer, await op(c.v07, c.v07.paymaster, key, old.sender, old.initCode, noop));

    // Each generation's paymaster refuses the other's account; an EntryPoint cannot drive the other's account.
    const move = A.interface.encodeFunctionData('executeBatch', [
      [await token.getAddress(), next.sender],
      [0n, ethers.parseEther('0.002')],
      [token.interface.encodeFunctionData('transfer', [next.sender, 680_000_000n]), '0x'],
    ]);
    const crossed = await op(c.v09, c.v09.relayPaymaster, key, old.sender, '0x', move);
    // The v0.9 EntryPoint asks the v0.7 account to validate, and the account refuses any caller but its own EntryPoint.
    expect(await refusal(c.v09, c.relayer, crossed, A)).to.equal('AA23 reverted: NotFromEntryPoint');

    // The move: one op from the old account, through its own EntryPoint and paymaster.
    const moved = await send(c.v07, c.relayer, await op(c.v07, c.v07.paymaster, key, old.sender, '0x', move));
    expect(moved.events.find((e) => e.name === 'UserOperationEvent')!.args.success).to.equal(true);
    expect(await token.balanceOf(old.sender)).to.equal(0n);
    expect(await token.balanceOf(next.sender)).to.equal(680_000_000n);
    expect(await ethers.provider.getBalance(old.sender)).to.equal(0n);
    expect(await ethers.provider.getBalance(next.sender)).to.equal(ethers.parseEther('0.002'));
    expect(await ethers.provider.getCode(next.sender)).to.equal('0x'); // received while counterfactual

    // The new account's first op deploys it through v0.9 and spends what moved.
    const spend = A.interface.encodeFunctionData('execute', [
      await token.getAddress(), 0n, token.interface.encodeFunctionData('transfer', [c.outsider.address, 1_000_000n]),
    ]);
    const v07Refusal = await op(c.v07, c.v07.paymaster, key, next.sender, '0x', spend);
    // v0.7 calls validateUserOp on an address with no code and reverts without a reason.
    expect(await refusal(c.v07, c.relayer, v07Refusal, c.v07.paymaster)).to.match(/^unparsed: (?:.*without a reason|execution reverted$)/);
    const first = await send(c.v09, c.relayer, await op(c.v09, c.v09.relayPaymaster, key, next.sender, next.initCode, spend));
    expect(first.events.find((e) => e.name === 'UserOperationEvent')!.args.success).to.equal(true);
    expect(await token.balanceOf(next.sender)).to.equal(679_000_000n);
    expect(await c.v09.relayPaymaster.isCofferdamAccount(next.sender)).to.equal(true);
    expect(await c.v09.relayPaymaster.isCofferdamAccount(old.sender)).to.equal(false);
    expect(await c.v07.paymaster.isCofferdamAccount(next.sender)).to.equal(false);
  });
});
