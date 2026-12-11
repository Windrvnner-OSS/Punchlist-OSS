import { randomUUID } from 'node:crypto';
import { chained, expected, isKind } from '../domain/errors';
import type { FollowUpOutcome } from '../ports/conversations';
import { noted } from '../ports/errorNotes';
import { bytePlacementPhase, stoppedShortLength } from './publishedBytes';
import type { nodeFolder } from './nodeFolder';
import { parsePublishedName, publishedName, readSealedSave, type SealedSave } from './sealedSave';
import type { PendingSave, PendingSaves } from './pendingSaves';
import { type BatchOwner, placementsFor, pollPlacements, showPollBlocks } from './placementIndex';
import { PublishedSaveView, type Evidence } from './publishedSaveView';
import { SharedSaveEffects } from './sharedSaveEffects';
import { classifyPlacement, combineErrors, failedAttemptState } from './sharedSavePlacement';
import type { VerifiedSaveCache } from './verifiedSaveCache';
import {
  inspectPublished, recoveryActions, unflushedTargets, type AttemptProof, type Readback,
} from './sharedSaveRecovery';

export { classifyPlacement } from './sharedSavePlacement';

export type PublishedFolder = Pick<ReturnType<typeof nodeFolder>,
  'list' | 'publishExclusiveBytes' | 'readPublishedBytes' | 'removeDurable' |
  'retryWriterFlush' | 'releaseWriterFlush' | 'listingHint'>;

type StreamSelection = Pick<SealedSave, 'kind' | 'scope'>;
type OwnerDiscovery = { folder: PublishedFolder; open: (scope: string) => SharedFolderAdapter };
type RecoveryTrigger = 'fresh' | 'explicit' | 'poll';
type Outcome = { status: 'committed' | 'pending' | 'refused'; save: PendingSave; error?: unknown };

export class SharedFolderAdapter {
  private readonly history = new PublishedSaveView();
  private readonly evidence = new Map<string, Evidence>();
  private readonly resolving = new Set<string>();
  private readonly cacheWrites = new Map<string, SealedSave>();
  private readonly effects: SharedSaveEffects;
  private hydrated = false;
  private blockedOnPoll = new Set<string>();

  constructor(
    private readonly folder: PublishedFolder,
    private readonly pending: PendingSaves,
    ownsEffects: (save: PendingSave) => boolean = () => false,
    private readonly cache?: VerifiedSaveCache,
    private readonly selection?: StreamSelection,
  ) {
    this.effects = new SharedSaveEffects(pending, ownsEffects,
      (name, bytes) => this.folder.publishExclusiveBytes(name, bytes),
      (name, bytes) => this.inspect(name, bytes),
      (save) => this.hasEffectProof(save));
  }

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
    const { save: saved, applied } = this.pending.freezeForAttempt(readSealedSave(sealed.bytes));
    if (saved.retiredDigest) return { status: 'committed', save: saved };
    return this.trackPlacement(this.resolve(saved, applied ? 'fresh' : 'explicit'));
  }

  checkNow(id: string): Outcome {
    const saved = this.pending.get(id);
    if (!saved) throw new Error(`Missing recovery save ${id}`);
    return this.trackPlacement(this.resolve(saved));
  }

  hasCommitReceipt(sealed: SealedSave): boolean {
    try {
      const saved = this.pending.get(sealed.saveId);
      return saved?.status === 'committed' && saved.sealed.sealedDigest === sealed.sealedDigest;
    } catch (error) {
      noted(error, `Reading the commit receipt for ${sealed.saveId}`);
      return false;
    }
  }

  private trackPlacement(outcome: Outcome) {
    if (outcome.status !== 'committed') this.blockedOnPoll.add(outcome.save.target);
    return outcome;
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
    let nextTrigger = trigger;
    for (;;) {
      const result = this.resolveState(current, nextTrigger, list);
      if (nextTrigger === 'fresh') nextTrigger = 'explicit';
      if (result.status !== 'pending' || result.save.target === current.target) return result;
      if (result.save.status !== 'unpublished' && result.save.status !== 'pending') return result;
      current = result.save;
    }
  }

  // Every nonterminal save uses the same exclusive placement. The recovery table decides whether to use
  // a fresh name. Refusal ends automatic recovery, but can be retried explicitly.
  private resolveState(saved: PendingSave, trigger: RecoveryTrigger, list: () => string[]): Outcome {
    if (trigger === 'fresh') return this.publishAttempt(saved, false, undefined);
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
    const name = this.exactAlias(saved, names, blocked);
    return name ? this.commit({ ...saved, proof: name, unflushedTargets: blocked }) : null;
  }

  private exactAlias(saved: PendingSave, names: string[], blocked: string[]) {
    for (const name of names) {
      const parsed = parsePublishedName(name);
      if (name === saved.target || parsed?.digest !== saved.sealed.sealedDigest || parsed.kind !== saved.sealed.kind) {
        continue;
      }
      if (blocked.includes(publishedName(saved.sealed, parsed.physicalId))) continue;
      if (this.hasExactProof(name, saved.sealed.bytes)) return name;
    }
    return undefined;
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
    this.pending.remove(saved);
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

  dispatchFollowUp(id: string, effect: string, run: () => Promise<FollowUpOutcome>, ready: () => boolean) {
    return this.effects.dispatchFollowUp(id, effect, run, ready);
  }

  effectStatus(id: string, effect: string) {
    return this.effects.effectStatus(id, effect);
  }

  /** A sync rename can move saved bytes, but only a fresh exact readback can authorize the job. */
  private hasEffectProof(saved: PendingSave): boolean {
    if (this.hasExactProof(saved.proof ?? saved.target, saved.sealed.bytes)) return true;
    const names = this.listNames();
    return names !== null && this.exactAlias(saved, names, unflushedTargets(saved)) !== undefined;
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
        if ('save' in entry) {
          if (this.accepts(entry.save)) this.history.remember(entry.save);
        }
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

  discoverPublished(kind: SealedSave['kind'], known: (digest: string) => boolean): SealedSave[] {
    const names = this.listNames();
    if (names === null) return [];
    const discovered = this.history.discoverNew(kind, names, known, {
      blocked: this.blockedOnPoll,
      index: placementsFor(this.folder),
      selection: this.selection,
      read: (name) => this.folder.readPublishedBytes(name),
      evidence: this.evidence,
      onVerified: (sealed) => this.remember(sealed),
    });
    this.keepCache();
    return discovered;
  }

  private preparePoll() {
    this.hydrateCache();
    const recovery = this.recoverPending();
    this.blockedOnPoll = new Set(recovery.blockEvidence.keys());
    return recovery;
  }

  poll() {
    const recovery = this.preparePoll();
    showPollBlocks(this.evidence);
    const names = this.listNames();
    if (names === null) return this.view(true, recovery.drafts);
    const selection = this.selection;
    const incomplete = this.history.scan(names, {
      blocked: this.blockedOnPoll,
      index: placementsFor(this.folder),
      selection,
      read: (name) => this.folder.readPublishedBytes(name),
      evidence: this.evidence,
      onVerified: (sealed) => this.remember(sealed),
    });
    this.keepCache();
    return this.view(incomplete || recovery.incomplete, recovery.drafts);
  }

  static pollTogether(
    kind: SealedSave['kind'], owners: ReadonlyMap<string, SharedFolderAdapter>, discovery?: OwnerDiscovery,
  ) {
    const folder = discovery?.folder ?? owners.values().next().value?.folder;
    const requested = new Map(Array.from(owners, ([scope, owner]) => [scope, () => owner.prepareOwner(scope)]));
    return pollPlacements(folder, kind, requested, discovery && ((scope) => discovery.open(scope).prepareOwner(scope)));
  }

  private prepareOwner(scope: string): BatchOwner<ReturnType<SharedFolderAdapter['poll']>> {
    const recovery = this.preparePoll();
    return {
      ...recovery,
      needsReplay: ({ digest, path }) => !this.history.hasRecord(digest) || this.evidence.has(path),
      replay: (save) => this.remember(save),
      evidence: () => [...this.evidence.values()],
      preserveFaults: (scan) => this.history.keepBatchFaults(scope, scan, this.evidence),
      complete: (scan, blocks) => {
        const missing = this.history.finishBatch(scope, scan, blocks, placementsFor(this.folder), this.evidence);
        if (scan.listed) this.keepCache();
        return this.view(missing || recovery.incomplete || this.readEvidence().length > 0, recovery.drafts);
      },
    };
  }

  private recoverPending() {
    const blockEvidence = new Map<string, Evidence>();
    const drafts: PendingSave[] = [];
    let incomplete = false;
    let attempted = false;
    let listed: string[] | undefined;
    const list = () => listed ??= this.folder.list();
    for (const save of this.savesOnPoll()) {
      attempted ||= save.status !== 'committed';
      const result = this.resolveOnPoll(save, list);
      for (const name of unflushedTargets(result.save)) {
        blockEvidence.set(name, { name, error: result.error ?? new Error(`Unresolved writer flush: ${name}`) });
      }
      if (result.status !== 'committed') {
        // Recovery owns this path. Do not reinterpret its partial bytes as a separate peer read fault.
        const name = result.save.target;
        blockEvidence.set(name, { name, error: result.error ?? new Error(`Unresolved recovery: ${name}`) });
        this.evidence.delete(result.save.target);
        drafts.push(result.save);
      }
      incomplete ||= result.status !== 'committed';
    }
    return { blockEvidence, drafts, incomplete, attempted };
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

  private accepts(sealed: SealedSave) {
    return !this.selection || (sealed.kind === this.selection.kind && sealed.scope === this.selection.scope);
  }

  private remember(sealed: SealedSave): void {
    if (this.accepts(sealed) && this.history.remember(sealed) && this.cache) {
      this.cacheWrites.set(sealed.sealedDigest, sealed);
    }
  }

  /** A recovery outcome already belongs to the save's delivery status, not the history read. */
  readEvidence() {
    return [...this.evidence].filter(([key]) => !key.startsWith('recovery:')).map(([, evidence]) => evidence);
  }

  private view(incomplete: boolean, drafts: PendingSave[]) {
    return { ...this.history.project(), drafts, evidence: [...this.evidence.values()], incomplete };
  }
}
