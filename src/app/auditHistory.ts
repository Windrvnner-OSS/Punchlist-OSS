import type { AuditEntry } from '../domain/model';
import type { Repository } from '../ports';
import { settled } from './settled';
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

  async load(recordId: string, refresh = false) {
    while (refresh || !this.getAudit()[recordId]) {
      const before = this.getAudit();
      const history = await settled(() => this.repo.audit(recordId));
      // #1739: An audited receipt can overtake a read even while its history is unloaded.
      if (this.getAudit() !== before) continue;
      if (!history.ok) return;
      const pending = history.value.flatMap(({ opId }) => this.receipts.get(opId) ?? []);
      if (pending.length) {
        await Promise.all(pending);
        continue;
      }
      this.setAudit({ ...before, [recordId]: history.value });
      return;
    }
  }
}
