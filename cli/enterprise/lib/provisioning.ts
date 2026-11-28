import { ethers } from 'ethers';
import { CsvEmployee, ManagementLevel } from './csv';

// ── Account Provisioning ──────────────────────────────────────────────
//
// After importing a Workday CSV, we provision deterministic Ethereum
// wallets for each employee. This simulates the real-world flow where
// Cofferdam creates or links wallet accounts for company employees.
//
// Derivation: company-specific mnemonic (Anvil base + company domain salt)
// → HD path m/44'/60'/0'/0/<employee_index>
//
// In production, employees would bind their own Self.xyz identity to
// these addresses via the app. For testing, the CLI holds the private keys.

const BASE_MNEMONIC = 'test test test test test test test test test test test junk';
const BASE_PATH = "m/44'/60'/0'/0";

export interface ProvisionedAccount {
  employeeId: string;
  name: string;
  title: string;
  salary: number;
  department?: string;
  email?: string;
  managerId?: string;
  managementLevel?: ManagementLevel;
  isManager?: boolean;
  workerType?: string;
  // Provisioned wallet
  address: string;
  privateKey: string;
  derivationPath: string;
}

export function deriveCompanyMnemonic(companyDomain: string): string {
  // Create a deterministic mnemonic from the base + company domain
  // This ensures each company gets its own wallet namespace
  const seed = ethers.id(`${BASE_MNEMONIC}:${companyDomain}`);
  // Generate 12 words from the seed hash (deterministic for testing)
  const entropy = ethers.getBytes(ethers.keccak256(ethers.getBytes(seed))).slice(0, 16);
  const mnemonic = ethers.Mnemonic.fromEntropy(entropy);
  return mnemonic.phrase;
}

export function provisionAccounts(
  companyDomain: string,
  employees: CsvEmployee[]
): ProvisionedAccount[] {
  const mnemonic = deriveCompanyMnemonic(companyDomain);
  const base = ethers.HDNodeWallet.fromMnemonic(
    ethers.Mnemonic.fromPhrase(mnemonic),
    BASE_PATH
  );

  return employees.map((emp, index) => {
    const child = base.deriveChild(index);
    // Auto-derive email@domain.com if not provided in CSV
    const email = emp.email || deriveEmail(emp.name, companyDomain);
    return {
      employeeId: emp.employeeId,
      name: emp.name,
      title: emp.title,
      salary: emp.salary,
      department: emp.department,
      email,
      managerId: emp.managerId,
      managementLevel: emp.managementLevel,
      isManager: emp.isManager,
      workerType: emp.workerType,
      address: child.address,
      privateKey: child.privateKey,
      derivationPath: `${BASE_PATH}/${index}`,
    };
  });
}

function deriveEmail(name: string, domain: string): string {
  const parts = name.toLowerCase().split(/\s+/);
  const first = parts[0] || '';
  const last = parts.length > 1 ? parts[parts.length - 1] : '';
  const handle = last ? `${first}.${last}` : first;
  return `${handle}@${domain}`;
}

export function createEmployeeSigner(
  account: ProvisionedAccount,
  rpcUrl: string
): ethers.Wallet {
  return new ethers.Wallet(account.privateKey, new ethers.JsonRpcProvider(rpcUrl));
}

// Resolve manager_id → index in the provisioned accounts array
export function resolveManagerIndices(accounts: ProvisionedAccount[]): (number | undefined)[] {
  const idToIndex = new Map<string, number>();
  accounts.forEach((a, i) => idToIndex.set(a.employeeId, i));

  return accounts.map(a =>
    a.managerId ? idToIndex.get(a.managerId) : undefined
  );
}
