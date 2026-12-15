import { type Cited, plainCited, sameCited } from '../domain/citedValue';
import { typedResponseEdit } from '../domain/transitions';
import { windowsPath } from '../domain/sheets';
import { samePerson } from '../domain/names';
import { sameConfirmationValue } from './confirmationValues';
import type { z } from 'zod';
import { Tombstone, type Deal, type Question, type RecordKind } from '../domain/model';
import { fail, notFound, ok, rejected, settled, type Result } from '../domain/result';
import {
  prepareGuardedCommand, type ConfirmationRegistry, type GuardedOptions, type Observation,
} from './actionConfirmation';
import { draftAllImpact, eligibleForDraft, runDraftAll } from './actions/draftAll';
import { editChecklistImpact } from './checklistImport';
import { changedElsewhere } from './changedElsewhere';
import { staleBaseRefusal } from './staleBase';
import type { Command } from './command';
import { ResolveConflict } from './commands/conflicts';
import { AddFolders, CreateDeal, DeleteDeal, EditDeal, RemoveFolder } from './commands/deals';
import { partyBulletAt, RemoveParties } from './commands/dealMemory';
import { AcceptDraft } from './commands/drafts';
import { entriesOf } from './commands/keptVersions';
import { DeleteFinding } from './commands/findings';
import { removable, removalImpact, RemoveIssuesList } from './commands/issuesList';
import { SetDealMember } from './commands/members';
import { DeleteQuestion, responseText, SetResponse, UseAsResponse } from './commands/questions';
import type { Store } from './store';
import type { RoomMatch } from '../ports';
import { overlapOfTwin, prepareTypedFolders } from './actions/scanDealFolder';
import { likelyTwin, twinSimilarities } from './dupes';
import { typedDeleteNameMatches } from './dealDeleteName';
import { acknowledgedDraftBase, checkDraftBase, shownDraftBase } from './draftAcceptanceBase';
import { saveThenAcceptDraft } from './draftWriteSequence';
import { bucketOf } from './recordBuckets';
import { noteWithCopies } from './storeRecords';
import { dealLabel, dealQuestions, storedConflict, type State } from './state';

export type AffectedRecord = { kind: RecordKind; id: string; label: string; rev: number | null };

function affectedDeal(state: State, deal: Deal): AffectedRecord {
  return { kind: 'deal', id: deal.id, label: dealLabel(state, deal), rev: deal.rev };
}

type CreationInput = {
  name: string; counterparty?: string; product?: string; sector?: string; technology?: string;
};

function creationImpact(state: State, input: CreationInput, room?: RoomMatch, overlap?: RoomMatch) {
  const twin = likelyTwin(state, input, room ? [room] : []);
  const deals = Object.values(state.deals).sort((first, second) => first.id.localeCompare(second.id));
  return {
    affected: twin ? [affectedDeal(state, twin.deal)] : [],
    impact: twin ? { twin: twinSimilarities(twin, input, overlap) } : undefined,
    expects: deals.map(({ id, rev }) => ({ kind: 'deal' as const, id, rev })),
    expectsMembers: { dealId: '_', kind: 'deal' as const, ids: deals.map(({ id }) => id) },
  };
}

function withDeal(state: State, dealId: string, project: (deal: Deal) => Result<Observation>): Result<Observation> {
  const deal = state.deals[dealId];
  return deal ? project(deal) : fail(notFound('Deal not found', dealId));
}

function dealObservation(state: State, deal: Deal) {
  return { affected: [affectedDeal(state, deal)], expects: [{ kind: 'deal' as const, id: deal.id, rev: deal.rev }] };
}

function prepareCreation(
  store: Store, input: z.output<typeof CreateDeal.input>, submissionId?: string, options?: GuardedOptions,
  room?: RoomMatch, overlap?: RoomMatch,
) {
  return prepareGuardedCommand(store, {
    command: options?.quiet ? {
      ...CreateDeal,
      plan(state, input, context) {
        const planned = CreateDeal.plan(state, input, context);
        return planned.ok ? ok({ ...planned.value, alwaysSay: true }) : planned;
      },
    } : CreateDeal,
    input, submissionId, options,
    observe: (state) => ok(creationImpact(state, input, room, overlap)),
    shouldConfirm: ({ affected }) => affected.length > 0,
  });
}

type TypedFolders = { path: string; label?: string }[];
type HostedCreation = Omit<z.output<typeof CreateDeal.input>, 'folders' | 'indexHere'> & { folders: TypedFolders };

export async function prepareHostedCreation(store: Store, input: HostedCreation, submissionId?: string) {
  if (!input.folders.length) return prepareCreation(store, { ...input, folders: [] }, submissionId);
  const prepared = await prepareTypedFolders(store, input.folders);
  if (!prepared.ok) return prepared;
  const { folders, room } = prepared.value;
  const overlap = await overlapOfTwin(store, input, folders.map(({ path }) => path), room);
  if (!overlap.ok) return overlap;
  return prepareCreation(store, { ...input, folders, indexHere: true }, submissionId, undefined, room, overlap.value);
}

export async function prepareHostedFolderAddition(
  store: Store, input: { dealId: string; folders: TypedFolders; autoRun?: boolean }, submissionId?: string,
) {
  const { dealId, autoRun } = input;
  const prepared = await prepareTypedFolders(store, input.folders, dealId);
  if (!prepared.ok) return prepared;
  const { folders, room } = prepared.value;
  return prepareGuardedCommand(store, {
    command: AddFolders, input: { dealId, folders, indexHere: true, autoRun }, submissionId,
    observe: (state) => withDeal(state, dealId, (deal) => {
      const observed = dealObservation(state, deal);
      const twin = room && state.deals[room.dealId];
      if (twin) {
        observed.affected.push(affectedDeal(state, twin));
        observed.expects.push({ kind: 'deal', id: twin.id, rev: twin.rev });
      }
      return ok(observed);
    }),
    shouldConfirm: ({ affected }) => affected.length > 1,
  });
}

export function prepareMembership(
  store: Store, input: z.output<typeof SetDealMember.input>, submissionId?: string, options?: GuardedOptions,
) {
  return prepareGuardedCommand(store, {
    command: SetDealMember, input, submissionId, options,
    observe: (state) => withDeal(state, input.dealId, (deal) => ok(dealObservation(state, deal))),
    shouldConfirm: () => !input.on,
  });
}

export function prepareEdit(
  store: Store, input: z.output<typeof EditDeal.input>, submissionId?: string, options?: GuardedOptions,
) {
  return prepareGuardedCommand(store, {
    command: EditDeal, input, submissionId, options,
    observe: (state) => {
      const stale = options?.base === undefined ? undefined : staleBaseRefusal(state, 'EditDeal', input, options.base);
      return stale ?? withDeal(state, input.dealId, (deal) => editObservation(state, deal, input));
    },
    shouldConfirm: (_observation, plan) => editChecklistImpact(plan).off > 0,
    impact: editChecklistImpact,
    affected: (observation, plan) => [
      ...observation.affected,
      ...plan.upserts.filter(({ kind }) => kind === 'item').map(({ record, expectedRev }) => ({
        kind: 'item' as const, id: record.id, label: String(record.text),
        rev: typeof expectedRev === 'number' ? expectedRev : null,
      })),
    ],
  });
}

function editObservation(state: State, deal: Deal, input: z.output<typeof EditDeal.input>): Result<Observation> {
  const observed = dealObservation(state, deal);
  const layer = input.product !== undefined || input.sector !== undefined || input.technology !== undefined;
  const requested = [...input.itemsOn ?? [], ...input.itemsOff ?? []];
  if (!layer && !requested.length) return ok(observed);
  const elsewhere = requested.find((id) => state.items[id] && state.items[id].dealId !== deal.id);
  if (elsewhere) return fail(notFound('Checklist item not found on this deal', elsewhere));
  const items = Object.values(state.items).filter((item) => item.dealId === deal.id);
  const firm = layer ? Object.values(state.firmList) : [];
  return ok({
    ...observed,
    expects: [
      ...observed.expects ?? [],
      ...items.map(({ id, rev }) => ({ kind: 'item' as const, id, rev })),
      ...firm.map(({ id, rev }) => ({ kind: 'firmList' as const, id, rev })),
    ],
    expectsMembers: [
      { dealId: deal.id, kind: 'item', ids: items.map(({ id }) => id) },
      ...(layer ? [{ dealId: '_', kind: 'firmList' as const, ids: firm.map(({ id }) => id) }] : []),
    ],
    impact: firm.map(({ id }) => state.conflicts[id]),
  });
}

export function prepareFolderRemoval(
  store: Store, input: z.output<typeof RemoveFolder.input>, submissionId?: string, options?: GuardedOptions,
) {
  return prepareGuardedCommand(store, {
    command: RemoveFolder, input, submissionId, options,
    observe: (state) => withDeal(state, input.dealId, (deal) => {
      const folder = deal.folders.find(({ path }) => windowsPath(path) === windowsPath(input.path));
      if (!folder) return fail(notFound(`That folder is no longer on this deal: ${input.path}`, deal.id));
      return ok({ ...dealObservation(state, deal), impact: { path: folder.path, label: folder.label || folder.path } });
    }),
    shouldConfirm: () => true,
  });
}

/** Removing a party asks first, naming the line and the party as the read shows them (#1739). */
export function preparePartyRemoval(
  store: Store, input: z.output<typeof RemoveParties.input>, submissionId?: string, options?: GuardedOptions,
) {
  return prepareGuardedCommand(store, {
    command: RemoveParties, input, submissionId, options,
    observe: (state) => {
      const stale = options?.base === undefined
        ? undefined : staleBaseRefusal(state, 'RemoveParties', input, options.base);
      return stale ?? withDeal(state, input.dealId, (deal) => {
        const bullet = partyBulletAt(deal, input.line);
        if (!bullet) {
          return fail(notFound(`Line ${input.line} is not a party; read memory parties for the line numbers`, deal.id));
        }
        return ok({ ...dealObservation(state, deal), impact: { line: input.line, party: bullet.trim() } });
      });
    },
    shouldConfirm: () => true,
  });
}

function affectedTarget(kind: 'question' | 'finding', row: { id: string; rev: number }, label: string): AffectedRecord {
  return { kind, id: row.id, label, rev: row.rev };
}

export function prepareQuestionDelete(
  store: Store, input: z.output<typeof DeleteQuestion.input>, submissionId?: string, options?: GuardedOptions,
) {
  return prepareGuardedCommand(store, {
    command: DeleteQuestion, input, submissionId, options,
    observe: (state) => withDeal(state, input.dealId, (deal) => {
      const row = state.questions[input.questionId];
      if (row?.dealId !== deal.id) return fail(notFound('Question not found', input.questionId));
      return ok({
        ...dealObservation(state, deal), affected: [affectedTarget('question', row, row.text)],
      });
    }),
    shouldConfirm: () => true,
  });
}

export function prepareFindingDelete(
  store: Store, input: z.output<typeof DeleteFinding.input>, submissionId?: string, options?: GuardedOptions,
) {
  return prepareGuardedCommand(store, {
    command: DeleteFinding, input, submissionId, options,
    observe: (state) => withDeal(state, input.dealId, (deal) => {
      const row = state.findings[input.findingId];
      if (row?.dealId !== deal.id) return fail(notFound('Finding not found', input.findingId));
      return ok({
        ...dealObservation(state, deal), affected: [affectedTarget('finding', row, row.title)],
      });
    }),
    shouldConfirm: () => true,
  });
}

function responseObservation(state: State, question: Question): Observation {
  const linked = question.linkedFinding;
  return {
    affected: [affectedTarget('question', question, question.text)],
    expects: [
      { kind: 'question', id: question.id, rev: question.rev },
      ...(linked ? [{ kind: 'finding' as const, id: linked, rev: state.findings[linked]?.rev ?? 0 }] : []),
    ],
    impact: { response: question.response, linkedFinding: linked, draft: question.draft },
  };
}

export function prepareChatResponse(
  store: Store, input: z.output<typeof UseAsResponse.input>, submissionId?: string,
) {
  const question = store.get().questions[input.questionId];
  const over = question?.response ?? '';
  return prepareGuardedCommand(store, {
    command: UseAsResponse, input: { ...input, over }, submissionId, hostedRequest: input,
    observe(state) {
      const row = state.questions[input.questionId];
      if (row?.dealId !== input.dealId) return fail(notFound('Question not found', input.questionId));
      return ok(responseObservation(state, row));
    },
    shouldConfirm: () => !!plainCited(over).trim(),
  });
}

export function prepareListRemoval(
  store: Store, input: z.output<typeof RemoveIssuesList.input>, submissionId?: string,
) {
  const parts = removable(store.get(), input.dealId, input.doc);
  const approvedImpact = removalImpact(input.dealId, input.doc, parts);
  return prepareGuardedCommand(store, {
    command: RemoveIssuesList, input: { ...input, approvedImpact }, submissionId, hostedRequest: input,
    observe: (state) => withDeal(state, input.dealId, (deal) => {
      const parts = removable(state, deal.id, input.doc);
      const observed = dealObservation(state, deal);
      const questions = dealQuestions(state, deal.id);
      const reads = questions.map(({ id, rev }) => ({ kind: 'question' as const, id, rev }));
      return ok({
        ...observed,
        expects: [...observed.expects ?? [], ...reads],
        expectsMembers: { dealId: deal.id, kind: 'question', ids: questions.map(({ id }) => id) },
        affected: [...parts.made, ...parts.joined].map((row) => affectedTarget('finding', row, row.title)),
        impact: {
          fingerprint: removalImpact(deal.id, input.doc, parts),
          kept: parts.kept, removed: parts.made.length, marks: parts.raised,
        },
      });
    }),
    shouldConfirm: () => true,
  });
}

// #1739: A choice reads its own deletion note and the retained entries used by ResolveConflict.
async function conflictNotes(store: Store, dealId: string, recordId: string) {
  const durable = await settled(() => store.services.repo.list('tombstone', dealId));
  if (!durable.ok) return durable;
  const notes = new Map<string, unknown>();
  const revisions = new Map<string, number>([[recordId, 0]]);
  for (const { id, rev, envelope, conflict, tombstoneFrom } of durable.value) {
    const data = envelope.data as Partial<Tombstone> | undefined;
    if (id !== recordId && data?.of !== recordId) continue;
    const parsed = Tombstone.safeParse(data);
    if (!parsed.success) return fail({ kind: 'conflict', message: 'A retained note could not be read', recordId: id });
    notes.set(id, noteJson(noteWithCopies(parsed.data, conflict, tombstoneFrom)));
    revisions.set(id, rev);
  }
  return ok({ notes, revisions });
}

// Compare the repository's JSON representation, including exact snapshot text and shown copies.
const noteJson = (note: Tombstone): unknown => JSON.parse(JSON.stringify(note));

function observedNotes(state: State, id: string) {
  const notes: Tombstone[] = entriesOf(state, id);
  const primary = state.tombstones[id];
  if (primary) notes.push(primary);
  return new Map(notes.map((note) => [note.id, noteJson(note)]));
}

export async function prepareConflict(
  store: Store, input: z.output<typeof ResolveConflict.input>, submissionId?: string, options?: GuardedOptions,
) {
  const initial = store.get().conflicts[input.recordId];
  const watchesNotes = initial?.kind === 'question' || initial?.kind === 'finding';
  const durable = watchesNotes ? await conflictNotes(store, input.dealId, input.recordId) : ok(undefined);
  if (!durable.ok) return durable;
  if (store.get().conflicts[input.recordId] !== initial) {
    return fail({ kind: 'conflict', message: 'The alternatives changed while they were being read' });
  }
  const notes = durable.value;
  return prepareGuardedCommand(store, {
    command: ResolveConflict, input, submissionId, options,
    observe(state) {
      const conflict = state.conflicts[input.recordId];
      if (!conflict || conflict.dealId !== input.dealId) {
        return fail(notFound('There is nothing to choose here any more', input.recordId));
      }
      if (notes && !sameConfirmationValue(observedNotes(state, conflict.id), notes.notes)) {
        return fail({ kind: 'conflict', message: 'The retained notes changed', recordId: conflict.id });
      }
      const row = bucketOf(state, conflict.kind)?.[conflict.id];
      const affected = {
        kind: conflict.kind, id: conflict.id, rev: row?.rev ?? null,
        label: row?.name ?? row?.title ?? row?.text ?? conflict.id,
      };
      return ok({
        affected: [affected],
        impact: { keep: input.keep, conflict: storedConflict(conflict), tomb: state.tombstones[conflict.id] },
        ...(notes ? {
          tombstoneRevisions: notes.revisions,
          expects: [...notes.revisions].map(([id, rev]) => ({ kind: 'tombstone' as const, id, rev })),
        } : {}),
      });
    },
    shouldConfirm: () => true,
  });
}

export function previewDraftBatch(store: Store, dealId: string, confirmations: ConfirmationRegistry) {
  const actor = store.get().user?.name;
  const questions = dealQuestions(store.get(), dealId);
  const worklist = questions.filter(eligibleForDraft);
  const approved = new Map(worklist.map(({ id, rev }) => [id, rev]));
  const affected = worklist.map((row) => affectedTarget('question', row, row.text));
  return confirmations.publish('approve', affected, async () => {
    const refused = store.commandAdmission('DraftAll');
    if (refused) return refused;
    if (!samePerson(store.get().user?.name, actor)) return fail({ kind: 'conflict', message: 'Sign-in changed' });
    const held = (row: Question) => approved.get(row.id) !== row.rev || !samePerson(store.get().user?.name, actor);
    const result = await runDraftAll(store, dealId, held, false, worklist);
    return result.ok ? ok({ kind: 'action', data: result.value }) : result;
  }, draftAllImpact(questions));
}

// #1739: Observe the repository once, when the first confirmation starts.
async function requireDeleteObservation(store: Store, dealId: string) {
  const repo = store.services.repo;
  return repo.seen ? settled(() => repo.seen!(dealId))
    : fail(rejected('This folder cannot observe the deal before deleting it'));
}

export async function previewDealDeletion(
  store: Store, dealId: string, confirmations: ConfirmationRegistry, submissionId?: string, options?: GuardedOptions,
) {
  const actor = store.get().user?.name;
  const deal = store.get().deals[dealId];
  if (!deal) return fail(notFound('Deal not found', dealId));
  const read = await requireDeleteObservation(store, dealId);
  if (!read.ok) return read;
  if (!confirmations.live()) return fail(notFound('Confirmation is no longer available', dealId));
  const refused = store.commandAdmission(DeleteDeal.name);
  if (refused) return refused;
  if (store.get().deals[dealId]?.rev !== deal.rev || !samePerson(store.get().user?.name, actor)) {
    return fail({ kind: 'conflict', message: 'The deal changed while it was being read' });
  }
  const repo = store.services.repo;
  if (!repo.checkLocalSeen) return fail(rejected('This folder cannot check work during deletion'));
  const checkLocalWork = () => settled(() => repo.checkLocalSeen!(dealId, read.value));
  const prepared = prepareGuardedCommand(store, {
    command: {
      ...DeleteDeal,
      plan(state, input, context) {
        const planned = DeleteDeal.plan(state, input, context);
        return planned.ok ? ok({ ...planned.value, checkLocalSeen: true as const }) : planned;
      },
    },
    input: { dealId, typedName: deal.name, seen: read.value },
    submissionId, options, hostedRequest: { dealId },
    observe: (state) => withDeal(state, dealId, (current) => ok(dealObservation(state, current))),
    shouldConfirm: () => true,
  });
  if (!prepared.ok) return prepared;
  const { affected, validate, run } = prepared.value;
  const impact = { dealLabel: affected[0].label };
  return confirmations.publish('typeDealName', affected, async () => {
    const work = await checkLocalWork();
    if (!work.ok) return work;
    const checked = validate();
    if (!checked.ok) return checked;
    return confirmations.publish('deleteFinal', affected, async () => {
      const work = await checkLocalWork();
      if (!work.ok) return work;
      return confirmations.live() ? run() : fail(notFound('Confirmation is no longer available', dealId));
    }, impact);
  }, impact, (answer) => answer.kind === 'typeName' && typedDeleteNameMatches(answer.name, deal.name)
    ? ok(undefined)
    : fail(rejected('Type the deal name exactly to delete it')));
}

type HostedDraft = { dealId: string; questionId: string; replacement?: { over: Cited; typed: string } };

export function prepareDraftAcceptance(store: Store, input: HostedDraft, submissionId?: string) {
  const { dealId, questionId, replacement } = input;
  const actor = store.get().user?.name;
  const question = store.get().questions[questionId];
  if (question?.dealId !== dealId) return fail(notFound('Question not found', questionId));
  const plain = plainCited(question.response);
  const typed = replacement?.typed ?? plain;
  const over = replacement?.over ?? question.response;
  if (!sameCited(over, question.response)) {
    return fail(changedElsewhere('conflict', {
      recordId: questionId, intent: typed, base: plainCited(over), current: plain,
    }));
  }
  const target = { dealId, questionId };
  function prepare<I>(command: Command<I, any>, canonical: I) {
    return prepareGuardedCommand(store, {
      command, input: canonical, submissionId, hostedRequest: input,
      observe(state) {
        const current = state.questions[questionId];
        return current ? ok(responseObservation(state, current)) : fail(notFound('Question not found', questionId));
      },
      shouldConfirm: () => !!typed.trim() || !!plain.trim(),
    });
  }
  const savedText = responseText(typed);
  const first = prepare(AcceptDraft, { ...target, replace: true, over: question.response });
  if (!first.ok) return first;
  if (!replacement) return first;
  if (plain === savedText) return ok({ ...first.value, impact: { response: question.response, typed } });
  const base = shownDraftBase(store.get(), question);
  if (!base) return fail(rejected('There is no draft to take', questionId));
  const saving = prepare(SetResponse, { ...target, response: savedText });
  if (!saving.ok) return saving;
  return ok({
    ...first.value,
    confirms: true,
    impact: { ...responseObservation(store.get(), question).impact as object, typed },
    run: () => saveThenAcceptDraft({
      save: saving.value.run,
      accept(saved) {
        const state = store.get();
        const opId = saved?.kind === 'command' ? saved.opId : undefined;
        const edited = typedResponseEdit(question, savedText, { at: question.updatedAt, actor: actor ?? '' });
        const expected = acknowledgedDraftBase(state, questionId, base, opId, edited.response);
        // #1739: A peer write after saving typed text must not become the acceptance's base.
        if (!expected || checkDraftBase(state, questionId, expected, actor)) {
          return Promise.resolve(fail(changedElsewhere('conflict', undefined, questionId)));
        }
        const acceptance = prepare(AcceptDraft, { ...target, replace: true, over: expected.response });
        return acceptance.ok ? acceptance.value.run() : Promise.resolve(acceptance);
      },
    }),
  });
}
