import { ethers, network } from 'hardhat';
import {
  BASE_MAINNET_CHAIN_ID,
  assertMainnetOwner,
  assertMainnetSigner,
  chainId as nodeChainId,
  getDeployer,
  isLocalFork,
  isRehearsal,
  readSafe,
} from './lib/chain';
import { deploymentsPath, handlesDeploymentsPath, readDeployments, refuseRecordedGeneration } from './lib/deployments';
import { DEV_KEY_EXCEPTION, devKeyExceptionRequested } from './lib/devKeyException';
import { chainRefusal, deployHandleAnchor, planeEnvLines, recordHandleAnchor } from './lib/handleAnchorDeploy';
import { deployHandleAnchorMainnet, mainnetAnchorSafeFrom, recordHandleAnchorMainnet, standbyScheduleCommand } from './lib/handleAnchorMainnet';
import { RELAY_PAYMASTER } from './lib/relayPaymaster';

// Deploys CofferdamHandleAnchor (workspace decision 0086, rule 3; runbook
// docs/runbooks/handles-build.md step 2). Two paths, chosen by the chain id the
// node reports (never the network's name), so a fork of Base mainnet runs the
// mainnet path's every guard:
//
// - Base Sepolia (or a local node that is not chain 8453): owned from its first
//   block by a Safe v1.4.1, the plane's registrar key listed, Sepolia's short
//   delays (scripts/lib/handleAnchorDeploy.ts). Variables below.
//   The Base Sepolia rehearsal (scripts/lib/rehearsal.ts, GENERATION=rehearsal-<name>)
//   takes this path from the Ledger, owned by its recorded 2-of-3 CofferdamSafe.
// - Base mainnet, chain 8453 (`--network base` with the Ledger, or a fork dry
//   run `--network baseFork`): see `mainnet()` below
//   (scripts/lib/handleAnchorMainnet.ts).
//
// Every check runs before anything is sent, and the anchor is read back at the
// block that mined it.
//
// The Sepolia path:
//
//   HANDLE_REGISTRAR_ADDRESS     required: the plane's own registrar hot key (ruling P);
//                                never the relayer, the deployer, the CofferdamDev
//                                wallet, the Safe or one of its signers
//   HANDLE_ANCHOR_SAFE           the owning Safe; default the recorded
//                                CofferdamHandleAnchorSafe, else CofferdamSafe
//                                (yarn safe:create:sepolia makes one)
//   HANDLE_CHANGE_DELAY_SECONDS  default 600 (owner changes; 72 h on mainnet)
//   HANDLE_FREEZE_SECONDS        default 1800 (a hold or veto; 14 d on mainnet; never 0)
//   HANDLE_QUARANTINE_SECONDS    default 86400 (a released label; 365 d on mainnet)
//   HANDLE_SAFE_DELAY_SECONDS    default 600 (the Safe's timelock; 72 h on mainnet)
//   RELAYER_ADDRESS              optional: refused as registrar, beside the
//                                recorded paymaster's relayer read on chain
//   HANDLE_ANCHOR_REDEPLOY=1     replace an anchor the deployments file records
//                                (it strands every handle claimed on it)
//   DRY_RUN=1                    the checks and a gas estimate; nothing sent
//
// Writes CofferdamHandleAnchor (address, txHash, blockNumber, deployer) and
// CofferdamHandleAnchorSafe into deployments/<network>.json, and prints the
// plane's HANDLE_ANCHOR_ADDRESS and HANDLE_ANCHOR_FROM_BLOCK.
async function main() {
  const chainId = await nodeChainId();
  if (chainId === BASE_MAINNET_CHAIN_ID) return mainnet(chainId);
  const localDevNode = await isLocalFork();
  const refusal = chainRefusal(chainId, localDevNode);
  if (refusal) throw new Error(refusal);
  const deployer = await getDeployer();
  const dryRun = process.env.DRY_RUN?.trim() === '1';
  console.log(`Deploying CofferdamHandleAnchor on ${network.name} (chain ${chainId}) from ${deployer.address}${dryRun ? ' (DRY RUN)' : ''}`);

  const recorded = readDeployments(network.name, chainId);
  const safe = process.env.HANDLE_ANCHOR_SAFE?.trim() || recorded.CofferdamHandleAnchorSafe?.address || recorded.CofferdamSafe?.address;
  if (!safe) throw new Error(`No Safe: set HANDLE_ANCHOR_SAFE, or create one with yarn safe:create:sepolia (records CofferdamSafe in deployments/${network.name}.json)`);

  const rehearsal = await isRehearsal();
  if (rehearsal) {
    await assertMainnetSigner(deployer.address);
    refuseRecordedGeneration(network.name, chainId, ['CofferdamHandleAnchor']);
    await assertMainnetOwner(safe, { deployer: deployer.address, recordedSafe: recorded.CofferdamSafe?.address });
  }

  // The plane's relayer may never be the registrar: the recorded paymaster's, and RELAYER_ADDRESS.
  const relayers: string[] = [];
  const paymaster = (recorded.CofferdamPaymaster ?? recorded[RELAY_PAYMASTER])?.address;
  if (paymaster && (await ethers.provider.getCode(paymaster)) !== '0x') {
    const relayer: string = await new ethers.Contract(paymaster, ['function relayer() view returns (address)'], ethers.provider).relayer();
    console.log(`  the recorded paymaster's relayer: ${relayer}`);
    relayers.push(relayer);
  }
  const relayerEnv = process.env.RELAYER_ADDRESS?.trim();
  if (relayerEnv) {
    if (!ethers.isAddress(relayerEnv)) throw new Error(`RELAYER_ADDRESS ${relayerEnv} is not an address`);
    relayers.push(relayerEnv);
  }

  const factory = await ethers.getContractFactory('CofferdamHandleAnchor', deployer);
  const deployed = await deployHandleAnchor({
    factory,
    deployer,
    provider: ethers.provider,
    localDevNode,
    env: process.env,
    safe,
    readSafe,
    relayers,
    recordedAnchor: recorded.CofferdamHandleAnchor?.address,
    dryRun,
    // Recorded as soon as it mines, before the read-back.
    onMined: (d) => {
      const file = deploymentsPath(network.name, chainId);
      recordHandleAnchor(file, d);
      console.log('Wrote', file);
      if (rehearsal) return console.log('A rehearsal anchor: the plane, the app and the docs keep the live one.');
      console.log('The plane (cofferdam-api, the Sepolia vars):');
      for (const line of planeEnvLines(d)) console.log(`  ${line}`);
    },
    log: (line) => console.log(line),
  });
  if (!deployed || rehearsal) return;

  console.log(
    [
      '\nNext:',
      `  verify:   DEPLOYER=${deployed.deployer} VERIFY_KEYS=CofferdamHandleAnchor yarn verify:sepolia`,
      `  drill:    SAFE_ACTION=anchor-registrar-schedule REGISTRAR=<a throwaway EOA, never the relayer, the deployer or a Safe signer> yarn safe:exec:sepolia, then anchor-registrar-add after ${deployed.delays.safeDelay} s, then anchor-registrar-remove`,
      '  mirrors:  cofferdam-api src/chain/deployments.ts, docs/architecture/contracts.md (deployments table), the app env when it reads the anchor',
    ].join('\n'),
  );
}

// The mainnet path (decision 0086 rule 10 (i); decision 0090 item 4 and its
// sealed standby registrar; decision 0101's company Safe):
//
//   GENERATION          required: the generation's deployments file
//                       (deployments/base.<GENERATION>.json), which records the
//                       company Safe as CofferdamSafe (yarn safe:create:base)
//   LEDGER_ADDRESS      the deployer on `base`: the Ledger, nothing else; the M2
//                       dev-key exception (MAINNET_DEV_KEY_EXCEPTION) is refused
//   HANDLE_REGISTRARS   required: the CDP handle-registrar account's address, then
//                       optionally the sealed standby registrar's, comma-separated;
//                       never the deployer, the CofferdamDev wallet, the relayer (the
//                       generation's CofferdamRelayPaymaster's, RELAYER_ADDRESS), the
//                       Safe or one of its owners, or a contract
//   HANDLE_ANCHOR_SAFE, REGISTRY_OWNER   optional: may only repeat the recorded CofferdamSafe
//   RELAYER_ADDRESS     refused as a registrar, beside the generation's relay paymaster's
//                       relayer; required when the generation records no relay paymaster
//   HANDLE_ANCHOR_EXPECTED_ADDRESS   required on live Base mainnet (optional on a fork and with DRY_RUN): the address the CDP registrar policy
//                       pins (the dry run prints it); refused when the deploy would
//                       create another (the Ledger sent in between)
//   DRY_RUN=1           the checks, the anchor's predicted address and a gas
//                       estimate; nothing sent (the Ledger signs nothing)
//
// The delays are 0086's only (72 h, 14 d, 365 d, 72 h); HANDLE_*_SECONDS may only
// repeat them. HANDLE_REGISTRAR_ADDRESS and HANDLE_ANCHOR_REDEPLOY are refused.
// Writes CofferdamHandleAnchor (address, txHash, blockNumber, deployer) and
// CofferdamHandleAnchorSafe (the company Safe, which safe-propose.ts reads for
// the anchor-* actions) into the anchor's own file, deployments/base.handles.json
// (baseFork.handles.json on a fork), never replacing an entry: handles outlive
// account generations, and every generation's scripts read it (readDeployments).
async function mainnet(chainId: bigint) {
  if (devKeyExceptionRequested()) {
    throw new Error(`CofferdamHandleAnchor deploys on Base mainnet through the Ledger only, never under the dev-key exception (${DEV_KEY_EXCEPTION.env})`);
  }
  const deployer = await getDeployer();
  const dryRun = process.env.DRY_RUN?.trim() === '1';
  console.log(`Deploying CofferdamHandleAnchor on ${network.name} (chain ${chainId}) from ${deployer.address}${dryRun ? ' (DRY RUN)' : ''}`);
  await assertMainnetSigner(deployer.address);

  // The anchor's own file: handles outlive account generations (the founder, 2026-11-28).
  const file = handlesDeploymentsPath(network.name);
  refuseRecordedGeneration(network.name, chainId, ['CofferdamHandleAnchor']);
  const recorded = readDeployments(network.name, chainId);
  const recordedSafes = { safe: recorded.CofferdamSafe?.address, anchorSafe: recorded.CofferdamHandleAnchorSafe?.address };
  const safe = mainnetAnchorSafeFrom(process.env, recordedSafes);
  await assertMainnetOwner(safe, { deployer: deployer.address, recordedSafe: recordedSafes.safe });

  // The plane's relayer may never be a registrar: the generation's relay paymaster's, and RELAYER_ADDRESS.
  const relayers: string[] = [];
  const paymaster = recorded[RELAY_PAYMASTER]?.address;
  if (paymaster) {
    if ((await ethers.provider.getCode(paymaster)) === '0x') {
      throw new Error(`The generation records ${RELAY_PAYMASTER} at ${paymaster}, which has no code on this chain: wrong RPC or wrong GENERATION`);
    }
    const relayer: string = await new ethers.Contract(paymaster, ['function relayer() view returns (address)'], ethers.provider).relayer();
    console.log(`  the generation's relay paymaster's relayer: ${relayer}`);
    relayers.push(relayer);
  }
  const relayerEnv = process.env.RELAYER_ADDRESS?.trim();
  if (relayerEnv) {
    if (!ethers.isAddress(relayerEnv)) throw new Error(`RELAYER_ADDRESS ${relayerEnv} is not an address`);
    relayers.push(relayerEnv);
  }
  // At least one relayer is required (deployHandleAnchorMainnet refuses an empty list).

  const factory = await ethers.getContractFactory('CofferdamHandleAnchor', deployer);
  const deployed = await deployHandleAnchorMainnet({
    factory,
    deployer,
    provider: ethers.provider,
    env: process.env,
    recorded: { ...recordedSafes, anchor: recorded.CofferdamHandleAnchor?.address },
    readSafe,
    relayers,
    dryRun,
    // A live deploy pins the address the CDP policy was simulated against; a fork dry run need not.
    requireExpectedAddress: !(await isLocalFork()),
    onMined: (d) => {
      recordHandleAnchorMainnet(file, d);
      console.log('Wrote', file);
      console.log('The plane (cofferdam-api, the mainnet vars):');
      for (const line of planeEnvLines(d)) console.log(`  ${line}`);
      console.log(`  HANDLE_REGISTRAR_SIGNER=cdp, HANDLE_REGISTRAR_CDP_ADDRESS=${d.registrars[0]}`);
    },
    log: (line) => console.log(line),
  });
  if (!deployed) return;

  const fork = await isLocalFork();
  console.log(
    [
      '\nNext:',
      deployed.registrars.length < 2
        ? `  standby:  no standby registrar listed; through the company Safe: ${standbyScheduleCommand(process.env.GENERATION!.trim())}, then anchor-registrar-add after ${deployed.delays.safeDelay} s`
        : `  standby:  ${deployed.registrars[1]} is listed from the first block; keep its key sealed, never on a Worker (cdp-setup.md, question C)`,
      `  verify:   GENERATION=${process.env.GENERATION} DEPLOYER=${deployed.deployer} VERIFY_KEYS=CofferdamHandleAnchor yarn verify:base`,
      '  CDP:      the handle-registrar policy pins this anchor (scripts/cdp/setup.mjs apply, then simulate)',
      '  mirrors:  cofferdam-api src/chain/deployments.ts and the mainnet vars, docs/architecture/contracts.md (deployments table), the app env when it reads the anchor',
      fork ? `  fork:     remove ${file} when the dry run is done` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
