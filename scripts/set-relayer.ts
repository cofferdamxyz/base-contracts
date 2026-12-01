import { ethers, network } from 'hardhat';
import { chainId } from './lib/chain';
import { readDeployments } from './lib/deployments';
import { refuseMainnetPaymaster } from './lib/paymaster';
import { setPaymasterRelayer } from './lib/setRelayer';

/**
 * Point Base Sepolia's `CofferdamPaymaster` at another relayer (decision 0071).
 * The production paymaster's is a Safe action: `SAFE_ACTION=paymaster-set-relayer`.
 *
 *   RELAYER_ADDRESS    the new relayer (required, funded, a plain EOA, not a registrar of the anchor)
 *   EXPECTED_RELAYER   the relayer set now (required; any other value on chain is refused)
 *   PAYMASTER          defaults to `CofferdamPaymaster` in deployments/<network>.json
 *   DRY_RUN=1          check and simulate, send nothing
 */
async function main() {
  await refuseMainnetPaymaster();
  const chain = await chainId();
  if (chain !== 84532n) throw new Error(`Base Sepolia only (84532); the node reports ${chain}`);
  const recorded = readDeployments(network.name, chain);
  const paymaster = process.env.PAYMASTER?.trim() || recorded.CofferdamPaymaster?.address;
  if (!paymaster || !ethers.isAddress(paymaster)) throw new Error('PAYMASTER is unset and the deployments file has no CofferdamPaymaster');
  const [signer] = await ethers.getSigners();
  await setPaymasterRelayer({
    signer,
    paymaster,
    expected: process.env.EXPECTED_RELAYER,
    relayer: process.env.RELAYER_ADDRESS,
    anchor: recorded.CofferdamHandleAnchor?.address,
    dryRun: process.env.DRY_RUN === '1',
  });
}

main().catch((error) => {
  // The message only: an ethers error can carry the whole request.
  console.error(error instanceof Error ? error.message : 'failed');
  process.exitCode = 1;
});
