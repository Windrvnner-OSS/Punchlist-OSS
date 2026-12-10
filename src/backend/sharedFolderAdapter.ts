import { randomUUID } from 'node:crypto';
import { chained, expected, isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { errorChainTextWithModel } from '../domain/result';
import { hashBytes } from './verifiedDocumentBytes';
import { bytePlacementPhase, needsWriterFlush, stoppedShortLength } from './publishedBytes';
import type { nodeFolder } from './nodeFolder';
import { parsePublishedName, publishedName, readSealedSave, sealSave, type SealedSave } from './sealedSave';
import type { PendingSave, PendingSaves } from './pendingSaves';
import { PublishedSaveView, type Evidence } from './publishedSaveView';
import type { VerifiedSaveCache } from './verifiedSaveCache';
import {
  inspectPublished, recoveryActions, unflushedTargets, type AttemptProof, type Readback,
} from './sharedSaveRecovery';

type PublishedFolder = Pick<ReturnType<typeof nodeFolder>,
  'list' | 'publishExclusiveBytes' | 'readPublishedBytes' | 'removeDurable' |
  'retryWriterFlush' | 'releaseWriterFlush'>;

type RecoveryTrigger = 'explicit' | 'poll';
type Placement = 'refused' | 'pending' | 'collision' | 'existing';
type Outcome = { status: 'committed' | 'pending' | 'refused'; save: PendingSave; error?: unknown };

/** Only exact durable readback can clear ambiguity. A missing or partial readback is never negative proof. */
export function classifyPlacement(
  error: unknown, phase: 'before' | 'after', readback: Readback,
): Placement {
  if (readback === 'exact') return 'existing';
  if (phase === 'after') return 'pending';
  // An occupied name with invalid bytes can be abandoned, but cannot clear earlier ambiguity.
  if (isKind(error, 'EEXIST')) {
    return readback === 'different' || readback === 'invalid' ? 'collision' : 'pending';
  }
  if (isKind(error, 'ENOENT', 'ENOTDIR', 'EISDIR', 'ENAMETOOLONG', 'EACCES', 'ENOSPC', 'EROFS',
    'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV')) return 'refused';
  return 'pending';
}

function combineErrors(context: string, first: unknown, second: unknown): Error {
  return first === undefined
    ? chained(context, second)
    : chained(`${context} (${errorChainTextWithModel(second)})`, first);
}

function failedAttemptState(
  outcome: Placement, failure: unknown, phase: 'before' | 'after', ambiguous: boolean,
): PendingSave['status'] {
  if (needsWriterFlush(failure)) return 'needs-flush';
  if (stoppedShortLength(failure) !== undefined) return 'stopped-short';
  if (ambiguous) return 'pending';
  if (outcome === 'refused') return 'refused';
  if (phase === 'before' && !isKind(failure, 'EEXIST')) return 'unpublished';
  return 'pending';
}

export class SharedFolderAdapter {
  private readonly history = new PublishedSaveView();
  private readonly evidence = new Map<string, Evidence>();
  private readonly resolving = new Set<string>();
  private readonly cacheWrites = new Map<string, SealedSave>();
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
    return this.resolve(saved);
  }

  checkNow(id: string): Outcome {
    const saved = this.pending.get(id);
    if (!saved) throw new Error(`Missing recovery save ${id}`);
    return this.resolve(saved);
  }

  private resolve(
    saved: PendingSave, trigger: RecoveryTrigger = 'explicit', list = () => this.folder.list(),
  ): Outcome {
    const id = saved.sealed.saveId;
    if (this.resolving.has(id)) return { status: 'pending', save: saved };
    this.resolving.add(id);
    try {
      return this.resolvePlacements(saved, trigger, list);
    } finally {
      this.resolving.delete(id);
    }
  }

  private resolvePlacements(saved: PendingSave, trigger: RecoveryTrigger, list: () => string[]): Outcome {
    let current = saved;
    for (;;) {
      const result = this.resolveState(current, trigger, list);
      if (result.status !== 'pending' || result.save.target === current.target) return result;
      if (result.save.status !== 'unpublished' && result.save.status !== 'pending') return result;
      current = result.save;
    }
  }

  // Every nonterminal save uses the same exclusive placement. The recovery table decides whether to use
  // a fresh name. Refusal ends automatic recovery, but can be retried explicitly.
  private resolveState(saved: PendingSave, trigger: RecoveryTrigger, list: () => string[]): Outcome {
    switch (saved.status) {
      case 'committed':
        return this.committed(saved);
      case 'refused':
        return trigger === 'explicit'
          ? this.attempt(saved)
          : { status: 'refused', save: saved, error: new Error(saved.cause ?? `Placement refused: ${saved.target}`) };
      // A frozen draft can be all that survives a crash. Poll uses the same exclusive attempt
      // as the original writer, with no age cutoff and no replacement of an occupied name.
      case 'draft':
      case 'unpublished':
        return this.attempt(saved);
      case 'pending':
      case 'stopped-short':
      case 'needs-flush':
        return this.recoverAttempt(saved, saved.status, list);
    }
  }

  private recoverAttempt(
    saved: PendingSave, state: keyof typeof recoveryActions, list: () => string[], recovery = this.readAttempt(saved),
  ): Outcome {
    const action = recoveryActions[state][recovery.kind];
    if (action === 'commit') return this.commit(saved);
    const blocked = unflushedTargets(saved, recovery.kind === 'exact-unflushed');
    const found = this.checkRenames(saved, list, recovery.error, blocked);
    if (found) return found;
    switch (action) {
      case 'fresh':
        return this.retryFresh({ ...saved, unflushedTargets: blocked }, recovery.error, blocked.length > 0);
      case 'hold':
        return { status: 'pending', save: saved, error: recovery.error };
      case 'attempt':
        return this.attempt(saved, recovery.error);
    }
  }

  private readAttempt(saved: PendingSave): AttemptProof {
    try {
      if (saved.status === 'needs-flush' && !this.folder.retryWriterFlush(saved.target)) {
        return { kind: 'no-writer', error: new Error(saved.cause ?? `Writer closed: ${saved.target}`) };
      }
      const proof = this.inspect(saved.target, saved.sealed.bytes);
      // Windows readback alone does not flush the file. Check writer proof against the current file.
      if (proof.kind === 'exact' && process.platform === 'win32' && !this.folder.retryWriterFlush(saved.target)) {
        return { kind: 'exact-unflushed', error: new Error(saved.cause ?? `No file flush proof: ${saved.target}`) };
      }
      return proof;
    } catch (error) {
      return { kind: 'no-writer', error: combineErrors(
        `Retrying writer flush for ${saved.target}`, saved.cause, error,
      ) };
    }
  }

  private checkRenames(
    saved: PendingSave, list: () => string[], cause: unknown, blocked: string[],
  ): Outcome | null {
    let names: string[];
    try {
      names = list();
    } catch (error) {
      this.evidence.set('', { name: '', error: combineErrors('Listing recovery copies', cause, error) });
      return null;
    }
    for (const name of names) {
      const parsed = parsePublishedName(name);
      if (name === saved.target || parsed?.digest !== saved.sealed.sealedDigest || parsed.kind !== saved.sealed.kind) {
        continue;
      }
      if (blocked.includes(publishedName(saved.sealed, parsed.physicalId))) continue;
      const proof = this.inspect(name, saved.sealed.bytes);
      if (proof.kind === 'exact') {
        return this.commit({ ...saved, proof: name, unflushedTargets: blocked });
      }
      if (proof.error) this.evidence.set(name, { name, error: proof.error });
    }
    return null;
  }

  private retryFresh(saved: PendingSave, cause: unknown, ambiguous: boolean): Outcome {
    const next = this.pending.update({
      ...saved, shortLength: undefined, unflushedTargets: unflushedTargets(saved),
    }, ambiguous ? 'pending' : 'unpublished', cause, publishedName(saved.sealed, randomUUID()));
    this.releaseWriter(saved);
    if (next.status === 'committed') return this.committed(next);
    return { status: 'pending', save: next, error: cause };
  }

  private attempt(saved: PendingSave, recoveryError?: unknown): Outcome {
    const attempt = this.pending.markAttempt(saved.sealed.saveId, saved);
    if (attempt.save.status === 'committed') return this.committed(attempt.save);
    if (!attempt.applied) return { status: 'pending', save: attempt.save, error: recoveryError };
    const ambiguous = saved.status === 'pending' || unflushedTargets(saved).length > 0;
    return this.publishAttempt(attempt.save, ambiguous, recoveryError);
  }

  private publishAttempt(attempted: PendingSave, ambiguous: boolean, recoveryError: unknown): Outcome {
    let placementError: unknown;
    try {
      this.folder.publishExclusiveBytes(attempted.target, attempted.sealed.bytes);
    } catch (error) {
      placementError = error;
    }
    // A failed publication barrier gets its own later check, not permission to continue this attempt.
    if (placementError && bytePlacementPhase(placementError) === 'after') {
      const cause = recoveryError
        ? combineErrors(`Retrying ${attempted.target}`, recoveryError, placementError) : placementError;
      return this.resolvePlacement(attempted, placementError, 'unverified', cause, ambiguous);
    }
    const readback = placementError
      ? this.readAttempt(attempted)
      : this.inspect(attempted.target, attempted.sealed.bytes);
    const cause = readback.error
      ? combineErrors(`Checking ${attempted.target}`, placementError, readback.error)
      : placementError ?? new Error(`Exact readback not yet visible: ${attempted.target}`);
    const detail = recoveryError ? combineErrors(`Retrying ${attempted.target}`, recoveryError, cause) : cause;
    if (readback.kind === 'exact-unflushed') {
      return this.recoverAttempt(attempted, 'pending', () => this.folder.list(), { ...readback, error: detail });
    }
    const kind = readback.kind === 'no-writer' ? 'unverified' : readback.kind;
    return this.resolvePlacement(attempted, placementError, kind, detail, ambiguous);
  }

  private resolvePlacement(
    attempted: PendingSave, failure: unknown, readback: Readback, cause: unknown, ambiguous: boolean,
  ): Outcome {
    const phase = bytePlacementPhase(failure);
    const outcome = classifyPlacement(failure, phase, readback);
    if (outcome === 'existing') return this.commit(attempted);
    if (outcome === 'collision') return this.retryFresh(attempted, cause, ambiguous);

    const state = failedAttemptState(outcome, failure, phase, ambiguous);
    const saved = this.pending.update({ ...attempted, shortLength: stoppedShortLength(failure) }, state, cause);
    if (saved.status === 'committed') return this.committed(saved);
    return { status: saved.status === 'refused' ? 'refused' : 'pending', save: saved, error: cause };
  }

  private committed(saved: PendingSave): Outcome {
    this.remember(saved.sealed);
    return { status: 'committed', save: saved };
  }

  private commit(saved: PendingSave): Outcome {
    this.remember(saved.sealed);
    let committed: PendingSave;
    try {
      committed = this.pending.update(saved, 'committed');
    } catch (error) {
      return { status: 'pending', save: saved, error: chained(`Recording proof for ${saved.target}`, error) };
    }
    this.releaseWriter(saved);
    return this.committed(committed);
  }

  private releaseWriter(saved: PendingSave): void {
    if (saved.status !== 'needs-flush') return;
    try {
      this.folder.releaseWriterFlush(saved.target);
    } catch (error) {
      noted(error, `Closing the writer for ${saved.target}`);
    }
  }

  discard(id: string): boolean {
    const saved = this.pending.get(id);
    if (!saved || !['draft', 'refused', 'unpublished'].includes(saved.status) || unflushedTargets(saved).length) {
      return false;
    }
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

  private inspect(name: string, wanted: Buffer): { kind: Readback; error?: unknown } {
    return inspectPublished(() => this.folder.readPublishedBytes(name), name, wanted);
  }

  private savesOnPoll(): PendingSave[] {
    try {
      this.evidence.delete('recovery');
      for (const key of this.evidence.keys()) {
        if (key.startsWith('recovery-file:') || key.startsWith('recovery:')) this.evidence.delete(key);
      }
      return this.pending.list((name, error) => this.evidence.set(`recovery-file:${name}`, { name, error }));
    } catch (error) {
      this.evidence.set('recovery', { name: 'recovery', error: chained('Opening pending saves', error) });
      return [];
    }
  }

  private hydrateCache() {
    if (!this.cache || this.hydrated) return;
    for (const key of this.evidence.keys()) if (key.startsWith('cache-read:')) this.evidence.delete(key);
    try {
      this.hydrated = true;
      for (const entry of this.cache.load()) {
        if ('save' in entry) this.history.remember(entry.save);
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
    const recovery = this.recoverPending();
    const names = this.listNames();
    if (names === null) return this.view(true);
    const incomplete = this.history.scan(names, {
      blocked: recovery.blocked,
      read: (name) => this.folder.readPublishedBytes(name),
      evidence: this.evidence,
      onVerified: (sealed) => this.remember(sealed),
    });
    this.keepCache();
    return this.view(incomplete || recovery.incomplete);
  }

  private recoverPending() {
    const blocked = new Set<string>();
    let incomplete = false;
    let listed: string[] | undefined;
    const list = () => listed ??= this.folder.list();
    for (const save of this.savesOnPoll()) {
      const result = this.resolveOnPoll(save, list);
      for (const name of unflushedTargets(result.save)) blocked.add(name);
      incomplete ||= result.status !== 'committed';
    }
    return { blocked, incomplete };
  }

  private resolveOnPoll(save: PendingSave, list: () => string[]): Outcome {
    const key = `recovery:${save.sealed.saveId}`;
    let result: Outcome;
    try {
      result = this.resolve(save, 'poll', list);
    } catch (error) {
      result = { status: 'pending', save, error: chained(`Recovering ${save.target}`, error) };
    }
    if (result.error) this.evidence.set(key, { name: result.save.target, error: result.error });
    return result;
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

  private remember(sealed: SealedSave): void {
    if (this.history.remember(sealed) && this.cache) this.cacheWrites.set(sealed.sealedDigest, sealed);
  }

  private view(incomplete: boolean) {
    return { ...this.history.project(), evidence: [...this.evidence.values()], incomplete };
  }
}
