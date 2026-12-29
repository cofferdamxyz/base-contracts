import { expect } from 'chai';
import { ethers, network } from 'hardhat';
import type { LogDescription } from 'ethers';

import { readSafe } from '../../scripts/lib/chain';
import { ENTRYPOINTS } from '../../scripts/lib/entryPoint';
import { OFFICIAL_USDC_BY_CHAIN, readOT2Manifest, type ForkOnlyNetwork } from '../../scripts/lib/ot2Deploy';

const EP = ENTRYPOINTS['v0.9'].address;
const USDC_BALANCE_SLOT = 9n;
const EP_ABI = [
  'function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address beneficiary)',
  'function getUserOpHash((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) op) view returns (bytes32)',
  'function getNonce(address sender, uint192 key) view returns (uint256)',
  'function balanceOf(address paymaster) view returns (uint256)',
  'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)',
];
const SAFE_ABI = [
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 nonce) view returns (bytes32)',
  'function approveHash(bytes32 hashToApprove)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
  'function nonce() view returns (uint256)',
];
const ERC20_ABI = ['function balanceOf(address) view returns (uint256)'];
const ANNOUNCER_ABI = [
  'event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)',
];
const pack128 = (hi: bigint, lo: bigint) => ethers.toBeHex((hi << 128n) | lo, 32);

describe('OT2 scripted fork deployment rehearsal with 2-of-3 Safe and real Circle USDC', function () {
  this.timeout(600_000);

  before(async function () {
    if (process.env.OT2_DEPLOY_REHEARSAL !== '1') this.skip();
    if (network.name !== 'rehearsalFork' || (await ethers.provider.getNetwork()).chainId !== 84532n) {
      throw new Error('OT2_DEPLOY_REHEARSAL requires a local Base Sepolia rehearsalFork');
    }
    if (!process.env.GENERATION?.trim()) {
      throw new Error('Set GENERATION to the deployed fork OT2 generation name');
    }
  });

  it('exercises 2-of-3 Safe controls and settles 50 + 25 = 75 real Circle USDC with canonical 57-byte announcement', async function () {
    const [deployer, secondOwner, , relayer, recipient] = await ethers.getSigners();
    const generation = process.env.GENERATION!.trim();
    const manifest = readOT2Manifest(network.name as ForkOnlyNetwork, generation);
    const desc = manifest.sdkGenerationDescriptor;

    expect(desc.token).to.equal(OFFICIAL_USDC_BY_CHAIN['84532']);
    expect(manifest.releaseVerdict).to.equal('BLOCK_DEPLOY');

    const safe = await readSafe(manifest.governance.ownerSafe);
    expect(safe?.threshold).to.equal(2n);
    expect(safe?.owners).to.have.length(3);

    const factory = await ethers.getContractAt('CofferdamOT2AccountFactory', desc.factory);
    const paymaster = await ethers.getContractAt('CofferdamOT2Paymaster', desc.paymaster);
    const entryPoint = new ethers.Contract(EP, EP_ABI, relayer);
    const usdc = new ethers.Contract(desc.token, ERC20_ABI, ethers.provider);
    const safeContract = new ethers.Contract(manifest.governance.ownerSafe, SAFE_ABI, relayer);

    const safeExec = async (target: string, value: bigint, data: string) => {
      const hash = await safeContract.getTransactionHash(
        target, value, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, await safeContract.nonce(),
      );
      for (const signer of [deployer, secondOwner]) {
        await (await (safeContract.connect(signer) as typeof safeContract).approveHash(hash)).wait();
      }
      const signatures = ethers.concat(
        [deployer.address, secondOwner.address]
          .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
          .map((owner) => ethers.concat([ethers.zeroPadValue(owner, 32), ethers.ZeroHash, '0x01'])),
      );
      await (await safeContract.execTransaction(
        target, value, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, signatures,
      )).wait();
    };

    // 1. 2-of-3 Safe pause/unpause & deposit funding
    await safeExec(desc.paymaster, 0n, paymaster.interface.encodeFunctionData('setPaused', [true]));
    expect(await paymaster.paused()).to.equal(true);
    await safeExec(desc.paymaster, 0n, paymaster.interface.encodeFunctionData('setPaused', [false]));
    expect(await paymaster.paused()).to.equal(false);

    await (await deployer.sendTransaction({ to: manifest.governance.ownerSafe, value: ethers.parseEther('0.02') })).wait();
    await safeExec(desc.paymaster, ethers.parseEther('0.02'), '0x');
    expect(await entryPoint.balanceOf(desc.paymaster)).to.equal(ethers.parseEther('0.02'));

    // 2. Fund two counterfactual OT2 clones with real Base Sepolia Circle USDC (50 + 50 USDC)
    const lead = ethers.Wallet.createRandom();
    const peer = ethers.Wallet.createRandom();
    const leadAddress: string = await factory.getFunction('getAddress')(lead.address);
    const peerAddress: string = await factory.getFunction('getAddress')(peer.address);
    expect(await ethers.provider.getCode(leadAddress)).to.equal('0x');
    expect(await ethers.provider.getCode(peerAddress)).to.equal('0x');

    const dealUsdc = async (who: string, amount: bigint) => {
      const slot = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [who, USDC_BALANCE_SLOT]));
      await ethers.provider.send('anvil_setStorageAt', [desc.token, slot, ethers.toBeHex(amount, 32)]);
    };
    await dealUsdc(leadAddress, 50_000_000n);
    await dealUsdc(peerAddress, 50_000_000n);
    expect(await usdc.balanceOf(leadAddress)).to.equal(50_000_000n);
    expect(await usdc.balanceOf(peerAddress)).to.equal(50_000_000n);

    // 3. Execute sponsored 50 + 25 = 75 real Circle USDC payment with canonical 57-byte Option A metadata
    const Account = await ethers.getContractFactory('CofferdamOT2Account');
    const total = 75_000_000n;
    const leadAmount = 50_000_000n;
    const peerAmount = 25_000_000n;
    const expiry = BigInt((await ethers.provider.getBlock('latest'))!.timestamp + 3600);
    const ephemeral = ethers.Wallet.createRandom().signingKey.compressedPublicKey;
    const metadata = ethers.solidityPacked(['uint8', 'bytes4', 'address', 'uint256'], [0x01, '0xa9059cbb', desc.token, total]);
    const fields = ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'address', 'uint256', 'uint256', 'uint48', 'tuple(address signer,uint256 amount)[]', 'bytes', 'bytes'],
      [desc.token, recipient.address, total, leadAmount, expiry, [[peer.address, peerAmount]], ephemeral, metadata],
    );
    const callData = ethers.concat([Account.interface.getFunction('executeUserOp')!.selector, fields]);
    const initCode = ethers.concat([desc.factory, factory.interface.encodeFunctionData('createAccount', [lead.address])]);
    const fee = ethers.parseUnits('0.05', 'gwei');
    const op = {
      sender: leadAddress,
      nonce: await entryPoint.getNonce(leadAddress, 0),
      initCode,
      callData,
      accountGasLimits: pack128(6_000_000n, 3_000_000n),
      preVerificationGas: 90_000n,
      gasFees: pack128(fee, fee),
      paymasterAndData: ethers.concat([desc.paymaster, ethers.toBeHex(150_000n, 16), ethers.toBeHex(0n, 16)]),
      signature: '0x',
    };
    const userOpHash: string = await entryPoint.getUserOpHash(op);
    const primary = lead.signingKey.sign(userOpHash);
    const peerSig = await peer.signTypedData(
      { name: 'Cofferdam Contribution', version: '1', chainId: 84532, verifyingContract: peerAddress },
      { Contribution: [
        { name: 'userOpHash', type: 'bytes32' },
        { name: 'lead', type: 'address' },
        { name: 'token', type: 'address' },
        { name: 'recipient', type: 'address' },
        { name: 'amount', type: 'uint256' },
      ] },
      { userOpHash, lead: leadAddress, token: desc.token, recipient: recipient.address, amount: peerAmount },
    );
    op.signature = ethers.concat(['0x02', primary.r, primary.s, ethers.toBeHex(primary.v, 1), peerSig]);

    const receipt = await (await entryPoint.handleOps([op], relayer.address, { gasLimit: 12_000_000n })).wait();
    const epEvent = receipt!.logs
      .filter((l: { address: string }) => l.address.toLowerCase() === EP.toLowerCase())
      .map((l: { topics: string[]; data: string }) => entryPoint.interface.parseLog(l))
      .find((l: LogDescription | null) => l?.name === 'UserOperationEvent');
    expect(epEvent?.args.success).to.equal(true);
    expect(epEvent?.args.paymaster).to.equal(desc.paymaster);

    expect(await usdc.balanceOf(leadAddress)).to.equal(0n);
    expect(await usdc.balanceOf(peerAddress)).to.equal(25_000_000n);
    expect(await usdc.balanceOf(recipient.address)).to.equal(75_000_000n);
    expect(await paymaster.isOT2Account(leadAddress)).to.equal(true);
    expect(await paymaster.isOT2Account(peerAddress)).to.equal(true);

    const announcerIface = new ethers.Interface(ANNOUNCER_ABI);
    const announcements = receipt!.logs
      .filter((l: { address: string }) => l.address.toLowerCase() === desc.announcer.toLowerCase())
      .map((l: { topics: string[]; data: string }) => announcerIface.parseLog(l))
      .filter((l: LogDescription | null): l is LogDescription => l !== null);
    expect(announcements).to.have.length(1);
    expect(announcements[0]!.args.stealthAddress).to.equal(recipient.address);
    expect(announcements[0]!.args.metadata.toLowerCase()).to.equal(metadata.toLowerCase());
    console.log(`OT2 real Circle USDC 50+25=75 sponsored gas: ${receipt!.gasUsed}`);
  });
});
