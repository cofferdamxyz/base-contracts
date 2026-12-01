import { ethers } from 'ethers';

export interface PrefundedWallet {
  label: string;
  address: string;
  privateKey: string;
}

const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const ANVIL_PATH = "m/44'/60'/0'/0";
const WALLET_COUNT = 10;

export const ANVIL_WALLETS: PrefundedWallet[] = Array.from(
  { length: WALLET_COUNT },
  (_, i) => {
    const w = ethers.HDNodeWallet.fromMnemonic(
      ethers.Mnemonic.fromPhrase(ANVIL_MNEMONIC),
      `${ANVIL_PATH}/${i}`
    );
    const roles = ['deployer', 'finance', 'hr', 'manager', 'worker-1', 'worker-2', 'worker-3', 'witness', 'arbitrator', 'spare'];
    return {
      label: `Account #${i} (${roles[i]})`,
      address: w.address,
      privateKey: w.privateKey,
    };
  }
);

export function getWallets(): PrefundedWallet[] {
  return ANVIL_WALLETS;
}

export function findWalletByAddress(address: string): PrefundedWallet | undefined {
  return ANVIL_WALLETS.find(w => w.address.toLowerCase() === address.toLowerCase());
}

export function createSigner(wallet: PrefundedWallet, rpcUrl: string): ethers.Wallet {
  return new ethers.Wallet(wallet.privateKey, new ethers.JsonRpcProvider(rpcUrl));
}

export function shortenAddr(addr: string): string {
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}
