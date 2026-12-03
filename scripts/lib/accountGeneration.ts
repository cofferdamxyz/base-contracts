import { EntryPointRelease, entryPointAt } from './entryPoint';

// A new account generation on a test network that keeps one deployments file
// (Base Sepolia; workspace decision 0114): a new factory on another
// EntryPoint, pinning the registries the current factory pins, which did not
// change and stay in place (decision 0025 rule 5). The deployments file keeps
// the current generation under the usual names, which every mirror reads, and
// the previous one under the names with its EntryPoint's suffix, so the
// generation table and the plane can still reach it.

/** `V07` for v0.7: the suffix a previous generation's entries carry. */
export function generationSuffix(release: EntryPointRelease): string {
  return 'V' + release.version.slice(1).replace('.', '');
}

/** What the current factory pins, read from chain. */
export interface FactoryPins {
  readonly entryPoint: string;
  readonly moduleRegistry: string;
  readonly ceremonyAttesters: string;
  readonly nullifierRegistry: string;
  readonly recoveryDelay: bigint;
  readonly probationPeriod: bigint;
}

/**
 * Why a new generation on `next` cannot follow the recorded one, or null: the
 * recorded factory must pin a known EntryPoint other than `next`, and the
 * registries the file records must be the ones that factory pins.
 */
export function generationRefusal(
  recorded: Record<string, { address: string } | undefined>,
  current: FactoryPins,
  next: EntryPointRelease,
): string | null {
  const previous = entryPointAt(current.entryPoint);
  if (!previous) return `The recorded factory pins ${current.entryPoint}, not a known EntryPoint (scripts/lib/entryPoint.ts)`;
  if (previous.address.toLowerCase() === next.address.toLowerCase()) {
    return `The recorded factory already pins EntryPoint ${next.version}: a new generation on the same EntryPoint is deploy-auth.ts's`;
  }
  const same = (name: string, pinned: string) => {
    const r = recorded[name]?.address;
    return !r || r.toLowerCase() === pinned.toLowerCase() ? null : `${name} is recorded at ${r}, but the factory pins ${pinned}`;
  };
  const taken = recorded[`CofferdamAccountFactory4337${generationSuffix(previous)}`]?.address;
  if (taken) return `The file already records a previous ${previous.version} generation (${taken}): retire it by hand first`;
  return (
    same('CofferdamModuleRegistry', current.moduleRegistry) ??
    same('CofferdamCeremonyAttesterRegistry', current.ceremonyAttesters) ??
    same('NullifierRegistry', current.nullifierRegistry)
  );
}

/**
 * The entries to merge into the deployments file: the new factory and
 * EntryPoint under the usual names, and the previous generation under the
 * suffixed names: `oldFactory` (the factory whose pins were read and checked)
 * and each recorded paymaster the caller found pinning the previous EntryPoint
 * (`previousPaymasters`, by recorded name). A paymaster keeps its own name
 * too: the new generation's is deployed after this.
 */
export function generationEntries(
  current: FactoryPins,
  oldFactory: string,
  newFactory: string,
  next: EntryPointRelease,
  previousPaymasters: Record<string, string>,
): Record<string, string | undefined> {
  const previous = entryPointAt(current.entryPoint)!;
  const s = generationSuffix(previous);
  const out: Record<string, string | undefined> = {
    CofferdamAccountFactory4337: newFactory,
    EntryPoint: next.address,
    [`CofferdamAccountFactory4337${s}`]: oldFactory,
    [`EntryPoint${s}`]: previous.address,
  };
  for (const [name, address] of Object.entries(previousPaymasters)) out[`${name}${s}`] = address;
  return out;
}
