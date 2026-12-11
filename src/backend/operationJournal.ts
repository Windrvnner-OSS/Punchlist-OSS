import { chained } from '../domain/errors';
import { CURRENT_SCHEMA, type Envelope, schemaOf, type Operation } from '../domain/model';
import { errorText, fail, ok, type Failure, type Result } from '../domain/result';
import type { Loaded, Transaction } from '../ports';
import { noted } from '../ports/errorNotes';
import { JournalFile } from './journalFile';
import type { JournalFolder } from './journalFolder';
import { encodeJournalFrame, type JournalMutation } from './journalFrames';
import { CHANGED, full, NEWER } from './repositoryFailures';

type JournalChanges = Pick<Transaction, 'writes' | 'deletes'>;
type FailedWrite = { key: string; frame: Buffer; revs: Record<string, number> };
type Debt = { id: string; base: Envelope; proposed: Envelope };
type Invalidated = { failure: Failure; records: { id: string; envelope: Envelope | undefined }[] };

const UNOPENED = {
  kind: 'failed' as const,
  message: 'The undo journal can’t be opened just now. Try again in a moment.',
};
const writeKey = (tx: JournalChanges) => JSON.stringify([tx.writes, tx.deletes ?? []]);
const same = (left: Envelope | undefined, right: Envelope | undefined) =>
  left === right || JSON.stringify(left) === JSON.stringify(right);
function storageFailure(error: unknown): Failure {
  if (!full(error)) {
    return { kind: 'failed', message: errorText(error) };
  }
  noted(error, 'writing the journal');
  return { kind: 'storageFull', message: errorText(chained('The disk is full', error)) };
}

export class Journal {
  private file: JournalFile;
  private readOnce = false;
  private failedWrite?: FailedWrite;
  private confirmed = new Set<string>();
  private debts = new Set<Debt[]>();
  private owed = new Map<string, Debt[]>();
  private invalidated = new Map<string, Invalidated>();

  constructor(folder: JournalFolder, private clock: () => string, file = 'ops.json') {
    this.file = new JournalFile(folder, file, clock);
  }

  private refresh(): boolean {
    try {
      this.file.refresh();
    } catch (error) {
      noted(error, 'reading the journal');
      return false;
    }
    this.readOnce = true;
    this.clearChangedInvalidations();
    for (const group of this.debts) {
      this.checkDebt(group);
    }
    if (this.confirmed.size) {
      this.oweConfirmed();
    }
    return true;
  }

  private checkDebt(group: Debt[]): void {
    const satisfied = group.every(({ id, proposed }) => same(this.file.get(id), proposed));
    if (!satisfied && group.every(({ id, base }) => same(this.file.get(id), base))) {
      return;
    }
    this.debts.delete(group);
    for (const { id } of group) {
      this.owed.delete(id);
    }
    if (satisfied || group.length === 1) {
      return;
    }
    const stale = group.find(({ id, base }) => !same(this.file.get(id), base));
    if (!stale) {
      return;
    }
    const failure = {
      kind: 'conflict' as const, message: CHANGED, recordId: stale.id,
      expected: stale.base.rev, actual: this.file.get(stale.id)?.rev ?? 0,
    };
    const records = group.map(({ id }) => ({ id, envelope: this.file.get(id) }));
    const invalidation = { failure, records };
    for (const { id } of group) {
      this.invalidated.set(id, invalidation);
    }
  }

  // An Undo conflict describes the durable pair observed at invalidation, not later journal records.
  private clearChangedInvalidations(): void {
    for (const [id, { records }] of this.invalidated) {
      if (records.some((record) => !same(this.file.get(record.id), record.envelope))) {
        this.invalidated.delete(id);
      }
    }
  }

  static needsReceipt(data: unknown): boolean {
    const state = (data as { state?: unknown } | null)?.state;
    return state === 'pending' || state === 'interrupted';
  }

  private effective(id: string): Envelope | undefined {
    return this.owed.get(id)?.find((debt) => debt.id === id)?.proposed ?? this.file.get(id);
  }

  // An unreadable journal is reported by readable() and never means the journal is empty.
  pending(): string[] {
    if (!this.refresh()) {
      return [];
    }
    return [...this.file.pending()];
  }

  /** Settle a pending operation once this PC's change line is confirmed. */
  landed(ids: string[], writeNow = true): void {
    for (const id of ids) {
      this.confirmed.add(id);
    }
    if (this.refresh() && writeNow && this.debts.size) {
      void this.transaction({ writes: [] });
    }
  }

  private oweConfirmed(): void {
    const now = this.clock();
    for (const id of this.confirmed) {
      if (this.owed.has(id) || this.invalidated.has(id)) {
        continue;
      }
      const base = this.file.get(id);
      if (!base || !Journal.needsReceipt(base.data)) {
        continue;
      }
      const data = { ...(base.data as object), state: 'succeeded', settledAt: now };
      const group = [debtOf(id, base, data, now)];
      const link = this.undoLink(id, base.data as Operation, now);
      if (link) {
        group.push(link);
      }
      this.debts.add(group);
      for (const debt of group) {
        this.owed.set(debt.id, group);
      }
    }
    this.confirmed.clear();
  }

  // #1739: Both receipts of a confirmed inverse settle in the same frame.
  private undoLink(inverseId: string, operation: Operation, at: string): Debt | undefined {
    if (operation.command !== 'Undo') return;
    const input = operation.input as { opId?: string; originalRevision?: number } | undefined;
    if (!input?.opId || typeof input.originalRevision !== 'number' || this.owed.has(input.opId)) {
      return;
    }
    const base = this.file.get(input.opId);
    if (!base || base.rev !== input.originalRevision || base.schema > CURRENT_SCHEMA) {
      return;
    }
    const data = base.data as Operation | null;
    if (data?.state !== 'succeeded' || data.undoneBy) return;
    return debtOf(input.opId, base, { ...data, undoneBy: inverseId }, at);
  }

  readable(): boolean {
    return this.refresh();
  }

  async get(id: string): Promise<Result<Loaded | null>> {
    this.refresh();
    if (!this.readOnce) {
      return fail(UNOPENED);
    }
    const env = this.effective(id);
    return ok(env ? loaded(id, env) : null);
  }

  async list(): Promise<Result<Loaded[]>> {
    this.refresh();
    if (!this.readOnce) {
      return fail(UNOPENED);
    }
    return ok([...this.file.entries()].map(([id, env]) => loaded(id, this.effective(id) ?? env)));
  }

  /** Check both journal writes and deletions before committing any shared change. */
  refusal(tx: JournalChanges): Failure | null {
    return this.refresh() ? this.preflight(tx) : UNOPENED;
  }

  private preflight(tx: JournalChanges): Failure | null {
    try {
      this.file.prepareWrite();
    } catch (error) {
      return storageFailure(error);
    }
    for (const write of tx.writes) {
      const refused = this.overlap(write.id) ?? writeRefusal(write, this.effective(write.id));
      if (refused) return refused;
    }
    for (const { id, expectedRev } of tx.deletes ?? []) {
      const overlap = this.overlap(id);
      if (overlap) {
        return overlap;
      }
      const current = this.effective(id);
      if (current && current.schema > CURRENT_SCHEMA) return { kind: 'rejected', message: NEWER };
      const refused = changedRevision(id, expectedRev, current?.rev ?? 0);
      if (refused) return refused;
    }
    return null;
  }

  private overlap(id: string): Failure | undefined {
    const group = this.owed.get(id);
    if (group && group.length > 1) {
      return { kind: 'failed', message: 'Undo receipt settlement is pending. Try again in a moment.' };
    }
    return this.invalidated.get(id)?.failure;
  }

  async transaction(tx: JournalChanges): Promise<Result<Record<string, number>>> {
    if (!this.refresh()) {
      return fail(UNOPENED);
    }
    const previous = this.failedWrite;
    if (previous && previous.key === writeKey(tx) && this.file.takeReconciled(previous.frame)) {
      this.failedWrite = undefined;
      return ok(previous.revs);
    }
    const refused = this.preflight(tx);
    if (refused) return fail(refused);
    const { mutations, revs } = this.stage(tx);
    try {
      this.file.commit(mutations);
    } catch (error) {
      this.failedWrite = { key: writeKey(tx), frame: Buffer.from(encodeJournalFrame(mutations)), revs };
      return fail(storageFailure(error));
    }
    this.failedWrite = undefined;
    this.owed.clear();
    this.debts.clear();
    return ok(revs);
  }

  private stage(tx: JournalChanges) {
    const mutations: JournalMutation[] = [];
    const revs: Record<string, number> = {};
    const touched = new Map<string, Envelope>();
    const updatedAt = this.clock();
    for (const group of this.debts) {
      for (const { id, proposed } of group) {
        mutations.push({ put: { id, env: proposed } });
      }
    }
    for (const { id, data, keepsSchema } of tx.writes) {
      const current = touched.get(id) ?? this.effective(id);
      const rev = (current?.rev ?? 0) + 1;
      revs[id] = rev;
      const schema = Math.max(keepsSchema ? current?.schema ?? 0 : 0, schemaOf('op', data));
      const env = { schema, kind: 'op', rev, updatedAt, data };
      touched.set(id, env);
      mutations.push({ put: { id, env } });
    }
    for (const { id } of tx.deletes ?? []) {
      mutations.push({ delete: id });
    }
    return { mutations, revs };
  }
}

function debtOf(id: string, base: Envelope, data: unknown, at: string): Debt {
  const proposed = { schema: schemaOf('op', data), kind: 'op', rev: base.rev + 1, updatedAt: at, data };
  return { id, base, proposed };
}

function loaded(id: string, envelope: Envelope): Loaded {
  return { kind: 'op', id, rev: envelope.rev, envelope };
}

function changedRevision(recordId: string, expected: number | 'any' | null, actual: number): Failure | undefined {
  if (typeof expected === 'number' && actual !== expected) {
    return { kind: 'conflict', message: CHANGED, recordId, expected, actual };
  }
}

function writeRefusal(write: Transaction['writes'][number], current: Envelope | undefined): Failure | undefined {
  const { id, keepsSchema, expectedRev } = write;
  if (current && current.schema > CURRENT_SCHEMA && !keepsSchema) return { kind: 'rejected', message: NEWER };
  if (current && expectedRev === null) {
    return { kind: 'conflict', message: CHANGED, recordId: id, actual: current.rev };
  }
  return changedRevision(id, expectedRev, current?.rev ?? 0);
}
