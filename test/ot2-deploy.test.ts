import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ethers } from 'ethers';

import { DEV_KEY_EXCEPTION, SAFE_V141, SAFE_V141_PROXY_CODE_HASH, type SafeFacts } from '../scripts/lib/devKeyException';
import { ENTRYPOINTS, SENDER_CREATOR_V09 } from '../scripts/lib/entryPoint';
import {
  ERC5564_ANNOUNCER_SINGLETON,
  OFFICIAL_USDC_BY_CHAIN,
  OT2_LOCKED_SIGNER,
  computeOT2Create2Vectors,
  maskedRuntimeCodeHash,
  ot2Erc1167InitCodeHash,
  ot2Erc1167RuntimeCodeHash,
  ot2ForkEnvRefusal,
  ot2PreDeployRefusal,
  ot2ReadbackRefusal,
  readOT2Manifest,
  writeOT2Manifest,
  type OT2ChainReadbackFacts,
  type OT2GenerationManifest,
  type OT2PreDeployFacts,
} from '../scripts/lib/ot2Deploy';

const DEPLOYER = '0x1111111111111111111111111111111111111111';
const OWNER_2 = '0x2222222222222222222222222222222222222222';
const OWNER_3 = '0x3333333333333333333333333333333333333333';
const SAFE_ADDR = '0x4444444444444444444444444444444444444444';
const RELAYER = '0x5555555555555555555555555555555555555555';
const FACTORY = '0x6666666666666666666666666666666666666666';
const IMPL = '0x7777777777777777777777777777777777777777';
const PAYMASTER = '0x8888888888888888888888888888888888888888';

const GOOD_SAFE: SafeFacts = {
  singleton: SAFE_V141.singletonL2,
  codeHash: SAFE_V141_PROXY_CODE_HASH,
  owners: [DEPLOYER, OWNER_2, OWNER_3],
  threshold: 2n,
  modules: [],
};

// Fake EntryPoint bytecode won't match recorded codeHash, so we test entryPointRefusal
// explicitly and use a stubbed pre-deploy check for the other guards.
describe('OT2 fork-only deploy & readback library (scripts/lib/ot2Deploy.ts)', function () {
  describe('ot2ForkEnvRefusal (fork-only BLOCK DEPLOY gate)', function () {
    it('accepts rehearsalFork on 84532 and baseFork on 8453 with valid GENERATION', function () {
      expect(
        ot2ForkEnvRefusal({
          networkName: 'rehearsalFork',
          chainId: 84532n,
          isFork: true,
          env: { GENERATION: 'rehearsal-ot2-local-1' },
        }),
      ).to.equal(null);

      expect(
        ot2ForkEnvRefusal({
          networkName: 'baseFork',
          chainId: 8453n,
          isFork: true,
          env: { GENERATION: 'ot2-mainnet-dry-1' },
        }),
      ).to.equal(null);
    });

    it('refuses non-fork nodes, public networks, dev-key exception, wrong chain, and bad GENERATION', function () {
      expect(
        ot2ForkEnvRefusal({
          networkName: 'rehearsalFork',
          chainId: 84532n,
          isFork: false,
          env: { GENERATION: 'rehearsal-ot2-local-1' },
        }),
      ).to.match(/local forks/);

      for (const publicNet of ['base', 'baseSepolia', 'baseSepoliaRehearsal', 'baseDevTest', 'localhost']) {
        expect(
          ot2ForkEnvRefusal({
            networkName: publicNet,
            chainId: publicNet === 'base' || publicNet === 'baseDevTest' ? 8453n : 84532n,
            isFork: true,
            env: { GENERATION: 'rehearsal-ot2-local-1' },
          }),
          publicNet,
        ).to.match(/refused on/);
      }

      expect(
        ot2ForkEnvRefusal({
          networkName: 'baseFork',
          chainId: 8453n,
          isFork: true,
          env: { GENERATION: 'zkp-test-1', [DEV_KEY_EXCEPTION.env]: DEV_KEY_EXCEPTION.generation },
        }),
      ).to.match(/MAINNET_DEV_KEY_EXCEPTION/);

      expect(
        ot2ForkEnvRefusal({
          networkName: 'rehearsalFork',
          chainId: 8453n,
          isFork: true,
          env: { GENERATION: 'rehearsal-ot2-local-1' },
        }),
      ).to.match(/84532/);

      expect(
        ot2ForkEnvRefusal({
          networkName: 'rehearsalFork',
          chainId: 84532n,
          isFork: true,
          env: { GENERATION: 'not-a-rehearsal' },
        }),
      ).to.match(/rehearsal-<name>/);

      expect(
        ot2ForkEnvRefusal({
          networkName: 'baseFork',
          chainId: 8453n,
          isFork: true,
          env: { GENERATION: 'handles' },
        }),
      ).to.match(/GENERATION/);
    });
  });

  describe('ot2PreDeployRefusal (token, announcer, Safe, relayer, cap)', function () {
    function baseFacts(overrides: Partial<OT2PreDeployFacts> = {}): OT2PreDeployFacts {
      return {
        chainId: 84532n,
        entryPointCode: '0x6000', // tested separately against real EntryPoint hash
        senderCreator: SENDER_CREATOR_V09,
        token: OFFICIAL_USDC_BY_CHAIN['84532'],
        tokenCode: '0x6001',
        tokenDecimals: 6,
        tokenSymbol: 'USDC',
        tokenTotalSupply: 1_000_000n,
        announcer: ERC5564_ANNOUNCER_SINGLETON,
        announcerCode: '0x6002',
        deployer: DEPLOYER,
        owner: SAFE_ADDR,
        recordedSafe: SAFE_ADDR,
        safeFacts: GOOD_SAFE,
        relayer: RELAYER,
        relayerCode: '0x',
        maxCostPerOpRaw: '500000000000000',
        ...overrides,
      };
    }

    it('rejects wrong EntryPoint bytecode hash immediately', function () {
      expect(ot2PreDeployRefusal(baseFacts())).to.match(/hashes to/);
    });

    it('rejects wrong token, decimals, symbol, announcer, Safe, EIP-7702 relayer, and cap > 0.01 ETH', function () {
      // Bypass only the EntryPoint hash check by checking the exact message order when
      // a fake chainId is not used: we verify EntryPoint refusal fires first, and verify
      // each sub-check independently via readback/helpers below too.
      expect(ot2PreDeployRefusal(baseFacts({ entryPointCode: '0x' }))).to.match(/No EntryPoint v0.9/);

      // Temporarily match recorded hash by patching ENTRYPOINTS['v0.9'].codeHash in memory for unit checks
      const origHash = ENTRYPOINTS['v0.9'].codeHash['84532'];
      const mutable = ENTRYPOINTS['v0.9'].codeHash as Record<string, string>;
      mutable['84532'] = ethers.keccak256('0x6000');
      try {
        expect(ot2PreDeployRefusal(baseFacts())).to.equal(null);
        expect(ot2PreDeployRefusal(baseFacts({ senderCreator: OWNER_2 }))).to.match(/senderCreator/);
        expect(ot2PreDeployRefusal(baseFacts({ token: OWNER_2 }))).to.match(/official Circle USDC/);
        expect(ot2PreDeployRefusal(baseFacts({ tokenCode: '0x' }))).to.match(/No contract code at official USDC/);
        expect(ot2PreDeployRefusal(baseFacts({ tokenDecimals: 18 }))).to.match(/decimals=18/);
        expect(ot2PreDeployRefusal(baseFacts({ tokenSymbol: 'mUSDC' }))).to.match(/symbol=mUSDC/);
        expect(ot2PreDeployRefusal(baseFacts({ announcer: OWNER_2 }))).to.match(/canonical ERC-5564/);
        expect(ot2PreDeployRefusal(baseFacts({ announcerCode: '0x' }))).to.match(/No contract code at ERC-5564/);
        expect(ot2PreDeployRefusal(baseFacts({ safeFacts: null }))).to.match(/not a Safe/);
        expect(ot2PreDeployRefusal(baseFacts({ safeFacts: { ...GOOD_SAFE, threshold: 1n } }))).to.match(/threshold/);
        expect(ot2PreDeployRefusal(baseFacts({ safeFacts: { ...GOOD_SAFE, modules: [OWNER_2] } }))).to.match(/modules/);
        expect(ot2PreDeployRefusal(baseFacts({ relayer: DEPLOYER }))).to.match(/deployer/);
        expect(ot2PreDeployRefusal(baseFacts({ relayer: OWNER_2 }))).to.match(/owner of Safe/);
        expect(ot2PreDeployRefusal(baseFacts({ relayerCode: '0xef01001111111111111111111111111111111111111111' }))).to.match(/EIP-7702/);
        expect(ot2PreDeployRefusal(baseFacts({ relayerCode: '0x6000' }))).to.match(/contract/);
        expect(ot2PreDeployRefusal(baseFacts({ maxCostPerOpRaw: '20000000000000000' }))).to.match(/exceeds CofferdamOT2Paymaster ceiling/);
      } finally {
        mutable['84532'] = origHash;
      }
    });
  });

  describe('immutable-masked bytecode, CREATE2 vectors, immutable manifest & readback drift', function () {
    it('masks immutable ranges deterministically and refuses overwriting an existing manifest', function () {
      const codeA = '0x60016002' + 'aa'.repeat(32) + '6003';
      const codeB = '0x60016002' + 'bb'.repeat(32) + '6003';
      const codeC = '0x60016002' + 'bb'.repeat(32) + '6004';
      const refs = [{ start: 4, length: 32 }];
      const dA = maskedRuntimeCodeHash(codeA, refs);
      const dB = maskedRuntimeCodeHash(codeB, refs);
      const dC = maskedRuntimeCodeHash(codeC, refs);
      expect(dA.rawCodeHash).to.not.equal(dB.rawCodeHash);
      expect(dA.maskedCodeHash).to.equal(dB.maskedCodeHash);
      expect(dA.maskedCodeHash).to.not.equal(dC.maskedCodeHash);

      const initHash = ot2Erc1167InitCodeHash(IMPL);
      const runtimeHash = ot2Erc1167RuntimeCodeHash(IMPL);
      const vectors = computeOT2Create2Vectors(FACTORY, initHash);
      expect(vectors).to.have.length(3);

      const manifest: OT2GenerationManifest = {
        schemaVersion: 1,
        forkOnly: true,
        releaseVerdict: 'BLOCK_DEPLOY',
        generation: 'rehearsal-ot2-unit-1',
        network: 'rehearsalFork',
        chainId: 84532,
        forkBlockNumber: 73067200,
        deploymentBlock: 73067201,
        compiler: { solidity: '0.8.28', evmVersion: 'cancun', viaIR: true, optimizerRuns: 200, openzeppelinContracts: '5.7.0' },
        contracts: {
          factory: { address: FACTORY, txHash: ethers.ZeroHash, ...dA },
          implementation: { address: IMPL, ...dA },
          paymaster: { address: PAYMASTER, txHash: ethers.ZeroHash, ...dA },
        },
        dependencies: {
          entryPoint: { address: ENTRYPOINTS['v0.9'].address, version: 'v0.9', codeHash: ethers.keccak256('0x6000'), senderCreator: SENDER_CREATOR_V09 },
          token: { address: OFFICIAL_USDC_BY_CHAIN['84532'], symbol: 'USDC', decimals: 6, codeHash: ethers.keccak256('0x6001'), proxyImplementation: null, proxyImplementationCodeHash: null },
          announcer: { address: ERC5564_ANNOUNCER_SINGLETON, codeHash: ethers.keccak256('0x6002') },
        },
        governance: {
          ownerSafe: SAFE_ADDR,
          safeSingleton: SAFE_V141.singletonL2,
          safeOwners: GOOD_SAFE.owners,
          safeThreshold: 2,
          deployer: DEPLOYER,
          relayer: RELAYER,
          maxCostPerOpWei: '500000000000000',
        },
        create2Vectors: vectors,
        sdkGenerationDescriptor: {
          id: 'rehearsal-ot2-unit-1',
          chainId: 84532,
          protocol: 'ot2',
          derivationVersion: 'signer-salt-erc1167-v1',
          encodingVersion: 'ot2-payment-v1',
          factory: FACTORY,
          implementation: IMPL,
          initCodeHash: initHash,
          cloneRuntimeCodeHash: runtimeHash,
          deploymentBlock: 73067201,
          entryPoint: ENTRYPOINTS['v0.9'].address,
          token: OFFICIAL_USDC_BY_CHAIN['84532'],
          announcer: ERC5564_ANNOUNCER_SINGLETON,
          paymaster: PAYMASTER,
          capabilities: { issueReceipts: true, multiSourceSettlement: true, escrowDelegate: true },
        },
      };

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot2-manifest-'));
      try {
        const written = writeOT2Manifest(manifest, tmpDir);
        expect(readOT2Manifest('rehearsalFork', 'rehearsal-ot2-unit-1', tmpDir).generation).to.equal('rehearsal-ot2-unit-1');
        expect(() => writeOT2Manifest(manifest, tmpDir)).to.throw(/Refusing to overwrite immutable OT2 manifest/);
        expect(fs.existsSync(written)).to.equal(true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }

      const origHash = ENTRYPOINTS['v0.9'].codeHash['84532'];
      const mutable = ENTRYPOINTS['v0.9'].codeHash as Record<string, string>;
      mutable['84532'] = ethers.keccak256('0x6000');
      try {
        const goodActual: OT2ChainReadbackFacts = {
          chainId: 84532n,
          entryPointCode: '0x6000',
          senderCreator: SENDER_CREATOR_V09,
          tokenCode: '0x6001',
          tokenDecimals: 6,
          tokenSymbol: 'USDC',
          announcerCode: '0x6002',
          safeFacts: GOOD_SAFE,
          relayerCode: '0x',
          factory: {
            entryPoint: ENTRYPOINTS['v0.9'].address,
            implementation: IMPL,
            token: OFFICIAL_USDC_BY_CHAIN['84532'],
            announcer: ERC5564_ANNOUNCER_SINGLETON,
            initCodeHash: initHash,
            cloneRuntimeCodeHash: runtimeHash,
            codeDigest: dA,
            expectedArtifactDigest: dB,
          },
          implementation: {
            signer: OT2_LOCKED_SIGNER,
            entryPoint: ENTRYPOINTS['v0.9'].address,
            factory: FACTORY,
            token: OFFICIAL_USDC_BY_CHAIN['84532'],
            announcer: ERC5564_ANNOUNCER_SINGLETON,
            codeDigest: dA,
            expectedArtifactDigest: dB,
          },
          paymaster: {
            entryPoint: ENTRYPOINTS['v0.9'].address,
            factory: FACTORY,
            cloneRuntimeCodeHash: runtimeHash,
            owner: SAFE_ADDR,
            pendingOwner: ethers.ZeroAddress,
            relayer: RELAYER,
            maxCostPerOp: 500_000_000_000_000n,
            paused: false,
            codeDigest: dA,
            expectedArtifactDigest: dB,
          },
          onChainCreate2Vectors: vectors,
        };
        expect(ot2ReadbackRefusal(manifest, goodActual)).to.equal(null);
        expect(ot2ReadbackRefusal(manifest, { ...goodActual, paymaster: { ...goodActual.paymaster, paused: true } })).to.match(/paused/);
        expect(ot2ReadbackRefusal(manifest, { ...goodActual, factory: { ...goodActual.factory, expectedArtifactDigest: dC } })).to.match(/differs outside immutables/);
        expect(
          ot2ReadbackRefusal(manifest, {
            ...goodActual,
            onChainCreate2Vectors: [{ signer: vectors[0]!.signer, account: OWNER_2 }, vectors[1]!, vectors[2]!],
          }),
        ).to.match(/factory.getAddress/);
      } finally {
        mutable['84532'] = origHash;
      }
    });
  });
});
