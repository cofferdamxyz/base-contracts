import * as fs from 'fs';
import * as path from 'path';
import { ManagementLevel } from './csv';

// ── Types ─────────────────────────────────────────────────────────────

export interface Employee {
  // HR data (from Workday CSV or manual entry)
  employeeId: string;
  name: string;
  title: string;              // job title from HR system
  salary: number;             // annual salary in USD
  department?: string;
  email?: string;
  managerId?: string;         // references another employee_id
  managementLevel?: ManagementLevel;  // CEO, C-Type Executive, VP, Director, Manager, etc.
  isManager?: boolean;        // Workday "Is Manager" field
  workerType?: string;        // Employee, Contingent Worker
  // Provisioned wallet (generated after CSV import)
  address: string;            // provisioned EVM address
  privateKey?: string;        // testing only — not stored in production
  derivationPath?: string;
}

export interface OrgTree {
  employees: Employee[];
  merkleRoot: string;
  generation: number;
  publishedAt: string;   // ISO timestamp
  txHash?: string;
}

export interface EscrowRecord {
  address: string;
  type: 'spot' | 'payroll';
  companyDomain: string;
  funder: string;
  workerNullifier?: string;  // spot, older records only: the CLI now passes zero (decision 0059)
  recruiter?: string;        // spot: awards the worker, assigns the witness
  witness?: string;          // spot: checks the worker in and out
  arbiter?: string;          // spot: resolves a dispute
  workerRole?: string;       // payroll: the employee's job title (org-tree role)
  managerRole?: string;      // payroll: the approving job title (org-tree role)
  workerAddress?: string;    // spot: the awarded worker; payroll: the named worker
  amount: string;            // USDC human units
  state: string;             // Created, Funded, Active, Pending, Released, etc.
  createdAt: string;
  txHash: string;
  payPeriodStart?: number;
  payPeriodEnd?: number;
  managerApproval?: boolean;
  managerApproved?: boolean;
}

export interface Company {
  domain: string;
  companyAnchor: string;
  domainHash: string;
  companyWallet: string;
  paused: boolean;
  registeredAt: string;
  registeredTxHash: string;
  orgTree?: OrgTree;
  escrows: EscrowRecord[];
  circleMintAddress?: string;  // USDC contract deployed for this company (simulated DAA)
  circleMintTxHash?: string;
  circleMintAmount?: string;
}

export interface EnterpriseState {
  // Deployed contract addresses
  companyRegistry?: string;
  corporateRegistry?: string;
  escrowFactory?: string;
  usdcAddress?: string;

  // USDC deployment (simulated Circle DAA)
  usdc?: {
    address: string;
    name: string;
    symbol: string;
    decimals: number;
    deployTxHash: string;
    deployedAt: string;
  };

  // Companies keyed by canonical domain
  companies: Record<string, Company>;

  // Metadata
  lastRpcUrl?: string;
  lastUpdated: string;
}

// ── Persistence ───────────────────────────────────────────────────────

const STATE_PATH = path.join(__dirname, '..', '..', '..', '..', '.cofferdam-enterprise.json');

export function loadState(): EnterpriseState {
  if (fs.existsSync(STATE_PATH)) {
    const raw = fs.readFileSync(STATE_PATH, 'utf-8');
    return JSON.parse(raw);
  }
  return {
    companies: {},
    lastUpdated: new Date().toISOString(),
  };
}

export function saveState(state: EnterpriseState): void {
  state.lastUpdated = new Date().toISOString();
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

export function updateState(mutator: (state: EnterpriseState) => void): EnterpriseState {
  const state = loadState();
  mutator(state);
  saveState(state);
  return state;
}

// ── Company helpers ───────────────────────────────────────────────────

export function getCompany(state: EnterpriseState, domain: string): Company | undefined {
  return state.companies[domain.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '')];
}

export function getCompanyByAnchor(state: EnterpriseState, anchor: string): Company | undefined {
  return Object.values(state.companies).find(c => c.companyAnchor === anchor);
}

export function listCompanies(state: EnterpriseState): Company[] {
  return Object.values(state.companies);
}

export function addEscrow(state: EnterpriseState, domain: string, escrow: EscrowRecord): void {
  const company = getCompany(state, domain);
  if (!company) throw new Error(`Company ${domain} not found in state`);
  company.escrows.push(escrow);
}

export function updateEscrow(state: EnterpriseState, escrowAddr: string, updates: Partial<EscrowRecord>): void {
  for (const company of Object.values(state.companies)) {
    const escrow = company.escrows.find(e => e.address.toLowerCase() === escrowAddr.toLowerCase());
    if (escrow) {
      Object.assign(escrow, updates);
      return;
    }
  }
}

export function findEscrow(state: EnterpriseState, escrowAddr: string): EscrowRecord | undefined {
  for (const company of Object.values(state.companies)) {
    const escrow = company.escrows.find(e => e.address.toLowerCase() === escrowAddr.toLowerCase());
    if (escrow) return escrow;
  }
  return undefined;
}

export function canonicalizeDomain(domain: string): string {
  return domain.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '');
}

export function deriveCompanyAnchor(canonicalDomain: string): string {
  const { ethers } = require('ethers') as typeof import('ethers');
  return ethers.solidityPackedKeccak256(
    ['string', 'string'],
    ['cofferdam-company-v1', canonicalDomain]
  );
}

export function deriveDomainHash(canonicalDomain: string): string {
  const { ethers } = require('ethers') as typeof import('ethers');
  return ethers.id(canonicalDomain);
}
