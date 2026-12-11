import type { PublishedFolder } from './sharedFolderAdapter';
import type { SealedSave } from './sealedSave';

type Kind = SealedSave['kind'];
type Placement = Readonly<{ path: string; kind: Kind; scope: string; digest: string }>;

class PlacementIndex {
  private readonly kinds = new Map<Kind, Map<string, Placement>>();

  get(path: string): Placement | undefined {
    for (const entries of this.kinds.values()) {
      const entry = entries.get(path);
      if (entry) return entry;
    }
    return undefined;
  }

  admit(path: string, { kind, scope, sealedDigest }: SealedSave, rotate: boolean) {
    const entries = this.kinds.get(kind) ?? new Map<string, Placement>();
    this.kinds.set(kind, entries);
    if (rotate) entries.delete(path);
    entries.set(path, Object.freeze({ path, kind, scope, digest: sealedDigest }));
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
