import { ethers } from 'ethers';
import { select, input, confirm } from '@inquirer/prompts';
import { loadState, updateState, findEscrow, EscrowRecord } from '../lib/config';
import { PrefundedWallet, createSigner, findWalletByAddress } from '../lib/wallets';
import { getContract, getReadContract } from '../lib/artifacts';
import { printHeader, printKV, printSuccess, printWarn, printError, fmtAddr, fmtUsdc, printTable } from '../lib/format';
import { pickCompanyDomain } from './company';

export async function spotMenu(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const action = await select({
    message: '\nSpot escrow menu:',
    choices: [
      { name: '🔨 Create spot escrow', value: 'create' },
      { name: '💰 Fund escrow (USDC)', value: 'fund' },
      { name: '✅ Worker check-in', value: 'checkin' },
      { name: '🏁 Worker check-out', value: 'checkout' },
      { name: '🔓 Release (after dispute window)', value: 'release' },
      { name: '❌ Cancel / refund', value: 'cancel' },
      { name: '📋 List company escrows', value: 'list' },
      { name: '👁️ Escrow state inspector', value: 'inspect' },
      { name: '🔙 Back', value: 'back' },
    ],
  });

  if (action === 'back') return;

  switch (action) {
    case 'create': await createSpot(rpcUrl, wallet); break;
    case 'fund': await fundEscrow(rpcUrl, wallet); break;
    case 'checkin': await checkIn(rpcUrl, wallet); break;
    case 'checkout': await checkOut(rpcUrl, wallet); break;
    case 'release': await release(rpcUrl, wallet); break;
    case 'cancel': await cancelRefund(rpcUrl, wallet); break;
    case 'list': await listEscrows(rpcUrl); break;
    case 'inspect': await inspectEscrow(rpcUrl); break;
  }
}

// ── Create ────────────────────────────────────────────────────────────

async function createSpot(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  if (!state.escrowFactory) {
    printWarn('EscrowFactory not deployed.');
    return;
  }

  printHeader('Create Spot Escrow');

  const domain = await pickCompanyDomain(state);
  if (!domain) return;

  const company = state.companies[domain];

  // Funder = company treasury wallet
  const funderAddr = company.companyWallet;

  // Worker nullifier (simulated Self.xyz)
  const workerNullifierHex = await input({
    message: 'Worker Self.xyz nullifier (hex, blank = random):',
    default: ethers.id('worker-' + Date.now()),
  });
  const workerNullifier = ethers.hexlify(ethers.getBytes(workerNullifierHex));

  // Escrow parameters
  const checkInTimeout = await input({ message: 'Check-in timeout (seconds):', default: '3600' });
  const checkOutTimeout = await input({ message: 'Check-out timeout (seconds):', default: '86400' });
  const disputeWindow = await input({ message: 'Dispute window (seconds):', default: '172800' });
  const witnessAddr = await input({ message: 'Witness address (blank = none):', default: ethers.ZeroAddress });
  const amountStr = await input({ message: 'Escrow amount (USDC units):', default: '5000' });

  const policy = {
    funder: funderAddr,
    workerNullifier,
    checkInTimeout: BigInt(checkInTimeout),
    checkOutTimeout: BigInt(checkOutTimeout),
    disputeWindow: BigInt(disputeWindow),
    witness: witnessAddr,
  };

  printKV('Company treasury (funder)', fmtAddr(funderAddr));
  printKV('Created by', `${wallet.label} — ${fmtAddr(wallet.address)}`);
  printKV('Worker nullifier', fmtAddr(workerNullifier));
  printKV('Check-in timeout', `${checkInTimeout}s`);
  printKV('Check-out timeout', `${checkOutTimeout}s`);
  printKV('Dispute window', `${disputeWindow}s`);
  printKV('Amount', `${amountStr} USDC`);

  const ok = await confirm({ message: 'Create spot escrow? (treasury funds)' });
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
          workerNullifier,
          amount: amountStr,
          state: 'Created',
          createdAt: new Date().toISOString(),
          txHash: tx.hash,
        });
      });

      printSuccess(`Spot escrow created at ${fmtAddr(escrowAddr)}`);
      console.log('  Run "Fund escrow" to deposit USDC.');
    }
  }
}

// ── Fund ──────────────────────────────────────────────────────────────

async function fundEscrow(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  if (!state.usdcAddress) {
    printWarn('USDC not deployed.');
    return;
  }

  const escrowAddr = await pickEscrow(state, 'spot');
  if (!escrowAddr) return;

  const record = findEscrow(state, escrowAddr)!;
  const amount = ethers.parseUnits(record.amount, 6);

  // Use the funder's wallet, not the currently selected one
  const funderWallet = findWalletByAddress(record.funder);
  if (!funderWallet) {
    printError(`Funder ${fmtAddr(record.funder)} not found in available wallets. Cannot fund.`);
    return;
  }
  if (funderWallet.address !== wallet.address) {
    console.log(`  Switching to funder wallet: ${funderWallet.label}`);
  }

  printHeader('Fund Spot Escrow');
  printKV('Escrow', fmtAddr(escrowAddr));
  printKV('Amount', fmtUsdc(amount));
  printKV('Funder', `${funderWallet.label} — ${fmtAddr(funderWallet.address)}`);

  // Check USDC balance
  const signer = createSigner(funderWallet, rpcUrl);
  const erc20Abi = ['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)'];
  const usdc = new ethers.Contract(state.usdcAddress, erc20Abi, signer);
  const balance = await usdc.balanceOf(funderWallet.address);

  if (balance < amount) {
    printError(`Insufficient USDC. Have ${fmtUsdc(balance)}, need ${fmtUsdc(amount)}.`);
    printWarn('Run "Circle DAA mint" to mint more USDC.');
    return;
  }

  const ok = await confirm({ message: `Fund with ${record.amount} USDC?` });
  if (!ok) return;

  // Approve
  const approveTx = await usdc.approve(escrowAddr, amount);
  await approveTx.wait();
  printKV('USDC approved', approveTx.hash);

  // Fund — fresh signer to get correct nonce after approve tx was mined
  const fundSigner = createSigner(funderWallet, rpcUrl);
  const escrow = getContract(fundSigner, 'enterprise/escrow/CofferdamSpotEscrow', escrowAddr);
  const fundTx = await escrow.fund(amount);
  const receipt = await fundTx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', fundTx.hash);

  if (receipt!.status === 1) {
    updateState(s => {
      const e = findEscrow(s, escrowAddr);
      if (e) e.state = 'Funded';
    });
    printSuccess('Escrow funded. Worker can now check in.');
  }
}

// ── Check-in ──────────────────────────────────────────────────────────

async function checkIn(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'spot', 'Funded');
  if (!escrowAddr) return;

  const workerAddr = await input({ message: 'Worker address:', default: wallet.address });

  printKV('Escrow', fmtAddr(escrowAddr));
  printKV('Worker', fmtAddr(workerAddr));

  const ok = await confirm({ message: 'Check in worker?' });
  if (!ok) return;

  const signer = createSigner(wallet, rpcUrl);
  const escrow = getContract(signer, 'enterprise/escrow/CofferdamSpotEscrow', escrowAddr);
  const tx = await escrow.checkIn(workerAddr);
  const receipt = await tx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', tx.hash);

  if (receipt!.status === 1) {
    updateState(s => {
      const e = findEscrow(s, escrowAddr);
      if (e) { e.state = 'Active'; e.workerAddress = workerAddr; }
    });
    printSuccess('Worker checked in.');
  }
}

// ── Check-out ─────────────────────────────────────────────────────────

async function checkOut(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'spot', 'Active');
  if (!escrowAddr) return;

  const ok = await confirm({ message: `Check out from ${fmtAddr(escrowAddr)}?` });
  if (!ok) return;

  const signer = createSigner(wallet, rpcUrl);
  const escrow = getContract(signer, 'enterprise/escrow/CofferdamSpotEscrow', escrowAddr);
  const tx = await escrow.checkOut();
  const receipt = await tx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', tx.hash);

  if (receipt!.status === 1) {
    updateState(s => {
      const e = findEscrow(s, escrowAddr);
      if (e) e.state = 'Pending';
    });
    printSuccess('Worker checked out. Waiting for dispute window.');
  }
}

// ── Release ───────────────────────────────────────────────────────────

async function release(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'spot', 'Pending');
  if (!escrowAddr) return;

  const ok = await confirm({ message: `Release ${fmtAddr(escrowAddr)}?` });
  if (!ok) return;

  const signer = createSigner(wallet, rpcUrl);
  const escrow = getContract(signer, 'enterprise/escrow/CofferdamSpotEscrow', escrowAddr);
  const tx = await escrow.release();
  const receipt = await tx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', tx.hash);

  if (receipt!.status === 1) {
    updateState(s => {
      const e = findEscrow(s, escrowAddr);
      if (e) e.state = 'Released';
    });
    printSuccess('Funds released to worker.');
  }
}

// ── Cancel / refund ───────────────────────────────────────────────────

async function cancelRefund(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'spot');
  if (!escrowAddr) return;

  const record = findEscrow(state, escrowAddr)!;

  const action = await select({
    message: 'Cancel or refund?',
    choices: [
      { name: 'Cancel (Created state — no funds locked)', value: 'cancel' },
      { name: 'Refund (Funded state — return USDC to funder)', value: 'refund' },
      { name: 'Back', value: 'back' },
    ],
  });
  if (action === 'back') return;

  const ok = await confirm({ message: `${action} ${fmtAddr(escrowAddr)}?` });
  if (!ok) return;

  // Cancel and refund both require the funder
  const funderWallet = findWalletByAddress(record.funder);
  if (!funderWallet) {
    printError(`Funder ${fmtAddr(record.funder)} not found in available wallets.`);
    return;
  }
  if (funderWallet.address !== wallet.address) {
    console.log(`  Switching to funder wallet: ${funderWallet.label}`);
  }

  const signer = createSigner(funderWallet, rpcUrl);
  const escrow = getContract(signer, 'enterprise/escrow/CofferdamSpotEscrow', escrowAddr);

  const tx = action === 'cancel' ? await escrow.cancel() : await escrow.refund();
  const receipt = await tx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', tx.hash);

  if (receipt!.status === 1) {
    updateState(s => {
      const e = findEscrow(s, escrowAddr);
      if (e) e.state = action === 'cancel' ? 'Cancelled' : 'Refunded';
    });
    printSuccess(action === 'cancel' ? 'Escrow cancelled.' : 'Funds refunded to funder.');
  }
}

// ── List escrows ──────────────────────────────────────────────────────

async function listEscrows(rpcUrl: string): Promise<void> {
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

// ── Inspect ───────────────────────────────────────────────────────────

async function inspectEscrow(rpcUrl: string): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'spot');
  if (!escrowAddr) return;

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const escrow = getReadContract(provider, 'enterprise/escrow/CofferdamSpotEscrow', escrowAddr);

  const policy = await escrow.policy();
  const onChainState = await escrow.state();
  const fundedAmount = await escrow.fundedAmount();
  const worker = await escrow.worker();

  const stateNames = ['Created', 'Funded', 'Active', 'Pending', 'Released', 'Cancelled', 'Refunded'];

  printHeader('Spot Escrow State');
  printKV('Address', escrowAddr);
  printKV('State', stateNames[Number(onChainState)] || String(onChainState));
  printKV('Funder', fmtAddr(policy.funder));
  printKV('Worker nullifier', fmtAddr(policy.workerNullifier));
  printKV('Worker (resolved)', worker && worker !== ethers.ZeroAddress ? fmtAddr(worker) : '—');
  printKV('Funded amount', fmtUsdc(fundedAmount));
  printKV('Check-in timeout', `${policy.checkInTimeout}s`);
  printKV('Check-out timeout', `${policy.checkOutTimeout}s`);
  printKV('Dispute window', `${policy.disputeWindow}s`);
  printKV('Witness', policy.witness !== ethers.ZeroAddress ? fmtAddr(policy.witness) : 'none');
}

// ── Helpers ───────────────────────────────────────────────────────────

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
