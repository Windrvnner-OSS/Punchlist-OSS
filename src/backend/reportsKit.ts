/**
 * What the backend gives the third-party reports sweep (reports.ts): the deal's findings as the sweep compares a report
 * with them, the writes it makes to them, the documents it may read, and when it runs.
 */
import { noted } from '../ports/errorNotes';
import { chained } from '../domain/errors';
import { TIMER_MAX } from '../control';
import { citedParagraphsFromModel } from '../domain/cite';
import { settled } from '../domain/result';
import { checkPlacedSources, presentPlacedModelText } from './presentCitations';
import {
  extendPreparation, familyPresencePart, preparedPresent, type ConfirmPresent, type MissingSource, type Preparation,
} from './presentSources';
import { list as listOf, readJson, isObject } from './lenient';
import { unknownValuesReason } from './recordIds';
import type { ReportKit, SentDoc } from './reportTypes';
import type { Repository } from '../ports';
import type { Source } from '../domain/model';
import type { DocRecord } from './documents';
import { draftOf, families, type Family } from './families';
import { familyBlock, visibleFamily } from './familyClues';
import type { LinkRead } from './familyLinks';
import { doubled } from './retry';
import type { Known, Issue } from './reports';

/** what the finding writes need beside the store */
interface FindingWrites {
  repo: Repository;
  clock: () => string;
  /** tell the app a finding was written, so it shows without a refresh */
  announce?: (kind: 'finding', id: string) => void;
}

/** The deal's findings, open, closed and deleted, as a report's issues are compared with them. Throws when unread. */
export async function knownFindings(repo: Repository, dealId: string): Promise<Known[]> {
  const held = await settled(() => repo.list('finding', dealId));
  // biome-ignore lint/plugin: render-error allowance, area PR 16
  if (!held.ok) throw chained(held.error.message, held.error);
  const notes = await settled(() => repo.list('tombstone', dealId));
  // biome-ignore lint/plugin: render-error allowance, area PR 16
  if (!notes.ok) throw chained(notes.error.message, notes.error);
  type Finding = { id: string; title?: unknown; status?: string; report?: unknown };
  const reportOf = (d: { report?: unknown }) => (typeof d.report === 'string' ? { report: d.report } : {});
  const live: Known[] = [];
  for (const l of held.value) {
    const d = l.envelope.data as Finding;
    if (typeof d.title !== 'string') continue;
    live.push({ id: d.id, title: d.title, ...reportOf(d), ...(d.status === 'closed' ? { closed: true } : {}) });
  }
  // a finding a person deleted: an issue it covers is not raised again
  type Note = { kind?: string; snapshot?: { id?: unknown; title?: unknown; report?: unknown } };
  const gone: Known[] = [];
  for (const l of notes.value) {
    const d = l.envelope.data as Note;
    const { id, title } = d.snapshot ?? {};
    const isFinding = (d.kind ?? 'finding') === 'finding';
    if (isFinding && typeof id === 'string' && typeof title === 'string') {
      gone.push({ id, title, ...reportOf(d.snapshot ?? {}), deleted: true });
    }
  }
  return [...live, ...gone];
}

/**
 * Write a new finding for an advisor's issue under its own id, which records the report that raised it. True when it
 * is written. A finding a person deleted stays deleted: the read lists it as known, so an issue it covers is given as
 * covered (reportRead.ts).
 */
export async function raiseFinding(w: FindingWrites, dealId: string, id: string, f: Issue): Promise<boolean> {
  const now = w.clock();
  const data = {
    id, dealId, rev: 0, createdAt: now, updatedAt: now,
    title: f.title, workstream: f.workstream, aiWorkstream: true, status: 'open', raisedAt: now,
    body: citedParagraphsFromModel(f.body, f.sources.length), sources: f.sources, report: f.report,
    origin: 'ai', note: '', reviewed: null, updated: false,
    ...(f.earlier ? { earlier: f.earlier } : {}),
  };
  const index = { dealId, add: [{ kind: 'finding' as const, id }] };
  const writes = [{ kind: 'finding' as const, id, data, expectedRev: null }];
  const wrote = await settled(() => w.repo.transaction({ writes, index }));
  if (!wrote.ok) return false;
  w.announce?.('finding', id);
  return true;
}

/** a source's place, as two sources are told apart */
const placeOf = (x: Source) => `${x.docId ?? x.doc}|${String(x.loc).replace(/\$/g, '').toLowerCase()}`;

/** A failed quote at an already-cited place is still evidence of what the latest reply said. */
const unconfirmedPlace = (source: Source) => JSON.stringify([placeOf(source), source.quote]);

/**
 * Add a report's places to a finding's sources, after its own, so the [^n] markers in its detail still point where they
 * did (an advisor's report is always a source). The record is written as it is stored, with only the
 * sources added, as a mark is. True when they are there, or the finding is gone; false when they cannot be added now
 * (a finding in two versions waits for a person, a store that failed): the sweep owes them and adds them later.
 */
export async function citeFinding(w: FindingWrites, id: string, add: Source[]): Promise<boolean> {
  for (let again = 0; again < 2; again++) {
    const r = await settled(() => w.repo.get('finding', id));
    if (!r.ok) return false;
    if (!r.value) return true;                 // gone: nothing to add to
    if (r.value.conflict?.length) return false;
    const d = r.value.envelope.data as Record<string, unknown> & { sources?: Source[] };
    const had = d.sources ?? [];
    const have = new Set(had.map(placeOf));
    const flagged = new Set(had.filter((source) => source.quoteUnconfirmed).map(unconfirmedPlace));
    const fresh = add.filter((source) => {
      const place = placeOf(source);
      if (source.quoteUnconfirmed) {
        const key = unconfirmedPlace(source);
        if (flagged.has(key)) return false;
        flagged.add(key);
      } else if (have.has(place)) return false;
      have.add(place);
      return true;
    });
    if (!fresh.length) return true;
    const data = { ...d, sources: [...had, ...fresh], updatedAt: w.clock() };
    const write = { kind: 'finding' as const, id, data, expectedRev: r.value.rev, keepsSchema: true };
    const wrote = await settled(() => w.repo.transaction({ writes: [write] }));
    if (wrote.ok) {
      w.announce?.('finding', id);
      return true;
    }
    if (wrote.error.kind !== 'conflict') return false;   // changed a moment ago elsewhere: read it again, once
  }
  return false;
}

/** what tells which of a deal's documents the sweep may read */
interface Candidates {
  where: (rec: DocRecord) => string;
  /** documents in a folder this person may not open */
  shut: { has: (docId: string) => boolean };
  /** blacklines: a comparison of two drafts */
  blacklines: { has: (docId: string) => boolean };
  pending?: ReadonlySet<string>;
}

/** Every readable draft remains a report candidate and sees the other drafts' prior results (#1802). */
export function reportCandidates(all: DocRecord[], c: Candidates, links: readonly LinkRead[] = []) {
  const candidates = all.filter((record) => !c.blacklines.has(record.docId));
  const docs: DocRecord[] = [];
  const deferred: string[] = [];
  for (const record of candidates) {
    if (c.shut.has(record.docId)) continue;
    if (c.pending?.has(record.docId)) deferred.push(record.docId);
    else docs.push(record);
  }
  const grouped = families(candidates.map((record) => draftOf(record, c.where(record))), links)
    .map((family) => visibleFamily(family, c.shut)).filter((family) => family.drafts.length > 1);
  const familyOf = new Map(grouped.flatMap((family) => family.drafts.map(({ docId }) => [docId, family] as const)));
  const earlier = new Map<string, string[]>();
  for (const family of grouped) {
    const ids = family.drafts.map(({ docId }) => docId);
    for (const id of ids) earlier.set(id, ids.filter((other) => other !== id));
  }
  return { docs, deferred, earlier, familyOf };
}

/** what running sweeps in the background needs */
interface SweepRunner {
  /** run work in the background, as the backend's other background work runs */
  later: (work: () => Promise<void>) => void;
  /** one sweep of a deal; throws when it could not finish */
  sweep: (dealId: string) => Promise<void>;
  /** the service out of reach, or this PC signed out */
  unreachable: (e: unknown) => boolean;
  /** the first wait before a failed sweep is tried again */
  retryEvery: () => number;
  now: () => number;
  readDue: (dealId: string) => void;
}

/**
 * Sweeps of each deal's reports in the background. One sweep at a time per deal; one asked for meanwhile follows it. A
 * sweep that fails is tried again while the app is open, as a check is: every `retryEvery` at first, then twice as long
 * after each failure in a row, up to 32 times as long, so a document the service never takes costs a call now and then.
 * The service out of reach costs nothing to try, so it is tried every `retryEvery` and does not lengthen the wait.
 */
export class ReportSweeps {
  /** a deal being swept now, and whether a sweep was asked for again meanwhile */
  private sweeping = new Map<string, { again: boolean }>();
  /** a sweep that failed, waiting to be tried again */
  private retry = new Map<string, ReturnType<typeof setTimeout>>();
  /** the earliest waiting document read for each deal */
  private deadlines = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();
  /** sweeps of a deal that failed in a row, which space out the next try */
  private fails = new Map<string, number>();
  /** the deals swept once since the app started */
  private sweptOnce = new Set<string>();
  private closed = false;

  constructor(private run: SweepRunner) {}

  /** sweep a deal's reports soon */
  soon(dealId: string) {
    if (this.closed) return;
    const waiting = this.retry.get(dealId);
    if (waiting) {
      clearTimeout(waiting);
      this.retry.delete(dealId);
    }
    const now = this.sweeping.get(dealId);
    if (now) {
      now.again = true;
      return;
    }
    const st = { again: false };
    this.sweeping.set(dealId, st);
    this.run.later(() => this.sweepWhileAsked(dealId, st));
  }

  setReadDeadline(dealId: string, at: number | undefined) {
    if (this.closed) return;
    const waiting = this.deadlines.get(dealId);
    if (waiting?.at === at) return;
    if (waiting) clearTimeout(waiting.timer);
    this.deadlines.delete(dealId);
    if (at === undefined) return;
    const now = this.run.now();
    if (at <= now) {
      this.run.readDue(dealId);
      return;
    }
    const timer = setTimeout(() => {
      if (this.deadlines.get(dealId)?.timer !== timer) return;
      this.deadlines.delete(dealId);
      const current = this.run.now();
      if (current >= at || current > now) this.run.readDue(dealId);
    }, Math.min(Math.max(1, at - now), TIMER_MAX));
    timer.unref?.();
    this.deadlines.set(dealId, { at, timer });
  }

  forget(dealId: string) {
    this.setReadDeadline(dealId, undefined);
    clearTimeout(this.retry.get(dealId));
    this.retry.delete(dealId);
    this.sweeping.delete(dealId);
    this.fails.delete(dealId);
    this.sweptOnce.delete(dealId);
  }

  /** sweep a deal once since the app started, so a deal checked before and unchanged since is swept */
  once(dealId: string) {
    if (this.sweptOnce.has(dealId)) return;
    this.sweptOnce.add(dealId);
    this.soon(dealId);
  }

  /** stop waiting for failed sweeps and deferred reports */
  close() {
    this.closed = true;
    this.sweeping.clear();
    for (const t of this.retry.values()) clearTimeout(t);
    this.retry.clear();
    for (const { timer } of this.deadlines.values()) clearTimeout(timer);
    this.deadlines.clear();
  }

  private async sweepWhileAsked(dealId: string, st: { again: boolean }) {
    let failure: { away: boolean } | undefined;
    while (this.sweeping.get(dealId) === st) {
      st.again = false;
      try {
        await this.run.sweep(dealId);
      } catch (e) {
        noted(e, 'sweeping advisor reports');
        failure = { away: this.run.unreachable(e) };
      }
      if (!st.again || failure || this.closed) break;
    }
    if (this.sweeping.get(dealId) !== st) return;
    this.sweeping.delete(dealId);
    if (!failure) this.fails.delete(dealId);
    else if (!this.closed) this.tryAgain(dealId, failure.away);
  }

  private tryAgain(dealId: string, away: boolean) {
    const n = away ? 1 : (this.fails.get(dealId) ?? 0) + 1;
    if (!away) this.fails.set(dealId, n);
    const every = this.run.retryEvery();
    const wait = doubled(every, Math.min(n - 1, 5));   // up to 32 times as long, within what a timer holds
    const t = setTimeout(() => {
      this.retry.delete(dealId);
      this.soon(dealId);
    }, wait);
    (t as { unref?: () => void }).unref?.();
    this.retry.set(dealId, t);
  }
}

export async function citePresentFinding(
  writes: FindingWrites, id: string, dealId: string, add: Source[],
  confirm: ConfirmPresent | undefined, missing: MissingSource,
): Promise<boolean> {
  const gone = await checkPlacedSources(confirm, dealId, add, missing);
  const { sources } = presentPlacedModelText(dealId, [], add, gone);
  return !sources.length || citeFinding(writes, id, sources);
}

export function reportFamilyPresence(
  dealId: string, family: Family | undefined, records: ReadonlyMap<string, DocRecord>, room: () => string,
) {
  if (!family) return undefined;
  const handle = (docId: string) => docId;
  const attachedRoom = room();
  return {
    text: familyBlock(family, records, handle, attachedRoom),
    selected: family.chosen ? family.selectedDocId : null,
    handles: family.drafts.map(({ docId }) => docId),
    prepared: familyPresencePart(dealId, family, records, handle, attachedRoom),
  };
}


/** Project report family handles through the dispatch decision (#1802, #417). */
export function survivingReportHandles(sent: SentDoc, dealId: string, handles: readonly string[]) {
  return [...sent.listedHandles, ...handles].filter((id) => preparedPresent(sent.preparation, dealId, id));
}

export function reportReadFamily(kit: ReportKit, docId: string, preparation?: Preparation) {
  const family = kit.family?.(docId);
  if (family?.prepared && preparation) {
    extendPreparation(preparation, family.prepared.sources, [family.prepared.part]);
  }
  return family;
}

/**
 * A reply whose "covered" or "earlier" is not exactly the id of a finding it was shown, asked again (#1162); none
 * given, or "", is not an id
 */
export const knownUnusable = (known: Known[], keys: string[]) => (text: string) => {
  const ids = known.map((f) => f.id);
  const rows = listOf(readJson(text, keys)?.issues).filter(isObject);
  const named = rows.flatMap((row) => [row.covered, row.earlier]).filter((v) => v !== undefined && v !== '');
  return unknownValuesReason(named, ids);
};
