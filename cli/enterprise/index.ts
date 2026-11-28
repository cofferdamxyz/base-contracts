import 'dotenv/config';
import { select } from '@inquirer/prompts';
import { loadState } from './lib/config';
import { getWallets } from './lib/wallets';
import { printHeader, printKV, printWarn, fmtAddr, fmtUsdc } from './lib/format';
import { deployMenu, circleMintMenu } from './menus/deploy';
import { companyMenu } from './menus/company';
import { orgTreeMenu } from './menus/orgtree';
import { spotMenu } from './menus/spot';
import { payrollMenu } from './menus/payroll';
import { stateDashboard } from './menus/state';
import { ethers } from 'ethers';

const DEFAULT_RPC = 'http://127.0.0.1:8545';

async function main(): Promise<void> {
  console.log('\n  ╔══════════════════════════════════════════════════╗');
  console.log('  ║  Cofferdam Enterprise CLI — Proprietary Testing  ║');
  console.log('  ║  Company lifecycle · Escrow · Payroll · USDC     ║');
  console.log('  ╚══════════════════════════════════════════════════╝\n');

  const rpcUrl = process.env.RPC_URL || process.env.BASE_SEPOLIA_RPC_URL || DEFAULT_RPC;
  const state = loadState();

  // Show current state summary
  if (state.companyRegistry) {
    console.log('  Current deployment:');
    printKV('CompanyRegistry', fmtAddr(state.companyRegistry));
    printKV('CorporateRegistry', state.corporateRegistry ? fmtAddr(state.corporateRegistry) : '—');
    printKV('EscrowFactory', state.escrowFactory ? fmtAddr(state.escrowFactory) : '—');
    printKV('USDC', state.usdcAddress ? fmtAddr(state.usdcAddress) : '—');
    printKV('Companies', String(Object.keys(state.companies).length));
    console.log('');
  } else {
    printWarn('No enterprise contracts deployed. Start with "Deploy contracts".\n');
  }

  const wallets = getWallets();
  const walletChoice = await select({
    message: 'Select wallet:',
    choices: wallets.map((w, i) => ({
      name: `${w.label} — ${fmtAddr(w.address)}`,
      value: i,
    })),
  });
  const wallet = wallets[walletChoice];

  // Show USDC balance if deployed
  if (state.usdcAddress) {
    try {
      const provider = new ethers.JsonRpcProvider(rpcUrl);
      const erc20Abi = ['function balanceOf(address) view returns (uint256)'];
      const usdc = new ethers.Contract(state.usdcAddress, erc20Abi, provider);
      const balance = await usdc.balanceOf(wallet.address);
      console.log(`  Wallet USDC balance: ${fmtUsdc(balance)}\n`);
    } catch { /* skip if node not running */ }
  }

  while (true) {
    const action = await select({
      message: '\nEnterprise menu:',
      choices: [
        { name: '📊 Dashboard — full state overview', value: 'dashboard' },
        { name: '🚀 Deploy contracts + simulated Circle DAA USDC', value: 'deploy' },
        { name: '💵 Circle DAA mint — mint USDC for company', value: 'mint' },
        { name: '🏢 Company — register, info, pause', value: 'company' },
        { name: '🌳 Org tree — CSV import, build Merkle, publish root', value: 'orgtree' },
        { name: '⚡ Spot escrow — create, fund, check-in/out, release', value: 'spot' },
        { name: '📅 Payroll escrow — create, fund, approve, claim', value: 'payroll' },
        { name: '❌ Exit', value: 'exit' },
      ],
    });

    if (action === 'exit') {
      console.log('\n  Bye!\n');
      break;
    }

    try {
      switch (action) {
        case 'dashboard':
          await stateDashboard(rpcUrl, wallet);
          break;
        case 'deploy':
          await deployMenu(rpcUrl, wallet);
          break;
        case 'mint':
          await circleMintMenu(rpcUrl, wallet);
          break;
        case 'company':
          await companyMenu(rpcUrl, wallet);
          break;
        case 'orgtree':
          await orgTreeMenu(rpcUrl, wallet);
          break;
        case 'spot':
          await spotMenu(rpcUrl, wallet);
          break;
        case 'payroll':
          await payrollMenu(rpcUrl, wallet);
          break;
      }
    } catch (err: any) {
      if (err.message?.includes('ExitPromptError') || err.name === 'ExitPromptError') {
        console.log('\n  Bye!\n');
        break;
      }
      console.error('\n  ✗ Error:', err.message || err);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
