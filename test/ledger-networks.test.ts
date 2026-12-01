import { expect } from 'chai';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { config } from 'hardhat';
import { HardhatContext } from 'hardhat/internal/context';
import { applyProviderWrappers, createProvider } from 'hardhat/internal/core/providers/construction';
import { assertNoMainnetKeys } from '../scripts/lib/devKeyException';
import { LEDGER_ONLY_NETWORKS, LedgerOnlyProvider } from '../scripts/lib/ledgerOnly';

// The Ledger plugin signs below Hardhat's own provider wrappers, so a wrapper
// that signs or refuses eth_sendTransaction keeps a transaction from the device.
// `accounts: []` puts one there (HH103; met on Base Sepolia, 2026-12-01, with
// Base mainnet's network set the same way).

const LEDGER = '0xc13a3492b6ca314ca607e4497c04878f9799a340';
const OTHER = '0x' + '22'.repeat(20);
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
  for (const name of ['base', 'baseFork', 'baseSepoliaRehearsal', 'rehearsalFork']) {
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
    for (const [method, params] of [
      ['eth_sendTransaction', [{ ...TX, from: OTHER }]],
      ['eth_sendTransaction', [{ to: OTHER }]],
      ['eth_sendTransaction', []],
      ['eth_signTransaction', [{ from: OTHER }]],
      ['eth_sign', [OTHER, '0x']],
      ['eth_signTypedData_v4', [OTHER, {}]],
      ['personal_sign', ['0x', OTHER]],
      ['wallet_sendTransaction', [{ from: LEDGER }]],
      ['wallet_sendCalls', [{ from: LEDGER }]],
      ['personal_sendTransaction', [{ from: LEDGER }]],
      ['personal_unlockAccount', [LEDGER]],
      ['eth_sendTransactionSync', [{ from: LEDGER }]],
      ['eth_sendUnsignedTransaction', [{ from: LEDGER }]],
    ] as [string, unknown[]][]) {
      const e = await p.request({ method, params }).catch((x: Error) => x);
      expect(String(e), method).to.match(/signs with the Ledger only/);
    }
    expect(reached).to.deep.equal([]);
    await p.request({ method: 'eth_sendTransaction', params: [{ ...TX, from: '0xC13A3492b6ca314cA607E4497c04878f9799a340' }] });
    await p.request({ method: 'eth_signTypedData_v4', params: [LEDGER, {}] });
    await p.request({ method: 'eth_sendRawTransaction', params: ['0x'] });
    await p.request({ method: 'eth_call', params: [{ from: OTHER, to: OTHER }] });
    expect(reached).to.deep.equal(['eth_sendTransaction', 'eth_signTypedData_v4', 'eth_sendRawTransaction', 'eth_call']);
  });

  // Built the way Hardhat builds it, with the extenders hardhat.config.ts really
  // registered, against an RPC that says it owns an account.
  describe('as Hardhat builds them', function () {
    let server: Server;
    let url: string;
    let asked: string[];
    let chainId: number;
    before(async function () {
      server = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const { id, method } = JSON.parse(body);
          asked.push(method);
          const result = method === 'eth_chainId' ? '0x' + chainId.toString(16) : method === 'eth_accounts' ? [OTHER] : '0x1';
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    after((done) => {
      server.closeAllConnections();
      server.close(() => done());
    });

    for (const name of ['base', 'baseSepoliaRehearsal']) {
      it(`${name} asks the RPC for no account and sends for no other address`, async function () {
        asked = [];
        chainId = config.networks[name].chainId!;
        const networks = { ...config.networks, [name]: { ...config.networks[name], url, ledgerAccounts: [LEDGER] } };
        const provider = await createProvider({ ...config, networks } as never, name, undefined, extenders());
        expect(await provider.request({ method: 'eth_accounts' })).to.deep.equal([LEDGER]);
        for (const method of ['eth_sendTransaction', 'wallet_sendTransaction']) {
          const e = await provider.request({ method, params: [{ ...TX, from: OTHER }] }).catch((x: Error) => x);
          expect(String(e), method).to.match(/signs with the Ledger only/);
        }
        expect(asked.filter((m) => m !== 'eth_chainId')).to.deep.equal([]);
      });
    }

    function extenders() {
      const list = HardhatContext.getHardhatContext().providerExtenders;
      expect(list.length).to.be.greaterThan(1);
      return list;
    }
  });

  it('carry LEDGER_ADDRESS, and nothing without it', function () {
    const saved = process.env.LEDGER_ADDRESS;
    const file = require.resolve('../hardhat.config.ts');
    const cached = require.cache[file];
    const extenders = HardhatContext.getHardhatContext().providerExtenders;
    const count = extenders.length;
    const load = (address?: string) => {
      if (address) process.env.LEDGER_ADDRESS = address;
      else delete process.env.LEDGER_ADDRESS;
      delete require.cache[file];
      return (require(file).default as { networks: Record<string, { ledgerAccounts?: string[] }> }).networks;
    };
    try {
      for (const name of ['base', 'baseFork', 'baseSepoliaRehearsal', 'rehearsalFork']) {
        expect(load(LEDGER)[name].ledgerAccounts, name).to.deep.equal([LEDGER]);
        expect(load()[name].ledgerAccounts, name).to.deep.equal([]);
      }
    } finally {
      extenders.length = count; // reloading the config registered its extenders again
      if (cached) require.cache[file] = cached;
      else delete require.cache[file];
      if (saved === undefined) delete process.env.LEDGER_ADDRESS;
      else process.env.LEDGER_ADDRESS = saved;
    }
  });

  it('chain 8453 takes no key, whatever its form', function () {
    const check = (accounts?: unknown) => () => assertNoMainnetKeys({ x: { chainId: 8453, accounts } }, {});
    for (const ok of [undefined, 'remote', []]) expect(check(ok)).to.not.throw();
    for (const bad of [['0x' + '11'.repeat(32)], { mnemonic: 'test test' }]) expect(check(bad)).to.throw(/lists private keys/);
  });
});
