import * as fs from 'fs';
import * as path from 'path';
import { ethers } from 'ethers';

const ARTIFACTS_DIR = path.join(__dirname, '..', '..', '..', '..', 'artifacts', 'contracts');

interface Artifact {
  abi: ethers.InterfaceAbi;
  bytecode: string;
}

export function loadArtifact(contractPath: string): Artifact {
  const parts = contractPath.split('/');
  const fileName = parts[parts.length - 1];
  const solDir = path.join(ARTIFACTS_DIR, contractPath + '.sol');

  // First try the assumed path (filename matches contract name)
  const assumedPath = path.join(solDir, fileName + '.json');
  if (fs.existsSync(assumedPath)) {
    const raw = fs.readFileSync(assumedPath, 'utf-8');
    const parsed = JSON.parse(raw);
    return { abi: parsed.abi, bytecode: parsed.bytecode };
  }

  // Fallback: search for any non-dbg .json in the .sol directory
  // (handles cases like MockUSDC.sol containing contract USDC)
  if (fs.existsSync(solDir) && fs.statSync(solDir).isDirectory()) {
    const jsonFiles = fs.readdirSync(solDir).filter(f => f.endsWith('.json') && !f.endsWith('.dbg.json'));
    if (jsonFiles.length > 0) {
      const raw = fs.readFileSync(path.join(solDir, jsonFiles[0]), 'utf-8');
      const parsed = JSON.parse(raw);
      return { abi: parsed.abi, bytecode: parsed.bytecode };
    }
  }

  throw new Error(`Artifact not found: ${solDir}/${fileName}.json. Run 'yarn compile' first.`);
}

export async function deployContract(
  signer: ethers.Wallet,
  contractPath: string,
  ...args: any[]
): Promise<ethers.Contract> {
  const { abi, bytecode } = loadArtifact(contractPath);
  const factory = new ethers.ContractFactory(abi, bytecode, signer);
  const contract = await factory.deploy(...args);
  await contract.waitForDeployment();
  return contract as ethers.Contract;
}

export function getContract(
  signer: ethers.Wallet,
  contractPath: string,
  address: string
): ethers.Contract {
  const { abi } = loadArtifact(contractPath);
  return new ethers.Contract(address, abi, signer);
}

export function getReadContract(
  provider: ethers.Provider,
  contractPath: string,
  address: string
): ethers.Contract {
  const { abi } = loadArtifact(contractPath);
  return new ethers.Contract(address, abi, provider);
}
