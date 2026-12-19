import { expect } from 'chai';
import { ethers, network } from 'hardhat';

import { packSig, permission, sessionKey, userOp } from '../helpers/keys';

// Run against a pinned local Base Sepolia fork. The historical escrow and
// MockUSDC addresses come from deployments/baseSepolia.json; only the fork
// receives the new factory, escrow and account transactions.
const HISTORICAL_SPOT = '0x7aDB70d319262fF4660163a62868aaBa0050475f';
const MOCK_USDC = '0x8c05Df95F91De2D70e0436B774fc9D1f86FF1f51';

describe('escrow code-hash grants across generations on a Base Sepolia fork', function () {
  this.timeout(600_000);

  before(async function () {
    if (network.name !== 'rehearsalFork' || (await ethers.provider.getNetwork()).chainId !== 84532n) this.skip();
  });

  it('isolates historical and new factory escrow code-hash grants', async function () {
    const [owner, entryPoint, funder, recruiter, witness, arbiter, worker] = await ethers.getSigners();
    const historicalCode = await ethers.provider.getCode(HISTORICAL_SPOT);
    expect(historicalCode).to.not.equal('0x');
    const historicalHash = ethers.keccak256(historicalCode);

    const factory = await (await ethers.getContractFactory('EscrowFactory')).deploy(owner.address, [owner.address], [MOCK_USDC]);
    const policy = {
      funder: funder.address, recruiter: recruiter.address, workerNullifier: ethers.ZeroHash,
      checkInTimeout: 3600, checkOutTimeout: 86_400, witness: witness.address, arbiter: arbiter.address,
      killFeeBps: 1000, amount: 1_000_000n, termsHash: ethers.ZeroHash, jobStartTime: 0, disputeWindow: 86_400,
    };
    const salt = ethers.id('oz57-grant-review');
    const escrowAddress = await factory.predictSpotEscrowAddress(MOCK_USDC, policy, salt);
    await (await factory.createSpotEscrow(MOCK_USDC, policy, salt)).wait();
    const freshCode = await ethers.provider.getCode(escrowAddress);
    expect(freshCode).to.not.equal('0x');
    const freshHash = ethers.keccak256(freshCode);
    expect(freshHash).to.not.equal(historicalHash);
    if (process.env.OZ_MEASURE === '1') {
      console.log(`escrow hashes: historical ${historicalHash}, fresh ${freshHash}, freshBytes ${ethers.dataLength(freshCode)}`);
    }

    const module = await (await ethers.getContractFactory('SessionKeyAuthority')).deploy();
    const registry = await (await ethers.getContractFactory('CofferdamModuleRegistry')).deploy(owner.address, [await module.getAddress()]);
    const ceremony = await (await ethers.getContractFactory('CofferdamCeremonyAttesterRegistry')).deploy(owner.address, []);
    const key = sessionKey();
    const selector = (await ethers.getContractFactory('CofferdamSpotEscrow')).interface.getFunction('checkIn')!.selector;
    const checkIn = new ethers.Interface(['function checkIn(address)']).encodeFunctionData('checkIn', [worker.address]);
    const Account = await ethers.getContractFactory('CofferdamAccount4337');
    const validate = async (hash: string, target: string) => {
      const account = await Account.deploy(
        entryPoint.address, registry, ceremony, worker.address, 0, 600, module, key.config,
        permission([], { code: [[hash, selector]] }),
      );
      const addr = await account.getAddress();
      const digest = ethers.id('escrow-grant-review');
      const callData = Account.interface.encodeFunctionData('execute', [target, 0, checkIn]);
      const op = userOp(addr, callData, packSig(0, key.sign(addr, digest)));
      return account.connect(entryPoint).getFunction('validateUserOp').staticCall(op, digest, 0);
    };
    expect(await validate(historicalHash, HISTORICAL_SPOT)).to.equal(0n);
    await expect(validate(historicalHash, escrowAddress)).to.be.revertedWithCustomError(Account, 'CallNotPermitted');
    expect(await validate(freshHash, escrowAddress)).to.equal(0n);
    await expect(validate(freshHash, HISTORICAL_SPOT)).to.be.revertedWithCustomError(Account, 'CallNotPermitted');
  });

  it('pins Payroll CREATE2 creation code and scopes its hash grant to the deployed runtime', async function () {
    const [owner, entryPoint, funder, worker, other] = await ethers.getSigners();
    const factory = await (await ethers.getContractFactory('EscrowFactory')).deploy(owner.address, [owner.address], [MOCK_USDC]);
    const policy = {
      worker: worker.address, workerRole: ethers.id('worker'), managerRole: ethers.ZeroHash,
      payPeriodStart: 1, payPeriodEnd: 2, releaseDelay: 1, disputeWindow: 86_400, managerApproval: false,
    };
    const salt = ethers.id('oz57-payroll-grant-review');
    const orgRoot = ethers.id('org');
    const Payroll = await ethers.getContractFactory('CofferdamPayrollEscrow');
    const initCode = ethers.concat([Payroll.bytecode, Payroll.interface.encodeDeploy([MOCK_USDC, funder.address, orgRoot, policy])]);
    const expected = ethers.getCreate2Address(await factory.getAddress(), salt, ethers.keccak256(initCode));
    await expect(factory.createPayrollEscrow(MOCK_USDC, funder.address, orgRoot, policy, salt))
      .to.emit(factory, 'PayrollEscrowCreated').withArgs(expected, funder.address, MOCK_USDC, policy.workerRole, policy.payPeriodEnd);
    const runtime = await ethers.provider.getCode(expected);
    expect(runtime).to.not.equal('0x');
    const hash = ethers.keccak256(runtime);
    if (process.env.OZ_MEASURE === '1') console.log(`payroll: initHash ${ethers.keccak256(initCode)}, runtimeHash ${hash}, address ${expected}`);

    const module = await (await ethers.getContractFactory('SessionKeyAuthority')).deploy();
    const registry = await (await ethers.getContractFactory('CofferdamModuleRegistry')).deploy(owner.address, [await module.getAddress()]);
    const ceremony = await (await ethers.getContractFactory('CofferdamCeremonyAttesterRegistry')).deploy(owner.address, []);
    const Account = await ethers.getContractFactory('CofferdamAccount4337');
    const key = sessionKey();
    const claim = Payroll.interface.encodeFunctionData('claim', [[]]);
    const selector = Payroll.interface.getFunction('claim')!.selector;
    const account = await Account.deploy(
      entryPoint.address, registry, ceremony, other.address, 0, 600, module, key.config,
      permission([], { code: [[hash, selector]] }),
    );
    const sender = await account.getAddress();
    const digest = ethers.id('payroll-grant');
    const opFor = (to: string, data: string) => userOp(
      sender, Account.interface.encodeFunctionData('execute', [to, 0, data]),
      packSig(0, key.sign(sender, digest)),
    );
    expect(await account.connect(entryPoint).getFunction('validateUserOp').staticCall(opFor(expected, claim), digest, 0)).to.equal(0n);
    await expect(account.connect(entryPoint).getFunction('validateUserOp').staticCall(
      opFor(other.address, claim), digest, 0,
    )).to.be.revertedWithCustomError(Account, 'CallNotPermitted');
    await expect(account.connect(entryPoint).getFunction('validateUserOp').staticCall(
      opFor(expected, Payroll.interface.encodeFunctionData('dispute', [ethers.id('reason')])), digest, 0,
    )).to.be.revertedWithCustomError(Account, 'CallNotPermitted');
  });
});
