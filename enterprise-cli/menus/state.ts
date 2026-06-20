import { ethers } from 'ethers';
import { loadState } from '../lib/config';
import { PrefundedWallet } from '../lib/wallets';
import { getReadContract } from '../lib/artifacts';
import { printHeader, printKV, printWarn, printSuccess, fmtAddr, fmtUsdc, printTable } from '../lib/format';

export async function stateDashboard(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  const provider = new ethers.JsonRpcProvider(rpcUrl);

  printHeader('Enterprise State Dashboard');

  // ── Contracts ────────────────────────────────────────────────────────
  console.log('\n  Deployed Contracts:');
  printKV('CompanyRegistry', state.companyRegistry || 'not deployed');
  printKV('CorporateRegistry', state.corporateRegistry || 'not deployed');
  printKV('EscrowFactory', state.escrowFactory || 'not deployed');
  printKV('USDC', state.usdcAddress || 'not deployed');

  // ── USDC balance ─────────────────────────────────────────────────────
  if (state.usdcAddress) {
    const erc20Abi = ['function balanceOf(address) view returns (uint256)', 'function totalSupply() view returns (uint256)'];
    const usdc = new ethers.Contract(state.usdcAddress, erc20Abi, provider);
    const balance = await usdc.balanceOf(wallet.address);
    const totalSupply = await usdc.totalSupply();
    printKV('\nDeployer USDC balance', fmtUsdc(balance));
    printKV('USDC total supply', fmtUsdc(totalSupply));
  }

  // ── Companies summary ────────────────────────────────────────────────
  const companies = Object.values(state.companies);
  if (companies.length === 0) {
    printWarn('\nNo companies registered.');
    return;
  }

  console.log('\n  Companies:');
  const rows = companies.map(c => [
    c.domain,
    fmtAddr(c.companyWallet),
    c.paused ? 'PAUSED' : 'active',
    String(c.escrows.length),
    c.orgTree ? String(c.orgTree.employees.length) : '—',
    c.orgTree?.merkleRoot ? c.orgTree.merkleRoot.slice(0, 12) + '...' : '—',
    c.circleMintAmount || '—',
  ]);
  printTable(['Domain', 'Wallet', 'Status', 'Escrows', 'Employees', 'OrgRoot', 'Circle Mint'], rows);

  // ── Escrow breakdown ─────────────────────────────────────────────────
  let totalEscrows = 0;
  let spotCount = 0;
  let payrollCount = 0;
  let fundedAmount = 0n;

  for (const company of companies) {
    for (const escrow of company.escrows) {
      totalEscrows++;
      if (escrow.type === 'spot') spotCount++;
      else payrollCount++;

      // Try to read on-chain funded amount
      if (rpcUrl && state.usdcAddress) {
        try {
          if (escrow.type === 'spot') {
            const e = getReadContract(provider, 'enterprise/escrow/CofferdamSpotEscrow', escrow.address);
            const amt = await e.fundedAmount();
            fundedAmount += amt;
          } else {
            const e = getReadContract(provider, 'enterprise/escrow/CofferdamPayrollEscrow', escrow.address);
            const amt = await e.fundedAmount();
            fundedAmount += amt;
          }
        } catch { /* skip if contract not reachable */ }
      }
    }
  }

  console.log('\n  Escrow Summary:');
  printKV('Total escrows', String(totalEscrows));
  printKV('Spot escrows', String(spotCount));
  printKV('Payroll escrows', String(payrollCount));
  printKV('Total USDC locked', fmtUsdc(fundedAmount));

  // ── State file info ──────────────────────────────────────────────────
  printKV('\nState file', '.cofferdam-enterprise.json');
  printKV('Last updated', state.lastUpdated);
}
