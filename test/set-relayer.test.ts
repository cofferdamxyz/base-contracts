import { expect } from 'chai';
import { ethers } from 'hardhat';
import { MIN_RELAYER_BALANCE, readRetrying, setPaymasterRelayer } from '../scripts/lib/setRelayer';

describe('setPaymasterRelayer (Base Sepolia paymaster)', function () {
  async function deploy() {
    const [owner, relayer, next, other] = await ethers.getSigners();
    const entryPoint = await (await ethers.getContractFactory('MockEntryPoint')).deploy();
    const pm = await (await ethers.getContractFactory('CofferdamPaymaster')).deploy(await entryPoint.getAddress(), relayer.address, ethers.id('code'), 100, [0, 32]);
    const lines: string[] = [];
    const run = (o: Record<string, unknown> = {}) =>
      pm.getAddress().then((paymaster) =>
        setPaymasterRelayer({ signer: owner, paymaster, expected: relayer.address, relayer: next.address, anchor: undefined, dryRun: false, log: (l: string) => lines.push(l), ...o } as any),
      );
    return { owner, relayer, next, other, pm, entryPoint, run, lines };
  }
  const refused = async (p: Promise<unknown>, message: RegExp) => {
    const error = await p.then(() => null, (e: Error) => e);
    expect(error?.message ?? 'no error').to.match(message);
  };

  it('sets the relayer, reads it back, and goes back the same way', async function () {
    const { pm, relayer, next, run } = await deploy();
    expect(await run()).to.match(/^0x[0-9a-f]{64}$/);
    expect(await pm.relayer()).to.equal(next.address);
    await run({ expected: next.address, relayer: relayer.address });
    expect(await pm.relayer()).to.equal(relayer.address);
  });

  it('sends nothing in a dry run', async function () {
    const { pm, relayer, run, lines } = await deploy();
    expect(await run({ dryRun: true })).to.equal(null);
    expect(await pm.relayer()).to.equal(relayer.address);
    expect(lines.join('\n')).to.match(/nothing sent/);
  });

  it('retries a read the RPC cannot answer yet, and gives up after its attempts', async function () {
    let calls = 0;
    expect(await readRetrying(async () => (++calls < 3 ? Promise.reject(new Error('unknown block')) : 'ok'), 1)).to.equal('ok');
    expect(calls).to.equal(3);
    await refused(readRetrying(async () => Promise.reject(new Error('unknown block')), 1, 2), /unknown block/);
  });

  it('refuses a signer that is not the owner, a stale plan and a no-op', async function () {
    const { pm, relayer, other, run } = await deploy();
    await refused(run({ signer: other }), /does not own the paymaster/);
    await refused(run({ expected: other.address }), /not EXPECTED_RELAYER/);
    await refused(run({ relayer: relayer.address }), /already/);
    await refused(run({ expected: undefined }), /EXPECTED_RELAYER must be an address/);
    await refused(run({ relayer: '0x12' }), /RELAYER_ADDRESS must be an address/);
    expect(await pm.relayer()).to.equal(relayer.address);
  });

  it('refuses the owner, a contract, an unfunded relayer, a registrar of the anchor and a paymaster without code', async function () {
    const { owner, pm, relayer, next, entryPoint, run } = await deploy();
    await refused(run({ relayer: owner.address }), /is the owner/);
    await refused(run({ relayer: await entryPoint.getAddress() }), /is a contract/);
    const poor = ethers.Wallet.createRandom().address;
    await refused(run({ relayer: poor }), /holds 0.0 ETH, under/);
    await owner.sendTransaction({ to: poor, value: MIN_RELAYER_BALANCE - 1n });
    await refused(run({ relayer: poor }), /under 0.0005/);
    await refused(run({ paymaster: ethers.Wallet.createRandom().address }), /has no code/);
    const anchor = await (await ethers.getContractFactory('CofferdamHandleAnchor')).deploy(owner.address, 600, 1800, 3600, 600, [next.address]);
    await refused(run({ anchor: await anchor.getAddress() }), /is a registrar/);
    await anchor.removeRegistrar(next.address);
    await run({ anchor: await anchor.getAddress() });
    expect(await pm.relayer()).to.equal(next.address);
    await refused(run({ relayer: relayer.address }), /not EXPECTED_RELAYER/);
  });
});
