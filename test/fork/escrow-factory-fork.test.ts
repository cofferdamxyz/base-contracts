import { expect } from 'chai';
import { ethers, network } from 'hardhat';
import type { Signer } from 'ethers';

import { refuseMainnet } from '../../scripts/lib/chain';
import { SAFE_V141 } from '../../scripts/lib/devKeyException';
import { BASE_MAINNET_USDC, demoRoleKey, mainnetEscrowTokens, mainnetTokenRefusal } from '../../scripts/lib/escrowFactory';
import { deployOwnedEscrowFactory } from '../../scripts/lib/escrowFactoryDeploy';

// deploy-escrow.ts's mainnet path on a fork of Base mainnet that keeps chain id
// 8453 (the real Safe v1.4.1 and Base USDC): EscrowFactory deployed by the
// deployer, handed in the same run to a 2-of-3 Safe made from three local
// accounts (the deployer among them, as the Ledger is), `owner()` read back,
// and the Safe administering it with two owners' approvals. Owners the company
// Safe check refuses are refused before anything is deployed.
//
//   BASE_FORK=1 npx hardhat test test/fork/escrow-factory-fork.test.ts   (yarn test:fork:escrow)
//
// Nothing reaches Base mainnet: the in-process network forks it locally. No key
// is written anywhere; the signers are Hardhat's local accounts. Needs the
// enterprise submodule (EscrowFactory).

const FACTORY_ABI = ['function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)'];
const SAFE_ABI = [
  'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
  'function approveHash(bytes32 hashToApprove)',
  'function nonce() view returns (uint256)',
];

async function rejects(p: Promise<unknown>, re: RegExp): Promise<void> {
  let message = '';
  try {
    await p;
  } catch (e) {
    message = (e as Error).message || 'rejected';
  }
  expect(message, 'expected a refusal').to.match(re);
}

describe('EscrowFactory handed to a 2-of-3 Safe on a fork of Base mainnet (chain 8453)', function () {
  this.timeout(600_000);

  before(async function () {
    if ((await ethers.provider.getNetwork()).chainId !== 8453n) this.skip();
    await network.provider.send('hardhat_mine', ['0x1']);
  });

  async function createSafe(owners: string[], threshold: number): Promise<string> {
    const [deployer] = await ethers.getSigners();
    const init = new ethers.Interface(SAFE_ABI).encodeFunctionData('setup', [
      owners, threshold, ethers.ZeroAddress, '0x', SAFE_V141.fallbackHandler, ethers.ZeroAddress, 0, ethers.ZeroAddress,
    ]);
    const factory = new ethers.Contract(SAFE_V141.proxyFactory, FACTORY_ABI, deployer);
    const saltNonce = BigInt(ethers.id(`cofferdam-escrow-factory-fork:${ethers.hexlify(ethers.randomBytes(8))}`));
    const predicted: string = await factory.createProxyWithNonce.staticCall(SAFE_V141.singletonL2, init, saltNonce);
    await (await factory.createProxyWithNonce(SAFE_V141.singletonL2, init, saltNonce)).wait();
    return predicted;
  }

  /** One Safe call, approved on chain by `approvers` (approveHash), executed by an outsider. */
  async function safeExec(safe: string, to: string, data: string, approvers: Signer[], executor: Signer) {
    const s = new ethers.Contract(safe, SAFE_ABI, executor);
    const nonce: bigint = await s.nonce();
    const hash: string = await s.getTransactionHash(to, 0, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, nonce);
    const owners: string[] = [];
    for (const a of approvers) {
      await (await (s.connect(a) as typeof s).approveHash(hash)).wait();
      owners.push((await a.getAddress()).toLowerCase());
    }
    // Pre-validated signatures (v = 1), sorted by owner.
    const signatures = ethers.concat(owners.sort().map((o) => ethers.concat([ethers.zeroPadValue(o, 32), ethers.ZeroHash, '0x01'])));
    return (await s.execTransaction(to, 0, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, signatures)).wait();
  }

  it('deploys the factory, transfers it to the company Safe in the same run and reads owner() back', async function () {
    const [deployer, ownerB, ownerC, outsider, creator] = await ethers.getSigners();
    const safe = await createSafe([deployer.address, ownerB.address, ownerC.address], 2);
    const tokens = mainnetEscrowTokens(BASE_MAINNET_USDC);
    const usdc = new ethers.Contract(BASE_MAINNET_USDC, ['function decimals() view returns (uint8)', 'function symbol() view returns (string)'], ethers.provider);
    expect(
      mainnetTokenRefusal(BASE_MAINNET_USDC, { code: await ethers.provider.getCode(BASE_MAINNET_USDC), decimals: Number(await usdc.decimals()), symbol: await usdc.symbol() }),
    ).to.equal(null);

    const result = await deployOwnedEscrowFactory({ deployer, owner: safe, tokens, recordedSafe: safe, log: () => {} });
    expect(result.owner).to.equal(safe);
    expect(result.transferTx).to.match(/^0x[0-9a-f]{64}$/);
    const factory = await ethers.getContractAt('EscrowFactory', result.factory);
    expect(await factory.owner()).to.equal(safe);
    expect(await factory.allowedTokens(BASE_MAINNET_USDC)).to.equal(true);
    // The constructor's authorization of the deployer survives the transfer.
    expect(result.deployerAuthorized).to.equal(true);
    expect(await factory.authorizedCallers(deployer.address)).to.equal(true);

    // The deployer (one of the Safe's owners) no longer administers it alone.
    await rejects((factory.connect(deployer) as typeof factory).transferOwnership(deployer.address), /Only owner/);
    await rejects((factory.connect(deployer) as typeof factory).authorize(outsider.address), /Only owner/);

    // One owner's approval does not execute; two do: the plane's creator
    // authorized and the deployer revoked, each by the Safe.
    await rejects(safeExec(safe, result.factory, factory.interface.encodeFunctionData('authorize', [creator.address]), [ownerB], outsider), /GS0/);
    await safeExec(safe, result.factory, factory.interface.encodeFunctionData('authorize', [creator.address]), [ownerB, deployer], outsider);
    expect(await factory.authorizedCallers(creator.address)).to.equal(true);
    await safeExec(safe, result.factory, factory.interface.encodeFunctionData('revoke', [deployer.address]), [ownerC, ownerB], outsider);
    expect(await factory.authorizedCallers(deployer.address)).to.equal(false);
    expect(await factory.owner()).to.equal(safe);
  });

  it('refuses, before anything is deployed, an owner that is not the company Safe', async function () {
    const [deployer, ownerB, ownerC, ownerD] = await ethers.getSigners();
    const tokens = [BASE_MAINNET_USDC];
    const good = await createSafe([deployer.address, ownerB.address, ownerC.address], 2);
    const single = await createSafe([deployer.address], 1);
    const withoutDeployer = await createSafe([ownerB.address, ownerC.address, ownerD.address], 2);
    const nonce = await ethers.provider.getTransactionCount(deployer.address);
    const deploy = (owner: string, recordedSafe?: string) => deployOwnedEscrowFactory({ deployer, owner, tokens, recordedSafe, log: () => {} });

    await rejects(deploy(ownerB.address, ownerB.address), /not a Safe on this chain/);
    await rejects(deploy(single, single), /has 1 owners/);
    await rejects(deploy(withoutDeployer, withoutDeployer), /does not list the deployer/);
    await rejects(deploy(good, withoutDeployer), /not the generation's recorded CofferdamSafe/);
    expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce);
  });

  it('runs none of the demo on chain 8453: no mock token, no demo keys', async function () {
    await rejects(refuseMainnet('deploy-escrow.ts (MockUSDC and demo wallets)'), /never deploys to Base mainnet/);
    const chainId = (await ethers.provider.getNetwork()).chainId;
    expect(() => demoRoleKey('local-finance-1', chainId)).to.throw(/never on Base mainnet/);
  });
});
