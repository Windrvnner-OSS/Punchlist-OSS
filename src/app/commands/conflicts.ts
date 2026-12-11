/**
 * A record changed on two PCs before either saw the other's change has two versions. The app never chooses between
 * them: a person does, here. The choice is one write of that one record. The version set aside is kept in the record's
 * history, and Undo puts the choice back as it was, with both versions standing.
 */
import { z } from 'zod';
import { define, type PlanCtx } from '../command';
import { DealId, Tombstone, CLASH_KINDS, type Question } from '../../domain/model';
import { ok, fail, notFound, rejected } from '../../domain/result';
import { bucketOf, conflictFor } from '../recordBuckets';
import type { RecordConflict, State } from '../state';
import { snapshotTitle } from '../../domain/tombstoneTitle';
import { sameContent } from '../../domain/versions';
import { keepAside, otherCopies, sameAsKept, stored, type Aside, type ShownNote } from './keptVersions';

/** Keep an existing string title as stored when there is no record to title. */
function resolvedDeletionTitle(snapshot: unknown): string {
  return typeof snapshot === 'string' ? snapshot : snapshotTitle(snapshot);
}

function resolvedDeletionNote(
  conflict: RecordConflict, kept: Version, snapshot: unknown, tombstone: ShownNote | undefined, ctx: PlanCtx,
): Tombstone {
  return Tombstone.parse({
    ...(tombstone ? stored(tombstone) : {}),
    // A person chose this deletion. It is no import's Undo now.
    undoesImport: undefined,
    kind: conflict.kind, dealId: conflict.dealId, id: conflict.id,
    title: resolvedDeletionTitle(snapshot ?? tombstone?.title),
    at: tombstone?.at ?? ctx.at, actor: tombstone?.actor ?? ctx.actor, from: kept.from, snapshot,
  });
}

const current = (s: State, kind: string, id: string) => bucketOf(s, kind)?.[id];
/** the deal a choice is filed under: '' for the firm's list, which belongs to no deal and so keeps no history entry of its own */
const DealOrNone = z.union([DealId, z.literal('')]).describe('The deal the record is filed under, or blank for none');

type Version = State['conflicts'][string]['versions'][number];
type QuestionDraft = NonNullable<Question['draft']>;
/** how far a draft got: a written reply beats a failed one, which beats one still pending */
const draftProgress = (d: QuestionDraft) => {
  if (d.status === 'found' || d.status === 'none') return 2;
  return d.status === 'failed' ? 1 : 0;
};

/**
 * The record a choice keeps. A question's draft is the app's, and never conflicts with a person's change
 * (docs/decisions.md, "A question's draft never conflicts with a person's change"; "Closing a question never discards a
 * draft"). So when the versions set aside carry a draft request that the kept version never saw, or got further with it
 * (written beside one shown as failed), the draft goes with the kept version, and a reply held while the question had
 * two versions lands on whichever version is kept (#22). Only the `draft` field changes. Nothing is carried when:
 * - the versions set aside carry two different requests, or the kept version a different one: crossing drafts stay the
 *   person's choice;
 * - the kept version's history held the request and it has no draft now: a person used or discarded it there.
 */
function withCarriedDraft(kind: string, kept: Version, aside: Version[]): Version['data'] {
  const keeps = kept.data as Question | null;
  if (kind !== 'question' || !keeps) return kept.data;
  const drafts = aside.flatMap((v) => (v.data as Question | null)?.draft ?? []);
  const opId = drafts[0]?.opId;
  if (!opId || drafts.some((d) => d.opId !== opId)) return keeps;
  const own = keeps.draft;
  if (own && own.opId !== opId) return keeps;
  if (!own && kept.drafts?.includes(opId)) return keeps;
  const furthest = drafts.reduce((a, b) => (draftProgress(b) > draftProgress(a) ? b : a));
  if (own && draftProgress(own) >= draftProgress(furthest)) return keeps;
  return { ...keeps, draft: furthest };
}

/**
 * A version as Undo of the choice stands it again. Its draft requests go with it, so choosing again after Undo still
 * knows a draft that version used or discarded (#22).
 */
function asReopened(v: Version) {
  // Keep the stored deletion snapshot through Undo, including its original revision (#1739).
  const deleted = v.deleted ? { deleted: true, ...('held' in v ? { held: v.held } : {}) } : {};
  const drafts = v.drafts ? { drafts: v.drafts } : {};
  const here = v.here ? { here: true } : {};
  return { id: v.id, by: v.by, from: v.from, at: v.at, data: v.raw, ...here, ...deleted, ...drafts };
}

/** #1928: Undo restores the previous note and any entries the choice overwrote, not just the record's heads. */
function notesBeforeChoice(
  kind: 'question' | 'finding',
  tomb: ShownNote | undefined,
  made: string[],
  cleared: ShownNote[],
  tombstones: State['tombstones'],
) {
  const back = new Map(cleared.map((note) => [note.id, note]));
  if (tomb) {
    back.set(tomb.id, tomb.sourcePc ? { ...tomb, from: tomb.sourcePc } : tomb);
    // The primary note can hold only one snapshot. Preserve the other originals as their own restorable entries.
    const copies = otherCopies(tomb, tomb.snapshot);
    const entries = keepAside(kind, tomb.dealId, tomb.id, copies, [], tombstones);
    for (const { record } of entries.upserts) {
      back.set(record.id, tombstones[record.id] ?? Tombstone.parse(record));
    }
  }
  for (const id of made) {
    const previous = tombstones[id];
    if (previous) back.set(id, previous);
  }
  return { made: made.filter((id) => !back.has(id)), cleared: [...back.values()] };
}

function reopenChoice(conflict: RecordConflict, made: string[], cleared: ShownNote[]) {
  return {
    command: 'ReopenConflict',
    input: {
      dealId: conflict.dealId, recordId: conflict.id, kind: conflict.kind, versions: conflict.versions.map(asReopened),
      ...(made.length ? { made } : {}), ...(cleared.length ? { cleared: cleared.map(stored) } : {}),
    },
  };
}

export const ResolveConflict = define({
  name: 'ResolveConflict',
  description: 'Choose which of a record\'s versions, written on different PCs, to keep',
  confirms: false,
  input: z.object({
    dealId: DealOrNone,
    recordId: z.string().min(1).describe('The id of the record that has two versions'),
    keep: z.string().min(1).describe('The id of the version to keep'),
  }),
  targets: (_s, i) => [i.recordId],
  plan(state, input, ctx) {
    const c = conflictFor(state, input.recordId);
    if (!c || c.dealId !== input.dealId) return fail(notFound('There is nothing to choose here any more', input.recordId));
    const kept = c.versions.find((v) => v.id === input.keep);
    if (!kept) {
      return fail(notFound(`That version is no longer one of the choices (${input.keep})`, input.recordId));
    }
    if (!kept.data && !kept.deleted) {
      return fail(rejected(`That version can’t be read, so it can’t be kept (${input.recordId}/${kept.id})`));
    }
    const cur = current(state, c.kind, c.id);
    if (!cur) return fail(notFound('That record is no longer here', input.recordId));
    const aside = c.versions.filter((v) => v.id !== kept.id);
    const resolves = c.versions.map((v) => v.id);
    const audit = !c.dealId ? [] : [{ kind: 'resolved' as const, recordId: c.id, dealId: c.dealId, text: kept.deleted ? `Kept it deleted, as ${kept.by} did on ${kept.from}` : `Kept the version by ${kept.by} from ${kept.from}`, from: aside.map((v) => ({ by: v.by, from: v.from, at: v.at, data: v.raw })) }];
    const tomb = state.tombstones[c.id] as ShownNote | undefined;
    if (c.kind === 'question' || c.kind === 'finding') {
      // Nothing is thrown away: every version not kept is listed under Deleted as an entry of its own, with
      // the PC it came from, unless it says what the kept one says. An entry already there that says what is kept goes.
      // An edited version is "Superseded by" the person who chose, with the PC and time the version was written;
      // a deleted version stays "Deleted by" the person who deleted it.
      const asideOf = (v: (typeof aside)[number]): Aside => ({ snapshot: v.data, by: v.deleted ? v.by : ctx.actor, from: v.from, at: v.at, ...(v.deleted ? {} : { edited: true }) });
      const notes = tomb ? otherCopies(tomb, undefined).filter((a) => !aside.some((v) => v.deleted && v.data && sameContent(v.data, a.snapshot))) : [];
      if (kept.deleted) {
        // Kept deleted: the record goes, and its deletion note holds the words the deleting PC had, as it said
        const snap = kept.data ?? tomb?.snapshot ?? cur;
        const note = resolvedDeletionNote(c, kept, snap, tomb, ctx);
        const made = keepAside(c.kind, c.dealId, c.id, [...aside.map(asideOf), ...notes], [snap], state.tombstones);
        const cleared = sameAsKept(state, c.id, snap).filter((e) => !made.ids.includes(e.id));
        const before = notesBeforeChoice(c.kind, tomb, made.ids, cleared, state.tombstones);
        return ok({
          dealId: c.dealId,
          upserts: [{ kind: 'tombstone', record: note, expectedRev: tomb ? 'any' : null }, ...made.upserts],
          removes: [{ kind: c.kind, id: c.id, rev: cur.rev, resolves }, ...cleared.map((e) => ({ kind: 'tombstone' as const, id: e.id, rev: null }))],
          index: { dealId: c.dealId, remove: [{ kind: c.kind, id: c.id }, ...cleared.map((e) => ({ kind: 'tombstone' as const, id: e.id }))], add: [{ kind: 'tombstone', id: c.id }, ...made.ids.map((id) => ({ kind: 'tombstone' as const, id }))] },
          audit, inverse: reopenChoice(c, before.made, before.cleared), message: 'Kept it deleted',
        });
      }
      // Kept a version that is not deleted: it stands, and the note that it was deleted goes, its words kept as an entry
      const keeps = withCarriedDraft(c.kind, kept, aside);
      const made = keepAside(c.kind, c.dealId, c.id, [...aside.map(asideOf), ...notes], [keeps], state.tombstones);
      const cleared = sameAsKept(state, c.id, keeps).filter((e) => !made.ids.includes(e.id));
      const before = notesBeforeChoice(c.kind, tomb, made.ids, cleared, state.tombstones);
      return ok({
        dealId: c.dealId,
        upserts: [
          { kind: c.kind, record: { ...keeps!, rev: cur.rev, updatedAt: ctx.at }, expectedRev: cur.rev, resolves },
          ...made.upserts,
        ],
        removes: [...(tomb ? [{ kind: 'tombstone' as const, id: c.id, rev: null }] : []), ...cleared.map((e) => ({ kind: 'tombstone' as const, id: e.id, rev: null }))],
        index: { dealId: c.dealId, add: [...(tomb ? [{ kind: c.kind, id: c.id }] : []), ...made.ids.map((id) => ({ kind: 'tombstone' as const, id }))], remove: [...(tomb ? [{ kind: 'tombstone' as const, id: c.id }] : []), ...cleared.map((e) => ({ kind: 'tombstone' as const, id: e.id }))] },
        audit, inverse: reopenChoice(c, before.made, before.cleared),
        message: `Kept the version from ${kept.from}`,
      });
    }
    if (kept.deleted) {
      const message = c.kind === 'deal' ? 'A deal is not deleted this way' : 'This is not deleted this way';
      return fail(rejected(`${message} (${input.recordId}/${kept.id})`));
    }
    return ok({
      ...(c.dealId ? { dealId: c.dealId } : {}),
      upserts: [{ kind: c.kind, record: { ...kept.data!, rev: cur.rev, updatedAt: ctx.at }, expectedRev: cur.rev, resolves }],
      audit, inverse: reopenChoice(c, [], []),
      message: `Kept the version from ${kept.from}`,
    });
  },
});

/** a version as Undo of a choice stands it again (`asReopened`) */
const ReopenedVersion = z.object({
  id: z.string().describe('The id of the version'),
  by: z.string().describe('Who wrote the version'),
  from: z.string().describe('The PC the version was written on'),
  at: z.string().describe('When the version was written'),
  data: z.unknown().describe('The record as this version has it'),
  here: z.boolean().optional().describe('True when this PC wrote the version'),
  deleted: z.boolean().optional().describe('True when the version is the record being deleted'),
  held: z.unknown().optional().describe('The record as it was, when the version is its deletion'),
  drafts: z.array(z.string()).optional().describe('The draft requests that this version used or discarded'),
});

/** The inverse of a choice: the versions stand again, unchosen, and the record shows as it did before the choice. */
export const ReopenConflict = define({
  name: 'ReopenConflict',
  description: 'Take back a choice between versions, so that both versions stand again for a person to choose',
  confirms: false,
  // `made`: the entries the choice listed under Deleted, which go again; `cleared`: entries it took away, which come back
  input: z.object({
    dealId: DealOrNone,
    recordId: z.string().min(1).describe('The id of the record that has two versions'),
    kind: z.enum(CLASH_KINDS).describe('What kind of record it is'),
    versions: z.array(ReopenedVersion).min(2).describe('The versions to stand again'),
    made: z.array(z.string()).optional().describe('The Deleted entries the choice made, which go again'),
    cleared: z.array(Tombstone).optional().describe('The Deleted entries the choice took away, which come back'),
  }),
  targets: (_s, i) => [i.recordId],
  plan(state, input, ctx) {
    const cur = current(state, input.kind, input.recordId);
    const wasDeleted = !cur && input.versions.some((v) => v.deleted);                    // the choice was to keep it deleted: it comes back to be chosen
    if (!cur && !wasDeleted) return fail(notFound('That record is no longer here', input.recordId));
    const shown = input.versions.find((v) => v.data && typeof v.data === 'object');
    if (!shown) {
      const versions = input.versions.map(({ id }) => id).join(', ');
      return fail(rejected(`Those versions can’t be read (${input.recordId}: ${versions})`));
    }
    const made = (input.made ?? []).filter((id) => state.tombstones[id]);
    const back = input.cleared ?? [];
    const record = { ...(shown.data as { id: string }), rev: cur?.rev ?? 0, updatedAt: ctx.at };
    return ok({
      ...(input.dealId ? { dealId: input.dealId } : {}),
      upserts: [
        ...back.map((note) => ({ kind: 'tombstone' as const, record: note, expectedRev: 'any' as const })),
        // The receipt is keyed by ID, which the primary note shares. Keep the reopened record's revision.
        { kind: input.kind, record, expectedRev: cur?.rev ?? 'any' },
      ],
      ...(made.length ? { removes: made.map((id) => ({ kind: 'tombstone' as const, id, rev: null })) } : {}),
      ...(input.dealId && (made.length || back.length) ? { index: { dealId: input.dealId, ...(made.length ? { remove: made.map((id) => ({ kind: 'tombstone' as const, id })) } : {}), ...(back.length ? { add: back.map((t) => ({ kind: 'tombstone' as const, id: t.id })) } : {}) } } : {}),
      reopen: [{ kind: input.kind, id: input.recordId, versions: input.versions }],
      audit: input.dealId ? [{ kind: 'edited', recordId: input.recordId, dealId: input.dealId, text: 'Choice between versions withdrawn' }] : [],
    });
  },
});
