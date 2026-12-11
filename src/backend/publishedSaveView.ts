import {
  canonicalPlacement, type PlacementScan, type placementsFor, showPollBlocks, verifyPlacement,
} from './placementIndex';
import { parsePublishedName, type SealedSave } from './sealedSave';

export type Evidence = { name: string; error: unknown; bytes?: Buffer };

type ParsedName = NonNullable<ReturnType<typeof parsePublishedName>>;
type Scan = {
  blocked: ReadonlySet<string>;
  index: ReturnType<typeof placementsFor>;
  selection?: Pick<SealedSave, 'kind' | 'scope'>;
  read: (name: string) => Buffer | null;
  evidence: Map<string, Evidence>;
  onVerified: (sealed: SealedSave) => void;
};

export class PublishedSaveView {
  private readonly records = new Map<string, SealedSave>();
  // Retain selected path observations even if a sibling evicts them from the handle.
  private readonly verifiedPaths = new Set<string>();
  private projection?: ReturnType<PublishedSaveView['buildProjection']>;

  remember(sealed: SealedSave): boolean {
    if (sealed.kind === 'effect' || this.records.has(sealed.sealedDigest)) return false;
    this.records.set(sealed.sealedDigest, sealed);
    this.projection = undefined;
    return true;
  }

  /** Copy admission checks for new peer facts without rereading already verified history. */
  discoverNew(
    kind: SealedSave['kind'], names: string[], known: (digest: string) => boolean, scan: Scan,
  ): SealedSave[] {
    const discovered: SealedSave[] = [];
    const collect: Scan = { ...scan, onVerified: (sealed) => {
      scan.onVerified(sealed);
      discovered.push(sealed);
    } };
    scan.index.reconcile(new Set(names));
    for (const name of names) {
      if (name.startsWith(`${kind}.`)) this.discoverCandidate(name, known, scan, collect);
    }
    return discovered;
  }

  private discoverCandidate(name: string, known: (digest: string) => boolean, scan: Scan, collect: Scan) {
    const parsed = parsePublishedName(name);
    if (!parsed) return;
    if (scan.blocked.has(canonicalPlacement(parsed))) {
      this.verifiedPaths.delete(name);
      scan.index.forget(name, parsed.kind);
      return;
    }
    const entry = scan.index.get(name);
    const alreadyKnown = (entry && this.verifiedPaths.has(name)) || known(parsed.digest) ||
      this.records.has(parsed.digest);
    if (alreadyKnown && !scan.evidence.has(name)) return;
    if (entry && scan.selection && entry.scope !== scan.selection.scope && !scan.evidence.has(name)) {
      return;
    }
    this.discover(name, parsed, alreadyKnown ? scan : collect);
  }

  scan(names: string[], scan: Scan): boolean {
    const observed = new Set<string>();
    const listed = new Set(names);
    const disappeared = this.pathsDisappeared(listed);
    scan.index.reconcile(listed);
    const due = scan.index.due(scan.selection?.kind);
    let incomplete = scan.evidence.has('recovery');
    const prefix = scan.selection && `${scan.selection.kind}.`;
    for (const name of names) {
      if (prefix && !name.startsWith(prefix)) continue;
      const digest = this.observe(name, due, scan);
      if (digest === null) incomplete = true;
      else if (digest) observed.add(digest);
    }
    return disappeared || incomplete || this.historyMissing(observed) ||
      (!!scan.selection && [...scan.evidence.keys()].some((name) => parsePublishedName(name) && !listed.has(name)));
  }

  private observe(name: string, due: Set<string>, scan: Scan): string | null | undefined {
    const parsed = parsePublishedName(name);
    if (!parsed) return undefined;
    if (scan.blocked.has(canonicalPlacement(parsed))) {
      this.verifiedPaths.delete(name);
      scan.index.forget(name, parsed.kind);
      return undefined;
    }
    const entry = scan.index.get(name);
    if (entry && !due.has(name) && !scan.evidence.has(name) &&
        (this.verifiedPaths.has(name) || this.records.has(entry.digest) ||
          (scan.selection && entry.scope !== scan.selection.scope))) {
      this.rememberPath(name, entry.scope, scan);
      return entry.digest;
    }
    if (this.discover(name, parsed, scan, due.has(name))) return parsed.digest;
    // Unscoped recovery can report a readable invalid placement without waiting for history.
    return !scan.selection && scan.evidence.get(name)?.bytes ? undefined : null;
  }

  private rememberPath(name: string, scope: string, scan: Scan) {
    if (!scan.selection || scan.selection.scope === scope) this.verifiedPaths.add(name);
  }

  private pathsDisappeared(seen: Set<string>): boolean {
    let missing = false;
    for (const name of this.verifiedPaths) {
      if (seen.has(name)) continue;
      this.verifiedPaths.delete(name);
      missing = true;
    }
    return missing;
  }

  private historyMissing(observed: Set<string>): boolean {
    for (const digest of this.records.keys()) if (!observed.has(digest)) return true;
    return false;
  }

  private discover(name: string, parsed: ParsedName, scan: Scan, rotate = false): boolean {
    this.verifiedPaths.delete(name);
    const sealed = this.readVerified(name, parsed, scan);
    if (!sealed) {
      scan.index.forget(name, parsed.kind);
      return false;
    }
    scan.index.admit(name, sealed, rotate);
    this.rememberPath(name, sealed.scope, scan);
    scan.evidence.delete(name);
    // The owner consumes this verification now. The handle never retains its payload.
    scan.onVerified(sealed);
    return true;
  }

  private readVerified(name: string, parsed: ParsedName, scan: Scan): SealedSave | undefined {
    const result = verifyPlacement(name, parsed, scan.read);
    if ('error' in result) {
      scan.evidence.set(name, result);
      return undefined;
    }
    return result.save;
  }

  hasRecord(digest: string) {
    return this.records.has(digest);
  }

  finishBatch(
    scope: string, scan: PlacementScan, blocks: ReadonlyMap<string, Evidence>, index: ReturnType<typeof placementsFor>,
    evidence: Map<string, Evidence>,
  ) {
    showPollBlocks(evidence, blocks);
    if (!scan.listed) {
      if (scan.listingFault) evidence.set('', scan.listingFault);
      return true;
    }
    evidence.delete('');
    for (const name of evidence.keys()) if (index.get(name) && scan.listed.has(name)) evidence.delete(name);
    this.keepBatchFaults(scope, scan, evidence);
    const observed = scan.observed.get(scope) ?? new Map<string, string>();
    const disappeared = this.pathsDisappeared(scan.listed);
    for (const name of observed.keys()) this.verifiedPaths.add(name);
    return disappeared || this.historyMissing(new Set(observed.values()));
  }

  keepBatchFaults(scope: string, scan: PlacementScan, evidence: Map<string, Evidence>) {
    for (const fault of [...(scan.faults.get(undefined) ?? []), ...(scan.faults.get(scope) ?? [])]) {
      evidence.set(fault.name, fault);
    }
  }

  project() {
    return this.projection ??= this.buildProjection();
  }

  private buildProjection() {
    const records = [...this.records.values()];
    const byEvent = new Map<string, string[]>();
    for (const record of records) {
      for (const event of record.events) {
        const digests = byEvent.get(event.id);
        if (digests) digests.push(record.sealedDigest);
        else byEvent.set(event.id, [record.sealedDigest]);
      }
    }
    const conflicts = [...byEvent].flatMap(([eventId, digests]) =>
      digests.length > 1 ? [{ eventId, digests: digests.sort() }] : []);
    return { records, conflicts };
  }
}
