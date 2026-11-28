import { expect } from 'chai';
import { Wallet } from 'ethers';

import { DEV_KEY_EXCEPTION } from '../scripts/lib/devKeyException';
import {
  BASE_MAINNET_USDC,
  PODS_PBRL_BASE_SEPOLIA,
  demoRoleKey,
  escrowFactoryOwner,
  mainnetEscrowEnvRefusal,
  mainnetEscrowTokens,
  mainnetTokenRefusal,
  offMainnetEscrowEnvRefusal,
  recordedSafeRefusal,
} from '../scripts/lib/escrowFactory';

// deploy-escrow.ts's guards (workspace decisions 0100 question 7 and 0101): the
// EscrowFactory's owner, the company Safe on chain 8453, its first token list
// there, and the demo's keys, which never reach chain 8453. Pure checks, no
// network and no enterprise submodule (CI runs this file).

const [A, B] = Array.from({ length: 2 }, () => Wallet.createRandom().address);
const BRS = Wallet.createRandom().address; // a stand-in: BRS's mainnet address is the founder's to give
const DEPLOYER = Wallet.createRandom().address;

describe('deploy-escrow.ts guards (scripts/lib/escrowFactory.ts)', function () {
  describe('the owner', function () {
    it('is required on chain 8453, with no default', function () {
      expect(() => escrowFactoryOwner({}, { mainnet: true, deployer: DEPLOYER })).to.throw(/REGISTRY_OWNER is required on Base mainnet/);
      expect(() => escrowFactoryOwner({ REGISTRY_OWNER: '  ' }, { mainnet: true, deployer: DEPLOYER })).to.throw(/required/);
      expect(escrowFactoryOwner({ REGISTRY_OWNER: A.toLowerCase() }, { mainnet: true, deployer: DEPLOYER })).to.equal(A);
    });

    it('defaults to the deployer off mainnet, so the Sepolia path is unchanged unless REGISTRY_OWNER is set', function () {
      expect(escrowFactoryOwner({}, { mainnet: false, deployer: DEPLOYER.toLowerCase() })).to.equal(DEPLOYER);
      expect(escrowFactoryOwner({ REGISTRY_OWNER: B }, { mainnet: false, deployer: DEPLOYER })).to.equal(B);
    });

    it('refuses a malformed, mis-checksummed or zero address', function () {
      expect(() => escrowFactoryOwner({ REGISTRY_OWNER: '0x1234' }, { mainnet: false, deployer: DEPLOYER })).to.throw(/not an address/);
      // USDC's address with one letter's case flipped: a mixed-case typo.
      const bad = BASE_MAINNET_USDC.replace('D4f71', 'D4F71');
      expect(() => escrowFactoryOwner({ REGISTRY_OWNER: bad }, { mainnet: true, deployer: DEPLOYER })).to.throw(/checksum/);
      expect(() => escrowFactoryOwner({ REGISTRY_OWNER: '0x' + '0'.repeat(40) }, { mainnet: true, deployer: DEPLOYER })).to.throw(/zero address/);
    });

    it("must be the generation's recorded CofferdamSafe on chain 8453", function () {
      expect(recordedSafeRefusal(A, A.toLowerCase())).to.equal(null);
      expect(recordedSafeRefusal(A, undefined)).to.match(/records no CofferdamSafe/);
      expect(recordedSafeRefusal(A, B)).to.match(/not the generation's recorded CofferdamSafe/);
    });
  });

  describe('the environment', function () {
    it('refuses the M2 dev-key exception and the mock-token switch on chain 8453', function () {
      expect(mainnetEscrowEnvRefusal({})).to.equal(null);
      expect(mainnetEscrowEnvRefusal({ [DEV_KEY_EXCEPTION.env]: DEV_KEY_EXCEPTION.generation, GENERATION: DEV_KEY_EXCEPTION.generation })).to.match(
        /through the Ledger only, never under the dev-key exception/,
      );
      expect(mainnetEscrowEnvRefusal({ [DEV_KEY_EXCEPTION.env]: 'anything' })).to.match(/dev-key exception/);
      expect(mainnetEscrowEnvRefusal({ NEW_MOCK_USDC: '1' })).to.match(/no mock token on Base mainnet/);
    });

    it('refuses ESCROW_TOKENS off mainnet rather than ignoring it', function () {
      expect(offMainnetEscrowEnvRefusal({})).to.equal(null);
      expect(offMainnetEscrowEnvRefusal({ ESCROW_TOKENS: BASE_MAINNET_USDC })).to.match(/Base mainnet only/);
    });
  });

  describe('the token list on chain 8453', function () {
    it('is required and starts with Base mainnet USDC', function () {
      expect(() => mainnetEscrowTokens(undefined)).to.throw(/ESCROW_TOKENS is required on Base mainnet/);
      expect(() => mainnetEscrowTokens(' ')).to.throw(/required/);
      expect(mainnetEscrowTokens(BASE_MAINNET_USDC.toLowerCase())).to.deep.equal([BASE_MAINNET_USDC]);
      expect(mainnetEscrowTokens(` ${BASE_MAINNET_USDC} , ${BRS.toLowerCase()} `)).to.deep.equal([BASE_MAINNET_USDC, BRS]);
      expect(() => mainnetEscrowTokens(`${BRS},${BASE_MAINNET_USDC}`)).to.throw(/must start with Base mainnet USDC/);
      expect(() => mainnetEscrowTokens(BRS)).to.throw(/must start with Base mainnet USDC/);
    });

    it("refuses a malformed entry, a token twice, the zero address, Sepolia's pBRL and the dev wallet", function () {
      expect(() => mainnetEscrowTokens(`${BASE_MAINNET_USDC},`)).to.throw(/entry 2: nothing is not an address/);
      expect(() => mainnetEscrowTokens(`${BASE_MAINNET_USDC},0x1234`)).to.throw(/entry 2: 0x1234 is not an address/);
      // USDC's checksum with one letter's case flipped.
      expect(() => mainnetEscrowTokens(BASE_MAINNET_USDC.replace('D4f71', 'D4F71'))).to.throw(/checksum/);
      expect(() => mainnetEscrowTokens(`${BASE_MAINNET_USDC},${BASE_MAINNET_USDC.toLowerCase()}`)).to.throw(/twice/);
      expect(() => mainnetEscrowTokens(`${BASE_MAINNET_USDC},0x${'0'.repeat(40)}`)).to.throw(/zero address/);
      expect(() => mainnetEscrowTokens(`${BASE_MAINNET_USDC},${PODS_PBRL_BASE_SEPOLIA}`)).to.throw(/testnet token/);
      expect(() => mainnetEscrowTokens(`${BASE_MAINNET_USDC},${DEV_KEY_EXCEPTION.signer}`)).to.throw(/CofferdamDev wallet/);
    });

    it('checks each token on chain: code, decimals(), and USDC reading as USDC with 6 decimals', function () {
      expect(mainnetTokenRefusal(BASE_MAINNET_USDC, { code: '0x60', decimals: 6, symbol: 'USDC' })).to.equal(null);
      expect(mainnetTokenRefusal(BRS, { code: '0x60', decimals: 6, symbol: 'BRS' })).to.equal(null);
      expect(mainnetTokenRefusal(BRS, { code: '0x' })).to.match(/no contract/);
      expect(mainnetTokenRefusal(BRS, { code: '0x60' })).to.match(/does not answer decimals/);
      expect(mainnetTokenRefusal(BASE_MAINNET_USDC, { code: '0x60', decimals: 18, symbol: 'USDC' })).to.match(/not USDC with 6/);
      expect(mainnetTokenRefusal(BASE_MAINNET_USDC, { code: '0x60', decimals: 6, symbol: 'USDbC' })).to.match(/not USDC with 6/);
    });
  });

  describe("the demo's role keys", function () {
    it('are refused on chain 8453 and unchanged elsewhere', function () {
      expect(() => demoRoleKey('local-finance-1', 8453n)).to.throw(/never on Base mainnet/);
      // LocalChainDemo's derivation, pinned by the wallets it gives.
      expect(new Wallet(demoRoleKey('local-finance-1', 31337n)).address).to.equal('0xB79705159F5b1b1648D18454dd7148eD3360c3f6');
      expect(new Wallet(demoRoleKey('sepolia-recruiter-1', 84532n)).address).to.equal('0x15A413695f0Cf5aF183C9d1DC4E3bA02F75Adf90');
    });
  });
});
