import { noted } from '../ports/errorNotes';
import { familyReadRetries, readRetryPolicy, retryDue, type ReadAttempt } from './documentReadRetry';
import type { DocRecord } from './documents';

type ReadState = {
  key: string;
  firstSeen: number;
  dispatchedAt?: number;
};
type Selection = { descriptions: string[]; wakeAt?: number };
type DealReads = {
  descriptions: Set<string>;
  reads: Map<string, ReadState>;
  families: ReturnType<typeof familyReadRetries>;
  queued?: Promise<void>;
  checking?: Promise<void>;
};

interface ReadPort {
  records(dealId: string): DocRecord[];
  now(): number;
  stopped(): boolean;
  liveDeal(dealId: string): Promise<boolean>;
  describes(): boolean;
  failed(dealId: string, record: DocRecord): ReadAttempt | undefined;
  held(dealId: string, id: string): boolean;
  enqueue(dealId: string, selection: Selection): void;
  deadline(dealId: string, at: number | undefined): void;
  later(run: () => Promise<void>): void;
}

function observe(deal: DealReads, record: DocRecord, attempt: ReadAttempt | undefined, now: number) {
  const key = JSON.stringify([record.hash, attempt?.tries, attempt?.at]);
  const previous = deal.reads.get(record.docId);
  if (previous?.key === key) return previous;
  const state: ReadState = { key, firstSeen: now };
  deal.reads.set(record.docId, state);
  return state;
}

class DocumentReads {
  private readonly deals = new Map<string, DealReads>();
  private live?: Set<string>;

  constructor(private readonly port: ReadPort) {}

  private state(dealId: string): DealReads {
    const deal = this.deals.get(dealId) ?? {
      descriptions: new Set<string>(), reads: new Map<string, ReadState>(),
      families: familyReadRetries(() => this.port.now()),
    };
    this.deals.set(dealId, deal);
    return deal;
  }

  familyRetries(dealId: string) {
    return this.state(dealId).families;
  }

  decision(dealId: string, record: DocRecord, now: number) {
    const attempt = this.port.failed(dealId, record);
    const read = observe(this.state(dealId), record, attempt, now);
    return retryDue(attempt, readRetryPolicy, now, read.firstSeen);
  }

  private select(dealId: string, deal: DealReads, records: DocRecord[], now: number) {
    const selection: Selection = { descriptions: [] };
    const { port } = this;
    if (!port.describes()) return selection;
    for (const record of records) {
      const { docId } = record;
      if (record.summary !== undefined) {
        deal.reads.delete(docId);
        deal.descriptions.delete(docId);
        continue;
      }
      const attempt = port.failed(dealId, record);
      if (!attempt && !deal.descriptions.has(docId)) continue;
      const read = observe(deal, record, attempt, now);
      const due = retryDue(attempt, readRetryPolicy, now, read.firstSeen);
      if (due.state === 'waiting') {
        selection.wakeAt = Math.min(selection.wakeAt ?? Infinity, due.wakeAt);
      } else if (due.state === 'ready' && !port.held(dealId, docId) && read.dispatchedAt === undefined) {
        read.dispatchedAt = now;
        selection.descriptions.push(docId);
      }
    }
    return selection;
  }

  private refresh(dealId: string, deal: DealReads) {
    if (this.port.stopped() || this.deals.get(dealId) !== deal || !this.active(dealId)) return;
    const records = this.port.records(dealId);
    const visible = new Set(records.map(({ docId }) => docId));
    const now = this.port.now();
    for (const map of [deal.reads, deal.descriptions]) {
      for (const id of map.keys()) if (!visible.has(id)) map.delete(id);
    }
    const selection = this.select(dealId, deal, records, now);
    const wakeAt = Math.min(selection.wakeAt ?? Infinity, deal.families.deadline() ?? Infinity);
    this.port.deadline(dealId, Number.isFinite(wakeAt) ? wakeAt : undefined);
    if (selection.descriptions.length) this.port.enqueue(dealId, selection);
  }

  request(dealId: string) {
    if (this.port.stopped() || !this.active(dealId)) return;
    const deal = this.state(dealId);
    if (deal.queued) return;
    const work = Promise.resolve().then(() => {
      deal.queued = undefined;
      this.refresh(dealId, deal);
    }).catch((error) => noted(error, 'reconciling document reads'));
    deal.queued = work;
    this.port.later(() => work);
  }

  forget(dealId: string) {
    this.deals.delete(dealId);
    this.live?.delete(dealId);
  }

  checking(dealId: string) {
    return this.deals.get(dealId)?.checking;
  }

  queued(dealId: string) {
    const deal = this.deals.get(dealId);
    return deal?.queued ?? deal?.checking;
  }

  async settled(dealId: string, running: (dealId: string) => Promise<void> | undefined) {
    for (;;) {
      const work = this.queued(dealId) ?? running(dealId);
      if (!work) return;
      await work;
    }
  }

  active(dealId: string) {
    return !this.live || this.live.has(dealId);
  }

  admit(dealId: string, descriptions: string[]) {
    if (this.port.stopped()) return;
    const deal = this.state(dealId);
    for (const id of descriptions) deal.descriptions.add(id);
    if (this.active(dealId)) this.request(dealId);
    else this.checkMembership(dealId, deal);
  }

  /** Local creation need not emit a repository watch event before the first read. */
  private checkMembership(dealId: string, deal: DealReads) {
    if (deal.checking) return;
    const work = this.port.liveDeal(dealId).then((live) => {
      if (this.deals.get(dealId) !== deal || this.port.stopped()) return;
      if (live) {
        this.live?.add(dealId);
        this.request(dealId);
      } else {
        this.forget(dealId);
      }
    }).catch((error) => noted(error, 'checking the deal before reading documents'));
    deal.checking = work.finally(() => { deal.checking = undefined; });
    this.port.later(() => deal.checking ?? work);
  }

  reconcile(ids: string[], tick: boolean, forget: (id: string) => void) {
    const next = new Set(ids);
    for (const id of new Set([...(this.live ?? []), ...this.deals.keys()])) {
      if (!next.has(id)) forget(id);
    }
    this.live = next;
    for (const id of next) {
      // A completion only releases the hold. It never stamps again after a tick has cleared the dispatch.
      if (tick) for (const read of this.state(id).reads.values()) delete read.dispatchedAt;
      this.request(id);
    }
  }
}

export const documentReadState = (port: ReadPort) => new DocumentReads(port);
