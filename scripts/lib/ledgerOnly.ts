import { ProviderWrapper } from 'hardhat/plugins';
import type { EIP1193Provider, RequestArguments } from 'hardhat/types';
import { REHEARSAL_NETWORK } from './rehearsal';

// The live networks only the Ledger signs on (hardhat.config.ts): Base mainnet
// and the Base Sepolia rehearsal. They say `accounts: 'remote'`, because an
// empty list puts Hardhat's local-keys signer in front of the Ledger plugin,
// which refuses the Ledger's address (HH103; met on Base Sepolia, 2026-12-01).
// `remote` alone would ask the RPC for its accounts, which a public RPC
// refuses, and forward it any other sender's transaction. So this wrapper sits
// outside the plugin: the accounts are LEDGER_ADDRESS's, or none; a request that
// signs or sends for another address is refused, and so is every other method
// that makes an RPC sign or send (`wallet_*`, `personal_*`, `eth_send*`). A
// transaction already signed (eth_sendRawTransaction) passes.

export const LEDGER_ONLY_NETWORKS: readonly string[] = ['base', REHEARSAL_NETWORK];

/** The address a signing request names, or undefined when the method signs nothing. */
function signerOf(method: string, params: unknown[]): unknown {
  switch (method) {
    case 'eth_sendTransaction':
    case 'eth_signTransaction':
      return (params[0] as { from?: unknown } | undefined)?.from ?? null;
    case 'eth_sign':
    case 'eth_signTypedData':
    case 'eth_signTypedData_v3':
    case 'eth_signTypedData_v4':
      return params[0] ?? null;
    case 'personal_sign':
      return params[1] ?? null;
    default:
      return undefined;
  }
}

/** Methods that have the RPC sign or send, beside the ones `signerOf` checks. */
function rpcSigns(method: string): boolean {
  if (method === 'personal_sign' || method === 'eth_sendTransaction') return false;
  if (method === 'eth_sendRawTransaction') return false;
  return /^(wallet_|personal_|eth_send)/.test(method);
}

export class LedgerOnlyProvider extends ProviderWrapper {
  private readonly accounts: string[];

  constructor(
    provider: EIP1193Provider,
    private readonly networkName: string,
    ledgerAccounts: string[],
  ) {
    super(provider);
    this.accounts = ledgerAccounts.map((a) => a.toLowerCase());
  }

  public async request(args: RequestArguments): Promise<unknown> {
    if (args.method === 'eth_accounts' || args.method === 'eth_requestAccounts') return [...this.accounts];
    if (rpcSigns(args.method)) throw new Error(`${this.networkName} signs with the Ledger only: ${args.method} is refused`);
    const signer = signerOf(args.method, this._getParams(args));
    if (signer !== undefined && !(typeof signer === 'string' && this.accounts.includes(signer.toLowerCase()))) {
      throw new Error(`${this.networkName} signs with the Ledger only (LEDGER_ADDRESS); ${args.method} names ${signer ?? 'no address'}`);
    }
    return this._wrappedProvider.request(args);
  }
}
