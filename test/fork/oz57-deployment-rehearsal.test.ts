import { expect } from 'chai';
import { ethers, network } from 'hardhat';

import { accountCodeFingerprint } from '../../scripts/lib/paymaster';
import { readDeployments } from '../../scripts/lib/deployments';
import { ENTRYPOINTS, SENDER_CREATOR_V09, entryPointRefusal } from '../../scripts/lib/entryPoint';
import { readSafe } from '../../scripts/lib/chain';
import { NO_PERMISSION, packSig, webauthnKey } from '../helpers/keys';

const EP_ABI = [
  'function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address beneficiary)',
  'function getUserOpHash((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) op) view returns (bytes32)',
  'function getNonce(address sender, uint192 key) view returns (uint256)',
  'function balanceOf(address paymaster) view returns (uint256)',
  'function senderCreator() view returns (address)',
  'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)',
];
const SAFE_ABI = [
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 nonce) view returns (bytes32)',
  'function approveHash(bytes32 hashToApprove)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
  'function nonce() view returns (uint256)',
];
const pack128 = (hi: bigint, lo: bigint) => ethers.toBeHex((hi << 128n) | lo, 32);

describe('5.7 scripted generation rehearsal (local Base Sepolia fork only)', function () {
  this.timeout(600_000);

  before(async function () {
    if (process.env.OZ57_REHEARSAL !== '1') this.skip();
    if (network.name !== 'rehearsalFork' || (await ethers.provider.getNetwork()).chainId !== 84532n ||
      process.env.GENERATION !== 'rehearsal-oz57-local-1') {
      throw new Error('OZ57_REHEARSAL requires the local Sepolia rehearsalFork and its named generation');
    }
  });

  it('reads the deployed pins and spends through its actual sponsored v0.9 factory/paymaster', async function () {
    const [deployer, secondOwner, , relayer] = await ethers.getSigners();
    const recorded = readDeployments(network.name, 84532n);
    const address = (name: string) => {
      const value = recorded[name]?.address;
      expect(value, `missing ${name} in the fork generation file`).to.be.a('string');
      return value!;
    };
    const factory = await ethers.getContractAt('CofferdamAccountFactory4337', address('CofferdamAccountFactory4337'));
    const paymaster = await ethers.getContractAt('CofferdamRelayPaymaster', address('CofferdamRelayPaymaster'));
    const safe = await readSafe(address('CofferdamSafe'));
    expect(safe?.threshold).to.equal(2n);
    expect(safe?.owners).to.have.length(3);
    const escrow = await ethers.getContractAt('EscrowFactory', address('EscrowFactory'));
    expect(await escrow.owner()).to.equal(address('CofferdamSafe'));
    expect(await escrow.pendingOwner()).to.equal(ethers.ZeroAddress);
    expect(await escrow.authorizedCallers(deployer.address)).to.equal(false);
    expect(await escrow.allowedTokens(address('MockUSDC'))).to.equal(true);
    for (const name of ['CofferdamModuleRegistry', 'CofferdamCeremonyAttesterRegistry', 'CofferdamIdentityRegistry']) {
      const c = await ethers.getContractAt(name, address(name));
      expect(await c.owner()).to.equal(address('CofferdamSafe'));
    }
    const module = address('WebAuthnPasskeyAuthority');
    const entryPointAddress = ENTRYPOINTS['v0.9'].address;
    expect(entryPointRefusal(ENTRYPOINTS['v0.9'], 84532n, await ethers.provider.getCode(entryPointAddress))).to.equal(null);
    expect(await factory.ENTRY_POINT()).to.equal(entryPointAddress);
    expect(await factory.MODULE_REGISTRY()).to.equal(address('CofferdamModuleRegistry'));
    expect(await factory.CEREMONY_ATTESTERS()).to.equal(address('CofferdamCeremonyAttesterRegistry'));
    expect(await factory.NULLIFIER_REGISTRY()).to.equal(address('CofferdamIdentityRegistry'));
    expect(await paymaster.ENTRY_POINT()).to.equal(entryPointAddress);
    expect(await paymaster.owner()).to.equal(address('CofferdamSafe'));
    expect(await paymaster.relayer()).to.equal(relayer.address);
    expect(await paymaster.paused()).to.equal(false);
    expect(await ethers.provider.getCode(relayer.address)).to.equal('0x');

    const fp = await accountCodeFingerprint(await factory.getAddress(), module);
    expect(await paymaster.ACCOUNT_CODE_HASH()).to.equal(fp.codeHash);
    expect(await paymaster.ACCOUNT_CODE_SIZE()).to.equal(BigInt(fp.codeSize));
    const Account = await ethers.getContractFactory('CofferdamAccount4337');
    expect(await factory.accountCreationCode()).to.equal(Account.bytecode);
    const entryPoint = new ethers.Contract(entryPointAddress, EP_ABI, relayer);
    expect(await entryPoint.senderCreator()).to.equal(SENDER_CREATOR_V09);

    const safeContract = new ethers.Contract(address('CofferdamSafe'), SAFE_ABI, relayer);
    const safeExec = async (target: string, value: bigint, data: string) => {
      const hash = await safeContract.getTransactionHash(
        target, value, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, await safeContract.nonce(),
      );
      for (const signer of [deployer, secondOwner]) {
        await (await (safeContract.connect(signer) as typeof safeContract).approveHash(hash)).wait();
      }
      const signatures = ethers.concat([deployer.address, secondOwner.address].sort((a, b) =>
        a.toLowerCase().localeCompare(b.toLowerCase())).map((owner) => ethers.concat([
        ethers.zeroPadValue(owner, 32), ethers.ZeroHash, '0x01',
      ])));
      await (await safeContract.execTransaction(
        target, value, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, signatures,
      )).wait();
    };
    await safeExec(await paymaster.getAddress(), 0n, paymaster.interface.encodeFunctionData('setPaused', [true]));
    expect(await paymaster.paused()).to.equal(true);
    await safeExec(await paymaster.getAddress(), 0n, paymaster.interface.encodeFunctionData('setPaused', [false]));
    expect(await paymaster.paused()).to.equal(false);
    await safeExec(await escrow.getAddress(), 0n, escrow.interface.encodeFunctionData('authorize', [relayer.address]));
    expect(await escrow.authorizedCallers(relayer.address)).to.equal(true);
    // Only a local fork gets this funding and Safe transfer.
    await (await deployer.sendTransaction({ to: address('CofferdamSafe'), value: ethers.parseEther('0.01') })).wait();
    await safeExec(await paymaster.getAddress(), ethers.parseEther('0.01'), '0x');
    expect(await entryPoint.balanceOf(await paymaster.getAddress())).to.be.greaterThan(0n);
    const key = webauthnKey();
    const salt = ethers.id('scripted-oz57-local-fork-smoke');
    const sender = await factory.getFunction('getAddress')(module, key.config, NO_PERMISSION, salt);
    const initCode = ethers.concat([await factory.getAddress(), factory.interface.encodeFunctionData('deployAccount', [
      module, key.config, NO_PERMISSION, salt,
    ])]);
    const counter = await (await ethers.getContractFactory('MockCounter')).deploy();
    const callData = Account.interface.encodeFunctionData('execute', [
      await counter.getAddress(), 0, counter.interface.encodeFunctionData('increment'),
    ]);
    const fee = ethers.parseUnits('0.05', 'gwei');
    const op = {
      sender, nonce: await entryPoint.getNonce(sender, 0), initCode, callData,
      accountGasLimits: pack128(6_000_000n, 300_000n),
      preVerificationGas: 60_000n,
      gasFees: pack128(fee, fee),
      paymasterAndData: ethers.concat([await paymaster.getAddress(), ethers.toBeHex(150_000n, 16), ethers.toBeHex(0n, 16)]),
      signature: '0x',
    };
    op.signature = packSig(0, key.sign(await entryPoint.getUserOpHash(op)));
    const receipt = await (await entryPoint.handleOps([op], relayer.address, { gasLimit: 10_000_000n })).wait();
    const event = receipt!.logs
      .filter((log: { address: string }) => log.address.toLowerCase() === entryPointAddress.toLowerCase())
      .map((log: { topics: string[]; data: string }) => entryPoint.interface.parseLog(log))
      .find((log: { name: string } | null) => log?.name === 'UserOperationEvent');
    expect(event?.args.sender).to.equal(sender);
    expect(event?.args.paymaster).to.equal(await paymaster.getAddress());
    expect(event?.args.success).to.equal(true);
    expect(await counter.value()).to.equal(1n);
    expect(await (await ethers.getContractAt('CofferdamAccount4337', sender)).ENTRY_POINT()).to.equal(entryPointAddress);
    if (process.env.OZ_MEASURE === '1') console.log(`scripted fork v0.9 first op gas ${receipt!.gasUsed}`);
  });
});
