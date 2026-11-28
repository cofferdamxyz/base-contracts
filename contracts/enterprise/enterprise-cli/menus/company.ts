import { ethers } from 'ethers';
import { select, input, confirm } from '@inquirer/prompts';
import {
  loadState, updateState, canonicalizeDomain,
  deriveCompanyAnchor, deriveDomainHash,
  Company, listCompanies,
} from '../lib/config';
import { PrefundedWallet, createSigner, getWallets } from '../lib/wallets';
import { getContract, getReadContract } from '../lib/artifacts';
import { printHeader, printKV, printSuccess, printWarn, printError, fmtAddr, printTable } from '../lib/format';

export async function companyMenu(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const action = await select({
    message: '\nCompany menu:',
    choices: [
      { name: '🏢 Register a company (domain proof)', value: 'register' },
      { name: '📋 Company info & on-chain state', value: 'info' },
      { name: '📊 List all companies', value: 'list' },
      { name: '⚡ Pause / unpause company', value: 'pause' },
      { name: '🔙 Back', value: 'back' },
    ],
  });

  if (action === 'back') return;

  switch (action) {
    case 'register': await registerCompany(rpcUrl, wallet); break;
    case 'info': await companyInfo(rpcUrl, wallet); break;
    case 'list': listAllCompanies(); break;
    case 'pause': await pauseMenu(rpcUrl, wallet); break;
  }
}

// ── Register ──────────────────────────────────────────────────────────

async function registerCompany(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  if (!state.companyRegistry) {
    printWarn('Enterprise contracts not deployed. Run Deploy first.');
    return;
  }

  printHeader('Register Company (Domain Proof)');

  const domain = await input({ message: 'Company domain (e.g. acme.com):' });
  const canonicalDomain = canonicalizeDomain(domain);
  const domainHash = deriveDomainHash(canonicalDomain);
  const companyAnchor = deriveCompanyAnchor(canonicalDomain);

  printKV('Canonical domain', canonicalDomain);
  printKV('Domain hash', domainHash);
  printKV('Company anchor', companyAnchor);

  // Simulate DNS TXT challenge
  const dnsProofHash = ethers.id(`cofferdam-site-verification=${canonicalDomain}-${Date.now()}`);
  printKV('Simulated DNS proof', dnsProofHash);
  console.log('\n  In production: company publishes TXT record');
  console.log('  _cofferdam-verify.' + canonicalDomain + ' = cofferdam-site-verification=<hash>');
  console.log('  Cofferdam backend verifies DNS, submits proof on-chain.');

  // The company's own wallet (its Safe in production): it signs every later
  // change to the company's on-chain state (decision 0026).
  const wallets = getWallets();
  const walletChoice = await select({
    message: "Select the company's wallet (its Safe; signs org-root and witness changes):",
    choices: wallets.slice(0, 5).map((w, i) => ({
      name: `${w.label} — ${fmtAddr(w.address)}`,
      value: i,
    })),
    default: 0, // deployer acts as company treasury in testing
  });

  const ok = await confirm({ message: 'Register this company?' });
  if (!ok) return;

  const signer = createSigner(wallet, rpcUrl);
  const registry = getContract(signer, 'enterprise/company/CofferdamCompanyRegistry', state.companyRegistry);

  // The registrar (the registry owner: the deployer on Anvil) records the company and its wallet.
  const tx = await registry.registerCompany(domainHash, companyAnchor, wallets[walletChoice].address, dnsProofHash);
  const receipt = await tx.wait();

  if (receipt!.status !== 1) {
    printError('Registration failed on-chain.');
    return;
  }

  printKV('Status', '✓ Success');
  printKV('Tx', tx.hash);

  // Read back the registration; the wallet is what the registrar recorded.
  const registration = await registry.companies(domainHash);
  const companyWallet: string = registration.companyWallet;

  updateState(s => {
    s.companies[canonicalDomain] = {
      domain: canonicalDomain,
      companyAnchor,
      domainHash,
      companyWallet,
      paused: false,
      registeredAt: new Date().toISOString(),
      registeredTxHash: tx.hash,
      escrows: [],
    };
  });

  printSuccess(`Company "${canonicalDomain}" registered.`);
  console.log(`  State saved to .cofferdam-enterprise.json`);
}

// ── Company info ──────────────────────────────────────────────────────

async function companyInfo(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  if (!state.companyRegistry) {
    printWarn('Enterprise contracts not deployed.');
    return;
  }

  const domain = await pickCompanyDomain(state);
  if (!domain) return;

  const company = state.companies[domain];
  const provider = new ethers.JsonRpcProvider(rpcUrl);

  printHeader(`Company: ${domain}`);
  printKV('Company anchor', company.companyAnchor);
  printKV('Company wallet', fmtAddr(company.companyWallet));
  printKV('Paused', company.paused ? 'YES' : 'No');
  printKV('Registered at', company.registeredAt);
  printKV('Register tx', company.registeredTxHash);

  // On-chain state
  const companyReg = getReadContract(provider, 'enterprise/company/CofferdamCompanyRegistry', state.companyRegistry);
  const onChain = await companyReg.companies(company.domainHash);
  printKV('\nOn-chain companyWallet', fmtAddr(onChain.companyWallet));
  printKV('On-chain paused', onChain.paused ? 'YES' : 'No');
  printKV('On-chain registeredAt', new Date(Number(onChain.registeredAt) * 1000).toISOString());

  if (state.corporateRegistry) {
    const corpReg = getReadContract(provider, 'enterprise/company/CofferdamCorporateRegistry', state.corporateRegistry);
    const orgRoot = await corpReg.orgRoots(company.companyAnchor);
    printKV('\nOrg root', orgRoot.root);
    printKV('Generation', orgRoot.generation.toString());
    printKV('Updated at', Number(orgRoot.updatedAt) > 0
      ? new Date(Number(orgRoot.updatedAt) * 1000).toISOString()
      : 'Never');
    const isPaused = await corpReg.pausedCompanies(company.companyAnchor);
    printKV('Corp paused', isPaused ? 'YES' : 'No');
  }

  if (company.orgTree) {
    console.log('\n  Org tree:');
    printKV('Merkle root', company.orgTree.merkleRoot);
    printKV('Employees', String(company.orgTree.employees.length));
    printKV('Generation', String(company.orgTree.generation));
    printKV('Published at', company.orgTree.publishedAt);
  }

  if (company.escrows.length > 0) {
    console.log('\n  Escrows:');
    const rows = company.escrows.map(e => [
      fmtAddr(e.address),
      e.type,
      e.state,
      e.amount + ' USDC',
    ]);
    printTable(['Address', 'Type', 'State', 'Amount'], rows);
  }

  if (company.circleMintAmount) {
    console.log('\n  Circle DAA (simulated):');
    printKV('Mint amount', company.circleMintAmount + ' USDC');
    printKV('Mint tx', company.circleMintTxHash || '—');
  }
}

// ── List ──────────────────────────────────────────────────────────────

function listAllCompanies(): void {
  const state = loadState();
  const companies = listCompanies(state);

  if (companies.length === 0) {
    printWarn('No companies registered.');
    return;
  }

  printHeader('Registered Companies');
  const rows = companies.map(c => [
    c.domain,
    fmtAddr(c.companyWallet),
    c.paused ? 'PAUSED' : 'active',
    String(c.escrows.length),
    c.orgTree ? String(c.orgTree.employees.length) : '—',
  ]);
  printTable(['Domain', 'Wallet', 'Status', 'Escrows', 'Employees'], rows);
}

// ── Pause / unpause ────────────────────────────────────────────────────

async function pauseMenu(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  if (!state.companyRegistry) {
    printWarn('Enterprise contracts not deployed.');
    return;
  }

  const action = await select({
    message: 'Pause menu:',
    choices: [
      { name: 'Pause company', value: 'pause' },
      { name: 'Unpause company', value: 'unpause' },
      { name: 'Back', value: 'back' },
    ],
  });
  if (action === 'back') return;

  const domain = await pickCompanyDomain(state);
  if (!domain) return;

  const company = state.companies[domain];
  const ok = await confirm({ message: `${action === 'pause' ? 'Pause' : 'Unpause'} ${domain}?` });
  if (!ok) return;

  const signer = createSigner(wallet, rpcUrl);
  const registry = getContract(signer, 'enterprise/company/CofferdamCompanyRegistry', state.companyRegistry);

  const tx = action === 'pause'
    ? await registry.pauseCompany(company.domainHash)
    : await registry.unpauseCompany(company.domainHash);
  const receipt = await tx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', tx.hash);

  updateState(s => {
    if (s.companies[domain]) {
      s.companies[domain].paused = action === 'pause';
    }
  });
}

// ── Helpers ───────────────────────────────────────────────────────────

export async function pickCompanyDomain(state: ReturnType<typeof loadState>): Promise<string | null> {
  const companies = Object.keys(state.companies);
  if (companies.length === 0) {
    printWarn('No companies registered. Register one first.');
    return null;
  }
  const choice = await select({
    message: 'Select company:',
    choices: companies.map(d => ({
      name: `${d} — ${state.companies[d].escrows.length} escrows`,
      value: d,
    })),
  });
  return choice;
}
