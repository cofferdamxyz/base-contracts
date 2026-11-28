import { ethers } from 'ethers';
import { select, input, confirm } from '@inquirer/prompts';
import { loadState, updateState, findEscrow, EscrowRecord } from '../lib/config';
import { ANVIL_WALLETS, PrefundedWallet, createSigner, findWalletByAddress } from '../lib/wallets';
import { getContract, getReadContract } from '../lib/artifacts';
import { printHeader, printKV, printSuccess, printWarn, printError, fmtAddr, fmtUsdc, printTable } from '../lib/format';
import { pickCompanyDomain } from './company';

// The spot escrow's lifecycle on a local Anvil node, each step signed by the
// role the contract checks (CofferdamSpotEscrow.sol, SPOT_ESCROW_RULES.md):
// the funder (the company's wallet), the recruiter, the witness, the arbiter
// and the awarded worker, all Anvil accounts.

const SPOT = 'enterprise/escrow/CofferdamSpotEscrow';

/** IEscrow.EscrowState, in order. */
const STATE_NAMES = ['Created', 'Funded', 'Active', 'Pending', 'Released', 'Disputed', 'Cancelled', 'Refunded', 'Void'];

/** The Anvil accounts that play each role by default (lib/wallets.ts). */
const DEFAULT_RECRUITER = ANVIL_WALLETS[2]; // hr
const DEFAULT_WITNESS = ANVIL_WALLETS[7]; // witness
const DEFAULT_ARBITER = ANVIL_WALLETS[8]; // arbitrator
const WORKERS = [ANVIL_WALLETS[4], ANVIL_WALLETS[5], ANVIL_WALLETS[6]];

export async function spotMenu(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const action = await select({
    message: '\nSpot escrow menu:',
    choices: [
      { name: '🔨 Create spot escrow', value: 'create' },
      { name: '💰 Fund escrow (funder)', value: 'fund' },
      { name: '🎯 Award a worker (recruiter)', value: 'award' },
      { name: '✅ Check the worker in (witness)', value: 'checkin' },
      { name: '🏁 Check the worker out and pay (witness)', value: 'checkout' },
      { name: '⏱️ Claim after the check-out timeout (anyone)', value: 'timeout' },
      { name: '⚖️ Dispute (party) or resolve (arbiter)', value: 'dispute' },
      { name: '❌ Cancel, refund or reclaim a no-show (funder)', value: 'cancel' },
      { name: '📋 List company escrows', value: 'list' },
      { name: '👁️ Escrow state inspector', value: 'inspect' },
      { name: '🔙 Back', value: 'back' },
    ],
  });

  if (action === 'back') return;

  switch (action) {
    case 'create': await createSpot(rpcUrl, wallet); break;
    case 'fund': await fundEscrow(rpcUrl); break;
    case 'award': await awardWorker(rpcUrl); break;
    case 'checkin': await checkIn(rpcUrl); break;
    case 'checkout': await checkOut(rpcUrl); break;
    case 'timeout': await claimAfterCheckoutTimeout(rpcUrl, wallet); break;
    case 'dispute': await disputeOrResolve(rpcUrl); break;
    case 'cancel': await cancelRefund(rpcUrl); break;
    case 'list': await listEscrows(); break;
    case 'inspect': await inspectEscrow(rpcUrl); break;
  }
}

// ── Create ────────────────────────────────────────────────────────────

async function createSpot(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  if (!state.escrowFactory || !state.usdcAddress) {
    printWarn('EscrowFactory or USDC not deployed.');
    return;
  }

  printHeader('Create Spot Escrow');

  const domain = await pickCompanyDomain(state);
  if (!domain) return;
  const company = state.companies[domain];

  // The funder is the company's registered wallet; the other roles default to
  // the Anvil accounts named for them. The contract refuses overlaps (the
  // arbiter is never the funder, recruiter or witness).
  const funderAddr = company.companyWallet;
  const recruiterAddr = await input({ message: 'Recruiter address:', default: DEFAULT_RECRUITER.address });
  const witnessAddr = await input({ message: 'Witness address (required):', default: DEFAULT_WITNESS.address });
  const arbiterAddr = await input({ message: 'Arbiter address (required, neutral):', default: DEFAULT_ARBITER.address });

  const checkInTimeout = await input({ message: 'Check-in timeout (seconds):', default: '3600' });
  const checkOutTimeout = await input({ message: 'Check-out timeout (seconds):', default: '86400' });
  const disputeWindow = await input({ message: 'Dispute window (seconds, 0 = no deadline):', default: '172800' });
  const killFeeBps = await input({ message: 'Kill fee (bps, 500-2500):', default: '1000' });
  const amountStr = await input({ message: 'Agreed amount (USDC):', default: '500' });

  const policy = {
    funder: funderAddr,
    recruiter: recruiterAddr,
    // Unchecked by the contract; zero, so no identifier is published (decision 0059).
    workerNullifier: ethers.ZeroHash,
    checkInTimeout: BigInt(checkInTimeout),
    checkOutTimeout: BigInt(checkOutTimeout),
    witness: witnessAddr,
    arbiter: arbiterAddr,
    killFeeBps: BigInt(killFeeBps),
    amount: ethers.parseUnits(amountStr, 6),
    termsHash: ethers.id(`terms:${domain}:${Date.now()}`),
    jobStartTime: 0n,
    disputeWindow: BigInt(disputeWindow),
  };

  printKV('Funder (company wallet)', fmtAddr(funderAddr));
  printKV('Recruiter', fmtAddr(recruiterAddr));
  printKV('Witness', fmtAddr(witnessAddr));
  printKV('Arbiter', fmtAddr(arbiterAddr));
  printKV('Created by', `${wallet.label} — ${fmtAddr(wallet.address)}`);
  printKV('Check-in / check-out / dispute', `${checkInTimeout}s / ${checkOutTimeout}s / ${disputeWindow}s`);
  printKV('Kill fee', `${killFeeBps} bps`);
  printKV('Amount', `${amountStr} USDC`);

  const ok = await confirm({ message: 'Create spot escrow?' });
  if (!ok) return;

  const signer = createSigner(wallet, rpcUrl);
  const factory = getContract(signer, 'enterprise/escrow/EscrowFactory', state.escrowFactory);

  // The escrow's token comes first and must be on the factory's allowlist; the salt fixes the CREATE2 address.
  const tx = await factory.createSpotEscrow(state.usdcAddress, policy, ethers.hexlify(ethers.randomBytes(32)));
  const receipt = await tx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', tx.hash);

  if (receipt!.status === 1) {
    const iface = factory.interface;
    const log = receipt!.logs.find((l: ethers.Log) => {
      try { return iface.parseLog(l)?.name === 'SpotEscrowCreated'; } catch { return false; }
    });
    if (log) {
      const parsed = iface.parseLog(log!);
      const escrowAddr = parsed!.args.escrow;

      updateState(s => {
        s.companies[domain].escrows.push({
          address: escrowAddr,
          type: 'spot',
          companyDomain: domain,
          funder: funderAddr,
          recruiter: recruiterAddr,
          witness: witnessAddr,
          arbiter: arbiterAddr,
          amount: amountStr,
          state: 'Created',
          createdAt: new Date().toISOString(),
          txHash: tx.hash,
        });
      });

      printSuccess(`Spot escrow created at ${fmtAddr(escrowAddr)}`);
      console.log('  Next: "Fund escrow", then "Award a worker".');
    }
  }
}

// ── Fund ──────────────────────────────────────────────────────────────

async function fundEscrow(rpcUrl: string): Promise<void> {
  const state = loadState();
  if (!state.usdcAddress) {
    printWarn('USDC not deployed.');
    return;
  }

  const escrowAddr = await pickEscrow(state, 'spot', 'Created');
  if (!escrowAddr) return;

  const record = findEscrow(state, escrowAddr)!;
  const amount = ethers.parseUnits(record.amount, 6);
  const funderWallet = roleWallet(record.funder, 'Funder');
  if (!funderWallet) return;

  printHeader('Fund Spot Escrow');
  printKV('Escrow', fmtAddr(escrowAddr));
  printKV('Amount', fmtUsdc(amount));
  printKV('Funder', `${funderWallet.label} — ${fmtAddr(funderWallet.address)}`);

  const signer = createSigner(funderWallet, rpcUrl);
  const erc20Abi = ['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)'];
  const usdc = new ethers.Contract(state.usdcAddress, erc20Abi, signer);
  const balance = await usdc.balanceOf(funderWallet.address);

  if (balance < amount) {
    printError(`Insufficient USDC. Have ${fmtUsdc(balance)}, need ${fmtUsdc(amount)}.`);
    printWarn('Run "Circle DAA mint" to mint more USDC.');
    return;
  }

  const ok = await confirm({ message: `Fund with ${record.amount} USDC?` });
  if (!ok) return;

  const approveTx = await usdc.approve(escrowAddr, amount);
  await approveTx.wait();
  printKV('USDC approved', approveTx.hash);

  // A fresh signer, so the nonce follows the mined approve.
  const escrow = getContract(createSigner(funderWallet, rpcUrl), SPOT, escrowAddr);
  if (await send('Fund', () => escrow.fund(amount))) {
    setState(escrowAddr, { state: 'Funded' });
    printSuccess('Escrow funded. The recruiter awards a worker next.');
  }
}

// ── Award ─────────────────────────────────────────────────────────────

async function awardWorker(rpcUrl: string): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'spot', 'Funded');
  if (!escrowAddr) return;
  const record = findEscrow(state, escrowAddr)!;
  const recruiter = roleWallet(record.recruiter, 'Recruiter');
  if (!recruiter) return;

  const workerAddr = await select({
    message: 'Worker to award:',
    choices: WORKERS.map(w => ({ name: `${w.label} — ${fmtAddr(w.address)}`, value: w.address })),
  });

  const escrow = getContract(createSigner(recruiter, rpcUrl), SPOT, escrowAddr);
  if (await send('Award', () => escrow.awardWorker(workerAddr))) {
    setState(escrowAddr, { workerAddress: workerAddr });
    printSuccess('Worker awarded. The witness checks them in on site.');
  }
}

// ── Check-in / check-out ──────────────────────────────────────────────

async function checkIn(rpcUrl: string): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'spot', 'Funded');
  if (!escrowAddr) return;
  const record = findEscrow(state, escrowAddr)!;
  if (!record.workerAddress) {
    printWarn('No worker awarded yet.');
    return;
  }
  const witness = roleWallet(record.witness, 'Witness');
  if (!witness) return;

  const escrow = getContract(createSigner(witness, rpcUrl), SPOT, escrowAddr);
  if (await send('Check-in', () => escrow.checkIn(record.workerAddress))) {
    setState(escrowAddr, { state: 'Active' });
    printSuccess('Worker checked in.');
  }
}

async function checkOut(rpcUrl: string): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'spot', 'Active');
  if (!escrowAddr) return;
  const record = findEscrow(state, escrowAddr)!;
  const witness = roleWallet(record.witness, 'Witness');
  if (!witness) return;

  const ok = await confirm({ message: `Check out and pay the worker of ${fmtAddr(escrowAddr)}?` });
  if (!ok) return;

  const escrow = getContract(createSigner(witness, rpcUrl), SPOT, escrowAddr);
  if (await send('Check-out', () => escrow.checkOut())) {
    setState(escrowAddr, { state: 'Released' });
    printSuccess('Worker checked out and paid in the same transaction.');
  }
}

async function claimAfterCheckoutTimeout(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'spot', 'Active');
  if (!escrowAddr) return;

  // Permissionless: the funds can only reach the checked-in worker.
  const escrow = getContract(createSigner(wallet, rpcUrl), SPOT, escrowAddr);
  if (await send('Claim', () => escrow.claimAfterCheckoutTimeout())) {
    setState(escrowAddr, { state: 'Released' });
    printSuccess('Paid to the worker after the check-out timeout.');
  }
}

// ── Disputes ──────────────────────────────────────────────────────────

async function disputeOrResolve(rpcUrl: string): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'spot');
  if (!escrowAddr) return;
  const record = findEscrow(state, escrowAddr)!;

  if (record.state === 'Disputed') {
    const arbiter = roleWallet(record.arbiter, 'Arbiter');
    if (!arbiter) return;
    const workerShare = await input({ message: `Worker's share (USDC, of ${record.amount}):`, default: record.amount });
    const escrow = getContract(createSigner(arbiter, rpcUrl), SPOT, escrowAddr);
    if (await send('Resolve', () => escrow.resolveDispute(ethers.parseUnits(workerShare, 6)))) {
      setState(escrowAddr, { state: 'Released' });
      printSuccess('Dispute resolved.');
    }
    return;
  }

  const party = await select({
    message: 'Who raises the dispute?',
    choices: [
      { name: 'Funder', value: record.funder },
      { name: 'Witness', value: record.witness ?? '' },
      { name: 'Worker', value: record.workerAddress ?? '' },
    ].filter(c => c.value),
  });
  const signerWallet = roleWallet(party, 'Party');
  if (!signerWallet) return;
  const reason = await input({ message: 'Reason:', default: 'work not as agreed' });
  const escrow = getContract(createSigner(signerWallet, rpcUrl), SPOT, escrowAddr);
  if (await send('Dispute', () => escrow.raiseDispute(ethers.id(reason)))) {
    setState(escrowAddr, { state: 'Disputed' });
    printSuccess('Disputed. The arbiter resolves it from this menu.');
  }
}

// ── Cancel / refund / no-show ─────────────────────────────────────────

async function cancelRefund(rpcUrl: string): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'spot');
  if (!escrowAddr) return;
  const record = findEscrow(state, escrowAddr)!;

  const action = await select({
    message: 'Which exit?',
    choices: [
      { name: 'Cancel (Created: nothing funded)', value: 'cancel' },
      { name: 'Refund (Funded, before the check-in deadline: an awarded worker gets the kill fee)', value: 'refund' },
      { name: 'Reclaim a no-show (Funded, after the check-in deadline: the full amount)', value: 'reclaim' },
      { name: 'Back', value: 'back' },
    ],
  });
  if (action === 'back') return;

  const funderWallet = roleWallet(record.funder, 'Funder');
  if (!funderWallet) return;
  const escrow = getContract(createSigner(funderWallet, rpcUrl), SPOT, escrowAddr);
  const call = action === 'cancel' ? () => escrow.cancel() : action === 'refund' ? () => escrow.refund() : () => escrow.reclaimNoShow();
  const next = action === 'cancel' ? 'Cancelled' : action === 'refund' ? 'Refunded' : 'Void';
  if (await send(action, call)) {
    setState(escrowAddr, { state: next });
    printSuccess(`Escrow ${next.toLowerCase()}.`);
  }
}

// ── List / inspect ────────────────────────────────────────────────────

async function listEscrows(): Promise<void> {
  const state = loadState();
  const domain = await pickCompanyDomain(state);
  if (!domain) return;

  const company = state.companies[domain];
  if (company.escrows.length === 0) {
    printWarn('No escrows for this company.');
    return;
  }

  printHeader(`Escrows: ${domain}`);
  const rows = company.escrows.map(e => [
    fmtAddr(e.address),
    e.type,
    e.state,
    e.amount + ' USDC',
    e.workerAddress ? fmtAddr(e.workerAddress) : '—',
  ]);
  printTable(['Address', 'Type', 'State', 'Amount', 'Worker'], rows);
}

async function inspectEscrow(rpcUrl: string): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'spot');
  if (!escrowAddr) return;

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const escrow = getReadContract(provider, SPOT, escrowAddr);

  const policy = await escrow.policy();
  const onChainState = await escrow.state();
  const fundedAmount = await escrow.fundedAmount();
  const awarded = await escrow.awardedWorker();
  const worker = await escrow.worker();

  printHeader('Spot Escrow State');
  printKV('Address', escrowAddr);
  printKV('Token', await escrow.token());
  printKV('State', STATE_NAMES[Number(onChainState)] ?? String(onChainState));
  printKV('Funder', fmtAddr(policy.funder));
  printKV('Recruiter', fmtAddr(policy.recruiter));
  printKV('Witness', fmtAddr(policy.witness));
  printKV('Arbiter', fmtAddr(policy.arbiter));
  printKV('Awarded worker', fmtAddr(awarded));
  printKV('Checked-in worker', fmtAddr(worker));
  printKV('Funded amount', fmtUsdc(fundedAmount));
  printKV('Kill fee', `${policy.killFeeBps} bps`);
  printKV('Check-in / check-out timeout', `${policy.checkInTimeout}s / ${policy.checkOutTimeout}s`);
  printKV('Dispute window', `${policy.disputeWindow}s`);
}

// ── Helpers ───────────────────────────────────────────────────────────

/** The Anvil wallet behind a role's address, or null (with a message) when it is not one. */
function roleWallet(address: string | undefined, role: string): PrefundedWallet | null {
  const w = address ? findWalletByAddress(address) : undefined;
  if (!w) {
    printError(`${role} ${address ? fmtAddr(address) : '(unset)'} is not an Anvil account this CLI holds.`);
    return null;
  }
  console.log(`  Signing as the ${role.toLowerCase()}: ${w.label}`);
  return w;
}

/** Sends one transaction and prints its outcome; true when it succeeded. */
async function send(label: string, call: () => Promise<ethers.ContractTransactionResponse>): Promise<boolean> {
  try {
    const tx = await call();
    const receipt = await tx.wait();
    printKV(`${label} status`, receipt!.status === 1 ? '✓ Success' : '✗ Failed');
    printKV('Tx', tx.hash);
    return receipt!.status === 1;
  } catch (e) {
    printError(`${label} reverted: ${(e as { shortMessage?: string }).shortMessage ?? String(e)}`);
    return false;
  }
}

function setState(escrowAddr: string, updates: Partial<EscrowRecord>): void {
  updateState(s => {
    const e = findEscrow(s, escrowAddr);
    if (e) Object.assign(e, updates);
  });
}

export async function pickEscrow(
  state: ReturnType<typeof loadState>,
  type: 'spot' | 'payroll',
  filterState?: string
): Promise<string | null> {
  const allEscrows: { addr: string; domain: string; record: EscrowRecord }[] = [];
  for (const [domain, company] of Object.entries(state.companies)) {
    for (const e of company.escrows) {
      if (e.type === type && (!filterState || e.state === filterState)) {
        allEscrows.push({ addr: e.address, domain, record: e });
      }
    }
  }

  if (allEscrows.length === 0) {
    printWarn(`No ${type} escrows${filterState ? ` in state ${filterState}` : ''}.`);
    return null;
  }

  const choice = await select({
    message: 'Select escrow:',
    choices: allEscrows.map(e => ({
      name: `${fmtAddr(e.addr)} — ${e.record.state} — ${e.domain} — ${e.record.amount} USDC`,
      value: e.addr,
    })),
  });
  return choice;
}
