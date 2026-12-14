import { chained } from '../domain/errors';
import { parsePublishedName, readSealedSave, type SealedSave } from './sealedSave';

export type Evidence = { name: string; error: unknown; bytes?: Buffer };

type ParsedName = NonNullable<ReturnType<typeof parsePublishedName>>;
type Scan = {
  blocked: ReadonlySet<string>;
  read: (name: string) => Buffer | null;
  evidence: Map<string, Evidence>;
  onVerified: (sealed: SealedSave) => void;
};

function physicalName(parsed: ParsedName): string {
  return `${parsed.kind}.${parsed.physicalId}.${parsed.digest}.sealed`;
}

export class PublishedSaveView {
  private readonly records = new Map<string, SealedSave>();
  private readonly verifiedPaths = new Map<string, string>();
  // Names whose save is already remembered. A name never changes, so it is parsed once, not on every discovery.
  private readonly rememberedNames = new Set<string>();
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
    for (const name of names) {
      if (!name.startsWith(`${kind}.`) || this.rememberedNames.has(name)) continue;
      const parsed = parsePublishedName(name);
      if (parsed && this.records.has(parsed.digest)) this.rememberedNames.add(name);
      if (!parsed || known(parsed.digest) || this.records.has(parsed.digest)) continue;
      if (!scan.blocked.has(physicalName(parsed))) this.discover(name, parsed, collect);
    }
    return discovered;
  }

  scan(names: string[], scan: Scan): boolean {
    const observed = new Set<string>();
    const due = this.pathsDueForVerification();
    let incomplete = scan.evidence.has('recovery');
    for (const name of names) {
      const digest = this.observe(name, due, scan);
      if (digest === null) incomplete = true;
      else if (digest) observed.add(digest);
    }
    return this.pathsDisappeared(new Set(names)) || incomplete || this.historyMissing(observed);
  }

  private observe(name: string, due: Set<string>, scan: Scan): string | null | undefined {
    const known = this.verifiedPaths.get(name);
    if (!scan.blocked.size && known && !due.has(name)) return known;
    const parsed = parsePublishedName(name);
    if (!parsed) return undefined;
    if (scan.blocked.has(physicalName(parsed))) {
      this.verifiedPaths.delete(name);
      return undefined;
    }
    if (known && !due.has(name)) return known;
    return this.discover(name, parsed, scan) ? parsed.digest : null;
  }

  private pathsDisappeared(seen: Set<string>): boolean {
    let missing = false;
    for (const name of this.verifiedPaths.keys()) {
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

  /** A listed name schedules verification, but never substitutes for proof. Rotate the oldest paths fairly. */
  private pathsDueForVerification(): Set<string> {
    const due = new Set<string>();
    const count = Math.ceil(this.verifiedPaths.size / 16);
    for (const name of this.verifiedPaths.keys()) {
      if (due.size >= count) break;
      due.add(name);
    }
    return due;
  }

  private discover(name: string, parsed: ParsedName, scan: Scan): boolean {
    let bytes: Buffer | null = null;
    try {
      this.verifiedPaths.delete(name);
      bytes = scan.read(name);
      if (!bytes) throw new Error('Listed save is not readable yet');
      const sealed = readSealedSave(bytes);
      if (sealed.kind !== parsed.kind || sealed.sealedDigest !== parsed.digest) {
        throw new Error('Published name does not match the sealed bytes');
      }
      scan.onVerified(sealed);
      this.verifiedPaths.set(name, sealed.sealedDigest);
      scan.evidence.delete(name);
      return true;
    } catch (error) {
      const cause = chained(`Reading published save ${name}`, error);
      scan.evidence.set(name, { name, bytes: bytes ?? undefined, error: cause });
      return bytes !== null;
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
