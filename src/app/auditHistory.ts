import type { AuditEntry } from '../domain/model';
import type { Repository } from '../ports';
import { fail, ok, settled, type Result } from '../domain/result';
import type { State } from './state';

export class AuditHistory {
  private readonly receipts = new Map<string, Promise<void>>();

  constructor(
    private repo: Repository,
    private getAudit: () => State['audit'],
    private setAudit: (audit: State['audit']) => void,
  ) {}

  // #1739: A history read can see the disk write before the Store receives its target receipt.
  holdReceipt(opId: string, entries: AuditEntry[] | undefined): (() => void) | undefined {
    if (!entries?.length) return;
    let finish!: () => void;
    this.receipts.set(opId, new Promise<void>((resolve) => { finish = resolve; }));
    return () => {
      this.receipts.delete(opId);
      finish();
    };
  }

  private readonly pending = new Map<string, Promise<Result<AuditEntry[]>>>();

  load(
    recordId: string, refresh = false, version?: { rev: number; current: () => boolean },
  ): Promise<Result<AuditEntry[]>> {
    const key = `${recordId}|${version?.rev ?? (refresh ? 'fresh' : 'cached')}`;
    const pending = this.pending.get(key);
    if (pending) return pending;
    const request = Promise.resolve().then(() => this.read(recordId, refresh, version?.current)).finally(() => {
      this.pending.delete(key);
    });
    this.pending.set(key, request);
    return request;
  }

  private async read(recordId: string, refresh: boolean, current = () => true): Promise<Result<AuditEntry[]>> {
    while (refresh || !this.getAudit()[recordId]) {
      if (!current()) break;
      const before = this.getAudit();
      const history = await settled(() => this.repo.audit(recordId));
      // #1739: An audited receipt can overtake a read even while its history is unloaded.
      if (this.getAudit() !== before) continue;
      if (!current()) break;
      if (!history.ok) return history;
      const pending = history.value.flatMap(({ opId }) => this.receipts.get(opId) ?? []);
      if (pending.length) {
        await Promise.all(pending);
        continue;
      }
      this.setAudit({ ...before, [recordId]: history.value });
      return history;
    }
    return current() ? ok(this.getAudit()[recordId])
      : fail({ kind: 'conflict', message: 'The record changed while its history was read.' });
  }
}
