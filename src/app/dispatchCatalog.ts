import { needsSignInToRun } from './hostAdmission';
import { chatSignIn } from './actions/chat';
import { samePerson } from '../domain/names';
import { z } from 'zod';
import { fail, invalid, notFound, ok, type Failure, type Result } from '../domain/result';
import {
  confirmationRegistry, stoppableReceipts, type ConfirmationPreview, type ConfirmationRegistry, type GuardedOptions,
  type ReceiptLifetime,
} from './actionConfirmation';
import {
  prepareHostedFolderAddition, prepareHostedCreation, prepareMembership, prepareEdit,
  prepareFolderRemoval, preparePartyRemoval, prepareQuestionDelete,
  prepareFindingDelete, prepareChatResponse, prepareListRemoval, prepareConflict, previewDealDeletion,
  previewDraftBatch, prepareDraftAcceptance,
} from './confirmationPolicy';
import { runStoppableResult } from '../backend/stopped';
import { actionParseFailure, type Action } from './action';
import { loadedDeal } from './actions/loadedDeal';
import { prepareHostedUnresolved } from './actions/unresolved';
import { prepareHostedQaImport } from './actions/qaImport';
import { checklistImportFix, checklistPreviewRegistry } from './actions/checklistImportHeld';
import { prepareHostedCloseSettled, prepareHostedUndoLastImport } from './actions/qaMaintenance';
import { describeCatalog, hostedEntry, hostedInput, type CatalogEntry } from './catalog';
import { hostedPolicy, publicRetry, type ReferenceSlot } from './catalogPolicy';
import { parseBase, staleBaseAdmission } from './staleBase';
import { numberedIssuesLists } from './issuesList';
import { dealFindings } from './state';
import { CreateQuestion, DeleteQuestion } from './commands/questions';
import { EditDeal, RestoreFolder } from './commands/deals';
import { commandParseFailure, type CommandReceipt } from './command';
import { resolveDealReference } from './dealReference';
import { previewDiscard, undoOperation } from './operationControls';
import { attachIntake, hostedIntakeRequired, stageFirst, type TakeIntake } from './intakeFile';
import type { Store } from './store';

export type CatalogRequest = {
  name: string;
  input: unknown;
  submissionId?: string;
  base?: unknown;
  fileGrant?: string;
  /** The CLI uses action schema paths to name flags. Other callers receive the action's message only. */
  includeActionPaths?: true;
};
export type ActionOutcome =
  | ({ kind: 'command'; navigate?: string; workstream?: string } & CommandReceipt)
  | { kind: 'action'; data: unknown }
  | { kind: 'canceled' }
  | ConfirmationPreview;

// #1739: A syntactically valid value for sibling validation when lookup failed. It never reaches execution.
const validationDealId = 'd_00000000000000000000000000';

type InputEntry = { kind: CatalogEntry['kind']; name: string; input: z.ZodType; includeActionPaths?: true };

function catalogParseFailure(entry: InputEntry, error: z.ZodError) {
  return entry.kind === 'command' ? commandParseFailure(error) : actionParseFailure(error, entry.includeActionPaths);
}

function lookupRefusal(entry: InputEntry, input: unknown, slot: ReferenceSlot, refusal: Failure) {
  const parsed = entry.input.safeParse(input);
  if (!parsed.success) {
    return catalogParseFailure(entry, parsed.error);
  }
  if (refusal.kind === 'invalid' && entry.kind === 'command') {
    return fail(invalid(refusal.message, { [slot]: refusal.message }));
  }
  return fail(refusal);
}

function adaptInput(
  store: Store, entry: InputEntry, raw: unknown, slot?: ReferenceSlot,
): Result<unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ok(raw);
  const input = raw as Record<string, unknown>;
  const reference = slot ? input[slot] : undefined;
  if (!slot || typeof reference !== 'string') return ok(input);
  // #1739: ResolveConflict uses the literal empty deal ID for the firm list.
  if (entry.name === 'ResolveConflict' && reference === '') return ok(raw);
  const resolved = resolveDealReference(store.get(), reference);
  if (resolved.ok) return ok({ ...input, [slot]: resolved.value });
  return lookupRefusal(entry, { ...input, [slot]: validationDealId }, slot, resolved.error);
}

function parseHostedRequest(store: Store, request: CatalogRequest) {
  const { name } = request;
  const policy = hostedPolicy(name);
  const entry = hostedEntry(name);
  if (!entry || !policy) return fail(notFound('Catalog entry not found', request.name));
  const base = parseBase(name, request.base);
  if (!base.ok) return base;
  const refused = catalogAdmission(store, entry, policy);
  if (refused) return refused;
  const parsed = parseCatalogInput(store, entry, request, policy.reference);
  return parsed.ok
    ? ok({ entry, policy, input: parsed.value, submissionId: request.submissionId, base: base.value })
    : parsed;
}

export function parseCatalogInput(
  store: Store, entry: Parameters<typeof hostedInput>[0], request: CatalogRequest, slot: ReferenceSlot | undefined,
) {
  const schema = hostedInput(entry);
  const validation = { ...entry, input: schema, includeActionPaths: request.includeActionPaths };
  const adapted = adaptInput(store, validation, request.input, slot);
  if (!adapted.ok) return adapted;
  const parsed = schema.safeParse(adapted.value);
  if (!parsed.success) {
    return catalogParseFailure(validation, parsed.error);
  }
  return ok(structuredClone(parsed.data));
}

/** whether the request changes things, so the app must be signed in for it */
function needsSignIn(entry: Pick<CatalogEntry, 'name' | 'kind'>, policy: { writeAction?: boolean }) {
  return entry.kind === 'command' || policy.writeAction || entry.name === 'DiscardOperation';
}

/**
 * #1739: a change that comes while a saved sign-in's session is loading waits for it; reads do not wait. Nothing is
 * returned otherwise, so a request stays synchronous (a stop still lands in the same turn) and an unknown name is
 * refused without touching the store.
 */
function savedSessionWait(store: Store, request: CatalogRequest) {
  const entry = hostedEntry(request.name);
  const policy = hostedPolicy(request.name);
  if (!entry || !policy || !needsSignIn(entry, policy) || !needsSignInToRun(entry.name)) return undefined;
  if (!store.sessionLoadPending()) return undefined;
  return store.waitForSessionLoad();
}

function catalogAdmission(
  store: Store, entry: Pick<CatalogEntry, 'name' | 'kind'>, policy: { writeAction?: boolean },
) {
  if (needsSignIn(entry, policy)) {
    const quiet = entry.name === 'Retry' || entry.name === 'DiscardOperation';
    const refused = store.commandAdmission(entry.name, { quiet });
    if (entry.name === 'Chat' && refused && !refused.ok && 'reason' in refused.error
      // biome-ignore lint/plugin: render-error allowance, area PR 10
      && refused.error.reason === 'signedOut') return fail(chatSignIn(refused.error.message));
    return refused;
  }
}

function recordsLoader(selection: 'checklistEdit' | true | undefined) {
  return selection === 'checklistEdit' ? prepareChecklistEdit : prepareRecords;
}

function prepareRecords(store: Store, { dealId }: { dealId: string }): Promise<Result<void>> {
  // #1739: The firm list has no deal records, and loaded records are already ready for planning.
  if (dealId === '' || store.get().dealLoad[dealId] === 'loaded') return Promise.resolve(ok(undefined));
  return loadedDeal(store, dealId);
}

// #1739: List changes and item toggles are part of the same edit. Ordinary header edits stay cold.
function prepareChecklistEdit(store: Store, input: ReturnType<typeof EditDeal.input.parse>): Promise<Result<void>> {
  const { product, sector, technology, itemsOn, itemsOff } = input;
  const setsLayer = product !== undefined || sector !== undefined || technology !== undefined;
  if (setsLayer || itemsOn?.length || itemsOff?.length) {
    return prepareRecords(store, input);
  }
  return Promise.resolve(ok(undefined));
}

function parsePeerRequest(store: Store, request: CatalogRequest, takeIntake?: TakeIntake) {
  const needsFile = hostedIntakeRequired(request);
  if (needsFile && (!request.fileGrant || !takeIntake)) return stageFirst();
  const parsed = parseHostedRequest(store, request);
  if (!parsed.ok || !request.fileGrant) return parsed;
  if (!needsFile) return fail(invalid('This request does not take a file grant'));
  if (!takeIntake) return stageFirst();
  const file = takeIntake(request.fileGrant);
  if (!file.ok) return file;
  const input = parsed.value.input as object;
  // an adopted log keeps the path typed: that is where the log lives, the staged file only supplies its rows
  const keepsPath = request.name === 'AttachSelectedFile' || request.name === 'KeepImportedLog';
  if (!keepsPath) Object.assign(input, { path: file.value.name });
  attachIntake(input, file.value);
  return parsed;
}

/** #1739: Connections to one folder runtime share a hosted catalog session. */
export function createCatalogSession(
  store: Store, signal?: AbortSignal,
  receipts?: ReceiptLifetime,
) {
  const confirmations = confirmationRegistry(signal, undefined, receipts);
  let disposed = false;
  // #1739: The host stops intake before quiescing. An admitted request keeps its session until retirement.
  const checklists = checklistPreviewRegistry(confirmations.live);
  function dispose() {
    if (disposed) return;
    disposed = true;
    confirmations.dispose();
    checklists.dispose();
    signal?.removeEventListener('abort', dispose);
  }
  signal?.addEventListener('abort', dispose, { once: true });
  // #1739: A request may carry its connection's signal, for a session shared by several outside connections.
  async function dispatch(
    request: CatalogRequest, takeIntake?: TakeIntake, connection?: AbortSignal,
  ): Promise<Result<ActionOutcome>> {
    const gone = () => !confirmations.live() || connection?.aborted;
    if (gone()) return fail(notFound('Catalog session is no longer available'));
    const loading = savedSessionWait(store, request);
    // a connection that closed during the wait does not run its request
    if (loading) await loading;
    if (loading && gone()) return fail(notFound('Catalog session is no longer available'));
    const parsed = parsePeerRequest(store, request, takeIntake);
    if (!parsed.ok) return checklistImportFix(request.name, parsed);
    const owned = ownedBy(confirmations, connection);
    const run = () => runHostedRequest(store, parsed.value, owned.registry, connection);
    try {
      return await checklists.route(store, parsed.value, request.name, owned.registry.live, run);
    } finally {
      owned.release();
    }
  }

  return {
    describe: () => describeCatalog(),
    dispatch, dispose, hasReceipt: confirmations.hasReceipt,
    confirm: async (receipt: string, answer: unknown) => confirmations.confirm(receipt, answer),
  };
}

/**
 * The registry as one connection sees it while its request runs: shared receipts, but nothing is live or published
 * once that connection has closed. After the request settles, `release` hands back the plain registry, because a
 * later stage of a receipt (the next step of a deal delete) belongs to whichever connection answers it.
 */
function ownedBy(confirmations: ConfirmationRegistry, connection?: AbortSignal) {
  let released = false;
  const open = () => released || !connection?.aborted;
  const registry: ConfirmationRegistry = {
    ...confirmations,
    live: () => confirmations.live() && open(),
    publish: (...args) => open()
      ? confirmations.publish(...args) : fail(notFound('Confirmation is no longer available')),
  };
  return { registry, release: () => { released = true; } };
}

type ParsedRequest = Extract<ReturnType<typeof parseHostedRequest>, { ok: true }>['value'];

function runHostedRequest(
  store: Store, request: ParsedRequest, confirmations: ConfirmationRegistry, connection?: AbortSignal,
): Promise<Result<ActionOutcome>> {
  const { entry, input, submissionId } = request;
  if (entry.name === 'Retry') return retryOperation(store, input as { opId: string }, confirmations);
  if (entry.name === 'DismissNotice') return Promise.resolve(dismissNotice(store, input as { noticeId: number }));
  if (entry.name === 'RunNotice') {
    return runNotice(store, input as { intentId: string }, confirmations, connection);
  }
  if (entry.name === 'Undo') {
    return undoOperation(store, input as { opId: string }, confirmations.live, submissionId);
  }
  if (entry.name === 'DiscardOperation') return previewDiscard(store, (input as { opId: string }).opId, confirmations);
  if (entry.name === 'DeleteDeal') {
    return previewDealDeletion(store, (input as { dealId: string }).dealId, confirmations, submissionId);
  }
  if (entry.name === 'RestoreFolder') return restoreHostedFolder(store, request);
  if (entry.confirms || entry.name === 'ResolveConflict') return guardHostedRequest(store, request, confirmations);
  return executeHostedRequest(store, request, connection);
}

// #1739: The host resumes local indexing for an unfinished folder, for the restored folder.
function restoreHostedFolder(store: Store, request: ParsedRequest) {
  const input = request.input as z.output<typeof RestoreFolder.input>;
  return executeHostedRequest(store, { ...request, input: { ...input, indexHere: true } });
}

function dismissNotice(store: Store, { noticeId }: { noticeId: number }): Result<ActionOutcome> {
  const dismissed = store.dismissToast(noticeId);
  return dismissed.ok ? ok({ kind: 'action', data: null }) : dismissed;
}

/** #1739: A notice's own retry of a saved operation goes through `Retry`, so it keeps its guards. */
function runNotice(
  store: Store, { intentId }: { intentId: string }, confirmations: ConfirmationRegistry, connection?: AbortSignal,
) {
  const live = () => confirmations.live() && !connection?.aborted;
  return store.runNotice(intentId, (opId) => retryOperation(store, { opId }, confirmations), live);
}

async function retryOperation(
  store: Store, { opId }: { opId: string }, confirmations: ConfirmationRegistry,
): Promise<Result<ActionOutcome>> {
  const result = await store.retryOp(opId, { quietRefusal: () => true }, (operation) => {
    if (!confirmations.live()) return fail(notFound('Catalog session is no longer available'));
    if (!publicRetry(operation.command)) {
      return fail(notFound('Catalog entry not found', operation.command));
    }
  });
  if (!result.ok) return result;
  return ok({ kind: 'command', ...result.value });
}

/** Why a guarded request can no longer go on: its catalog session ended or the sign-in changed; else nothing. */
function sessionChanged(
  store: Store, confirmations: ConfirmationRegistry, actor: string | undefined,
): Result<never> | undefined {
  if (!confirmations.live()) return fail(notFound('Catalog session is no longer available'));
  if (!samePerson(store.get().user?.name, actor)) return fail({ kind: 'conflict', message: 'Sign-in changed' });
  return undefined;
}

/**
 * #2009: A guarded workflow flagged `stoppable` (draft all, the Q&A import) makes model calls, in the approved run or
 * in preparing the receipt. The run goes under the stop scope of the request that runs it (the confirming one, or the
 * first when nothing needs approval), and the preparation under the request that prepares it, once, here.
 */
const inStopScope = <T,>(stoppable: boolean, run: () => Result<T> | Promise<Result<T>>): Promise<Result<T>> =>
  stoppable ? runStoppableResult(run) : Promise.resolve(run());

async function guardHostedRequest(
  store: Store, request: ParsedRequest, confirmations: ConfirmationRegistry,
): Promise<Result<ActionOutcome>> {
  const { entry, policy, input, submissionId, base } = request;
  const stoppable = 'stoppable' in entry && entry.stoppable === true;
  const receipts = stoppable ? stoppableReceipts(confirmations) : confirmations;
  const actor = store.get().user?.name;
  if (policy.loadRecords || entry.name === 'DraftAll') {
    const load = recordsLoader(policy.loadRecords);
    const ready = await load(store, input as Parameters<typeof prepareChecklistEdit>[1]);
    if (!ready.ok) return ready;
  }
  const changed = sessionChanged(store, confirmations, actor);
  if (changed) return changed;
  const refused = store.commandAdmission(entry.name);
  if (refused) return refused;
  if (entry.name === 'DraftAll') return previewDraftBatch(store, (input as { dealId: string }).dealId, receipts);
  const handler = guardedWorkflows.get(entry.name);
  if (!handler) return fail(notFound('Catalog entry not found', entry.name));
  const prepared = await inStopScope(stoppable,
    () => handler(store, input, submissionId, base === undefined ? undefined : { base }));
  if (!prepared.ok) return prepared;
  const changedSince = sessionChanged(store, confirmations, actor);
  if (changedSince) return changedSince;
  const { confirms, affected, impact, run } = prepared.value;
  if (!confirms) return inStopScope(stoppable, run);
  // #1773: Changing accepted matches prepares a fresh receipt for this deal.
  const replace = entry.name === 'ApplyQaImport' ? `ApplyQaImport:${(input as { dealId: string }).dealId}` : undefined;
  return receipts.publish('approve', affected, run, impact, undefined, replace);
}

/** #1960: Read the question named by the completed add's Undo, not by its place in the Q&A list. */
function addedQuestionWorkstream(store: Store, opId: string): { workstream?: string } {
  const inverse = store.get().ops[opId]?.inverse;
  if (inverse?.command !== DeleteQuestion.name) return {};
  const parsed = DeleteQuestion.input.safeParse(inverse.input);
  const question = parsed.success ? store.get().questions[parsed.data.questionId] : undefined;
  return question ? { workstream: question.workstream } : {};
}

export async function runHostedAction(
  store: Store, entry: Action<any, any, any>, input: unknown, connection?: AbortSignal,
) {
  const result = await entry.runParsed(store, input, 'hosted', connection);
  return result.ok ? ok({ kind: 'action' as const, data: result.value }) : result;
}

async function executeHostedRequest(
  store: Store, { entry, policy, input, submissionId, base }: ParsedRequest, connection?: AbortSignal,
) {
  if (entry.kind === 'action' && 'runParsed' in entry) {
    return runHostedAction(store, entry, input, connection);
  }
  if (entry.kind !== 'command') return fail(notFound('Catalog entry not found'));
  const prepare = recordsLoader(policy.loadRecords);
  // #1739: A caller's base is compared inside the record queue, right before planning.
  const admit = base === undefined ? undefined : staleBaseAdmission(store, entry.name, input, base);
  const result = await store.dispatchParsed(entry, input, { submissionId, admit }, policy.loadRecords
    ? (input) => prepare(store, input)
    : undefined);
  if (!result.ok) return result;
  const details = entry.name === CreateQuestion.name ? addedQuestionWorkstream(store, result.value.opId) : {};
  return ok({ kind: 'command' as const, ...result.value, ...details });
}

function prepareNumberedListRemoval(
  store: Store, input: { dealId: string; list: number } | { dealId: string; doc: string }, submissionId?: string,
) {
  if ('doc' in input) return prepareListRemoval(store, input, submissionId);
  const { dealId, list } = input;
  const selected = numberedIssuesLists(dealFindings(store.get(), dealId)).find(({ number }) => number === list);
  return selected ? prepareListRemoval(store, { dealId, doc: selected.doc }, submissionId)
    : fail(notFound('Issues list not found', String(list)));
}

type PreparedWorkflow = Result<{
  confirms: boolean; affected: ConfirmationPreview['affected']; impact: unknown;
  run(): Promise<Result<ActionOutcome>>;
}>;
const guardedWorkflows = new Map<string, (
  store: Store, input: any, submissionId?: string, options?: GuardedOptions,
) => PreparedWorkflow | Promise<PreparedWorkflow>>([
  ['CreateDeal', prepareHostedCreation],
  ['AddFolders', prepareHostedFolderAddition],
  ['SetDealMember', prepareMembership],
  ['EditDeal', prepareEdit],
  ['RemoveFolder', prepareFolderRemoval],
  ['RemoveParties', preparePartyRemoval],
  ['DeleteQuestion', prepareQuestionDelete],
  ['DeleteFinding', prepareFindingDelete],
  ['UseAsResponse', prepareChatResponse],
  ['RemoveIssuesList', prepareNumberedListRemoval],
  ['ResolveConflict', prepareConflict],
  ['AcceptDraft', prepareDraftAcceptance],
  ['ApplyQaImport', prepareHostedQaImport],
  ['ApplyUnresolved', prepareHostedUnresolved],
  ['CloseSettledQuestions', prepareHostedCloseSettled],
  ['UndoLastImport', prepareHostedUndoLastImport],
]);
