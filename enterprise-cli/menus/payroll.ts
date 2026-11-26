import { ethers } from 'ethers';
import { select, input, confirm } from '@inquirer/prompts';
import { loadState, updateState, findEscrow } from '../lib/config';
import { PrefundedWallet, createSigner, getWallets, findWalletByAddress } from '../lib/wallets';
import { getContract, getReadContract } from '../lib/artifacts';
import { buildMerkleTree, generateMerkleProof } from '../lib/merkle';
import { printHeader, printKV, printSuccess, printWarn, printError, fmtAddr, fmtUsdc, printTable } from '../lib/format';
import { pickCompanyDomain } from './company';
import { pickEscrow } from './spot';

export async function payrollMenu(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const action = await select({
    message: '\nPayroll escrow menu:',
    choices: [
      { name: '📅 Create payroll escrow', value: 'create' },
      { name: '💰 Fund payroll (USDC)', value: 'fund' },
      { name: '👤 Manager approve', value: 'approve' },
      { name: '🏦 Claim payroll (Merkle proof)', value: 'claim' },
      { name: '⚠️ Dispute payroll', value: 'dispute' },
      { name: '↩️ Refund after dispute', value: 'refund' },
      { name: '📋 List payroll escrows', value: 'list' },
      { name: '👁️ Payroll state inspector', value: 'inspect' },
      { name: '🔙 Back', value: 'back' },
    ],
  });

  if (action === 'back') return;

  switch (action) {
    case 'create': await createPayroll(rpcUrl, wallet); break;
    case 'fund': await fundPayroll(rpcUrl, wallet); break;
    case 'approve': await managerApprove(rpcUrl, wallet); break;
    case 'claim': await claimPayroll(rpcUrl, wallet); break;
    case 'dispute': await disputePayroll(rpcUrl, wallet); break;
    case 'refund': await refundPayroll(rpcUrl, wallet); break;
    case 'list': await listPayroll(rpcUrl); break;
    case 'inspect': await inspectPayroll(rpcUrl); break;
  }
}

// ── Create ────────────────────────────────────────────────────────────

async function createPayroll(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  if (!state.escrowFactory) {
    printWarn('EscrowFactory not deployed.');
    return;
  }

  printHeader('Create Payroll Escrow');

  const domain = await pickCompanyDomain(state);
  if (!domain) return;

  const company = state.companies[domain];

  if (!company.orgTree || !company.orgTree.merkleRoot) {
    printWarn('No org tree published. Import CSV, build tree, and publish root first.');
    return;
  }

  // Funder is always the company treasury (companyWallet)
  const funderAddr = company.companyWallet;

  // Select employee from org tree
  const employeeIdx = await select({
    message: 'Select employee for this payroll:',
    choices: company.orgTree.employees.map((e, i) => ({
      name: `${e.name} — ${e.title} — $${e.salary.toLocaleString()}`,
      value: i,
    })),
  });
  const employee = company.orgTree.employees[employeeIdx];

  // Pay period
  const now = Math.floor(Date.now() / 1000);
  const payPeriodStart = await input({ message: 'Pay period start (unix, blank = now):', default: String(now) });
  const payPeriodEnd = await input({ message: 'Pay period end (unix, blank = +30d):', default: String(now + 30 * 86400) });
  const releaseDelay = await input({ message: 'Release delay (seconds):', default: '86400' });
  const disputeWindow = await input({ message: 'Dispute window (seconds):', default: '259200' });
  const managerApproval = await confirm({ message: 'Require manager approval?', default: true });

  // The approving role is a job title in the org tree; the employee's own
  // manager (Workday managerId) is the default. Holders of that title approve
  // with the Merkle proof of their own leaf.
  const manager = company.orgTree.employees.find(e => e.employeeId === employee.managerId);
  let managerTitle = manager?.title ?? '';
  if (managerApproval) {
    managerTitle = await input({
      message: 'Approving role (job title whose holders may approve):',
      default: managerTitle || 'Manager',
    });
  }

  const workerRole = ethers.id(employee.title);
  const managerRole = managerApproval ? ethers.id(managerTitle) : ethers.ZeroHash;

  const policy = {
    worker: employee.address,
    workerRole,
    managerRole,
    payPeriodStart: BigInt(payPeriodStart),
    payPeriodEnd: BigInt(payPeriodEnd),
    releaseDelay: BigInt(releaseDelay),
    disputeWindow: BigInt(disputeWindow),
    managerApproval,
  };

  printKV('Company treasury (funder)', fmtAddr(funderAddr));
  printKV('Created by (finance)', `${wallet.label} — ${fmtAddr(wallet.address)}`);
  printKV('Employee', employee.name);
  printKV('Title', employee.title);
  printKV('Employee account', fmtAddr(employee.address));
  printKV('Worker role hash', fmtAddr(workerRole));
  printKV('Approving role', managerApproval ? managerTitle : '—');
  printKV('Org root', company.orgTree.merkleRoot);
  printKV('Period', `${payPeriodStart} → ${payPeriodEnd}`);
  printKV('Release delay', `${releaseDelay}s after period end`);
  printKV('Manager approval', managerApproval ? 'Yes' : 'No');
  printKV('Amount', `${employee.salary} USDC`);

  const ok = await confirm({ message: 'Create payroll escrow? (finance triggers intent, treasury funds)' });
  if (!ok) return;

  const signer = createSigner(wallet, rpcUrl);
  const factory = getContract(signer, 'enterprise/escrow/EscrowFactory', state.escrowFactory);

  // The escrow's token comes first and must be on the factory's allowlist.
  const tx = await factory.createPayrollEscrow(state.usdcAddress, funderAddr, company.orgTree.merkleRoot, policy, ethers.hexlify(ethers.randomBytes(32)));
  const receipt = await tx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', tx.hash);

  if (receipt!.status === 1) {
    const iface = factory.interface;
    const log = receipt!.logs.find((l: ethers.Log) => {
      try { return iface.parseLog(l)?.name === 'PayrollEscrowCreated'; } catch { return false; }
    });
    if (log) {
      const parsed = iface.parseLog(log!);
      const escrowAddr = parsed!.args.escrow;

      updateState(s => {
        s.companies[domain].escrows.push({
          address: escrowAddr,
          type: 'payroll',
          companyDomain: domain,
          funder: funderAddr,
          workerRole: employee.title,
          workerAddress: employee.address,
          managerRole: managerApproval ? managerTitle : undefined,
          amount: String(employee.salary),
          state: 'Created',
          createdAt: new Date().toISOString(),
          txHash: tx.hash,
          payPeriodStart: Number(payPeriodStart),
          payPeriodEnd: Number(payPeriodEnd),
          managerApproval,
          managerApproved: false,
        });
      });

      printSuccess(`Payroll escrow created at ${fmtAddr(escrowAddr)}`);
      console.log('  Run "Fund payroll" to deposit USDC.');
    }
  }
}

// ── Fund ──────────────────────────────────────────────────────────────

async function fundPayroll(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  if (!state.usdcAddress) {
    printWarn('USDC not deployed.');
    return;
  }

  const escrowAddr = await pickEscrow(state, 'payroll', 'Created');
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

  printHeader('Fund Payroll Escrow');
  printKV('Escrow', fmtAddr(escrowAddr));
  printKV('Amount', fmtUsdc(amount));
  printKV('Funder', `${funderWallet.label} — ${fmtAddr(funderWallet.address)}`);

  const signer = createSigner(funderWallet, rpcUrl);
  const erc20Abi = ['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)'];
  const usdc = new ethers.Contract(state.usdcAddress, erc20Abi, signer);
  const balance = await usdc.balanceOf(funderWallet.address);

  if (balance < amount) {
    printError(`Insufficient USDC. Have ${fmtUsdc(balance)}, need ${fmtUsdc(amount)}.`);
    return;
  }

  const ok = await confirm({ message: `Fund with ${record.amount} USDC?` });
  if (!ok) return;

  const approveTx = await usdc.approve(escrowAddr, amount);
  await approveTx.wait();
  printKV('USDC approved', approveTx.hash);

  // Fresh signer to get correct nonce after approve tx was mined
  const fundSigner = createSigner(funderWallet, rpcUrl);
  const escrow = getContract(fundSigner, 'enterprise/escrow/CofferdamPayrollEscrow', escrowAddr);
  const fundTx = await escrow.fund(amount);
  const receipt = await fundTx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', fundTx.hash);

  if (receipt!.status === 1) {
    updateState(s => {
      const e = findEscrow(s, escrowAddr);
      if (e) e.state = 'Funded';
    });
    printSuccess('Payroll funded.');
    if (record.managerApproval) {
      console.log('  Manager must approve before claim.');
    }
  }
}

// ── Manager approve ───────────────────────────────────────────────────

async function managerApprove(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'payroll', 'Funded');
  if (!escrowAddr) return;

  const record = findEscrow(state, escrowAddr)!;

  if (!record.managerApproval) {
    printWarn('This payroll does not require manager approval.');
    return;
  }

  printKV('Escrow', fmtAddr(escrowAddr));
  printKV('Employee title', record.workerRole || '—');

  // Manager / CFO / CEO approves — pick the approver wallet
  const wallets = getWallets();
  const approverChoice = await select({
    message: 'Select approver (manager / CFO / CEO):',
    choices: wallets.slice(0, 5).map((w, i) => ({
      name: `${w.label} — ${fmtAddr(w.address)}`,
      value: i,
    })),
    default: 3, // manager
  });
  const approverWallet = wallets[approverChoice];

  // The contract checks the approver's own org-tree leaf under the policy's
  // approving role, so the approver must be an employee with that title.
  const company = state.companies[record.companyDomain];
  const approver = company.orgTree?.employees.find(
    e => e.address.toLowerCase() === approverWallet.address.toLowerCase()
  );
  if (!company.orgTree || !approver) {
    printError('The approver is not in the company org tree.');
    return;
  }
  if (record.managerRole && approver.title !== record.managerRole) {
    printWarn(`Approver title "${approver.title}" is not the approving role "${record.managerRole}"; the contract will refuse.`);
  }
  const tree = buildMerkleTree(company.orgTree.employees);
  const approverProof = generateMerkleProof(tree, approver.address, approver.title);
  if (!approverProof) {
    printError('Could not generate the approver proof.');
    return;
  }

  printKV('Approver', `${approverWallet.label} — ${fmtAddr(approverWallet.address)}`);
  printKV('Approver title', approver.title);
  printKV('Proof length', String(approverProof.proof.length));

  const ok = await confirm({ message: 'Approve payroll release?' });
  if (!ok) return;

  const signer = createSigner(approverWallet, rpcUrl);
  const escrow = getContract(signer, 'enterprise/escrow/CofferdamPayrollEscrow', escrowAddr);
  const tx = await escrow.managerApprove(approverProof.proof);
  const receipt = await tx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', tx.hash);

  if (receipt!.status === 1) {
    updateState(s => {
      const e = findEscrow(s, escrowAddr);
      if (e) { e.state = 'Pending'; e.managerApproved = true; }
    });
    printSuccess('Manager approved. Employee can claim after release delay.');
  }
}

// ── Claim ─────────────────────────────────────────────────────────────

async function claimPayroll(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'payroll');
  if (!escrowAddr) return;

  const record = findEscrow(state, escrowAddr)!;
  const claimable = record.state === 'Pending' || (record.state === 'Funded' && !record.managerApproval);
  if (!claimable) {
    printWarn(`Escrow is ${record.state}; claim needs Pending (or Funded when no approval is required).`);
    return;
  }
  const company = state.companies[record.companyDomain];

  if (!company.orgTree) {
    printError('Org tree not found for company.');
    return;
  }

  // The policy names the employee; the proof is their own leaf.
  const employee = company.orgTree.employees.find(e =>
    record.workerAddress
      ? e.address.toLowerCase() === record.workerAddress.toLowerCase()
      : e.title === record.workerRole
  );
  if (!employee) {
    printError(`Employee with title "${record.workerRole}" not found in org tree.`);
    return;
  }

  // Generate Merkle proof
  const tree = buildMerkleTree(company.orgTree.employees);
  const proofResult = generateMerkleProof(tree, employee.address, employee.title);

  if (!proofResult) {
    printError('Could not generate Merkle proof.');
    return;
  }

  printHeader('Claim Payroll');
  printKV('Escrow', fmtAddr(escrowAddr));
  printKV('Employee', employee.name);
  printKV('Title', employee.title);
  printKV('Amount', `${record.amount} USDC`);
  printKV('Proof length', String(proofResult.proof.length));
  printKV('Root', proofResult.root);

  // Check if release delay has passed
  if (record.payPeriodEnd) {
    const releaseDelay = 86400; // default
    const releaseTime = record.payPeriodEnd + releaseDelay;
    const now = Math.floor(Date.now() / 1000);
    if (now < releaseTime) {
      printWarn(`Release not yet. Available at ${new Date(releaseTime * 1000).toISOString()}`);
      const force = await confirm({ message: 'Attempt claim anyway? (will revert if too early)', default: false });
      if (!force) return;
    }
  }

  const ok = await confirm({ message: 'Submit claim?' });
  if (!ok) return;

  const signer = createSigner(wallet, rpcUrl);
  const escrow = getContract(signer, 'enterprise/escrow/CofferdamPayrollEscrow', escrowAddr);
  const tx = await escrow.claim(proofResult.proof);
  const receipt = await tx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', tx.hash);

  if (receipt!.status === 1) {
    updateState(s => {
      const e = findEscrow(s, escrowAddr);
      if (e) { e.state = 'Released'; e.workerAddress = employee.address; }
    });
    printSuccess('Payroll claimed successfully!');
  }
}

// ── Dispute ───────────────────────────────────────────────────────────

async function disputePayroll(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'payroll');
  if (!escrowAddr) return;

  const record = findEscrow(state, escrowAddr)!;
  if (record.state !== 'Funded' && record.state !== 'Pending') {
    printWarn(`Escrow is ${record.state}; only a Funded or Pending period can be disputed.`);
    return;
  }
  printWarn('Only the funder or the employee may dispute; the selected wallet signs.');

  const reason = await input({ message: 'Dispute reason (text):' });
  const reasonHash = ethers.id(reason);

  const ok = await confirm({ message: `Dispute ${fmtAddr(escrowAddr)}?` });
  if (!ok) return;

  const signer = createSigner(wallet, rpcUrl);
  const escrow = getContract(signer, 'enterprise/escrow/CofferdamPayrollEscrow', escrowAddr);
  const tx = await escrow.dispute(reasonHash);
  const receipt = await tx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', tx.hash);

  if (receipt!.status === 1) {
    updateState(s => {
      const e = findEscrow(s, escrowAddr);
      if (e) e.state = 'Disputed';
    });
    printSuccess('Payroll disputed.');
  }
}

// ── Refund after dispute ──────────────────────────────────────────────

async function refundPayroll(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'payroll', 'Disputed');
  if (!escrowAddr) return;

  const record = findEscrow(state, escrowAddr)!;
  // Only the funder may refund a disputed period.
  const funderWallet = findWalletByAddress(record.funder);
  if (!funderWallet) {
    printError(`Funder ${fmtAddr(record.funder)} not found in available wallets. Cannot refund.`);
    return;
  }
  if (funderWallet.address !== wallet.address) {
    console.log(`  Switching to funder wallet: ${funderWallet.label}`);
  }

  const ok = await confirm({ message: `Refund ${fmtAddr(escrowAddr)} to funder?` });
  if (!ok) return;

  const signer = createSigner(funderWallet, rpcUrl);
  const escrow = getContract(signer, 'enterprise/escrow/CofferdamPayrollEscrow', escrowAddr);
  const tx = await escrow.refund();
  const receipt = await tx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', tx.hash);

  if (receipt!.status === 1) {
    updateState(s => {
      const e = findEscrow(s, escrowAddr);
      if (e) e.state = 'Refunded';
    });
    printSuccess('Funds refunded to funder.');
  }
}

// ── List ──────────────────────────────────────────────────────────────

async function listPayroll(rpcUrl: string): Promise<void> {
  const state = loadState();
  const domain = await pickCompanyDomain(state);
  if (!domain) return;

  const company = state.companies[domain];
  const payrollEscrows = company.escrows.filter(e => e.type === 'payroll');

  if (payrollEscrows.length === 0) {
    printWarn('No payroll escrows for this company.');
    return;
  }

  printHeader(`Payroll Escrows: ${domain}`);
  const rows = payrollEscrows.map(e => [
    fmtAddr(e.address),
    e.state,
    e.workerRole || '—',
    e.amount + ' USDC',
    e.managerApproved ? '✓' : e.managerApproval ? 'pending' : 'n/a',
  ]);
  printTable(['Address', 'State', 'Title', 'Amount', 'Mgr Approve'], rows);
}

// ── Inspect ───────────────────────────────────────────────────────────

async function inspectPayroll(rpcUrl: string): Promise<void> {
  const state = loadState();
  const escrowAddr = await pickEscrow(state, 'payroll');
  if (!escrowAddr) return;

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const escrow = getReadContract(provider, 'enterprise/escrow/CofferdamPayrollEscrow', escrowAddr);

  const policy = await escrow.policy();
  const onChainState = await escrow.state();
  const fundedAmount = await escrow.fundedAmount();
  const funder = await escrow.funder();
  const worker = await escrow.worker();
  const managerApproved = await escrow.managerApproved();
  const disputed = await escrow.disputed();
  const orgRoot = await escrow.companyOrgRoot();

  const stateNames = ['Created', 'Funded', 'Pending', 'Released', 'Cancelled', 'Refunded', 'Disputed'];

  printHeader('Payroll Escrow State');
  printKV('Address', escrowAddr);
  printKV('State', stateNames[Number(onChainState)] || String(onChainState));
  printKV('Funder', fmtAddr(funder));
  printKV('Worker (resolved)', worker && worker !== ethers.ZeroAddress ? fmtAddr(worker) : '—');
  printKV('Funded amount', fmtUsdc(fundedAmount));
  printKV('Worker role hash', fmtAddr(policy.workerRole));
  printKV('Org root', orgRoot);
  printKV('Pay period', `${policy.payPeriodStart} → ${policy.payPeriodEnd}`);
  printKV('Release delay', `${policy.releaseDelay}s`);
  printKV('Dispute window', `${policy.disputeWindow}s`);
  printKV('Manager approval required', policy.managerApproval ? 'Yes' : 'No');
  printKV('Manager approved', managerApproved ? 'Yes' : 'No');
  printKV('Disputed', disputed ? 'Yes' : 'No');
}
