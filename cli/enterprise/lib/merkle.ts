import { ethers } from 'ethers';

// ── Merkle Tree ───────────────────────────────────────────────────────
//
// Builds a binary Merkle tree matching the Solidity verification in
// CofferdamPayrollEscrow._verifyMerkleProof:
//   leaf = keccak256(abi.encode(workerAddress, workerRole))
//   node = keccak256(abi.encodePacked(min(a,b), max(a,b)))
//
// The tree is built bottom-up. If the number of leaves is not a power of 2,
// the last node is duplicated (standard padding).

export interface MerkleLeaf {
  address: string;
  title: string;   // job title used as on-chain role identifier
  leafHash: string;
  name?: string;    // employee display name
}

export interface MerkleTree {
  leaves: MerkleLeaf[];
  layers: string[][];   // layers[0] = leaves, layers[last] = [root]
  root: string;
}

export interface MerkleProof {
  leaf: MerkleLeaf;
  proof: string[];
  root: string;
}

function hashLeaf(address: string, title: string): string {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(['address', 'bytes32'], [address, ethers.id(title)])
  );
}

function hashPair(a: string, b: string): string {
  const sorted = a < b ? [a, b] : [b, a];
  return ethers.keccak256(
    ethers.solidityPacked(['bytes32', 'bytes32'], sorted)
  );
}

export function buildMerkleTree(
  employees: { address: string; title: string; name?: string }[]
): MerkleTree {
  if (employees.length === 0) {
    throw new Error('Cannot build Merkle tree from empty employee list');
  }

  const leaves: MerkleLeaf[] = employees.map(e => ({
    address: e.address,
    title: e.title,
    leafHash: hashLeaf(e.address, e.title),
    name: e.name,
  }));

  const layers: string[][] = [];
  let current = leaves.map(l => l.leafHash);

  while (current.length > 1) {
    layers.push([...current]);
    const next: string[] = [];
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i];
      const right = i + 1 < current.length ? current[i + 1] : current[i];
      next.push(hashPair(left, right));
    }
    current = next;
  }

  layers.push([...current]);

  return {
    leaves,
    layers,
    root: current[0],
  };
}

export function generateMerkleProof(
  tree: MerkleTree,
  address: string,
  title: string
): MerkleProof | null {
  const leafHash = hashLeaf(address, title);
  const leaf = tree.leaves.find(l => l.leafHash === leafHash);
  if (!leaf) return null;

  let index = tree.layers[0].findIndex(h => h === leafHash);
  if (index === -1) return null;

  const proof: string[] = [];
  for (let i = 0; i < tree.layers.length - 1; i++) {
    const layer = tree.layers[i];
    const siblingIndex = index % 2 === 0 ? index + 1 : index - 1;
    const sibling = siblingIndex < layer.length ? layer[siblingIndex] : layer[index];
    proof.push(sibling);
    index = Math.floor(index / 2);
  }

  return { leaf, proof, root: tree.root };
}

export function verifyMerkleProof(
  leafHash: string,
  proof: string[],
  root: string
): boolean {
  let computed = leafHash;
  for (const sibling of proof) {
    computed = hashPair(computed, sibling);
  }
  return computed === root;
}

export function printTree(tree: MerkleTree): void {
  console.log(`\n  Merkle root: ${tree.root}`);
  console.log(`  Leaves: ${tree.leaves.length}`);
  console.log(`  Layers: ${tree.layers.length}`);
  console.log('');
  for (const leaf of tree.leaves) {
    console.log(`    ${leaf.name || leaf.address.slice(0, 10)}...  title=${leaf.title}  hash=${leaf.leafHash.slice(0, 18)}...`);
  }
}
