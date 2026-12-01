import { expect } from 'chai';
import { config } from 'hardhat';
import { applyProviderWrappers } from 'hardhat/internal/core/providers/construction';
import { assertNoMainnetKeys } from '../scripts/lib/devKeyException';
import { LEDGER_ONLY_NETWORKS, LedgerOnlyProvider } from '../scripts/lib/ledgerOnly';

// The Ledger plugin signs below Hardhat's own provider wrappers, so a wrapper
// that signs or refuses eth_sendTransaction keeps a transaction from the device.
// `accounts: []` puts one there (HH103; met on Base Sepolia, 2026-12-01, with
// Base mainnet's network set the same way).

const LEDGER = '0xc13a3492b6ca314ca607e4497c04878f9799a340';
const TX = { from: LEDGER, to: '0x' + '11'.repeat(20), gas: '0x5208', gasPrice: '0x1', nonce: '0x0' };

/** Stands where the Ledger plugin does: records what reaches it. */
function pluginStub(chainId: number) {
  const reached: string[] = [];
  const provider = {
    async request({ method }: { method: string }) {
      reached.push(method);
      return method === 'eth_chainId' ? '0x' + chainId.toString(16) : '0x' + 'ab'.repeat(32);
    },
    on() {},
  };
  return { reached, provider };
}

describe('the Ledger networks (hardhat.config.ts)', function () {
  const NETWORKS = ['base', 'baseFork', 'baseSepoliaRehearsal', 'rehearsalFork'];

  for (const name of NETWORKS) {
    it(`${name}: a transaction from the Ledger reaches the Ledger plugin, and no key is configured`, async function () {
      const net = config.networks[name];
      expect(net.accounts).to.equal('remote');
      const { reached, provider } = pluginStub(net.chainId!);
      const wrapped = applyProviderWrappers(provider as never, net, [async (p) => p]);
      await wrapped.request({ method: 'eth_sendTransaction', params: [{ ...TX }] });
      expect(reached).to.include('eth_sendTransaction');
      expect(reached).to.not.include('eth_sendRawTransaction');
    });
  }

  it('an empty account list would stop it before the device', async function () {
    const { reached, provider } = pluginStub(8453);
    const wrapped = applyProviderWrappers(provider as never, { ...config.networks.base, accounts: [] } as never, [async (p) => p]);
    const error = await wrapped.request({ method: 'eth_sendTransaction', params: [{ ...TX }] }).catch((e: Error) => e);
    expect(String(error)).to.match(/HH103/);
    expect(reached).to.not.include('eth_sendTransaction');
  });

  it('the live ones list the Ledger’s account only and sign for no other', async function () {
    expect(LEDGER_ONLY_NETWORKS).to.deep.equal(['base', 'baseSepoliaRehearsal']);
    const { reached, provider } = pluginStub(8453);
    const p = new LedgerOnlyProvider(provider as never, 'base', ['0xC13A3492b6ca314cA607E4497c04878f9799a340']);
    expect(await p.request({ method: 'eth_accounts' })).to.deep.equal([LEDGER]);
    expect(await new LedgerOnlyProvider(provider as never, 'base', []).request({ method: 'eth_accounts' })).to.deep.equal([]);
    expect(reached, 'the RPC is never asked').to.deep.equal([]);
    const other = '0x' + '22'.repeat(20);
    for (const [method, params] of [
      ['eth_sendTransaction', [{ ...TX, from: other }]],
      ['eth_sendTransaction', [{ to: other }]],
      ['eth_sendTransaction', []],
      ['eth_signTransaction', [{ from: other }]],
      ['eth_sign', [other, '0x']],
      ['eth_signTypedData_v4', [other, {}]],
      ['personal_sign', ['0x', other]],
    ] as [string, unknown[]][]) {
      const e = await p.request({ method, params }).catch((x: Error) => x);
      expect(String(e), method).to.match(/signs with the Ledger only/);
    }
    expect(reached).to.deep.equal([]);
    await p.request({ method: 'eth_sendTransaction', params: [{ ...TX, from: '0xC13A3492b6ca314cA607E4497c04878f9799a340' }] });
    await p.request({ method: 'eth_signTypedData_v4', params: [LEDGER, {}] });
    await p.request({ method: 'eth_call', params: [{ from: other, to: other }] });
    expect(reached).to.deep.equal(['eth_sendTransaction', 'eth_signTypedData_v4', 'eth_call']);
  });

  it('no network on chain 8453 lists a key', function () {
    expect(() => assertNoMainnetKeys(config.networks as never)).to.not.throw();
  });
});
