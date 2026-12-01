import { ethers } from 'ethers';
import { relayerRefusal } from './relayPaymaster';
import { relayerAnchorRefusal } from './safeProposal';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const PAYMASTER_ABI = [
  'function owner() view returns (address)',
  'function relayer() view returns (address)',
  'function ENTRY_POINT() view returns (address)',
  'function setRelayer(address newRelayer)',
];

/** What a relayer must hold: tens of sponsored ops on Base Sepolia, whose ops cost a few millionths of an ETH. */
export const MIN_RELAYER_BALANCE = ethers.parseEther('0.0005');

export type SetRelayerInput = {
  signer: ethers.Signer;
  paymaster: string;
  /** The relayer the caller believes is set now: a stale plan is refused, not applied. */
  expected: string | undefined;
  relayer: string | undefined;
  anchor: string | undefined;
  dryRun: boolean;
  log?: (line: string) => void;
  /** Between two reads of a block the RPC does not hold yet. */
  retryMs?: number;
};

function address(name: string, value: string | undefined): string {
  const v = value?.trim();
  if (!v || !ethers.isAddress(v)) throw new Error(`${name} must be an address; got ${v || 'nothing'}`);
  return ethers.getAddress(v);
}

/**
 * Point Base Sepolia's `CofferdamPaymaster` (decision 0071) at another relayer
 * and read it back. The owner signs. Every sponsored op from the old relayer
 * fails from that block and reverts if it is still in flight, so the plane
 * switches signers first and its last transaction from the old relayer mines;
 * until this runs, the new relayer's ops are refused before they are sent.
 */
export async function setPaymasterRelayer(input: SetRelayerInput): Promise<string | null> {
  const log = input.log ?? console.log;
  const provider = input.signer.provider;
  if (!provider) throw new Error('The signer has no provider');
  const expected = address('EXPECTED_RELAYER', input.expected);
  const relayer = address('RELAYER_ADDRESS', input.relayer);
  const signer = await input.signer.getAddress();
  if ((await provider.getCode(input.paymaster)) === '0x') throw new Error(`The paymaster ${input.paymaster} has no code`);
  const pm = new ethers.Contract(input.paymaster, PAYMASTER_ABI, input.signer);
  const [owner, current, entryPoint]: string[] = await Promise.all([pm.owner(), pm.relayer(), pm.ENTRY_POINT()]);
  if (!same(owner, signer)) throw new Error(`The signer ${signer} does not own the paymaster (owner ${owner})`);
  if (same(current, relayer)) throw new Error(`The relayer is ${relayer} already`);
  if (!same(current, expected)) throw new Error(`The relayer is ${current}, not EXPECTED_RELAYER ${expected}: read it again before changing it`);
  const refusal =
    relayerRefusal(relayer, { owner, deployer: signer, mainnet: false, code: await provider.getCode(relayer) }) ??
    (await relayerAnchorRefusal(provider, input.anchor, relayer));
  if (refusal) throw new Error(refusal);
  const balance = await provider.getBalance(relayer);
  if (balance < MIN_RELAYER_BALANCE) {
    throw new Error(`The relayer ${relayer} holds ${ethers.formatEther(balance)} ETH, under ${ethers.formatEther(MIN_RELAYER_BALANCE)}: it pays handleOps' gas first, so fund it before the switch`);
  }

  const ep = new ethers.Contract(entryPoint, ['function balanceOf(address) view returns (uint256)'], provider);
  log(`paymaster ${input.paymaster}: owner ${owner}, deposit ${ethers.formatEther(await ep.balanceOf(input.paymaster))} ETH`);
  log(`relayer ${current} -> ${relayer} (${ethers.formatEther(balance)} ETH)`);
  if (input.dryRun) {
    await pm.setRelayer.staticCall(relayer);
    log('DRY_RUN=1: simulated, nothing sent');
    return null;
  }
  const tx = await pm.setRelayer(relayer);
  log(`setRelayer ${tx.hash}`);
  const receipt = await tx.wait();
  // Read at the block the transaction mined in: a load-balanced RPC may answer from an older head.
  const after = await readRetrying(() => pm.relayer({ blockTag: receipt.blockNumber }), input.retryMs ?? 2000).catch(() => {
    throw new Error(`setRelayer ${tx.hash} mined in block ${receipt.blockNumber}, but it could not be read back: read relayer() before anything else`);
  });
  if (!same(after, relayer)) throw new Error(`The relayer reads ${after} at block ${receipt.blockNumber}, not ${relayer}`);
  log(`relayer reads ${after} at block ${receipt.blockNumber}`);
  return tx.hash;
}

/** A read retried: the RPC's node may not hold the transaction's block yet. */
export async function readRetrying<T>(read: () => Promise<T>, retryMs: number, attempts = 5): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}
