import { randomUUID } from 'node:crypto';
import { chained, expected, isKind } from '../domain/errors';
import { errorChainTextWithModel } from '../domain/result';
import { hashBytes } from './verifiedDocumentBytes';
import { bytePlacementPhase, needsWriterFlush, stoppedShortLength } from './publishedBytes';
import type { nodeFolder } from './nodeFolder';
import { parsePublishedName, publishedName, readSealedSave, sealSave, type SealedSave } from './sealedSave';
import type { PendingSave, PendingSaves } from './pendingSaves';
import type { VerifiedSaveCache } from './verifiedSaveCache';

type PublishedFolder = Pick<ReturnType<typeof nodeFolder>,
  'list' | 'publishExclusiveBytes' | 'readPublishedBytes' | 'removeDurable' | 'publishedHint' | 'retryWriterFlush'>;
type Readback = 'missing' | 'exact' | 'different' | 'unverified';
type Placement = 'refused' | 'pending' | 'collision' | 'existing';
type Outcome = { status: 'committed' | 'pending' | 'refused'; save: PendingSave; error?: unknown };
type Evidence = { name: string; error: unknown; bytes?: Buffer };

/** Only exact durable readback can clear ambiguity. A missing or partial readback is never negative proof. */
export function classifyPlacement(
  error: unknown, phase: 'before' | 'after', readback: Readback,
): Placement {
  if (readback === 'exact') return 'existing';
  if (phase === 'after') return 'pending';
  if (isKind(error, 'EEXIST')) return readback === 'different' ? 'collision' : 'pending';
  if (isKind(error, 'ENOENT', 'ENOTDIR', 'EISDIR', 'ENAMETOOLONG', 'EACCES', 'ENOSPC', 'EROFS',
    'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV')) return 'refused';
  return 'pending';
}

function combineErrors(context: string, first: unknown, second: unknown): Error {
  return first === undefined
    ? chained(context, second)
    : chained(`${context} (${errorChainTextWithModel(second)})`, first);
}

export class SharedFolderAdapter {
  private readonly records = new Map<string, SealedSave>();
  private readonly evidence = new Map<string, Evidence>();
  private readonly visible = new Set<string>();
  private readonly cacheWrites = new Map<string, SealedSave>();
  private readonly verifiedHints = new Map<string, string>();
  private hydrated = false;

  constructor(
    private readonly folder: PublishedFolder,
    private readonly pending: PendingSaves,
    private readonly ownsEffects: (save: PendingSave) => boolean = () => false,
    private readonly cache?: VerifiedSaveCache,
  ) {}

  /** Probe only this filesystem boundary. A sync client has not acknowledged peer delivery. */
  probe(): { scope: 'local' } {
    const name = `sealed-probe-${randomUUID()}`;
    const bytes = Buffer.from([0, 255, 128]);
    let cleanup = false;
    let failure: unknown;
    try {
      this.folder.publishExclusiveBytes(name, bytes);
      cleanup = true;
      this.proveExclusiveProbe(name);
      const proof = this.inspect(name, bytes);
      if (proof.kind !== 'exact') throw proof.error ?? new Error(`Probe readback differs: ${name}`);
    } catch (error) {
      cleanup ||= bytePlacementPhase(error) === 'after' && !isKind(error, 'EEXIST');
      failure = chained(`Probing local folder placement at ${name}`, error);
    }
    if (cleanup) {
      try {
        this.folder.removeDurable(name);
      } catch (error) {
        throw combineErrors(`Removing local placement probe ${name}`, failure, error);
      }
    }
    if (failure) throw failure;
    return { scope: 'local' };
  }

  private proveExclusiveProbe(name: string): void {
    try {
      this.folder.publishExclusiveBytes(name, Buffer.from([0]));
    } catch (error) {
      expected(error, 'EEXIST');
      return;
    }
    throw new Error(`Probe replaced an existing entry: ${name}`);
  }

  save(sealed: SealedSave): Outcome {
    const saved = this.pending.freeze(readSealedSave(sealed.bytes));
    if (saved.retiredDigest) return { status: 'committed', save: saved };
    return this.deliver(saved);
  }

  checkNow(id: string): Outcome {
    const saved = this.pending.get(id);
    if (!saved) throw new Error(`Missing recovery save ${id}`);
    const outcome = this.deliver(saved);
    if (outcome.status !== 'pending') return outcome;
    const renamed = this.checkRenames(outcome);
    return renamed.status === 'pending' ? this.retryStoppedCopy(renamed) : renamed;
  }

  private checkRenames(outcome: Outcome): Outcome {
    const { save, error } = outcome;
    let names: string[];
    try {
      names = this.folder.list();
    } catch (failure) {
      return { ...outcome, error: combineErrors('Listing recovery copies', error, failure) };
    }
    for (const name of names) {
      const parsed = parsePublishedName(name);
      if (name === save.target || parsed?.digest !== save.sealed.sealedDigest || parsed.kind !== save.sealed.kind) {
        continue;
      }
      const proof = this.inspectRecovery(save, name);
      if (proof.kind === 'exact') return this.commit({ ...save, proof: name });
      if (proof.error) this.evidence.set(name, { name, error: proof.error });
    }
    return outcome;
  }

  private retryStoppedCopy(outcome: Outcome): Outcome {
    const saved = outcome.save;
    const length = saved.shortLength;
    if (saved.status !== 'pending' || length === undefined || length >= saved.sealed.bytes.length) return outcome;
    let bytes: Buffer | null;
    try {
      bytes = this.folder.readPublishedBytes(saved.target);
    } catch (error) {
      return { ...outcome, error: chained(`Reading stopped copy ${saved.target}`, error) };
    }
    if (!bytes || bytes.length !== length || !bytes.equals(saved.sealed.bytes.subarray(0, length))) return outcome;
    // The exclusive writer measured the short copy before closing it. A reader alone cannot grant this transition.
    const next = this.pending.update({ ...saved, shortLength: undefined }, 'refused', undefined,
      publishedName(saved.sealed, randomUUID()));
    return this.deliver(next);
  }

  private deliver(saved: PendingSave): Outcome {
    if (saved.status === 'pending' || saved.status === 'committed') {
      const readback = this.inspectRecovery(saved, saved.proof ?? saved.target);
      if (readback.kind === 'exact') return this.commit(saved);
      // A prior attempt may still publish. Do not retry placement or infer refusal from this view.
      const cause = saved.cause === undefined ? undefined : new Error(saved.cause);
      return { status: 'pending', save: saved, error: readback.error ?? cause };
    }
    const attempt = this.pending.markAttempt(saved.sealed.saveId, saved);
    if (attempt.save.status === 'committed') return this.commit(attempt.save);
    if (!attempt.applied) return { status: 'pending', save: attempt.save };
    return this.publishAttempt(attempt.save);
  }

  private publishAttempt(attempted: PendingSave): Outcome {
    let placementError: unknown;
    try {
      this.folder.publishExclusiveBytes(attempted.target, attempted.sealed.bytes);
    } catch (error) {
      placementError = error;
    }
    // A failed publication barrier gets its own later check, not permission to continue this attempt.
    if (placementError && bytePlacementPhase(placementError) === 'after') {
      return this.resolvePlacement(attempted, placementError, 'unverified', placementError);
    }
    const readback = this.inspect(attempted.target, attempted.sealed.bytes);
    const cause = readback.error
      ? combineErrors(`Checking ${attempted.target}`, placementError, readback.error)
      : placementError ?? new Error(`Exact readback not yet visible: ${attempted.target}`);
    return this.resolvePlacement(attempted, placementError, readback.kind, cause);
  }

  private resolvePlacement(attempted: PendingSave, failure: unknown, readback: Readback, cause: unknown): Outcome {
    const phase = bytePlacementPhase(failure);
    const outcome = classifyPlacement(failure, phase, readback);
    if (outcome === 'existing') return this.commit(attempted);
    if (outcome === 'collision') {
      // A verified different complete frame at the destination proves this exclusive attempt lost.
      const next = this.pending.update(attempted, 'refused', cause, publishedName(attempted.sealed, randomUUID()));
      return this.deliver(next);
    }
    const status = outcome === 'refused' ? 'refused' : 'pending';
    // EEXIST with uncertain readback may be an earlier exact placement. Do not authorize discarding it.
    const state = status === 'pending' && phase === 'before' && !isKind(failure, 'EEXIST') ? 'unpublished' : status;
    const saved = this.pending.update({
      ...attempted, shortLength: stoppedShortLength(failure), needsWriterFlush: needsWriterFlush(failure),
    }, state, cause);
    return saved.status === 'committed' ? this.commit(saved) : { status, save: saved, error: cause };
  }

  private commit(saved: PendingSave): Outcome {
    this.remember(saved.sealed);
    const committed = this.pending.update({ ...saved, needsWriterFlush: undefined }, 'committed');
    return { status: 'committed', save: committed };
  }

  discard(id: string): boolean {
    const saved = this.pending.get(id);
    if (!saved || !['draft', 'refused', 'unpublished'].includes(saved.status)) return false;
    this.pending.remove(id);
    return true;
  }

  retire(id: string, durableReceipt: () => boolean, localReplica: () => Uint8Array | null): boolean {
    const saved = this.pending.get(id);
    if (saved?.status !== 'committed') return false;
    if (!this.hasExactProof(saved.proof ?? saved.target, saved.sealed.bytes)) return false;
    const replica = localReplica();
    if (!replica || !saved.sealed.bytes.equals(replica) || !durableReceipt()) return false;
    this.pending.retire(saved);
    return true;
  }

  /** Only this successful exclusive creator may dispatch. Reading an old claim cannot authorize dispatch. */
  dispatch(id: string, effect: string, run: () => void | Promise<void>): boolean | Promise<boolean> {
    const claim = this.claimFor(id, effect);
    if (!claim || !this.pending.reserveEffect(claim) || !this.publishClaim(claim, id, effect)) return false;
    const result = run();
    return result ? result.then(() => true) : true;
  }

  private claimFor(id: string, effect: string): SealedSave | null {
    const saved = this.pending.get(id);
    if (saved?.status !== 'committed' || !this.ownsEffects(saved)) return null;
    if (!this.hasExactProof(saved.proof ?? saved.target, saved.sealed.bytes)) return null;
    const claimId = hashBytes(Buffer.from(JSON.stringify([id, effect])));
    return sealSave('effect', saved.sealed.scope, claimId, [], Buffer.from(effect));
  }

  private publishClaim(claim: SealedSave, id: string, effect: string): boolean {
    const name = publishedName(claim);
    try {
      this.folder.publishExclusiveBytes(name, claim.bytes);
    } catch (error) {
      const proof = this.inspect(name, claim.bytes);
      if (isKind(error, 'EEXIST') && proof.kind === 'exact') {
        expected(error, 'EEXIST');
        return false;
      }
      const context = `Claiming effect ${effect} for ${id}`;
      const failure = proof.error ? combineErrors(context, error, proof.error) : error;
      if (classifyPlacement(error, bytePlacementPhase(error), proof.kind) === 'refused') {
        try {
          this.pending.releaseRefusedEffect(claim);
        } catch (release) {
          throw chained(context, combineErrors('Releasing refused claim', failure, release));
        }
      }
      throw chained(context, failure);
    }
    return this.hasExactProof(name, claim.bytes);
  }

  private hasExactProof(name: string, wanted: Buffer): boolean {
    const proof = this.inspect(name, wanted);
    if (proof.error) this.evidence.set(name, { name, error: proof.error });
    return proof.kind === 'exact';
  }

  private inspectRecovery(save: PendingSave, name: string): { kind: Readback; error?: unknown } {
    if (save.needsWriterFlush && name === save.target) {
      try {
        if (!this.folder.retryWriterFlush(name)) {
          return { kind: 'unverified', error: new Error(save.cause ?? `Writer flush is unproved: ${name}`) };
        }
      } catch (error) {
        return { kind: 'unverified', error: chained(`Retrying writer flush for ${name}`, error) };
      }
    }
    return this.inspect(name, save.sealed.bytes);
  }

  private inspect(name: string, wanted: Buffer): { kind: Readback; error?: unknown } {
    try {
      const bytes = this.folder.readPublishedBytes(name);
      if (!bytes) return { kind: 'missing' };
      if (wanted.equals(bytes)) return { kind: 'exact' };
      readSealedSave(bytes);
      return { kind: 'different' };
    } catch (error) {
      return { kind: 'unverified', error: chained(`Verifying placement ${name}`, error) };
    }
  }

  private pendingOnPoll(): PendingSave[] {
    try {
      const pending: PendingSave[] = [];
      const saves = this.pending.list((name, error) => this.evidence.set(`recovery-file:${name}`, { name, error }));
      for (const save of saves) {
        if (save.status === 'committed') this.remember(save.sealed);
        if (save.status === 'pending' || save.status === 'unpublished') pending.push(save);
      }
      return pending;
    } catch (error) {
      this.evidence.set('recovery', { name: 'recovery', error: chained('Opening pending saves', error) });
      return [];
    }
  }

  private recoverOnPoll(save: PendingSave, name: string) {
    const key = `recovery:${save.sealed.saveId}`;
    try {
      const proof = this.inspectRecovery(save, name);
      if (proof.kind !== 'exact') return false;
      this.commit(name === save.target ? save : { ...save, proof: name });
      this.evidence.delete(key);
      return true;
    } catch (error) {
      this.evidence.set(key, { name, error: chained('Keeping a recovered save', error) });
      return false;
    }
  }

  private hydrateCache() {
    if (!this.cache || this.hydrated) return;
    for (const key of this.evidence.keys()) if (key.startsWith('cache-read:')) this.evidence.delete(key);
    try {
      this.hydrated = true;
      for (const entry of this.cache.load()) {
        if ('save' in entry) this.records.set(entry.save.sealedDigest, entry.save);
        else {
          this.hydrated = false;
          this.evidence.set(`cache-read:${entry.name}`, entry);
        }
      }
    } catch (error) {
      this.hydrated = false;
      this.evidence.set('cache-read:', { name: 'cache', error: chained('Listing verified cache', error) });
    }
  }

  private keepCache() {
    if (!this.cache) return;
    for (const [digest, save] of this.cacheWrites) {
      const key = `cache-write:${digest}`;
      try {
        this.cache.keep(save);
        this.cacheWrites.delete(digest);
        this.evidence.delete(key);
      } catch (error) {
        this.evidence.set(key, { name: publishedName(save), error: chained('Keeping verified cache', error) });
      }
    }
  }

  poll() {
    this.hydrateCache();
    const pending = this.recoverPending();
    const names = this.listNames();
    if (names === null) return this.view(true);
    const incomplete = this.scanNames(names, pending);
    this.keepCache();
    return this.view(incomplete || pending.size > 0);
  }

  private recoverPending(): Map<string, PendingSave> {
    this.evidence.delete('recovery');
    for (const key of this.evidence.keys()) if (key.startsWith('recovery-file:')) this.evidence.delete(key);
    const pending = new Map<string, PendingSave>();
    for (const save of this.pendingOnPoll()) {
      if (save.status === 'unpublished') {
        try {
          const result = this.deliver(save);
          if (result.status === 'pending') pending.set(save.sealed.sealedDigest, result.save);
        } catch (error) {
          this.evidence.set(`recovery:${save.sealed.saveId}`, { name: save.target, error });
          pending.set(save.sealed.sealedDigest, save);
        }
      } else if (!this.recoverOnPoll(save, save.target)) {
        pending.set(save.sealed.sealedDigest, save);
      }
    }
    return pending;
  }

  private listNames(): string[] | null {
    try {
      const names = this.folder.list();
      this.evidence.delete('');
      return names;
    } catch (error) {
      this.evidence.set('', { name: '', error: chained('Listing published saves', error) });
      return null;
    }
  }

  private scanNames(names: string[], pending: Map<string, PendingSave>): boolean {
    const seen = new Set<string>();
    const observed = new Set<string>();
    // Recheck the oldest sixteenth of unchanged paths each poll. Metadata is only a scheduling hint.
    const due = this.pathsDueForVerification();
    let incomplete = false;
    for (const name of names) {
      const parsed = parsePublishedName(name);
      if (!parsed) continue;
      seen.add(name);
      const save = pending.get(parsed.digest);
      if (save && this.waitsForWriterFlush(save, name)) continue;
      const state = this.discover(name, parsed, due.has(name));
      if (state === 'unreadable') {
        incomplete = true;
        continue;
      }
      observed.add(parsed.digest);
      if (state === 'verified' && save && this.recoverOnPoll(save, name)) pending.delete(parsed.digest);
    }
    return this.settleVisibility(seen, observed) || incomplete;
  }

  private pathsDueForVerification(): Set<string> {
    const due = new Set<string>();
    const count = Math.ceil(this.verifiedHints.size / 16);
    for (const name of this.verifiedHints.keys()) {
      if (due.size >= count) break;
      due.add(name);
    }
    return due;
  }

  private waitsForWriterFlush(save: PendingSave, name: string): boolean {
    if (!save.needsWriterFlush || name !== save.target) return false;
    const proof = this.inspectRecovery(save, name);
    if (proof.error) this.evidence.set(name, { name, error: proof.error });
    return true;
  }

  private settleVisibility(seen: Set<string>, observed: Set<string>): boolean {
    let incomplete = this.evidence.has('recovery');
    for (const name of this.visible) {
      if (seen.has(name)) continue;
      this.verifiedHints.delete(name);
      incomplete = true;
    }
    for (const name of seen) this.visible.add(name);
    for (const digest of this.records.keys()) if (!observed.has(digest)) incomplete = true;
    return incomplete;
  }

  private discover(
    name: string, parsed: NonNullable<ReturnType<typeof parsePublishedName>>, due: boolean,
  ): 'verified' | 'bad' | 'unreadable' {
    let bytes: Buffer | null = null;
    try {
      const hint = this.folder.publishedHint(name);
      if (!due && hint && this.verifiedHints.get(name) === hint) return 'verified';
      this.verifiedHints.delete(name);
      bytes = this.folder.readPublishedBytes(name);
      if (!bytes) throw new Error('Listed save is not readable yet');
      const sealed = readSealedSave(bytes);
      if (sealed.kind !== parsed.kind || sealed.sealedDigest !== parsed.digest) {
        throw new Error('Published name does not match the sealed bytes');
      }
      this.remember(sealed);
      if (hint) this.verifiedHints.set(name, hint);
      this.evidence.delete(name);
      return 'verified';
    } catch (error) {
      const cause = chained(`Reading published save ${name}`, error);
      this.evidence.set(name, { name, bytes: bytes ?? undefined, error: cause });
      return bytes ? 'bad' : 'unreadable';
    }
  }

  private remember(sealed: SealedSave): void {
    if (sealed.kind === 'effect') return;
    if (!this.records.has(sealed.sealedDigest) && this.cache) this.cacheWrites.set(sealed.sealedDigest, sealed);
    this.records.set(sealed.sealedDigest, sealed);
  }

  private view(incomplete: boolean) {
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
    return { records, evidence: [...this.evidence.values()], incomplete, conflicts };
  }
}
