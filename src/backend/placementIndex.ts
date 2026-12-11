import type { PublishedFolder } from './sharedFolderAdapter';
import { chained } from '../domain/errors';
import type { Evidence } from './publishedSaveView';
import { parsePublishedName, readSealedSave, type SealedSave } from './sealedSave';

type Kind = SealedSave['kind'];
type Placement = Readonly<{ path: string; kind: Kind; scope: string; digest: string; stamp?: string }>;
type Verified = { save: SealedSave; stamp?: string };
type PlacementReader = Pick<PublishedFolder, 'readPublishedBytes' | 'readPublishedReplay'>;

class PlacementIndex {
  private readonly kinds = new Map<Kind, Map<string, Placement>>();

  get(path: string): Placement | undefined {
    for (const entries of this.kinds.values()) {
      const entry = entries.get(path);
      if (entry) return entry;
    }
    return undefined;
  }

  admit(path: string, { save, stamp }: Verified, rotate: boolean) {
    const { kind, scope, sealedDigest } = save;
    const entries = this.kinds.get(kind) ?? new Map<string, Placement>();
    this.kinds.set(kind, entries);
    if (rotate) entries.delete(path);
    entries.set(path, Object.freeze({ path, kind, scope, digest: sealedDigest, stamp }));
  }

  forget(path: string, kind: Kind) {
    this.kinds.get(kind)?.delete(path);
  }

  /** A listed name schedules verification, but never substitutes for proof. */
  due(kind?: Kind): Set<string> {
    const due = new Set<string>();
    for (const [entryKind, entries] of this.kinds) {
      if (kind && entryKind !== kind) continue;
      let count = Math.ceil(entries.size / 16);
      for (const path of entries.keys()) {
        if (count-- === 0) break;
        due.add(path);
      }
    }
    return due;
  }

  reconcile(names: ReadonlySet<string>) {
    for (const entries of this.kinds.values()) {
      for (const path of entries.keys()) if (!names.has(path)) entries.delete(path);
    }
  }
}

const indexes = new WeakMap<PublishedFolder, PlacementIndex>();

export function placementsFor(folder: PublishedFolder): PlacementIndex {
  const index = indexes.get(folder) ?? new PlacementIndex();
  indexes.set(folder, index);
  return index;
}

export function admittedPlacement(folder: PublishedFolder, path: string): Placement | undefined {
  return indexes.get(folder)?.get(path);
}

/** Recovery targets are canonical. Resolve all participants' blocks before scanning aliases. */
function collectPollBlocks(participants: readonly { blockEvidence: ReadonlyMap<string, Evidence> }[]) {
  const blocks = new Map<string, Evidence>();
  for (const { blockEvidence } of participants) {
    for (const [name, evidence] of blockEvidence) if (!blocks.has(name)) blocks.set(name, evidence);
  }
  return blocks;
}

type ParsedName = NonNullable<ReturnType<typeof parsePublishedName>>;

export function canonicalPlacement(parsed: ParsedName): string {
  return `${parsed.kind}.${parsed.physicalId}.${parsed.digest}.sealed`;
}

export function verifyPlacement(
  name: string, parsed: ParsedName, folder: PlacementReader, admitted?: Placement,
): Verified | Evidence {
  let bytes: Buffer | null = null;
  try {
    let stamp: string | undefined;
    if (admitted?.stamp) {
      const replay = folder.readPublishedReplay(name, admitted.stamp);
      bytes = replay?.bytes ?? null;
      stamp = replay?.stamp;
    } else {
      bytes = folder.readPublishedBytes(name, (verified) => { stamp = verified; });
    }
    if (!bytes) throw new Error('Listed save is not readable yet');
    const save = readSealedSave(bytes);
    if (save.kind !== parsed.kind || save.sealedDigest !== parsed.digest) {
      throw new Error('Published name does not match the sealed bytes');
    }
    return { save, stamp };
  } catch (error) {
    return { name, bytes: bytes ?? undefined, error: chained(`Reading published save ${name}`, error) };
  }
}

type BatchOwner<View> = {
  blockEvidence: ReadonlyMap<string, Evidence>;
  needsReplay: (placement: Placement) => boolean;
  replay: (save: SealedSave) => void;
  complete: (scan: PlacementScan, blocks: ReadonlyMap<string, Evidence>) => View;
  preserveFaults: (scan: PlacementScan) => void;
  evidence: () => Evidence[];
  attempted: boolean;
};

type PlacementScan = {
  listed?: Set<string>;
  observed: Map<string, Map<string, string>>;
  faults: Map<string | undefined, Evidence[]>;
  invalidated?: boolean;
  listingFault?: Evidence;
};

export function pollPlacements<View>(
  folder: PublishedFolder | undefined, kind: Kind, requested: ReadonlyMap<string, () => BatchOwner<View>>,
  discover?: (scope: string) => BatchOwner<View>,
) {
  const views = new Map<string, View>();
  if (!folder) return { views, complete: true, evidence: [] };
  const owners = new Map(Array.from(requested, ([scope, prepare]) => [scope, prepare()]));
  const blocks = collectPollBlocks([...owners.values()]);
  const prepareScope = discover && ((scope: string) => {
    if (owners.has(scope)) return true;
    const owner = discover(scope);
    owners.set(scope, owner);
    // Recovery found after listing can publish placements that this scan cannot see.
    return !owner.attempted && !owner.blockEvidence.size && !owner.evidence().length;
  });
  const scan = scanPlacements(folder, kind, blocks, owners, prepareScope);
  const evidence = [...blocks.values(), ...Array.from(scan.faults.values()).flat()];
  if (scan.listingFault) evidence.push(scan.listingFault);
  if (scan.invalidated) {
    for (const owner of owners.values()) {
      evidence.push(...owner.evidence(), ...owner.blockEvidence.values());
      owner.preserveFaults(scan);
    }
  } else {
    for (const [scope, owner] of owners) views.set(scope, owner.complete(scan, blocks));
  }
  return { views, complete: !!scan.listed && !scan.invalidated && !evidence.length, evidence };
}

function scanPlacements(
  folder: PublishedFolder, kind: Kind, blocks: ReadonlyMap<string, Evidence>,
  owners: ReadonlyMap<string, Pick<BatchOwner<unknown>, 'needsReplay' | 'replay'>>,
  prepareScope?: (scope: string) => boolean,
): PlacementScan {
  const scan: PlacementScan = { observed: new Map(), faults: new Map() };
  try {
    scan.listed = new Set(folder.list());
  } catch (error) {
    scan.listingFault = { name: '', error: chained('Listing published saves', error) };
    return scan;
  }
  const index = placementsFor(folder);
  index.reconcile(scan.listed);
  const due = index.due(kind);
  for (const name of scan.listed) {
    const parsed = parsePublishedName(name);
    if (parsed?.kind !== kind) continue;
    if (blocks.has(canonicalPlacement(parsed))) {
      index.forget(name, kind);
      continue;
    }
    const prior = index.get(name);
    const owner = (scope: string) => owners.get(scope);
    const verify = () => verifyPlacement(name, parsed, folder, prior);
    const entry = observePlacement(prior, due.has(name), verify, owner, prepareScope);
    if (!entry) {
      scan.invalidated = true;
      break;
    }
    if ('error' in entry) {
      index.forget(name, kind);
      const faults = scan.faults.get(prior?.scope) ?? [];
      faults.push(entry);
      scan.faults.set(prior?.scope, faults);
      continue;
    }
    if ('save' in entry) {
      index.admit(name, entry, due.has(name));
      owners.get(entry.save.scope)?.replay(entry.save);
    }
    recordObservation(scan, name, entry);
  }
  return scan;
}

function recordObservation(scan: PlacementScan, name: string, entry: Placement | Verified) {
  const { scope, digest } = 'save' in entry
    ? { scope: entry.save.scope, digest: entry.save.sealedDigest } : entry;
  const paths = scan.observed.get(scope) ?? new Map<string, string>();
  paths.set(name, digest);
  scan.observed.set(scope, paths);
}

function observePlacement(
  prior: Placement | undefined, due: boolean, verify: () => Verified | Evidence,
  owner: (scope: string) => Pick<BatchOwner<unknown>, 'needsReplay'> | undefined,
  prepareScope?: (scope: string) => boolean,
) {
  if (prior && prepareScope?.(prior.scope) === false) return undefined;
  if (prior && !due && !owner(prior.scope)?.needsReplay(prior)) return prior;
  const entry = verify();
  if (!prior && 'save' in entry && prepareScope?.(entry.save.scope) === false) return undefined;
  return entry;
}

export function showPollBlocks(evidence: Map<string, Evidence>, blocks?: ReadonlyMap<string, Evidence>) {
  for (const key of evidence.keys()) if (key.startsWith('poll-block:')) evidence.delete(key);
  for (const [name, fault] of blocks ?? []) evidence.set(`poll-block:${name}`, fault);
}

export type { BatchOwner, PlacementReader, PlacementScan };
