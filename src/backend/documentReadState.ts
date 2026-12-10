import { noted } from '../ports/errorNotes';
import { relationPending } from './blacklines';
import { readRetryPolicy, retryDue, type ReadAttempt } from './documentReadRetry';
import type { DocRecord } from './documents';
import { hasNewRelationEvidence } from './relationRound';

type Stage = 'description' | 'relation' | 'comparison';
type ReadState = {
  key: string;
  hash: string;
  firstSeen: number;
  dispatchedAt?: number;
  comparisonAdmitted?: true;
  comparisonFollowup?: true;
};
type Selection = { descriptions: string[]; relations: string[]; probes: Set<string>; wakeAt?: number };
type DealReads = {
  descriptions: Set<string>;
  relations: Set<string>;
  reads: Map<string, ReadState>;
  provenance: Map<string, string>;
  independent: boolean;
  queued?: Promise<void>;
  checking?: Promise<void>;
};

interface ReadPort {
  records(dealId: string): DocRecord[];
  now(): number;
  stopped(): boolean;
  liveDeal(dealId: string): Promise<boolean>;
  describes(): boolean;
  relates(): boolean;
  failed(dealId: string, record: DocRecord): ReadAttempt | undefined;
  held(dealId: string, id: string): boolean;
  enqueue(dealId: string, selection: Selection): void;
  deadline(dealId: string, at: number | undefined): void;
  changed(dealId: string): void;
  later(run: () => Promise<void>): void;
}

function stageOf(record: DocRecord): Stage | undefined {
  if (record.summary === undefined) return 'description';
  if (!record.relations) return 'relation';
  if (record.relations.comparison?.revised === null) return 'comparison';
  return undefined;
}

function observe(deal: DealReads, record: DocRecord, stage: Stage, attempt: ReadAttempt | undefined, now: number) {
  const roster = stage === 'comparison' ? record.relationRound : undefined;
  const key = JSON.stringify([record.hash, stage, attempt?.tries, attempt?.at, roster]);
  const previous = deal.reads.get(record.docId);
  if (previous?.key === key) return previous;
  const state: ReadState = { key, hash: record.hash, firstSeen: now };
  // A later eligible admission survives the outcome of the read that was already in flight.
  if (stage === 'comparison' && previous?.comparisonFollowup && previous.hash === record.hash) {
    state.comparisonAdmitted = true;
  }
  deal.reads.set(record.docId, state);
  return state;
}

function updateProvenance(provenance: Map<string, string>, record: DocRecord, pending: boolean): boolean {
  const { docId, relations } = record;
  const next = JSON.stringify([pending, relations?.comparison, relations?.same ?? []]);
  const previous = provenance.get(docId);
  provenance.set(docId, next);
  return previous !== undefined && previous !== next;
}

function comparisonAdmitted(
  record: DocRecord, visible: ReadonlySet<string>, read: ReadState, independent: boolean, held: boolean, probe: boolean,
): boolean {
  if (!independent && !read.comparisonAdmitted) return false;
  if (!hasNewRelationEvidence(record, visible)) {
    delete read.comparisonAdmitted;
    delete read.comparisonFollowup;
    return false;
  }
  if (!probe) {
    read.comparisonAdmitted = true;
    if (independent && held) read.comparisonFollowup = true;
  }
  return true;
}

class DocumentReads {
  private readonly deals = new Map<string, DealReads>();
  private live?: Set<string>;

  constructor(private readonly port: ReadPort) {}

  private state(dealId: string): DealReads {
    const deal = this.deals.get(dealId) ?? {
      descriptions: new Set<string>(), relations: new Set<string>(), reads: new Map<string, ReadState>(),
      provenance: new Map<string, string>(), independent: false,
    };
    this.deals.set(dealId, deal);
    return deal;
  }

  decision(dealId: string, record: DocRecord, stage: Stage, now: number) {
    const attempt = stage === 'description' ? this.port.failed(dealId, record) : record.relationAttempt;
    const read = observe(this.state(dealId), record, stage, attempt, now);
    return retryDue(attempt, readRetryPolicy, now, read.firstSeen);
  }

  private select(dealId: string, deal: DealReads, records: DocRecord[], visible: Set<string>, now: number) {
    const selection: Selection = { descriptions: [], relations: [], probes: new Set() };
    const independent = deal.independent;
    deal.independent = false;
    let changed = false;
    const { port } = this;
    const describes = port.describes();
    const relates = port.relates();
    for (const record of records) {
      const { docId } = record;
      const descriptionAttempt = port.failed(dealId, record);
      const pending = describes && relationPending(record, descriptionAttempt, now);
      if (updateProvenance(deal.provenance, record, pending)) changed = true;
      const stage = stageOf(record);
      if (!stage) {
        deal.reads.delete(docId);
        deal.descriptions.delete(docId);
        deal.relations.delete(docId);
        continue;
      }
      const description = stage === 'description';
      const attempt = description ? descriptionAttempt : record.relationAttempt;
      const read = observe(deal, record, stage, attempt, now);
      if (description ? !describes : !relates) continue;
      if (description && !attempt && !deal.descriptions.has(docId)) continue;
      if (stage === 'relation' && !attempt && !deal.relations.has(docId)) continue;
      const due = retryDue(attempt, readRetryPolicy, now, read.firstSeen);
      const probe = due.state === 'exhausted' && !description && independent;
      // #434: Only successful reads mark evidence. A failure itself admits its ordinary retries.
      const held = port.held(dealId, docId);
      if (stage === 'comparison' && (!attempt || probe)) {
        if (!comparisonAdmitted(record, visible, read, independent, held, probe)) continue;
      }
      if (due.state === 'waiting') {
        selection.wakeAt = Math.min(selection.wakeAt ?? Infinity, due.wakeAt);
      } else if ((due.state === 'ready' || probe) && !held
        && (read.dispatchedAt === undefined || probe)) {
        delete read.comparisonFollowup;
        read.dispatchedAt = now;
        (description ? selection.descriptions : selection.relations).push(docId);
        if (probe) selection.probes.add(docId);
      }
    }
    return { selection, changed };
  }

  private refresh(dealId: string, deal: DealReads) {
    if (this.port.stopped() || this.deals.get(dealId) !== deal || !this.active(dealId)) return;
    const records = this.port.records(dealId);
    const visible = new Set(records.map(({ docId }) => docId));
    const now = this.port.now();
    for (const map of [deal.reads, deal.descriptions, deal.relations, deal.provenance]) {
      for (const id of map.keys()) if (!visible.has(id)) map.delete(id);
    }
    const { selection, changed } = this.select(dealId, deal, records, visible, now);
    this.port.deadline(dealId, selection.wakeAt);
    if (changed) this.port.changed(dealId);
    if (selection.descriptions.length || selection.relations.length) this.port.enqueue(dealId, selection);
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

  admit(dealId: string, descriptions: string[], relations: string[], independent: boolean) {
    if (this.port.stopped()) return;
    const deal = this.state(dealId);
    for (const id of descriptions) deal.descriptions.add(id);
    for (const id of relations) deal.relations.add(id);
    deal.independent ||= independent;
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
