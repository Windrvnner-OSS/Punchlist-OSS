import type { RecordKind } from '../domain/model';
import type { Loaded, Repository } from '../ports';
import { bucketKey, conflictFor, type ConflictBuckets } from './recordBuckets';
import type { State } from './state';

export function targetKind(id: string): RecordKind {
  if (id.startsWith('q_')) return 'question';
  if (id.startsWith('f_')) return 'finding';
  if (id.startsWith('i_')) return 'item';
  if (id.startsWith('m_')) return 'member';
  if (id.startsWith('fl_')) return 'familyLink';
  if (/^l_[0-9a-f]{24}$/.test(id)) return 'firmList';
  return 'deal';
}

/** Copy only the survivors when a reload finds the record gone. */
function withoutRecord<T>(records: Record<string, T>, id: string): Record<string, T> {
  if (!Object.hasOwn(records, id)) return records;
  const kept: Record<string, T> = {};
  for (const key of Object.keys(records)) {
    if (key !== id) kept[key] = records[key];
  }
  return kept;
}

type RecordRead = {
  kind: RecordKind;
  id: string;
  value: Loaded | null;
};

type PeerReloadContext = {
  getState(): State;
  setState(state: State, peer: boolean): void;
  read: Repository['get'];
  take(kind: RecordKind, value: Loaded, state: State): void;
  forgetVersions(key: string): void;
  forgetDrafts(dealId: string): void;
  touchCached(): void;
  refreshGaps(dealId: string): Promise<void>;
  isCurrent(read: RecordRead, before: State): boolean;
};

export class PeerReloads {
  private peerReloads = new Map<string, { kind: RecordKind; id: string }>();
  private peerReloadDrain: Promise<void> | undefined;

  constructor(private readonly context: PeerReloadContext) {}

  get pending(): Promise<void> | undefined {
    return this.peerReloadDrain;
  }

  /** Queue one read per record in the next peer batch. */
  queuePeerReload(kind: RecordKind, id: string): void {
    this.peerReloads.set(`${kind}/${id}`, { kind, id });
    if (!this.peerReloadDrain) {
      this.peerReloadDrain = this.drainPeerReloads().catch((error: unknown) => {
        console.error('Peer reload drain failed', error);
      });
    }
  }

  /** Read and publish successive peer batches in arrival order. */
  private async drainPeerReloads(): Promise<void> {
    try {
      // LogRepository announces a change set synchronously.
      await Promise.resolve();
      while (this.peerReloads.size) {
        try {
          const batch = this.peerReloads;
          this.peerReloads = new Map();
          const before = this.context.getState();
          const reads = await Promise.all([...batch.values()].map(({ kind, id }) => this.readRecord(kind, id)));
          const current = reads.filter((read): read is RecordRead => read !== null
            && this.context.isCurrent(read, before));
          this.applyReloads(current, true);
        } catch (error) {
          console.error('Peer reload batch failed', error);
        }
      }
    } finally {
      this.peerReloadDrain = undefined;
    }
  }

  /** Reread a record if its state changed while its batch was in flight. */
  peerReadStillCurrent({ kind, id }: RecordRead, before: State): boolean {
    const key = bucketKey(kind);
    if (!key) return false;
    const sameRecord = before[key][id] === this.context.getState()[key][id];
    const sameConflict = kind === 'tombstone' || conflictFor(before, id) === conflictFor(this.context.getState(), id);
    if (sameRecord && sameConflict) return true;
    // An edit or reload may have applied before the batch finished reading.
    this.queuePeerReload(kind, id);
    return false;
  }

  /** A failed read leaves the existing record in state. */
  private async readRecord(kind: RecordKind, id: string): Promise<RecordRead | null> {
    try {
      const result = await this.context.read(kind, id);
      return result.ok ? { kind, id, value: result.value } : null;
    } catch {
      return null;
    }
  }

  /** Read one record again; false when it could not be read. */
  async reloadRecord(kind: RecordKind, id: string): Promise<boolean> {
    const read = await this.readRecord(kind, id);
    if (!read) return false;
    this.applyReloads([read], false);
    return true;
  }

  /** Read these records again; false when any could not be read. */
  async reloadTargets(ids: string[]): Promise<boolean> {
    let all = true;
    for (const id of ids) {
      const kind = targetKind(id);
      if (!(await this.reloadRecord(kind, id))) all = false;
      if (this.needsTombstone(kind, id) && !(await this.reloadRecord('tombstone', id))) all = false;
    }
    return all;
  }

  private needsTombstone(kind: RecordKind, id: string) {
    const state = this.context.getState();
    if (kind !== 'question' && kind !== 'finding' && kind !== 'deal') return false;
    // A deletion note shares the record's ID. Read only when one is listed or the record has gone.
    return !!state.tombstones[id] || !state[bucketKey(kind)!][id];
  }

  /** Copy each touched bucket at most once per batch. */
  private prepareReloadBucket(
    state: State, key: NonNullable<ReturnType<typeof bucketKey>> | keyof ConflictBuckets, id: string, present: boolean,
  ): void {
    const records: Record<string, unknown> = state[key];
    // A different bucket reference means this batch already made its working copy.
    if (records !== this.context.getState()[key]) {
      if (!present) delete records[id];
      return;
    }
    const next = present ? { ...records } : withoutRecord(records, id);
    Object.assign(state, { [key]: next });
  }

  /** Build one working copy of the state and publish it for the whole batch. */
  private applyReloads(reads: RecordRead[], peer: boolean): void {
    const state = { ...this.context.getState() };
    const applied: RecordRead[] = [];
    for (const read of reads) {
      const { kind, id, value } = read;
      const key = bucketKey(kind);
      if (!key) continue;
      this.prepareReloadBucket(state, key, id, value !== null);
      if (kind !== 'tombstone') {
        const conflicts = kind === 'familyLink' ? 'familyLinkConflicts' : 'conflicts';
        this.prepareReloadBucket(state, conflicts, id, value !== null);
      }
      if (value) this.context.take(kind, value, state);
      else this.context.forgetVersions(`${kind}/${id}`);
      applied.push(read);
    }
    if (!applied.length) return;
    const linkDeals = this.dealsOfFamilyLinks(applied, state);
    try {
      this.context.setState(state, peer && applied.every(({ kind }) => this.findingListRender(kind)));
      for (const dealId of linkDeals) this.context.forgetDrafts(dealId);
    } finally {
      this.refreshAfterFindingReloads(applied, state);
    }
  }

  /** #1804: The deals whose family links changed here, so their opened drafts are read afresh. */
  private dealsOfFamilyLinks(applied: RecordRead[], state: State): Set<string> {
    const before = this.context.getState().familyLinks;
    const dealIds = applied.filter(({ kind }) => kind === 'familyLink')
      .map(({ id, value }) => (value ? state.familyLinks[id] : before[id])?.dealId);
    return new Set(dealIds.filter((dealId): dealId is string => !!dealId));
  }

  /** Touch the cache once and refresh gaps once per distinct loaded deal. */
  private refreshAfterFindingReloads(applied: RecordRead[], state: State): void {
    const findings = applied.filter(({ kind }) => kind === 'finding');
    if (!findings.length) return;
    this.context.touchCached();
    const route = this.context.getState().ui.route;
    const routeDealId = 'dealId' in route ? route.dealId : undefined;
    const dealIds = new Set(findings.map(({ id, value }) =>
      (value ? state.findings[id]?.dealId : undefined) ?? routeDealId));
    for (const dealId of dealIds) {
      if (dealId && this.context.getState().dealLoad[dealId] === 'loaded') void this.context.refreshGaps(dealId);
    }
  }

  /** Editors see every applied batch. Only the read-only deal Findings list may skip intermediate renders (#359). */
  private findingListRender(kind: RecordKind): boolean {
    return kind === 'finding' && this.context.getState().ui.route.name === 'deal';
  }
}
