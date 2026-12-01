import { ethers } from 'ethers';
import { input, confirm } from '@inquirer/prompts';
import { loadState, updateState } from '../lib/config';
import { PrefundedWallet, createSigner } from '../lib/wallets';
import { deployContract } from '../lib/artifacts';
import { printHeader, printKV, printSuccess, printWarn, fmtAddr, fmtUsdc } from '../lib/format';

const DEFAULT_USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

export async function deployMenu(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();

  console.log('\n  Current deployment state:');
  printKV('CompanyRegistry', state.companyRegistry || 'not deployed');
  printKV('CorporateRegistry', state.corporateRegistry || 'not deployed');
  printKV('EscrowFactory', state.escrowFactory || 'not deployed');
  printKV('USDC', state.usdcAddress || 'not deployed');

  const action = await confirm({
    message: '\nDeploy all enterprise contracts + simulated Circle DAA USDC?',
    default: true,
  });
  if (!action) return;

  const signer = createSigner(wallet, rpcUrl);

  // ── 1. Deploy USDC (simulated Circle DAA) ────────────────────────────
  printHeader('Step 1: Deploy USDC (Simulated Circle DAA)');

  const useExisting = state.usdcAddress
    ? await confirm({ message: `USDC already at ${fmtAddr(state.usdcAddress)}. Reuse?`, default: true })
    : false;

  let usdcAddress: string;
  if (useExisting && state.usdcAddress) {
    usdcAddress = state.usdcAddress;
    printSuccess(`Reusing USDC at ${fmtAddr(usdcAddress)}`);
  } else {
    const token = await deployContract(signer, 'test/MockUSDC', 'USD Coin', 'USDC');
    usdcAddress = await token.getAddress();
    printKV('USDC address', usdcAddress);
    printKV('Name', 'USD Coin');
    printKV('Symbol', 'USDC');
    printKV('Decimals', '6');

    updateState(s => {
      s.usdcAddress = usdcAddress;
      s.usdc = {
        address: usdcAddress,
        name: 'USD Coin',
        symbol: 'USDC',
        decimals: 6,
        deployTxHash: token.deploymentTransaction()?.hash || '',
        deployedAt: new Date().toISOString(),
      };
    });
    printSuccess('USDC deployed (simulates Circle DAA mint contract)');
  }

  // ── 2. Deploy CompanyRegistry ────────────────────────────────────────
  printHeader('Step 2: Deploy CofferdamCompanyRegistry');
  // The deployer is the registrar (owner) on Anvil; the Cofferdam Safe is on mainnet.
  const companyReg = await deployContract(signer, 'company/CofferdamCompanyRegistry', signer.address);
  const companyRegAddr = await companyReg.getAddress();
  printKV('CofferdamCompanyRegistry', companyRegAddr);

  // ── 3. Deploy CorporateRegistry ──────────────────────────────────────
  printHeader('Step 3: Deploy CofferdamCorporateRegistry');
  const corporateReg = await deployContract(signer, 'company/CofferdamCorporateRegistry', companyRegAddr, signer.address);
  const corporateRegAddr = await corporateReg.getAddress();
  printKV('CofferdamCorporateRegistry', corporateRegAddr);

  // ── 4. Deploy EscrowFactory ──────────────────────────────────────────
  printHeader('Step 4: Deploy EscrowFactory');
  // Owner and one caller: the CLI's wallet, on Anvil only; the token allowlist: USDC only.
  const escrowFactory = await deployContract(signer, 'escrow/EscrowFactory', signer.address, [signer.address], [usdcAddress]);
  const escrowFactoryAddr = await escrowFactory.getAddress();
  printKV('EscrowFactory', escrowFactoryAddr);

  // ── Save ─────────────────────────────────────────────────────────────
  updateState(s => {
    s.companyRegistry = companyRegAddr;
    s.corporateRegistry = corporateRegAddr;
    s.escrowFactory = escrowFactoryAddr;
    s.usdcAddress = usdcAddress;
  });

  printHeader('Deployment Complete');
  printSuccess('All enterprise contracts deployed.');
  console.log(`\n  State saved to .cofferdam-enterprise.json`);
}

// ── Simulated Circle DAA mint ──────────────────────────────────────────

export async function circleMintMenu(rpcUrl: string, wallet: PrefundedWallet): Promise<void> {
  const state = loadState();
  if (!state.usdcAddress) {
    printWarn('USDC not deployed. Run deploy first.');
    return;
  }

  printHeader('Simulated Circle DAA Mint');

  const domain = await input({ message: 'Company domain to mint for:' });
  const canonicalDomain = domain.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '');
  const company = state.companies[canonicalDomain];

  if (!company) {
    printWarn(`Company ${canonicalDomain} not registered. Register it first.`);
    return;
  }

  const amountStr = await input({ message: 'Amount to mint (USDC units):', default: '1000000' });
  const amount = ethers.parseUnits(amountStr, 6);

  printKV('Company', canonicalDomain);
  printKV('Mint to (company treasury)', fmtAddr(company.companyWallet));
  printKV('Amount', fmtUsdc(amount));
  printKV('USDC contract', fmtAddr(state.usdcAddress));

  const ok = await confirm({ message: 'Mint USDC to company treasury? (simulates Circle DAA mint-to-company)' });
  if (!ok) return;

  const signer = createSigner(wallet, rpcUrl);
  const erc20Abi = ['function mint(address to, uint256 amount)', 'function balanceOf(address) view returns (uint256)'];
  const usdc = new ethers.Contract(state.usdcAddress, erc20Abi, signer);

  const tx = await usdc.mint(company.companyWallet, amount);
  const receipt = await tx.wait();
  printKV('Status', receipt!.status === 1 ? '✓ Success' : '✗ Failed');
  printKV('Tx', tx.hash);

  const balance = await usdc.balanceOf(company.companyWallet);
  printKV('Company treasury USDC balance', fmtUsdc(balance));

  updateState(s => {
    if (s.companies[canonicalDomain]) {
      s.companies[canonicalDomain].circleMintAddress = state.usdcAddress;
      s.companies[canonicalDomain].circleMintTxHash = tx.hash;
      s.companies[canonicalDomain].circleMintAmount = amountStr;
    }
  });

  printSuccess(`Minted ${amountStr} USDC for ${canonicalDomain}`);
}
