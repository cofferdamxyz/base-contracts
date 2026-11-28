import { ethers } from 'ethers';
import { select, input, confirm } from '@inquirer/prompts';
import { loadState, updateState } from '../lib/config';
import { PrefundedWallet, createSigner, findWalletByAddress } from '../lib/wallets';
import { getContract } from '../lib/artifacts';
import { buildMerkleTree, generateMerkleProof, printTree } from '../lib/merkle';
import { parseCsv, generateSampleCsv, MANAGEMENT_LEVELS, ManagementLevel } from '../lib/csv';
import { provisionAccounts, resolveManagerIndices, ProvisionedAccount } from '../lib/provisioning';
import { printHeader, printKV, printSuccess, printWarn, printError, fmtAddr, printTable } from '../lib/format';
import { pickCompanyDomain } from './company';

export async function orgTreeMenu(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const action = await select({
    message: '\nOrg tree menu:',
    choices: [
      { name: '📥 Import Workday CSV (HR data only)', value: 'import' },
      { name: '🧱 Build manually (add employees one by one)', value: 'manual' },
      { name: '🔑 Provision accounts (generate wallets for employees)', value: 'provision' },
      { name: '✨ Generate sample Workday CSV', value: 'sample' },
      { name: '🌳 Build Merkle tree & preview root', value: 'build' },
      { name: '📤 Publish org root on-chain', value: 'publish' },
      { name: '👁️ View current org tree', value: 'view' },
      { name: '🔍 Generate Merkle proof for employee', value: 'proof' },
      { name: '🔙 Back', value: 'back' },
    ],
  });

  if (action === 'back') return;

  switch (action) {
    case 'import': await importCsv(); break;
    case 'manual': await buildManually(); break;
    case 'provision': await provisionMenu(rpcUrl); break;
    case 'sample': await genSample(); break;
    case 'build': await buildTree(); break;
    case 'publish': await publishRoot(rpcUrl, wallet); break;
    case 'view': await viewTree(); break;
    case 'proof': await genProof(); break;
  }
}

// ── Import CSV ────────────────────────────────────────────────────────

async function importCsv(): Promise<void> {
  const state = loadState();
  const domain = await pickCompanyDomain(state);
  if (!domain) return;

  const csvPath = await input({ message: 'Path to Workday CSV file:', default: './employees.csv' });

  try {
    const csvEmployees = parseCsv(csvPath);
    printSuccess(`Parsed ${csvEmployees.length} employees from CSV`);

    const rows = csvEmployees.map(e => [
      e.employeeId,
      e.name,
      e.title,
      `$${e.salary.toLocaleString()}`,
      e.managerId || '—',
      e.department || '—',
      e.managementLevel || '—',
    ]);
    printTable(['Emp ID', 'Name', 'Title', 'Salary', 'Manager', 'Dept', 'Level'], rows);

    // Store raw HR data in company state (addresses not yet provisioned)
    updateState(s => {
      if (!s.companies[domain]) return;
      if (!s.companies[domain].orgTree) {
        s.companies[domain].orgTree = {
          employees: [],
          merkleRoot: '',
          generation: 0,
          publishedAt: '',
        };
      }
      // Store as employees with empty addresses (will be filled by provisioning)
      s.companies[domain].orgTree!.employees = csvEmployees.map(e => ({
        employeeId: e.employeeId,
        name: e.name,
        title: e.title,
        salary: e.salary,
        department: e.department,
        email: e.email,
        managerId: e.managerId,
        managementLevel: e.managementLevel,
        isManager: e.isManager,
        workerType: e.workerType,
        address: '',  // not yet provisioned
      }));
    });

    printSuccess(`HR data saved. Run "Provision accounts" to generate wallets for each employee.`);
  } catch (err: any) {
    printError(err.message || String(err));
  }
}

// ── Build manually (brick by brick) ───────────────────────────────────

async function buildManually(): Promise<void> {
  const state = loadState();
  const domain = await pickCompanyDomain(state);
  if (!domain) return;

  printHeader('Build Org Tree Manually');
  console.log('  Add employees one by one. Addresses are provisioned later.');

  if (!state.companies[domain].orgTree) {
    updateState(s => {
      if (!s.companies[domain]) return;
      if (!s.companies[domain].orgTree) {
        s.companies[domain].orgTree = {
          employees: [],
          merkleRoot: '',
          generation: 0,
          publishedAt: '',
        };
      }
    });
  }

  let adding = true;
  while (adding) {
    const employeeId = await input({ message: 'Employee ID (e.g. EMP001):' });
    const name = await input({ message: 'Full name:' });
    const title = await input({ message: 'Job title:' });
    const salaryStr = await input({ message: 'Annual salary (USD):', default: '0' });
    const salary = parseFloat(salaryStr.replace(/[$,]/g, '')) || 0;

    const managementLevel = await select({
      message: 'Management level:',
      choices: MANAGEMENT_LEVELS.map(l => ({ name: l, value: l })),
      default: 'Individual Contributor',
    }) as ManagementLevel;

    const department = await input({ message: 'Department (optional):' });
    const email = await input({ message: 'Email (optional, auto-derived if blank):' });

    // Manager selection from existing employees
    const currentState = loadState();
    const existing = currentState.companies[domain]?.orgTree?.employees || [];
    let managerId: string | undefined;
    if (existing.length > 0) {
      const managerChoice = await select({
        message: 'Reports to (manager):',
        choices: [
          { name: '— None (top-level) —', value: '' },
          ...existing.map(e => ({
            name: `${e.name} — ${e.title} (${e.employeeId})`,
            value: e.employeeId,
          })),
        ],
      });
      managerId = managerChoice || undefined;
    }

    const isManager = managementLevel !== 'Individual Contributor';

    updateState(s => {
      if (!s.companies[domain]?.orgTree) return;
      s.companies[domain].orgTree!.employees.push({
        employeeId,
        name,
        title,
        salary,
        department: department || undefined,
        email: email || undefined,
        managerId,
        managementLevel,
        isManager,
        workerType: 'Employee',
        address: '',  // not yet provisioned
      });
    });

    printSuccess(`Added: ${name} — ${title} (${managementLevel})`);

    adding = await confirm({ message: 'Add another employee?', default: true });
  }

  const finalState = loadState();
  const count = finalState.companies[domain]?.orgTree?.employees.length || 0;
  printSuccess(`Org tree has ${count} employees. Run "Provision accounts" to generate wallets.`);
}

// ── Provision accounts ────────────────────────────────────────────────

async function provisionMenu(rpcUrl: string): Promise<void> {
  const state = loadState();
  const domain = await pickCompanyDomain(state);
  if (!domain) return;

  const company = state.companies[domain];
  if (!company.orgTree || company.orgTree.employees.length === 0) {
    printWarn('No employees imported. Import a Workday CSV first.');
    return;
  }

  // Check if already provisioned
  const alreadyProvisioned = company.orgTree.employees.every(e => e.address !== '');
  if (alreadyProvisioned) {
    printWarn('All employees already have provisioned addresses.');
    const redo = await confirm({ message: 'Re-provision (generate new wallets)?', default: false });
    if (!redo) return;
  }

  printHeader('Provision Employee Accounts');
  console.log('  Deriving deterministic wallets from company-specific mnemonic...');
  console.log(`  Company: ${domain}`);
  console.log(`  Employees: ${company.orgTree.employees.length}`);

  // Convert state employees back to CsvEmployee format for provisioning
  const csvEmployees = company.orgTree.employees.map(e => ({
    employeeId: e.employeeId,
    name: e.name,
    title: e.title,
    salary: e.salary,
    managerId: e.managerId,
    department: e.department,
    email: e.email,
    managementLevel: e.managementLevel,
    isManager: e.isManager,
    workerType: e.workerType,
  }));

  const accounts = provisionAccounts(domain, csvEmployees);
  const managerIndices = resolveManagerIndices(accounts);

  // Show provisioned accounts
  const rows = accounts.map((a, i) => [
    a.employeeId,
    a.name,
    a.title,
    a.managementLevel || '—',
    fmtAddr(a.address),
    a.email || '—',
    managerIndices[i] !== undefined ? accounts[managerIndices[i]!].name : '—',
  ]);
  printTable(['Emp ID', 'Name', 'Title', 'Level', 'Address', 'Email', 'Manager'], rows);

  const ok = await confirm({ message: 'Save provisioned accounts to state?' });
  if (!ok) return;

  updateState(s => {
    if (!s.companies[domain]?.orgTree) return;
    s.companies[domain].orgTree!.employees = accounts.map((a, i) => ({
      employeeId: a.employeeId,
      name: a.name,
      title: a.title,
      salary: a.salary,
      department: a.department,
      email: a.email,
      managerId: a.managerId,
      managementLevel: a.managementLevel,
      isManager: a.isManager,
      workerType: a.workerType,
      address: a.address,
      privateKey: a.privateKey,  // testing only
      derivationPath: a.derivationPath,
    }));
  });

  printSuccess(`${accounts.length} accounts provisioned and saved.`);
  console.log('  Emails derived as <name>@<domain> where missing.');
  console.log('  Run "Build Merkle tree" to compute the org root.');
}

// ── Generate sample CSV ────────────────────────────────────────────────

async function genSample(): Promise<void> {
  const csvPath = await input({ message: 'Output path:', default: './employees.csv' });
  generateSampleCsv(csvPath);
  console.log('\n  Edit the CSV with your Workday export data, then import it.');
}

// ── Build tree ────────────────────────────────────────────────────────

async function buildTree(): Promise<void> {
  const state = loadState();
  const domain = await pickCompanyDomain(state);
  if (!domain) return;

  const company = state.companies[domain];
  if (!company.orgTree || company.orgTree.employees.length === 0) {
    printWarn('No employees imported. Import a CSV first.');
    return;
  }

  // Check all employees are provisioned
  const unprovisioned = company.orgTree.employees.filter(e => !e.address);
  if (unprovisioned.length > 0) {
    printWarn(`${unprovisioned.length} employees have no address. Run "Provision accounts" first.`);
    return;
  }

  const tree = buildMerkleTree(company.orgTree.employees);
  printTree(tree);

  const ok = await confirm({ message: 'Save this Merkle root to state?' });
  if (!ok) return;

  updateState(s => {
    if (s.companies[domain]?.orgTree) {
      s.companies[domain].orgTree!.merkleRoot = tree.root;
    }
  });

  printSuccess(`Merkle root saved: ${tree.root}`);
  console.log('  Run "Publish org root on-chain" to submit to CorporateRegistry.');
}

// ── Publish root ──────────────────────────────────────────────────────

async function publishRoot(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  if (!state.corporateRegistry) {
    printWarn('CorporateRegistry not deployed.');
    return;
  }

  const domain = await pickCompanyDomain(state);
  if (!domain) return;

  const company = state.companies[domain];
  if (!company.orgTree || !company.orgTree.merkleRoot) {
    printWarn('No Merkle root built. Import CSV, provision accounts, and build tree first.');
    return;
  }

  printHeader('Publish Org Root On-Chain');
  printKV('Company', domain);
  printKV('Company anchor', company.companyAnchor);
  printKV('Merkle root', company.orgTree.merkleRoot);
  printKV('Employees', String(company.orgTree.employees.length));

  const ok = await confirm({ message: 'Publish org root to CorporateRegistry?' });
  if (!ok) return;

  // Only the company's own wallet may publish its root (decision 0026).
  const companyWallet = findWalletByAddress(company.companyWallet);
  if (!companyWallet) {
    printError(`Company wallet ${company.companyWallet} not found in available wallets. Cannot publish.`);
    return;
  }
  if (companyWallet.address !== wallet.address) {
    console.log(`  Switching to company wallet: ${companyWallet.label}`);
  }
  const signer = createSigner(companyWallet, rpcUrl);
  const registry = getContract(signer, 'enterprise/company/CofferdamCorporateRegistry', state.corporateRegistry);

  const tx = await registry.updateOrgRoot(company.companyAnchor, company.orgTree.merkleRoot);
  const receipt = await tx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', tx.hash);

  if (receipt!.status === 1) {
    const orgRoot = await registry.orgRoots(company.companyAnchor);
    const generation = Number(orgRoot.generation);

    updateState(s => {
      if (s.companies[domain]?.orgTree) {
        s.companies[domain].orgTree!.generation = generation;
        s.companies[domain].orgTree!.publishedAt = new Date().toISOString();
        s.companies[domain].orgTree!.txHash = tx.hash;
      }
    });

    printSuccess(`Org root published. Generation: ${generation}`);
  }
}

// ── View tree ─────────────────────────────────────────────────────────

async function viewTree(): Promise<void> {
  const state = loadState();
  const domain = await pickCompanyDomain(state);
  if (!domain) return;

  const company = state.companies[domain];
  if (!company.orgTree) {
    printWarn('No org tree for this company.');
    return;
  }

  printHeader(`Org Tree: ${domain}`);
  printKV('Merkle root', company.orgTree.merkleRoot || '(not built)');
  printKV('Generation', String(company.orgTree.generation));
  printKV('Published at', company.orgTree.publishedAt || 'Not published');
  printKV('Publish tx', company.orgTree.txHash || '—');
  printKV('Employees', String(company.orgTree.employees.length));

  if (company.orgTree.employees.length > 0) {
    console.log('');
    const rows = company.orgTree.employees.map((e, i) => [
      String(i),
      e.name,
      e.title,
      e.managementLevel || '—',
      e.address ? fmtAddr(e.address) : '(not provisioned)',
      `$${e.salary.toLocaleString()}`,
      e.email || '—',
    ]);
    printTable(['#', 'Name', 'Title', 'Level', 'Address', 'Salary', 'Email'], rows);
  }

  if (company.orgTree.merkleRoot) {
    const tree = buildMerkleTree(company.orgTree.employees);
    console.log('');
    printTree(tree);
  }
}

// ── Generate proof ────────────────────────────────────────────────────

async function genProof(): Promise<void> {
  const state = loadState();
  const domain = await pickCompanyDomain(state);
  if (!domain) return;

  const company = state.companies[domain];
  if (!company.orgTree || company.orgTree.employees.length === 0) {
    printWarn('No employees. Import CSV and provision accounts first.');
    return;
  }

  const employeeIdx = await select({
    message: 'Select employee:',
    choices: company.orgTree.employees.map((e, i) => ({
      name: `${e.name} — ${e.title} — ${e.employeeId}`,
      value: i,
    })),
  });

  const employee = company.orgTree.employees[employeeIdx];
  if (!employee.address) {
    printWarn('Employee not provisioned. Run "Provision accounts" first.');
    return;
  }

  const tree = buildMerkleTree(company.orgTree.employees);
  const proofResult = generateMerkleProof(tree, employee.address, employee.title);

  if (!proofResult) {
    printError('Could not generate proof — employee not found in tree.');
    return;
  }

  printHeader('Merkle Proof');
  printKV('Employee', employee.name);
  printKV('Title', employee.title);
  printKV('Address', fmtAddr(employee.address));
  printKV('Leaf hash', proofResult.leaf.leafHash);
  printKV('Root', proofResult.root);
  console.log('\n  Proof (hex32[]):');
  for (let i = 0; i < proofResult.proof.length; i++) {
    console.log(`    [${i}] ${proofResult.proof[i]}`);
  }

  // Save proof to state for use in payroll claim
  updateState(s => {
    if (s.companies[domain]?.orgTree) {
      (s.companies[domain].orgTree as any)._proofs = (s.companies[domain].orgTree as any)._proofs || {};
      (s.companies[domain].orgTree as any)._proofs[employee.address.toLowerCase()] = proofResult.proof;
    }
  });

  printSuccess('Proof saved to state. Use in payroll claim.');
}
