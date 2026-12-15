/**
 * Import an issues list into a deal's Findings as one transaction. Each point becomes a finding, in the list's
 * words, unless the person let it join a finding already raised (`join`) or the finding of an earlier point (`after`).
 * Every finding a point is on, new or joined, is marked with the point (`onLists`), shown as "#N on issues list".
 * Undo removes the findings the import made and takes off the marks it added, and nothing else.
 */
import { z } from 'zod';
import { define, type Upsert, type AuditDraft, type PlanCtx } from '../command';
import type { State } from '../state';
import { Finding, DealId, FindingId, ListPoint, Tombstone } from '../../domain/model';
import { checkFinding } from '../../domain/transitions';
import { ok, fail, notFound, rejected } from '../../domain/result';
import { num, plural } from '../../domain/counts';
import { derivedId } from '../../domain/derivedId';
import { foldedWordingKey } from '../../domain/checklist';
import { sha256 } from '../../domain/sha256';
import { issuesListDestinations } from '../issuesListJoins';
import { conflictFor } from '../recordBuckets';
import { NOTHING_TO_IMPORT } from './importQuestions';

/** what a finding's history says when an import marks it: its page leaves it out of the last change, as the mark itself says it */
export const LISTED = 'Issues list imported';
/** text kept as given, its edge spaces included; one that is all white space says nothing and is refused (#1059) */
const Given = z.string().refine((value) => value.trim() !== '', 'Nothing written');
const Point = z.object({
  n: z.string().min(1).describe('The point\'s number in the list, as the list writes it'),
  text: Given.describe('The point\'s words'),
  title: z.string().refine((value) => value === '' || value.trim() !== '', 'Nothing written')
    .describe('The title for the finding the point makes, empty when it joins another'),
  workstream: z.string().describe('The workstream for the finding the point makes'),
  join: FindingId.optional().describe('An existing finding that the point goes on, instead of making a new one'),
  after: z.number().int().nonnegative().optional()
    .describe('The position of an earlier point of this list whose finding this point goes on'),
  /** the person checked it: its own finding, whatever it repeats */
  own: z.boolean().optional().describe('True when the person chose to make it a finding of its own'),
});
const ListMark = z.object({
  doc: z.string().describe('The id of the issues list\'s file'),
  list: z.string().describe('The issues list\'s file name'),
  n: z.string().describe('The point\'s number in the list'),
  text: z.string().optional().describe('The point\'s words'),
  at: z.string().optional().describe('When the list was brought in'),
});
/**
 * a mark is the same mark when it names the same point of the same list in the same words: a list may number two points
 * alike. The list is its file's id, not its name: a revised list saved under the same name is another list.
 */
type Mark = { doc: string; n: string; text?: string };
const sameMark = (a: Mark, b: Mark) => a.doc === b.doc && a.n === b.n
  && (a.text === undefined || b.text === undefined || foldedWordingKey(a.text) === foldedWordingKey(b.text));

function hasMark(marks: readonly ListPoint[], mark: ListPoint): boolean {
  return marks.some((existing) => sameMark(existing, mark));
}

function pointIdAt(dealId: string, mark: ListPoint, repeat: number): string {
  return derivedId('f', [dealId, mark.doc, mark.n, foldedWordingKey(mark.text), String(repeat)]);
}

/**
 * A new finding's id, made from the point it comes from: the deal, the list's file id, the point's number and its
 * words (as checklist wording is compared), and how many findings this point already made. Two PCs that import the same
 * list before either has the other's make the same records, so the deal holds each point once, not twice. The count
 * goes up past any id the deal already holds, live or deleted, or that this import has just made: a point a person
 * keeps as its own finding twice over, or brings in again after deleting its finding, is a new finding. It returns
 * the id and that count, which the finding keeps (madeBy).
 */
function pointId(
  state: { findings: Record<string, unknown>; tombstones: Record<string, unknown> },
  dealId: string,
  mark: ListPoint,
  made: Map<string, unknown>,
) {
  for (let repeat = 0; ; repeat++) {
    const id = pointIdAt(dealId, mark, repeat);
    if (!state.findings[id] && !state.tombstones[id] && !made.has(id)) return { id, repeat };
  }
}

/** The finding a new point makes. It keeps the repeat count behind its id (#1608). */
function madeFinding(
  made: { id: string; repeat: number },
  from: { dealId: string; mark: ListPoint; point: { title: string; workstream: string }; at: string;
    ctx: { at: string; actor: string } },
) {
  const { dealId, mark, point, at, ctx } = from;
  return Finding.parse({
    id: made.id, dealId, rev: 0, createdAt: ctx.at, updatedAt: ctx.at, title: point.title,
    workstream: point.workstream, raisedAt: at, body: [mark.text], origin: 'human', raisedBy: ctx.actor,
    onLists: [{ ...mark, createdRepeat: made.repeat }], aiTitle: true, aiWorkstream: true,
  });
}

export function noChangeMessage(waiting: number) {
  if (!waiting) return 'Every point is already on its finding';
  return `${waiting} ${waiting === 1 ? 'point waits' : 'points wait'} on a finding in two versions`;
}

// the list: `doc`, its file's id (as the documents service gives it, from its bytes), and `list`, its file's name
export const ImportIssuesListInput = z.object({
  dealId: DealId,
  doc: z.string().min(1).describe('The id of the list\'s file'),
  list: Given.describe('The list\'s file name'),
  points: z.array(Point).min(1, NOTHING_TO_IMPORT).describe('The list\'s points, in order'),
});

type IssuesImportPoint = z.infer<typeof Point>;
type IssuesDestination = ReturnType<typeof issuesListDestinations>[number];

interface ImportWork {
  findings: Map<string, Finding>;
  /** The finding ID each point went to, for later points that join it with `after`. */
  destinations: string[];
  created: string[];
  audit: AuditDraft[];
  joined: number;
  /** Number of points left waiting because their finding has two versions (#1739). */
  waiting: number;
}

/** Work through points in list order so a later point can use an earlier point's destination. */
function planPoint(
  state: State, work: ImportWork, point: IssuesImportPoint, position: number,
  destination: IssuesDestination, mark: ListPoint, dealId: string, ctx: PlanCtx,
) {
  if (point.after !== undefined && point.after >= position) {
    return fail(rejected(`Point ${point.n} joins a point after it`));
  }
  const { goes } = destination;
  const id = typeof goes === 'number' ? work.destinations[goes] : goes?.id;
  if (id) {
    work.destinations.push(id);
    // #1739: Keep the destination for later points, but do not write to a finding in two versions.
    if (conflictFor(state, id)) {
      work.waiting++;
      return;
    }
    const finding = work.findings.get(id) ?? state.findings[id];
    const marks = finding.onLists ?? [];
    if (!hasMark(marks, mark)) {
      work.findings.set(id, { ...finding, onLists: [...marks, mark], updatedAt: ctx.at });
    }
    work.joined++;
    return;
  }

  // The sorter can omit the title for a match, which may have been overridden during review.
  if (!point.title) return fail(rejected(`Point ${point.n} needs a title to make a finding`));
  // Offset by list position so newest-first display preserves the list's order.
  const at = new Date(Date.parse(ctx.at) - position).toISOString();
  const made = pointId(state, dealId, mark, work.findings);
  const finding = madeFinding(made, { dealId, mark, point, at, ctx });
  const checked = checkFinding(finding);
  if (!checked.ok) return checked;
  work.findings.set(finding.id, finding);
  work.created.push(finding.id);
  work.destinations.push(finding.id);
  work.audit.push({ kind: 'created', recordId: finding.id, dealId, text: finding.title });
}

/** Write findings in first-touch order, appending edit history after the creation history. */
function importWrites(state: State, dealId: string, work: ImportWork) {
  const upserts: Upsert[] = [];
  const marked: { findingId: string; marks: z.infer<typeof ListMark>[] }[] = [];
  for (const finding of work.findings.values()) {
    if (work.created.includes(finding.id)) {
      upserts.push({ kind: 'finding', record: finding, expectedRev: null });
      continue;
    }
    const previous = state.findings[finding.id];
    const previousMarks = previous.onLists ?? [];
    const added = (finding.onLists ?? []).filter((mark) => !hasMark(previousMarks, mark));
    upserts.push({ kind: 'finding', record: finding, expectedRev: previous.rev });
    const marks = added.map(({ doc, list, n, text, at }) => ({ doc, list, n, text, at }));
    marked.push({ findingId: finding.id, marks });
    work.audit.push({ kind: 'edited', recordId: finding.id, dealId, text: LISTED });
  }
  return { upserts, marked };
}

/** Only an import that writes has an inverse and can add findings to the index. */
function importResult(state: State, dealId: string, work: ImportWork) {
  const { upserts, marked } = importWrites(state, dealId, work);
  const { created, joined, waiting, audit } = work;
  if (!upserts.length) return ok({ upserts: [], audit: [], message: noChangeMessage(waiting) });
  return ok({
    dealId, upserts, audit,
    index: created.length ? { dealId, add: created.map((id) => ({ kind: 'finding' as const, id })) } : undefined,
    inverse: { command: 'RevertIssuesList', input: { dealId, created, marked } },
    message: `Imported ${plural(created.length, 'finding')} · ${num(joined)} already raised`
      + (waiting ? ` · ${noChangeMessage(waiting)}` : ''),
  });
}

export const ImportIssuesList = define({
  name: 'ImportIssuesList',
  description: 'Bring in an advisor\'s issues list: each point becomes a finding or goes on one that is already there',
  confirms: false,
  input: ImportIssuesListInput,
  targets: (_state, input) => [...new Set(input.points.flatMap((point) => (point.join ? [point.join] : [])))],
  plan(state, input, ctx) {
    const deal = state.deals[input.dealId];
    if (!deal) return fail(notFound('Deal not found', input.dealId));
    const work: ImportWork = {
      findings: new Map(), destinations: [], created: [], audit: [], joined: 0, waiting: 0,
    };
    const findings = Object.values(state.findings).filter((finding) => finding.dealId === deal.id);
    const destinations = issuesListDestinations(findings, { docId: input.doc, doc: input.list }, input.points);
    for (const [position, point] of input.points.entries()) {
      const destination = destinations[position];
      const mark = { doc: input.doc, list: input.list, n: point.n, text: destination.text, at: ctx.at };
      const failure = planPoint(state, work, point, position, destination, mark, deal.id, ctx);
      if (failure) return failure;
    }
    return importResult(state, deal.id, work);
  },
});

/** Undo of an import: its findings go (not to Recently deleted: they were never anyone's work but the import's), and its marks come off. */
export const RevertIssuesList = define({
  name: 'RevertIssuesList',
  description: 'Take back an issues list import: its findings go and its marks come off',
  confirms: false,
  input: z.object({
    dealId: DealId,
    created: z.array(FindingId).describe('The findings the import made'),
    marked: z.array(z.object({
      findingId: FindingId,
      marks: z.array(ListMark).describe('The marks the import put on the finding'),
    })).describe('The findings the import put marks on'),
  }),
  targets: (_s, i) => [...i.created, ...i.marked.map((m) => m.findingId)],
  plan(state, input, ctx) {
    const upserts: Upsert[] = []; const removes = [];
    // a question raised on an imported finding since would be left linked to nothing: the import stays, and says why
    const gone = new Set(input.created); const linked = Object.values(state.questions).find((q) => q.linkedFinding && gone.has(q.linkedFinding));
    if (linked) {
      const message = `Q${linked.n} is linked to an imported finding`;
      return fail(rejected(message, linked.id));
    }
    for (const id of input.created) { const f = state.findings[id]; if (f) removes.push({ kind: 'finding' as const, id, rev: f.rev, undoesImport: true as const }); }   // undoesImport: another PC's import of it stands
    for (const m of input.marked) {
      const f = state.findings[m.findingId]; if (!f) continue;
      const left = (f.onLists ?? []).filter((x) => !m.marks.some((y) => sameMark(x, y)));
      if (left.length !== (f.onLists ?? []).length) upserts.push({ kind: 'finding', record: { ...f, onLists: left.length ? left : undefined, updatedAt: ctx.at }, expectedRev: f.rev });
    }
    return ok({
      dealId: input.dealId, upserts, removes,
      index: removes.length ? { dealId: input.dealId, remove: removes.map((r) => ({ kind: 'finding' as const, id: r.id })) } : undefined,
      audit: [...removes.map((r) => ({ kind: 'deleted' as const, recordId: r.id, dealId: input.dealId, text: 'Import reverted' })), ...upserts.map((u) => ({ kind: 'edited' as const, recordId: u.record.id, dealId: input.dealId, text: 'Import reverted' }))],
      message: 'Import reverted',
    });
  },
});

const ISSUES_LIST_CHANGED = 'This issues list changed. Review it again before removing it.';

/**
 * Remove an issues list from a deal, long after its notice has gone. Each finding the list made that
 * nobody has touched since (still at its first version, open, with no question linked) goes to Deleted, from where it can
 * be restored; its marks go with it. The list's marks come off the findings its points joined. A finding the list made
 * that someone has changed since stays as it is, mark and all, and the notice counts it: nothing a person did is lost.
 * The list is named by its file's id (`doc`), so another list saved under the same name is left as it is.
 */
export const RemoveIssuesList = define({
  name: 'RemoveIssuesList',
  description: 'Remove a list by number, for example remove issues 1. Untouched findings go to Deleted.',
  // The host presents the affected records before removing an issues list.
  confirms: true,
  // Older journal entries still parse, but a retry needs the original approval.
  input: z.object({
    dealId: DealId,
    doc: z.string().min(1).describe('The id of the list\'s file'),
    approvedImpact: z.string().optional().describe('A fingerprint of what the person was shown would be removed'),
  }),
  targets: (s, i) => Object.values(s.findings).filter((f) => f.dealId === i.dealId && (f.onLists ?? []).some((m) => m.doc === i.doc)).map((f) => f.id),
  plan(state, input, ctx) {
    const d = state.deals[input.dealId];
    if (!d) return fail(notFound('Deal not found', input.dealId));
    const parts = removable(state, d.id, input.doc);
    if (staleApproval(state, ctx.opId, input, parts)) {
      return fail(rejected(ISSUES_LIST_CHANGED));
    }
    if (!parts.made.length && !parts.joined.length) return fail(rejected('Nothing of this list is left to remove'));
    const upserts: Upsert[] = []; const removes = []; const audit: AuditDraft[] = [];
    for (const f of parts.made) {
      upserts.push({ kind: 'tombstone', record: Tombstone.parse({ kind: 'finding', dealId: d.id, id: f.id, title: f.title, at: ctx.at, actor: ctx.actor, snapshot: f, removedWith: input.doc }), expectedRev: null });
      removes.push({ kind: 'finding' as const, id: f.id, rev: f.rev });
      audit.push({ kind: 'deleted', recordId: f.id, dealId: d.id, text: f.title });
    }
    const marked = parts.joined.map((f) => ({ findingId: f.id, marks: listMarks(f, input.doc) }));
    for (const f of parts.joined) {
      const left = (f.onLists ?? []).filter((m) => m.doc !== input.doc);
      upserts.push({ kind: 'finding', record: { ...f, onLists: left.length ? left : undefined, updatedAt: ctx.at }, expectedRev: f.rev });
      audit.push({ kind: 'edited', recordId: f.id, dealId: d.id, text: 'Issues list removed' });
    }
    const made = parts.made.map((f) => f.id);
    return ok({
      dealId: d.id, upserts, removes, audit, ...approvedSet(state, d.id, upserts),
      index: made.length ? { dealId: d.id, remove: made.map((id) => ({ kind: 'finding' as const, id })), add: made.map((id) => ({ kind: 'tombstone' as const, id })) } : undefined,
      inverse: { command: 'RestoreIssuesList', input: { dealId: d.id, made, marked, doc: input.doc } }, undoesSafely: true,
      message: `Removed ${plural(made.length, 'finding')}`
        + (parts.kept ? ` · ${plural(parts.kept, 'finding')} kept, changed since` : ''),
    });
  },
});

/** Whether the approval no longer matches the list, or a retry has none to match (#410). */
function staleApproval(state: State, opId: string, input: { dealId: string; doc: string; approvedImpact?: string },
  parts: ReturnType<typeof removable>) {
  if (input.approvedImpact === undefined) return state.ops[opId]?.command === 'RemoveIssuesList';
  return input.approvedImpact !== removalImpact(input.dealId, input.doc, parts);
}

/**
 * The approval covers every finding of the deal, not only those the removal writes: a peer's mark added to another
 * finding, or a new finding that carries the list, changes what was approved. Findings not written are held at their
 * rev, and the set of findings must be the same at commit, so the store plans again on the newer state (#410).
 */
function approvedSet(state: State, dealId: string, upserts: Upsert[]) {
  const written = new Set(upserts.map(({ record }) => record.id));
  const all = Object.values(state.findings).filter((finding) => finding.dealId === dealId);
  return {
    expects: all.filter(({ id }) => !written.has(id)).map(({ id, rev }) => ({ kind: 'finding' as const, id, rev })),
    expectsMembers: { dealId, kind: 'finding' as const, ids: all.map(({ id }) => id) },
  };
}

const listMarks = (finding: Finding, doc: string) => (finding.onLists ?? []).filter((mark) => mark.doc === doc);

function impactRows(findings: Finding[], doc: string) {
  return findings.map((finding) => {
    const marks = listMarks(finding, doc).map((mark) => JSON.stringify([mark.list, mark.n, mark.text, mark.at]));
    return [finding.id, marks.sort()] as const;
  }).sort(([left], [right]) => left.localeCompare(right));
}

/** Binds confirmation to the file, deal, exact findings, and list marks, regardless of row order (#410). */
export function removalImpact(
  dealId: string, doc: string, parts: Pick<ReturnType<typeof removable>, 'made' | 'joined'>,
) {
  return sha256(JSON.stringify([dealId, doc, impactRows(parts.made, doc), impactRows(parts.joined, doc)]));
}

/**
 * Undo of a removal: the findings come back from Deleted, and the marks go back on the findings they were taken off. It
 * goes record by record, so a change since to one of them (on another PC, say) does not stop the rest: a finding
 * put back meanwhile, or deleted again since by a person, is left as it is, and a mark goes back on the
 * finding as it now is.
 */
export const RestoreIssuesList = define({
  name: 'RestoreIssuesList',
  description: 'Take back an issues list removal: its findings come back from Deleted and its marks go back on',
  confirms: false,
  input: z.object({
    dealId: DealId,
    made: z.array(FindingId).describe('The findings the removal deleted'),
    marked: z.array(z.object({
      findingId: FindingId,
      marks: z.array(ListPoint).describe('The marks the removal took off the finding'),
    })).describe('The findings the removal took marks off'),
    /** the list removed, by its file's id: a finding deleted any other way since is a person's own delete */
    doc: z.string().optional().describe('The id of the removed list\'s file'),
  }),
  targets: (_s, i) => [...i.made, ...i.marked.map((m) => m.findingId)],
  plan(state, input, ctx) {
    const upserts: Upsert[] = []; const removes = []; const back: string[] = []; const remarked: string[] = [];
    const torn = [...input.made, ...input.marked.map((m) => m.findingId)].filter((id) => state.conflicts[id]).length;
    for (const id of input.made) {
      // put back meanwhile, deleted again since by a person, or in two versions (changed on another PC before the removal reached it): left for a person
      const t = state.tombstones[id]; if (!t || t.kind !== 'finding' || t.dealId !== input.dealId || (input.doc && t.removedWith !== input.doc) || state.conflicts[id]) continue;
      upserts.push({ kind: 'finding', record: Finding.parse(t.snapshot), expectedRev: null });   // as it was: putting it back is not a change to it
      removes.push({ kind: 'tombstone' as const, id, rev: null }); back.push(id);
    }
    for (const m of input.marked) {
      const f = state.findings[m.findingId]; if (!f || state.conflicts[f.id]) continue;
      const add = m.marks.filter((x) => !(f.onLists ?? []).some((y) => sameMark(x, y))); if (!add.length) continue;
      upserts.push({ kind: 'finding', record: { ...f, onLists: [...(f.onLists ?? []), ...add], updatedAt: ctx.at }, expectedRev: f.rev }); remarked.push(f.id);
    }
    // nothing it could put back (another PC's removal, say, already undone, or every finding put back by hand): said so, not "restored"
    if (!back.length && !remarked.length) return fail(rejected(torn ? `Its findings have two versions. Choose one first` : 'Nothing of this list is left to put back'));
    return ok({
      dealId: input.dealId, upserts, removes,
      index: back.length ? { dealId: input.dealId, add: back.map((id) => ({ kind: 'finding' as const, id })), remove: back.map((id) => ({ kind: 'tombstone' as const, id })) } : undefined,
      audit: [...back.map((id) => ({ kind: 'restored' as const, recordId: id, dealId: input.dealId })), ...remarked.map((id) => ({ kind: 'edited' as const, recordId: id, dealId: input.dealId, text: LISTED }))],
      message: `Restored ${plural(back.length, 'finding')}`
        + (torn ? ` · ${plural(torn, 'finding')} in two versions, to choose first` : ''),
    });
  },
});

/**
 * What removing a list (by its file's id) would do: the findings it made that nobody has touched since (made), the findings its points
 * joined (joined), how many it made that someone has changed since (kept), and how many of its points joined a finding
 * already raised (raised: its marks less the findings it made, as the import's notice counts them), and when it was brought
 * in (at: the earliest time on its marks). A finding is the list's own when its id
 * is the one the list's first point on it gives (pointId); untouched, when it is still as the import made it (the model's
 * title and workstream, the point's words, open, nothing added, on no other list, and never changed since: closed and
 * reopened is a change) and no question is linked to it nor conversation held on it. Its version is not looked at,
 * so a finding the removal's Undo put back can be removed again.
 */
/** whether the finding's id is the one its first point gives: the list made it. Kept per record, as the ids are hashes */
const madeOf = new WeakMap<Finding, boolean>();
const madeBy = (finding: Finding) => {
  const cached = madeOf.get(finding);
  if (cached !== undefined) return cached;
  const mark = finding.onLists![0];
  const own = mark.createdRepeat !== undefined
    && pointIdAt(finding.dealId, mark, mark.createdRepeat) === finding.id;
  madeOf.set(finding, own);
  return own;
};
const asMade = (f: Finding) => f.updatedAt === f.createdAt && f.aiTitle === true && f.aiWorkstream === true
  && f.status === 'open' && !f.reviewed && !f.updated && !f.ownWords && !f.note && !f.sources.length
  && f.body.length === 1 && f.body[0] === f.onLists![0].text && f.onLists!.every((m) => m.doc === f.onLists![0].doc);
type RemovalState = {
  findings: Record<string, Finding>;
  questions: Record<string, { linkedFinding?: string }>;
  threads?: Record<string, unknown[]>;
};

function emptyRemoval() {
  return { made: [] as Finding[], joined: [] as Finding[], kept: 0, raised: 0, at: '' };
}

export function removableByDocument(state: RemovalState, dealId: string, doc?: string) {
  const lists = new Map<string, ReturnType<typeof emptyRemoval> & { list: string }>();
  const linked = new Set(Object.values(state.questions).flatMap((q) => (q.linkedFinding ? [q.linkedFinding] : [])));
  for (const finding of Object.values(state.findings)) {
    if (finding.dealId !== dealId) continue;
    const seen = new Set<string>();
    for (const mark of finding.onLists ?? []) {
      if (doc !== undefined && mark.doc !== doc) continue;
      const entry = lists.get(mark.doc) ?? { list: mark.list, ...emptyRemoval() };
      lists.set(mark.doc, entry);
      entry.raised++;
      if (mark.at && (!entry.at || mark.at < entry.at)) entry.at = mark.at;
      if (seen.has(mark.doc)) continue;
      seen.add(mark.doc);
      const own = finding.onLists![0].doc === mark.doc && madeBy(finding);
      if (!own) entry.joined.push(finding);
      else {
        entry.raised--;
        if (asMade(finding) && !linked.has(finding.id) && !state.threads?.[`f:${dealId}:${finding.id}`]?.length) {
          entry.made.push(finding);
        } else entry.kept++;
      }
    }
  }
  return lists;
}

export function removable(state: RemovalState, dealId: string, doc: string) {
  const entry = removableByDocument(state, dealId, doc).get(doc);
  if (!entry) return emptyRemoval();
  const { list: _list, ...parts } = entry;
  return parts;
}
