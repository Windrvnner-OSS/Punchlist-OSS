import { z } from 'zod';
import { ItemFrom, ItemId } from '../domain/checklist';
import { DealId, Source } from '../domain/model';
import { fail, notFound, ok, type Result } from '../domain/result';
import type { ConfirmationRegistry, GuardedOptions } from './actionConfirmation';
import { AskOrigin, linksForAsk } from './askSubmission';
import { loadedDeal } from './actions/loadedDeal';
import { hostedInput } from './catalog';
import { commandParseFailure, type Command } from './command';
import { AddDealItems, SetItemsOff, Wanted } from './commands/checklist';
import { ResolveConflict } from './commands/conflicts';
import { CreateDeal, createDealInput, DealEditInput, EditDeal, RemoveFolder } from './commands/deals';
import { AttachDocumentToFinding, CreateFinding, DeleteFinding, EditFinding, Reassess, RestoreFinding, ReviewFinding,
  SetFindingStatus } from './commands/findings';
import { RemoveIssuesList } from './commands/issuesList';
import { RestoreVersion } from './commands/keptVersions';
import { setDealMemberInput } from './commands/members';
import { CreateQuestion, createQuestionInput, DeleteQuestion, EditQuestionField, RenumberQuestion,
  RestoreQuestion, SetQuestionStatus, SetResponse, UseAsResponse } from './commands/questions';
import {
  prepareConflict, prepareCreation, prepareEdit, prepareFindingDelete, prepareFolderRemoval,
  prepareListRemoval, prepareMembership, prepareQuestionDelete, previewDealDeletion,
} from './confirmationPolicy';
import type { ActionOutcome } from './dispatchCatalog';
import { reassess } from './findings';
import type { State } from './state';
import type { ExecuteOptions, Store } from './store';
import { dispatchWindowMerge, windowMergeRequest } from './windowResponseMerge';
import { dispatchWindowCloseSettled, windowCloseSettled } from './windowCloseSettled';
import { dispatchWindowDraftAcceptance, windowAcceptDraft } from './windowDraftAcceptance';
import { dispatchWindowDraftRequest, windowDraftStart } from './windowQuestionActions';
import { checkShownAnswer, windowAnswerWrite } from './windowAnswerWrites';

function strictInput<Parsed, Raw>(command: Command<Parsed, Raw>): z.ZodType<Parsed, Raw> {
  return hostedInput(command) as z.ZodType<Parsed, Raw>;
}

function entry<const Name extends string, Input extends z.ZodType>(name: Name, input: Input) {
  return z.strictObject({ name: z.literal(name), input });
}

function fieldEntry<const Name extends string, Input extends z.ZodType>(name: Name, input: Input) {
  return entry(name, input).extend({ base: z.string() });
}

const deal = z.strictObject({ dealId: DealId });
const header = createDealInput.pick({
  name: true, counterparty: true, product: true, sector: true, technology: true,
}).strict();
const dealFields = DealEditInput.shape;
const editLayers = z.union([
  deal.extend({ product: dealFields.product.unwrap() }),
  deal.extend({ sector: dealFields.sector.unwrap() }),
  deal.extend({ technology: dealFields.technology.unwrap() }),
]);
const dealField = z.union([
  deal.extend({ name: dealFields.name.unwrap() }),
  deal.extend({ counterparty: dealFields.counterparty.unwrap() }),
  deal.extend({ folder: dealFields.folder.unwrap().strict() }),
  editLayers,
]);
const swapList = z.union([
  editLayers.options[0].extend({ swap: z.literal(true) }),
  editLayers.options[1].extend({ swap: z.literal(true) }),
  editLayers.options[2].extend({ swap: z.literal(true) }),
]);
const askOrigin = z.discriminatedUnion('kind', [AskOrigin.options[0].strict(), AskOrigin.options[1].strict()]);
const createQuestion = createQuestionInput.pick({ dealId: true, workstream: true }).extend({
  text: createQuestionInput.shape.text.removeDefault(),
  askOrigin: askOrigin.optional(),
}).strict();
const answerCard = z.literal('answerCard');
const cardQuestion = createQuestion.omit({ askOrigin: true }).extend({
  source: answerCard,
  linkedFinding: createQuestionInput.shape.linkedFinding,
});
const wanted = Wanted.extend({ from: z.array(ItemFrom.strict()).min(1) }).strict();
const itemToggle = z.union([deal.extend({ on: z.array(ItemId).min(1) }), deal.extend({ off: z.array(ItemId).min(1) })]);
const findingBase = z.strictObject({ title: z.string(), workstream: z.string(), body: z.array(z.string()) });
const findingCreate = deal.extend(findingBase.shape);
const cardFinding = findingCreate.extend({
  source: answerCard,
  sources: z.array(Source.strict()),
});
const isAnswerCard = (input: object) => 'source' in input && input.source === 'answerCard';
const findingEdit = findingCreate.extend({
  findingId: z.string().min(1),
  base: findingBase,
});

export const windowRecordRequest = z.union([
  entry('CreateDeal', header),
  entry('SetDealMember', setDealMemberInput.strict()),
  entry('EditDeal', z.union([deal.extend({ group: dealFields.group.unwrap() }), swapList])),
  fieldEntry('EditDeal', dealField),
  entry('DeleteDeal', deal),
  entry('RemoveFolder', strictInput(RemoveFolder)),
  entry('AddDealItems', deal.extend({ items: z.array(wanted).min(1) })),
  entry('SetItemsOff', itemToggle),
  entry('CreateQuestion', z.union([createQuestion, cardQuestion])),
  windowAnswerWrite,
  windowDraftStart,
  windowAcceptDraft,
  windowCloseSettled,
  windowMergeRequest,
  fieldEntry('EditQuestionField', strictInput(EditQuestionField)),
  fieldEntry('SetResponse', strictInput(SetResponse)),
  entry('SetQuestionStatus', strictInput(SetQuestionStatus)),
  entry('RenumberQuestion', strictInput(RenumberQuestion)),
  entry('DeleteQuestion', strictInput(DeleteQuestion)),
  entry('RestoreQuestion', strictInput(RestoreQuestion)),
  entry('CreateFinding', z.union([findingCreate, cardFinding])),
  entry('EditFinding', findingEdit),
  entry('AttachDocumentToFinding', strictInput(AttachDocumentToFinding)),
  entry('SetFindingStatus', strictInput(SetFindingStatus)),
  entry('ReviewFinding', strictInput(ReviewFinding)),
  entry('DeleteFinding', strictInput(DeleteFinding)),
  entry('RestoreFinding', strictInput(RestoreFinding)),
  entry('Reassess', strictInput(Reassess)),
  entry('RestoreVersion', strictInput(RestoreVersion)),
  entry('RemoveIssuesList', deal.extend({ doc: z.string().min(1) })),
  entry('ResolveConflict', strictInput(ResolveConflict)),
]);
export type WindowRecordRequest = z.input<typeof windowRecordRequest>;
type ParsedRequest = z.output<typeof windowRecordRequest>;
type Prepared = ReturnType<typeof prepareMembership>;

export async function dispatchWindowRecord(
  store: Store, request: ParsedRequest, confirmations: ConfirmationRegistry, live: () => boolean,
): Promise<Result<ActionOutcome>> {
  const diligence = dispatchDiligenceRecord(store, request, live);
  if (diligence) return diligence;
  const quiet = request.name === 'CreateDeal' || request.name === 'DeleteDeal' || 'base' in request;
  const removingMembership = request.name === 'SetDealMember' && !request.input.on;
  const cardFinding = request.name === 'CreateFinding' && isAnswerCard(request.input);
  const refused = store.commandAdmission(request.name, { quiet: quiet || removingMembership || cardFinding });
  if (refused) return refused;
  if (request.name === 'CreateDeal') {
    const input = CreateDeal.input.parse({ ...request.input, folders: [] });
    const options = { quiet, idempotencyKey: 'nd-create' };
    return finish(prepareCreation(store, input, undefined, options), confirmations, live);
  }
  if (request.name === 'SetDealMember') {
    const { dealId, on } = request.input;
    const options = { idempotencyKey: `${on ? 'add' : 'unlist'}-${dealId}`, retryApproved: !on };
    return finish(prepareMembership(store, request.input, undefined, options), confirmations, live);
  }
  if (request.name === 'DeleteDeal') {
    return previewDealDeletion(store, request.input.dealId, confirmations, undefined, {
      quiet: true, idempotencyKey: 'dd-go',
    });
  }
  if (request.name === 'EditDeal') return editDeal(store, request, confirmations, live);
  const guarded = await previewRecordChange(store, request, live);
  if (guarded && request.name === 'DeleteFinding' && guarded.ok) {
    const { run } = guarded.value;
    guarded.value.run = async () => {
      const result = await run();
      if (result.ok && result.value.kind === 'command') {
        return ok({ ...result.value, navigate: store.afterDeletingFinding(request.input.dealId) });
      }
      return result;
    };
  }
  if (guarded) return finish(guarded, confirmations, live);
  return dispatchImmediateRecord(store, request, live);
}

function finish(prepared: Prepared, confirmations: ConfirmationRegistry, live: () => boolean) {
  if (!prepared.ok) return prepared;
  if (!live()) return fail(notFound('Catalog session is no longer available'));
  const { confirms, affected, run, impact } = prepared.value;
  return confirms ? confirmations.publish('approve', affected, run, impact) : run();
}

type EditRequest = Extract<ParsedRequest, { name: 'EditDeal' }>;
const checklistSwapImpact = z.object({ off: z.number(), on: z.number() });

async function editDeal(store: Store, request: EditRequest, confirmations: ConfirmationRegistry, live: () => boolean) {
  const input = request.input;
  const canonical = EditDeal.input.parse(input);
  const layer = 'product' in input || 'sector' in input || 'technology' in input;
  const opts = 'base' in request ? { quiet: true, over: request.base } : {};
  if ('swap' in input) {
    return withPreparedDeal(store, input.dealId, live, async () => {
      const result = await finish(prepareEdit(store, canonical, undefined, opts), confirmations, live);
      if (!result.ok || result.value.kind !== 'confirmation') return result;
      const parsed = checklistSwapImpact.safeParse(result.value.impact);
      return parsed.success ? ok({ ...result.value, checklistSwap: parsed.data }) : result;
    });
  }
  return dispatchOwned(store, EditDeal, canonical, opts, live, layer, (state) => {
    if ('folder' in input && !state.deals[input.dealId]?.folders.some(({ path }) => path === input.folder.path)) {
      return fail(notFound('That folder is no longer on this deal', input.folder.path));
    }
  });
}

function dispatchDiligenceRecord(store: Store, request: ParsedRequest, live: () => boolean) {
  if (request.name === 'RequestQuestionDraft') return dispatchWindowDraftRequest(store, request.input, live);
  if (request.name === 'AcceptDraft') return dispatchWindowDraftAcceptance(store, request, live);
  if (request.name === 'CloseSettledQuestions') return dispatchWindowCloseSettled(store, request, live);
  if (request.name === 'SelectResponseMerge') return dispatchWindowMerge(store, request.input, live);
}

type DealRecord = Extract<ParsedRequest, { input: { dealId: string } }>;

async function previewRecordChange(
  store: Store, request: DealRecord, live: () => boolean,
): Promise<Prepared | undefined> {
  const { name, input } = request;
  if (name === 'RemoveFolder') return prepareFolderRemoval(store, input, undefined, { retryApproved: true });
  if (name !== 'DeleteQuestion' && name !== 'DeleteFinding'
    && name !== 'RemoveIssuesList' && name !== 'ResolveConflict') {
    return;
  }
  return withPreparedDeal(store, input.dealId, live, () => {
    switch (name) {
      case 'DeleteQuestion':
        return prepareQuestionDelete(store, input, undefined, {
          idempotencyKey: `qdel-${input.questionId}`, retryApproved: true,
        });
      case 'DeleteFinding':
        return prepareFindingDelete(store, input, undefined, {
          idempotencyKey: `fdel-${input.findingId}`, retryApproved: true,
        });
      case 'RemoveIssuesList':
        return prepareListRemoval(store, input, undefined, true);
      case 'ResolveConflict':
        return prepareConflict(store, input, undefined, { idempotencyKey: `resolve-${input.recordId}` });
    }
  });
}

async function dispatchImmediateRecord(store: Store, request: DealRecord, live: () => boolean) {
  const { name, input } = request;
  const run = <I extends { dealId: string }, Raw>(
    command: Command<I, Raw>, canonical: I, options: GuardedOptions = {},
  ) => dispatchOwned(store, command, canonical, options, live);
  switch (name) {
    case 'CreateQuestion':
      return dispatchQuestion(store, CreateQuestion.input.parse(input), live, isAnswerCard(input));
    case 'UseAsResponse':
      return dispatchShownAnswer(store, request, live);
    case 'EditQuestionField':
      return run(EditQuestionField, input, { quiet: true, over: request.base });
    case 'SetResponse':
      return dispatchOwned(store, SetResponse, input, { quiet: true, over: request.base }, live, true, (state) => {
        const findingId = state.questions[input.questionId]?.linkedFinding;
        const linked = findingId ? state.findings[findingId] : undefined;
        if (linked && linked.dealId !== input.dealId) return fail(notFound('Finding not found', linked.id));
      });
    case 'SetQuestionStatus':
      return run(SetQuestionStatus, input);
    case 'RenumberQuestion':
      return run(RenumberQuestion, input, { idempotencyKey: `renumber-${input.questionId}` });
    case 'RestoreQuestion':
      return run(RestoreQuestion, input, restoreOptions(input.questionId, input.copy));
    case 'AddDealItems':
      return run(AddDealItems, input, { idempotencyKey: `ck-add-them-${input.dealId}` });
    case 'SetItemsOff':
      return toggleItems(store, input, live);
    case 'CreateFinding':
      return dispatchNewFinding(store, input, live);
    case 'EditFinding':
      return parseFinding(store, EditFinding, input, `f-edit-${input.findingId}`, live);
    case 'AttachDocumentToFinding':
      return run(AttachDocumentToFinding, input, { idempotencyKey: `src-${input.findingId}-${input.docId}` });
    case 'SetFindingStatus':
      return run(SetFindingStatus, input, { idempotencyKey: `fst-${input.findingId}` });
    case 'ReviewFinding':
      return run(ReviewFinding, input, { idempotencyKey: `frev-${input.findingId}` });
    case 'RestoreFinding':
      return run(RestoreFinding, input, restoreOptions(input.findingId, input.copy));
    case 'RestoreVersion':
      return run(RestoreVersion, input, restoreOptions(input.entryId));
    case 'Reassess':
      return withPreparedDeal(store, input.dealId, live, async (): Promise<Result<ActionOutcome>> => {
        const result = await reassess(store, input.dealId, input.findingId);
        return result ? commandResult(result) : ok({ kind: 'action', data: null });
      });
    default:
      return fail(notFound('Catalog entry not found', name));
  }
}

function dispatchShownAnswer(
  store: Store, request: Extract<DealRecord, { name: 'UseAsResponse' }>, live: () => boolean,
) {
  const actor = store.get().user?.name;
  const admit = () => {
    if (!live()) return fail(notFound('Catalog session is no longer available'));
    if (store.get().user?.name !== actor) return fail({ kind: 'conflict', message: 'Sign-in changed' });
    return checkShownAnswer(store.get(), request);
  };
  return dispatchOwned(store, UseAsResponse, request.input,
    { idempotencyKey: `use-${request.base.answerId}`, admit }, live, true,
    (state) => checkShownAnswer(state, request));
}

function restoreOptions(id: string, copy?: string): GuardedOptions {
  return { idempotencyKey: `restore-${copy ? `${id}@${copy}` : id}` };
}

function dispatchNewFinding(
  store: Store, input: z.output<typeof findingCreate> | z.output<typeof cardFinding>, live: () => boolean,
) {
  if ('source' in input) {
    return parseFinding(store, CreateFinding, { ...input, origin: 'chat' }, `card-f-${input.dealId}`, live, true);
  }
  return parseFinding(store, CreateFinding, input, `f-create-${input.dealId}`, live);
}

function parseFinding<Parsed extends { dealId: string }, Raw>(
  store: Store, command: Command<Parsed, Raw>, input: unknown, key: string, live: () => boolean, quiet = false,
) {
  const parsed = command.input.safeParse(input);
  return parsed.success ? dispatchOwned(store, command, parsed.data, { idempotencyKey: key, quiet }, live)
    : commandParseFailure(parsed.error);
}

function toggleItems(store: Store, input: z.output<typeof itemToggle>, live: () => boolean) {
  const { off, on, dealId } = SetItemsOff.input.parse(input);
  const ids = [...off, ...on];
  return dispatchOwned(store, SetItemsOff, { dealId, off, on }, {
    idempotencyKey: `ck-${off.length ? 'off' : 'on'}-${ids.join(',')}`,
  }, live, true, (state) => {
    const wrong = ids.find((id) => state.items[id]?.dealId !== dealId);
    if (wrong) return fail(notFound('That checklist item is not on this deal', wrong));
  });
}

type CheckOwnership = (state: State) => Result<never> | undefined;

async function dispatchOwned<I extends { dealId: string }, Raw>(
  store: Store, command: Command<I, Raw>, input: I,
  options: GuardedOptions & Pick<ExecuteOptions, 'admit'>, live: () => boolean,
  load = true, owned?: CheckOwnership,
): Promise<Result<ActionOutcome>> {
  const admit = recordAdmission(store, live);
  const prepare = dealPreparation(store, input.dealId, admit);
  const guarded = owned ? {
    ...command,
    plan(state: State, input: I, context: Parameters<Command<I, Raw>['plan']>[2]) {
      return owned(state) ?? command.plan(state, input, context);
    },
  } : command;
  const admitted = { ...options, admit: () => admit() ?? options.admit?.() };
  const result = await store.dispatchParsed(guarded, input, admitted, () =>
    prepare(() => owned?.(store.get()) ?? ok(undefined), load));
  return commandResult(result);
}

function commandResult(result: Result<{ opId: string; unchanged?: boolean }>): Result<ActionOutcome> {
  return result.ok ? ok({ kind: 'command', ...result.value }) : result;
}

function recordAdmission(store: Store, live: () => boolean): NonNullable<ExecuteOptions['admit']> {
  const actor = store.get().user?.name;
  return () => {
    if (!live()) return fail(notFound('Catalog session is no longer available'));
    if (store.get().user?.name !== actor) return fail({ kind: 'conflict', message: 'Sign-in changed' });
  };
}

function dealPreparation(store: Store, dealId: string, admit: NonNullable<ExecuteOptions['admit']>) {
  const checkCurrent = (): Result<void> => admit() ?? ok(undefined);
  return async <T>(run: (check: () => Result<void>) => Result<T> | Promise<Result<T>>, load = true) => {
    if (load && dealId !== '' && store.get().dealLoad[dealId] !== 'loaded') {
      const loaded = await loadedDeal(store, dealId);
      if (!loaded.ok) return loaded;
    }
    const ready = checkCurrent();
    return ready.ok ? run(checkCurrent) : ready;
  };
}

function withPreparedDeal<T>(
  store: Store, dealId: string, live: () => boolean, run: () => Result<T> | Promise<Result<T>>,
) {
  return dealPreparation(store, dealId, recordAdmission(store, live))(run);
}

async function dispatchQuestion(
  store: Store, input: z.output<typeof CreateQuestion.input>, live: () => boolean, card = false,
): Promise<Result<ActionOutcome>> {
  const { askOrigin, dealId } = input;
  const idempotencyKey = askOrigin
    ? askOrigin.kind === 'finding' ? `f-q-${askOrigin.findingId}` : `ck-q-${askOrigin.itemId}`
    : card ? `card-q-${dealId}` : 'qa-add';
  const admit = recordAdmission(store, live);
  const prepare = dealPreparation(store, dealId, admit);
  const beforePlanning = () => prepare(async (check) => {
    await CreateQuestion.prepare?.(store, input, { retained: false });
    const current = check();
    if (!current.ok) return current;
    if (askOrigin) {
      const linked = linksForAsk(store.get(), dealId, askOrigin);
      if (!linked.ok) return linked;
    }
    return ok(undefined);
  });
  const result = await store.dispatchParsed(CreateQuestion, input, { idempotencyKey, admit }, beforePlanning);
  return commandResult(result);
}
