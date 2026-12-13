/**
 * What the backend gives the third-party reports sweep (reports.ts): the deal's findings as the sweep compares a report
 * with them, the writes it makes to them, the documents it may read, and when it runs.
 */
import { noted } from '../ports/errorNotes';
import { chained } from '../domain/errors';
import { TIMER_MAX } from '../control';
import { citedParagraphsFromModel, renderPieces, sourcePlaceKey, stripMarkers } from '../domain/cite';
import { settled } from '../domain/result';
import { checkPlacedSources, presentPlacedModelText } from './presentCitations';
import {
  extendPreparation, familyPresencePart, preparedPresent, type ConfirmPresent, type MissingSource, type Preparation,
} from './presentSources';
import { list as listOf, readJson, isObject } from './lenient';
import { UNIT_RULE, UNIT_SHAPE } from './citationUnits';
import { asData, asRecords, ID_ON_MARKERS } from './documentData';
import { unknownValuesReason } from './recordIds';
import type { ReadIssue, ReadLine, ReportKit, SentDoc } from './reportTypes';
import type { Repository } from '../ports';
import type { Finding, Source } from '../domain/model';
import type { DocRecord } from './documents';
import { draftOf, families, type Family, type FamilyDecision } from './families';
import { familyBlock, latestFamilyVersion, visibleFamily } from './familyClues';
import type { LinkRead } from './familyLinks';
import type { ComparisonPairs } from './blacklines';
import { WORD_OLD, WORD_XML } from './officeText';
import { doubled } from './retry';
import type { Known, Issue } from './reports';

/** sentences of one paragraph, written out for the model */
const sentences = (...parts: string[]) => parts.join(' ');

/** a term the advisor only records is a description, not an issue; one they say bites is still raised */
const RECORDED_TERMS = sentences(
  'A term, figure, date or condition the advisor only records, with no problem, risk, concern, consequence or',
  'action attached by the advisor, is a description, not an issue.',
  'If the advisor says it limits, ends or exposes the deal, or needs a response, it is an issue.',
);

/** a document the advisor relied on that the room lacks is raised once, worded as resting on the report */
const RELIED_DOCUMENT = sentences(
  'If the report relied on or reviewed a document that is not among the data room’s documents listed above,',
  'list one issue for it:',
  'say in its body that it rests on the named advisor’s report, that the document is not in the data room,',
  'and that it may not apply.',
);

/** the data room's documents by path, so what the room lacks is read from the list and not guessed */
const roomAsk = (k: ReportKit) => `The data room's documents, by path (to see what the room holds; not to cite):\n${
  k.room.join('\n')}\n\n`;

/** the opening of the prompt: what to list, and what to leave out */
function issuesAsk(k: ReportKit, id: string) {
  const what = sentences(
    `${id} is a report by an outside advisor or consultant on this deal.`,
    'List every issue the advisor raises in it: anything they flag as a problem, risk, concern, shortfall,',
    'non-compliance, a missing, expired or doubtful permit, consent or license, or a point still open.',
    'Where it is unclear whether something is an issue, list it.',
    'Leave out notes on the limits of the advisor’s own work, such as what they could not verify because of their',
    'scope or method ("as this was desktop research we could not verify the soil quality"),',
    'and their plain description of the deal.',
    RECORDED_TERMS,
    RELIED_DOCUMENT,
  );
  const how = sentences(
    'Write each issue up as a finding: a one-line "title",',
    `a "workstream" (one of ${k.workstreams.join(' | ')}, or "" when unsure),`,
    `a "body" of one or two paragraphs that names the advisor and says what they raised: ${UNIT_SHAPE}.`,
    `and "sources" citing the page of ${id} where it is raised.`,
    UNIT_RULE,
    'Give a verbatim quote for each source, including covered and still-raised issues.',
  );
  return `${what}\n${how}`;
}

/** the deal's findings, so an issue one already covers is named rather than raised again: each by its id (#1162) */
function knownAsk(id: string, known: Known[]) {
  if (!known.length) return '';
  const mark = (f: Known) => (f.deleted ? ' (deleted)' : f.closed ? ' (closed)' : '');
  const words = (f: Known) => (f.text ? `\n${f.text}` : '');
  const listed = asRecords(known.map((f) => ({ id: f.id, text: `${f.title}${mark(f)}${words(f)}` })));
  const rule = sentences(
    'An issue an open finding, or one marked (deleted), already covers is given as {"covered": "<finding id>"}',
    `with its "sources", the page of ${id} where it is raised, and nothing else.`,
    'An issue only a finding marked (closed) covers is written up in full like any other,',
    'with "earlier": "<finding id>".',
  );
  return `\n\nThese findings are already on the deal. ${ID_ON_MARKERS}\n${listed}\n${rule}`;
}

export const earlierHandle = (digits: string | number) => `E${digits}`;

/** Which of the other drafts raised which listed issues, an empty read included (#1802). */
function draftResults(drafts: ReadLine[], before: ReadIssue[]) {
  const labels = (draft: ReadLine) => draft.issues.map((issue) => {
    const key = issue.finding ?? issue.covered;
    return before.findIndex((x) => x === issue || (key !== undefined && (x.finding ?? x.covered) === key)) + 1;
  }).filter((n) => n > 0).map(earlierHandle);
  // each draft is a record under its own id, as in the family block (#2020)
  return asRecords(drafts.map((draft) => ({ id: draft.doc, text: labels(draft).join(', ') || 'no issues' })));
}

/** The issues seen so far in the family's other drafts, and what each draft raised. */
function earlierAsk(id: string, before: ReadIssue[] | undefined, drafts: ReadLine[], allowDrops: boolean) {
  if (!drafts.length) return '';
  const results = `\n\nWhat each other draft raised. ${ID_ON_MARKERS}\n${draftResults(drafts, before ?? [])}`;
  if (!before?.length) return results;
  // an earlier draft's issue is no saved record with an id of its own: it keeps its per-prompt label (#1162)
  const listed = before.map((x, i) => `${earlierHandle(i + 1)}: ${x.title}`).join('\n');
  const rule = sentences(
    'An issue another draft raised that this report also raises is given as {"still": "E2"}',
    `with its "sources", the page of ${id} where it is raised now, and nothing else.`,
    allowDrops
      ? 'Put in "dropped" the E numbers of those this report no longer raises only when this is the current draft.'
      : 'Keep every issue whose absence cannot be checked in the partial comparison.',
  );
  return `${results}\n\nOther drafts of this report raised these issues:\n${asData(listed)}\n${rule}`;
}

/** the reply's shape */
function replyAsk(id: string, before: ReadIssue[], family: boolean, unresolved: boolean, allowDrops: boolean) {
  const source = (page: number) => `"sources": [{"doc": "${id}", "page": ${page}, "quote": "…"}]`;
  const pastOnly = family && allowDrops ? ', "pastOnly": false' : '';
  const full = `{"title": "…", "workstream": "…", "body": ["…"], ${source(12)}${pastOnly}}`;
  const still = before?.length ? `, {"still": "E1", ${source(8)}}` : '';
  const dropped = before?.length && allowDrops ? ', "dropped": ["E1"]' : '';
  const advisor = sentences(
    'Also give "advisor": who wrote the report, in a few words (such as "the independent engineer").',
    `If ${id} is not in fact a report by an outside advisor, reply {"report": false}.`,
  );
  const order = 'Give every issue, in the order the report raises them.';
  const issues = `[${full}, {"covered": "<finding id>", ${source(30)}${pastOnly}}${still}]`;
  const current = unresolved ? ', "current": "the current draft document id, or null when unclear"' : '';
  const shape = `Reply as JSON: {"advisor": "…", "issues": ${issues}${dropped}${current}}`;
  return `\n${advisor}\n${order}\n${shape}`;
}

/** Where a read has got to, as the prompt needs it. */
interface ReadAt { k: ReportKit; s: SentDoc; rec: DocRecord; prior: ReadIssue[]; before: ReadLine[] }

/** The prompt that reads a report's issues. */
export function readAsk(
  { k, s, rec, prior, before }: ReadAt, known: Known[], family: ReturnType<NonNullable<ReportKit['family']>>,
) {
  const id = rec.docId;
  const block = family && (family.prepared?.part.text ?? family.text);
  const resolved = !!family?.currentRenditions || !!family?.selected;
  const instructions = resolved
    ? 'Use the current renditions listed in the family block. Issues raised in any listed rendition are current.'
    : 'Use the chosen current draft when named. Otherwise decide which draft is current from the family clues. '
      + 'State its document id as "current", or null when unclear.';
  const backing = family?.latestBacking;
  const allowDrops = backing?.scope !== 'partial' || !!backing.originalPages?.length;
  const coverage = backing?.scope === 'partial' && allowDrops
    ? `Check earlier-only issues only on original pages ${backing.originalPages?.join(', ')} covered here.`
    : allowDrops
    ? 'When reading another version and prior results include the current version, use "pastOnly": true '
      + 'on a new or covered issue only if the current version no longer raises it.'
    : 'Partial comparison coverage cannot establish that an issue is gone or older-only.';
  const clues = block ? `${block}\n${instructions} ${coverage}\n\n` : '';
  const body = issuesAsk(k, id) + knownAsk(id, known) + earlierAsk(id, prior, before, allowDrops);
  const shape = replyAsk(id, prior, !!family, !!family && !resolved, allowDrops);
  return `Documents:\n${s.listing}\n\n${roomAsk(k)}${clues}${body}${shape}`;
}

/** what the finding writes need beside the store */
interface FindingWrites {
  repo: Repository;
  clock: () => string;
  /** tell the app a finding was written, so it shows without a refresh */
  announce?: (kind: 'finding', id: string) => void;
}

/** a finding's body as plain paragraphs */
const paragraphsOf = (body: Finding['body']) => body.map((part) => stripMarkers(renderPieces(part)));

/** The deal's findings, open, closed and deleted, as a report's issues are compared with them. Throws when unread. */
export async function knownFindings(repo: Repository, dealId: string): Promise<Known[]> {
  const held = await settled(() => repo.list('finding', dealId));
  // biome-ignore lint/plugin: render-error allowance, area PR 16
  if (!held.ok) throw chained(held.error.message, held.error);
  const notes = await settled(() => repo.list('tombstone', dealId));
  // biome-ignore lint/plugin: render-error allowance, area PR 16
  if (!notes.ok) throw chained(notes.error.message, notes.error);
  type Held = Pick<Finding, 'id' | 'title' | 'status' | 'report' | 'body' | 'sources'>;
  const reportOf = (d: { report?: unknown }) => (typeof d.report === 'string' ? { report: d.report } : {});
  const live: Known[] = [];
  for (const l of held.value) {
    const d = l.envelope.data as Held;
    if (typeof d.title !== 'string') continue;
    const open = d.status !== 'closed';
    const words = open ? { text: paragraphsOf(d.body).join('\n') } : { closed: true };
    live.push({
      id: d.id, title: d.title, ...reportOf(d), ...words,
      ...(d.report ? { evidence: { body: paragraphsOf(d.body), sources: d.sources } }
        : {}),
    });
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

/** The fields shared by checklist findings and advisor report findings. */
export function aiFindingData(
  dealId: string, id: string, now: string, finding: Pick<Issue, 'title' | 'workstream' | 'body' | 'sources'>,
) {
  return {
    id, dealId, rev: 0, createdAt: now, updatedAt: now,
    title: finding.title, workstream: finding.workstream, aiWorkstream: true, status: 'open', raisedAt: now,
    body: citedParagraphsFromModel(finding.body, finding.sources.length), sources: finding.sources,
    origin: 'ai', note: '', reviewed: null, updated: false,
  };
}

/**
 * Write a new finding for an advisor's issue under its own id, which records the report that raised it. True when it
 * is written. A finding a person deleted stays deleted: the read lists it as known, so an issue it covers is given as
 * covered (reportRead.ts).
 */
export async function raiseFinding(w: FindingWrites, dealId: string, id: string, f: Issue): Promise<boolean> {
  const data = {
    ...aiFindingData(dealId, id, w.clock(), f),
    report: f.report,
    ...(f.earlier ? { earlier: f.earlier } : {}),
  };
  const index = { dealId, add: [{ kind: 'finding' as const, id }] };
  const writes = [{ kind: 'finding' as const, id, data, expectedRev: null }];
  const wrote = await settled(() => w.repo.transaction({ writes, index }));
  if (!wrote.ok) return false;
  w.announce?.('finding', id);
  return true;
}

/** A failed quote at an already-cited place is still evidence of what the latest reply said. */
const unconfirmedPlace = (source: Source) => JSON.stringify([sourcePlaceKey(source), source.quote]);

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
    const have = new Set(had.map(sourcePlaceKey));
    const flagged = new Set(had.filter((source) => source.quoteUnconfirmed).map(unconfirmedPlace));
    const fresh = add.filter((source) => {
      const place = sourcePlaceKey(source);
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
  blacklines: ComparisonPairs;
}

function reportSource(record: DocRecord, pairs: ComparisonPairs, backingIds: ReadonlySet<string>, family?: Family) {
  const id = record.docId;
  if (!pairs.has(id)) return !backingIds.has(id);
  const pair = pairs.get(id);
  const latest = family && latestFamilyVersion(family);
  if (!pair || typeof pair !== 'object' || !latest?.backing) return false;
  return pair.versionId === latest.id && latest.renditions.includes(id);
}

/** Every readable revision remains a report candidate and sees the other revisions' prior results (#1802). */
export function reportCandidates(
  all: DocRecord[], c: Candidates, links: readonly LinkRead[] = [], decisions?: readonly FamilyDecision[],
  gone: readonly DocRecord[] = [],
) {
  const roster = [...all, ...gone].filter(({ docId }) => decisions || !c.blacklines.has(docId));
  const goneIds = new Set(gone.map(({ docId }) => docId));
  const backingIds = new Set(decisions?.flatMap(({ versions }) =>
    versions.filter(({ backing }) => backing).flatMap(({ renditions }) => renditions)));
  const grouped = families(roster.map((record) => draftOf(record, c.where(record), goneIds.has(record.docId))),
    links, decisions);
  const membership = new Map(grouped.flatMap((family) => family.drafts.map(({ docId }) => [docId, family] as const)));
  const docs: DocRecord[] = [];
  for (const record of all) {
    const id = record.docId;
    if (c.shut.has(id) || !reportSource(record, c.blacklines, backingIds, membership.get(id))) continue;
    docs.push(record);
  }
  const readable = new Set(docs.map(({ docId }) => docId));
  const familyOf = new Map<string, Family>();
  const earlier = new Map<string, string[]>();
  for (const family of grouped) {
    const visible = visibleFamily(family, { has: (id) => decisions ? !readable.has(id) : c.shut.has(id) });
    const ids = visible.drafts.map(({ docId }) => docId);
    if (ids.length < 2 && !visible.latestVersionId) continue;
    for (const id of ids) {
      familyOf.set(id, visible);
      earlier.set(id, ids.filter((other) => other !== id));
    }
  }
  return { docs, earlier, familyOf };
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
  const gone = new Set(family.drafts.filter((draft) => draft.gone).map(({ docId }) => docId));
  const readable = visibleFamily(family, { has: (id) => !records.has(id) || gone.has(id) });
  const latest = latestFamilyVersion(readable);
  const currentRenditions = latest?.renditions;
  const selected = readable.chosen ? readable.selectedDocId : currentRenditions?.find(
    (id) => WORD_XML.test(records.get(id)!.name) || WORD_OLD.test(records.get(id)!.name),
  ) ?? currentRenditions?.find((id) => /\.pdf$/i.test(records.get(id)!.name)) ?? null;
  const handle = (docId: string) => docId;
  const attachedRoom = room();
  return {
    text: familyBlock(readable, records, handle, attachedRoom),
    selected,
    currentRenditions,
    latestBacking: latest?.backing,
    lastCompleteVersionId: readable.lastCompleteVersionId,
    versions: readable.versions,
    handles: readable.drafts.map(({ docId }) => docId),
    prepared: familyPresencePart(dealId, readable, records, handle, attachedRoom),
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
