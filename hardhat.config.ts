import { extendProvider, HardhatUserConfig } from 'hardhat/config';
import '@nomicfoundation/hardhat-toolbox';
import '@nomicfoundation/hardhat-ledger';
import 'dotenv/config';
import { computeAddress } from 'ethers';
import { existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { assertNoMainnetKeys, devKeyAccounts } from './scripts/lib/devKeyException';
import { LEDGER_ONLY_NETWORKS, LedgerOnlyProvider } from './scripts/lib/ledgerOnly';
import { RetryEmptyReadsProvider } from './scripts/lib/rpcRetry';

// ──────────────────────────────────────────────────────────────────────────────
// Cofferdam — Base contracts (ERC-4337 account abstraction)
// Target: Base mainnet (8453) + Base Sepolia (84532)
// Proof system: optimistic rollup (OP-stack) with Azul dual-proof (TEE+ZK)
// AA: ERC-4337 EntryPoint per generation (scripts/lib/entryPoint.ts): v0.7 for
// the first Base Sepolia generation and zkp-test-1, v0.9 from decision 0114 on
// ──────────────────────────────────────────────────────────────────────────────

// Hardhat/Anvil account #0: a publicly known key, fine for local and testnet
// use only.
const PUBLIC_DEV_KEY =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const PRIVATE_KEY = process.env.DEPLOYER_PRIVATE_KEY || PUBLIC_DEV_KEY;

// Base mainnet signs only with a Ledger (decision 0080, 9; decision 0017): the
// `base` and `baseFork` networks take no private key, whatever .env holds, and
// list LEDGER_ADDRESS through the Hardhat Ledger plugin. The scripts' guards
// (scripts/lib/chain.ts) check the chain id the node reports, so a fork dry run
// runs them too.
//
// The one departure is the M2 dev-key exception (scripts/lib/devKeyException.ts;
// workspace docs/runbooks/mainnet-deploys.md): `baseDevTest` carries
// DEPLOYER_PRIVATE_KEY only when MAINNET_DEV_KEY_EXCEPTION=zkp-test-1 and
// GENERATION=zkp-test-1 are set and the key is the CofferdamDev wallet's
// (0x2c8A…6AB2). Temporary, MVP only, never production.
const DEV_KEY_ACCOUNTS = devKeyAccounts(process.env, computeAddress);
// A Ledger network says `accounts: 'remote'`, never `[]`, and the live ones take
// LEDGER_ADDRESS's account only (scripts/lib/ledgerOnly.ts says why).
const LEDGER_ACCOUNTS = process.env.LEDGER_ADDRESS?.trim() ? [process.env.LEDGER_ADDRESS.trim()] : [];
const BASE_RPC_URL = process.env.BASE_RPC_URL || 'https://mainnet.base.org';

// `BASE_FORK=1` turns the in-process network into a fork of Base mainnet that
// keeps chain id 8453 (test/fork/, `yarn test:fork`); BASE_FORK_BLOCK pins
// the block. Off by default, so `yarn test` never touches the network.
const BASE_FORK = process.env.BASE_FORK === '1';
const BASE_FORK_BLOCK = process.env.BASE_FORK_BLOCK?.trim() ? Number(process.env.BASE_FORK_BLOCK) : undefined;
// `baseFork`'s port on 127.0.0.1, 8546 by default (`yarn node:start:base`);
// BASE_FORK_PORT moves it when another fork holds 8546. A port only: the
// network stays local, and the scripts ask the node itself whether it is a fork.
const BASE_FORK_PORT = process.env.BASE_FORK_PORT?.trim() || '8546';
if (!/^[0-9]{2,5}$/.test(BASE_FORK_PORT)) throw new Error(`hardhat.config.ts: BASE_FORK_PORT is a port number; got ${BASE_FORK_PORT}`);
// `rehearsalFork`'s port on 127.0.0.1, 8545 by default (`yarn node:start`).
const REHEARSAL_FORK_PORT = process.env.REHEARSAL_FORK_PORT?.trim() || '8545';
if (!/^[0-9]{2,5}$/.test(REHEARSAL_FORK_PORT)) throw new Error(`hardhat.config.ts: REHEARSAL_FORK_PORT is a port number; got ${REHEARSAL_FORK_PORT}`);

// The escrows and company registries were the private submodule
// contracts/enterprise/ until workspace decision 0109 merged them into
// contracts/escrow/ and contracts/company/. A clone that had the submodule
// checked out keeps its directory after moving past the merge (git cannot
// remove a populated submodule), and Hardhat would compile both copies: every
// lookup by name then fails with HH701. Refuse to start until it is gone.
const STALE_ENTERPRISE = join(__dirname, 'contracts', 'enterprise');
if (existsSync(STALE_ENTERPRISE) && readdirSync(STALE_ENTERPRISE).length > 0) {
  throw new Error(
    'hardhat.config.ts: contracts/enterprise/ is the old enterprise submodule\'s checkout; its contracts now live in ' +
      'contracts/escrow/ and contracts/company/ (workspace decision 0109). Check it holds nothing of yours ' +
      '(git -C contracts/enterprise status), then remove the directory: rm -rf contracts/enterprise ' +
      '(keep .git/modules/contracts/enterprise until enterprise-contracts is pushed and archived)',
  );
}

const config: HardhatUserConfig = {
  defaultNetwork: 'hardhat',

  solidity: {
    version: '0.8.28',
    settings: {
      evmVersion: 'cancun',
      viaIR: true,
      optimizer: {
        enabled: true,
        runs: 200,
      },
    },
  },

  networks: {
    // Local anvil node (forks Base Sepolia by default — see package.json node:start)
    localhost: {
      url: 'http://127.0.0.1:8545',
      accounts: [PRIVATE_KEY],
    },

    // Standard hardhat in-memory node; with BASE_FORK=1 a fork of Base mainnet
    // on chain id 8453.
    hardhat: BASE_FORK
      ? {
          chainId: 8453,
          forking: { url: BASE_RPC_URL, blockNumber: BASE_FORK_BLOCK },
          // EDR needs a hardfork history to fork a chain it does not know.
          chains: { 8453: { hardforkHistory: { prague: 0 } } },
        }
      : {
          chainId: 31337,
        },

    // A local fork of Base mainnet that keeps chain id 8453 (`yarn
    // node:start:base`), for deploy dry runs: anvil's unlocked accounts, or the
    // Ledger with LEDGER_ADDRESS for the Ledger dry run.
    baseFork: {
      url: `http://127.0.0.1:${BASE_FORK_PORT}`,
      chainId: 8453,
      // A fork fetches the state it lacks from the forked RPC: the first proof
      // verification on a fresh fork outlasts Hardhat's 20 s HTTP default
      // (2026-11-17: two proofs read, then lost to a headers timeout).
      timeout: 600_000,
      accounts: 'remote',
      ledgerAccounts: LEDGER_ACCOUNTS,
    },

    // Base Sepolia testnet
    baseSepolia: {
      url: process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org',
      chainId: 84532,
      accounts: [PRIVATE_KEY],
    },

    // The Base Sepolia rehearsal (scripts/lib/rehearsal.ts): the Ledger only,
    // never a private key, and its own deployments file per GENERATION
    // (rehearsal-<name>). `baseSepolia` above stays the live testnet's.
    baseSepoliaRehearsal: {
      url: process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org',
      chainId: 84532,
      accounts: 'remote',
      ledgerAccounts: LEDGER_ACCOUNTS,
    },

    // A local fork of Base Sepolia (`yarn node:start`), for the rehearsal's dry
    // run: anvil's unlocked accounts, or the Ledger with LEDGER_ADDRESS.
    rehearsalFork: {
      url: `http://127.0.0.1:${REHEARSAL_FORK_PORT}`,
      chainId: 84532,
      timeout: 600_000,
      accounts: 'remote',
      ledgerAccounts: LEDGER_ACCOUNTS,
    },

    // Base mainnet: the Ledger only, never a private key.
    base: {
      url: BASE_RPC_URL,
      chainId: 8453,
      accounts: 'remote',
      ledgerAccounts: LEDGER_ACCOUNTS,
    },

    // Base mainnet under the M2 dev-key exception only: the CofferdamDev hot
    // wallet deploys the test generation zkp-test-1, nothing else. No key
    // unless the exception holds (above); the scripts check the signer and the
    // generation again (scripts/lib/chain.ts).
    baseDevTest: {
      url: BASE_RPC_URL,
      chainId: 8453,
      accounts: DEV_KEY_ACCOUNTS,
    },
  },

  paths: {
    sources: './contracts',
    tests: './test',
    cache: './cache',
    artifacts: './artifacts',
  },

  // Basescan verification through Etherscan's v2 API: one Etherscan.io key for
  // every chain (hardhat-verify uses v2 only when apiKey is a single string; its
  // built-in Base and Base Sepolia entries carry the chain ids). The per-chain
  // keys and api.basescan.org endpoints of the v1 API are retired.
  etherscan: {
    apiKey: process.env.ETHERSCAN_API_KEY || process.env.BASESCAN_API_KEY || '',
  },
};

// No network that reaches chain 8453 may carry private keys, whatever is
// added later, except `baseDevTest` under the dev-key exception. The
// in-process fork is exempt: it is local by construction.
assertNoMainnetKeys(config.networks as Parameters<typeof assertNoMainnetKeys>[0]);

// A public RPC's empty answer to a read (HH110) is asked again rather than
// stopping a script after its transaction went out (scripts/lib/rpcRetry.ts).
// Sends are never repeated. The in-process network has no RPC to retry.
extendProvider(async (provider, _config, network) =>
  // The cast: Hardhat's ProviderWrapper types listeners() as Function[], its
  // EIP1193Provider as (...args) => void; the object is the same.
  network === 'hardhat' ? provider : (new RetryEmptyReadsProvider(provider) as unknown as typeof provider),
);

// Outside the Ledger plugin: on the live Ledger networks the only account is LEDGER_ADDRESS.
extendProvider(async (provider, resolved, network) =>
  LEDGER_ONLY_NETWORKS.includes(network)
    ? (new LedgerOnlyProvider(provider, network, resolved.networks[network].ledgerAccounts ?? []) as unknown as typeof provider)
    : provider,
);

export default config;
