import { ethers, network } from 'hardhat';
import { chainId } from './lib/chain';
import { readDeployments } from './lib/deployments';

/**
 * Authorize the plane's escrow creator on Base Sepolia's `EscrowFactory` (workspace decision 0087 question 23; the
 * plane's `POST /v1/jobs/escrow`, signed by `ESCROW_CREATOR_KEY`). Sent by the factory's owner, the deployer key in
 * `.env` on Sepolia. On Base mainnet the factory's owner is the Safe, which authorizes the creator by a Safe action
 * (decision 0080 P10), never this script.
 *
 *   CREATOR_ADDRESS   the creator's address (required: a plain EOA, the plane's hot key, never an owner or the Safe)
 *   FACTORY           defaults to `EscrowFactory` in deployments/<network>.json
 *   DRY_RUN=1         check and simulate, send nothing
 */
async function main() {
  const chain = await chainId();
  if (chain !== 84532n) throw new Error(`Base Sepolia only (84532); the node reports ${chain}`);
  const recorded = readDeployments(network.name, chain);
  const factoryAddress = process.env.FACTORY?.trim() || recorded.EscrowFactory?.address;
  if (!factoryAddress || !ethers.isAddress(factoryAddress)) throw new Error('FACTORY is unset and the deployments file has no EscrowFactory');
  const creator = process.env.CREATOR_ADDRESS?.trim();
  if (!creator || !ethers.isAddress(creator)) throw new Error('CREATOR_ADDRESS must be an address');
  if ((await ethers.provider.getCode(creator)) !== '0x') throw new Error('CREATOR_ADDRESS has code: the creator is a plain EOA');

  const [signer] = await ethers.getSigners();
  const factory = new ethers.Contract(
    factoryAddress,
    ['function owner() view returns (address)', 'function authorizedCallers(address) view returns (bool)', 'function authorize(address)'],
    signer,
  );
  const owner: string = await factory.owner();
  if (owner.toLowerCase() !== signer.address.toLowerCase()) {
    throw new Error(`the factory's owner is ${owner}, not this key (${signer.address})`);
  }
  if (creator.toLowerCase() === owner.toLowerCase()) throw new Error('the creator must not be the factory\'s owner');
  if (await factory.authorizedCallers(creator)) {
    console.log(`${creator} is already authorized on ${factoryAddress}; nothing sent.`);
    return;
  }
  const balance = await ethers.provider.getBalance(creator);
  console.log(`factory ${factoryAddress}, owner ${owner}`);
  console.log(`creator ${creator}, balance ${ethers.formatEther(balance)} ETH${balance === 0n ? ' (fund it: the creator pays each create\'s gas)' : ''}`);

  await factory.authorize.staticCall(creator);
  if (process.env.DRY_RUN === '1') {
    console.log('DRY_RUN: authorize simulates; nothing sent.');
    return;
  }
  const tx = await factory.authorize(creator);
  console.log(`authorize sent: ${tx.hash}`);
  await tx.wait();
  if (!(await factory.authorizedCallers(creator))) throw new Error('mined, but the creator does not read as authorized');
  console.log('authorized.');
}

main().catch((error) => {
  // The message only: an ethers error can carry the whole request.
  console.error(error instanceof Error ? error.message : 'failed');
  process.exitCode = 1;
});
