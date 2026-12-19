import { artifacts, ethers, network } from 'hardhat';

// Runs only on Hardhat's ephemeral chain. Never reads deployment credentials or broadcasts.
async function main() {
  if (network.name !== 'hardhat' || (await ethers.provider.getNetwork()).chainId !== 31337n) {
    throw new Error('The baseline measurement requires the in-memory hardhat network');
  }

  const [owner, relayer, entryPoint, recipient] = await ethers.getSigners();
  const signer = '0x1111111111111111111111111111111111111111';
  const names = ['CofferdamOneTimeAccount', 'CofferdamOneTimeAccountFactory', 'CofferdamRelayPaymaster'];
  const artifactsByName = Object.fromEntries(
    await Promise.all(
      names.map(async (name) => {
        const artifact = await artifacts.readArtifact(name);
        return [
          name,
          {
            source: artifact.sourceName,
            creationBytes: ethers.dataLength(artifact.bytecode),
            creationHash: ethers.keccak256(artifact.bytecode),
            abiHash: ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(artifact.abi))),
          },
        ] as const;
      }),
    ),
  );

  const Factory = await ethers.getContractFactory('CofferdamOneTimeAccountFactory');
  const factory = await Factory.deploy(entryPoint.address);
  const factoryReceipt = await factory.deploymentTransaction()!.wait();
  const factoryAddress = await factory.getAddress();
  const implementation = await factory.IMPLEMENTATION();
  const initCodeHash = await factory.INIT_CODE_HASH();
  const cloneRuntimeHash = await factory.CLONE_RUNTIME_CODE_HASH();
  const predicted = await factory.getFunction('getAddress')(signer);
  const independentlyPredicted = ethers.getCreate2Address(factoryAddress, ethers.zeroPadValue(signer, 32), initCodeHash);
  if (predicted !== independentlyPredicted) throw new Error('Factory and CREATE2 prediction differ');

  const accountTx = await factory.createAccount(signer);
  const accountReceipt = await accountTx.wait();
  const accountCode = await ethers.provider.getCode(predicted);
  if (ethers.dataLength(accountCode) !== 45 || ethers.keccak256(accountCode) !== cloneRuntimeHash) {
    throw new Error('Deployed clone does not match the pinned runtime');
  }
  const account = await ethers.getContractAt('CofferdamOneTimeAccount', predicted, entryPoint);
  const token = await (await ethers.getContractFactory('MockToken')).deploy('USD Coin', 'USDC', 6);
  await token.waitForDeployment();
  await (await token.mint(predicted, 100_000_000n)).wait();
  const tokenAddress = await token.getAddress();
  const transfer = token.interface.encodeFunctionData('transfer', [recipient.address, 25_000_000n]);
  const beforeSpend = await network.provider.send('evm_snapshot');
  const single = await (await account.execute(tokenAddress, 0n, transfer)).wait();
  if ((await token.balanceOf(recipient.address)) !== 25_000_000n) throw new Error('Single transfer was not received');
  if (!(await network.provider.send('evm_revert', [beforeSpend]))) throw new Error('Could not reset the transfer state');
  const batch = await (
    await account.executeBatch([tokenAddress, tokenAddress], [0n, 0n], [transfer, transfer])
  ).wait();
  if ((await token.balanceOf(recipient.address)) !== 50_000_000n) throw new Error('Batch transfers were not received');

  const Paymaster = await ethers.getContractFactory('CofferdamRelayPaymaster');
  const paymaster = await Paymaster.deploy(entryPoint.address, owner.address, relayer.address, 1n, cloneRuntimeHash, 45, []);
  const paymasterReceipt = await paymaster.deploymentTransaction()!.wait();

  const runtime = async (address: string) => {
    const code = await ethers.provider.getCode(address);
    return { bytes: ethers.dataLength(code), hash: ethers.keccak256(code) };
  };
  console.log(
    JSON.stringify(
      {
        chainId: 31337,
        artifact: artifactsByName,
        localRuntime: {
          factory: await runtime(factoryAddress),
          implementation: await runtime(implementation),
          paymaster: await runtime(await paymaster.getAddress()),
          clone: await runtime(predicted),
        },
        create2: { signer, factory: factoryAddress, implementation, initCodeHash, cloneRuntimeHash, predicted },
        gasUsed: {
          factoryDeployment: factoryReceipt!.gasUsed.toString(),
          createAccount: accountReceipt!.gasUsed.toString(),
          directSingleTransfer: single!.gasUsed.toString(),
          directTwoTransferBatch: batch!.gasUsed.toString(),
          paymasterDeployment: paymasterReceipt!.gasUsed.toString(),
        },
      },
      null,
      2,
    ),
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
