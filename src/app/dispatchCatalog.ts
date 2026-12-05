import { samePerson } from '../domain/names';
import { dispatchPreferences } from './windowPreferences';
import { keepSuggestionProposal } from './windowSuggestions';
import { dispatchLifecycle, dispatchLocalExit } from './windowLifecycle';
import { z } from 'zod';
import { fail, invalid, notFound, ok, type Failure, type Result } from '../domain/result';
import {
  confirmationRegistry, type ConfirmationPreview, type ConfirmationRegistry, type ReceiptLifetime,
} from './actionConfirmation';
import {
  prepareCreation, prepareMembership, prepareEdit, prepareFolderRemoval, prepareQuestionDelete,
  prepareFindingDelete, prepareChatResponse, prepareListRemoval, prepareConflict, previewDealDeletion,
  previewDraftBatch, prepareDraftAcceptance,
} from './confirmationPolicy';
import { actionParseFailure } from './action';
import { dispatchWindowDealRead, windowDealRead } from './actions/windowDealReads';
import { loadedDeal } from './actions/loadedDeal';
import { dispatchWindowDealOperation, windowDealOperation } from './actions/windowDealOperations';
import { prepareHostedQaImport } from './actions/qaImport';
import { checklistImportFix, checklistPreviewRegistry } from './actions/checklistImportHeld';
import { prepareHostedCloseSettled, prepareHostedUndoLastImport } from './actions/qaMaintenance';
import { CATALOG, describeCatalog, hostedEntry, hostedInput, type CallContext, type CatalogEntry } from './catalog';
import { admittedPolicy, hostedPolicy, windowActionEnvelope, type ReferenceSlot } from './catalogPolicy';
import { dispatchSetup } from './installCatalog';
import { EditDeal } from './commands/deals';
import { commandParseFailure } from './command';
import { resolveDealReference } from './dealReference';
import { previewDiscard, undoOperation } from './operationControls';
import {
  isCorrelatedQaImport, retainedQaImportInput, submitRetainedQaImport, type QaImportReopened, type QaKept,
} from './qaImport';
import { dispatchComposerSend, type ComposerSent } from './windowComposerSend';
import { dispatchConversationFiles } from './windowConversationAttachments';
import { dispatchWindowConversation } from './windowConversationIntents';
import { dispatchLateWindowCheckpoint, dispatchReplacementCheckpoint } from './lateWindowCheckpoint';
import { dispatchDraftCheckpoint } from './windowDraftCheckpoints';
import { dispatchWindowDiligence } from './windowDiligenceIntents';
import type { WindowUnresolvedOutcome } from './windowUnresolvedChoices';
import { folderAdmission, staleWindow } from './folderReplacement';
import { dispatchWindowRecord, windowRecordRequest } from './windowRecordRequests';
import { dispatchWindowStartup, windowStartupRequest } from './windowStartup';
import { attachIntake, hostedIntakeRequired, stageFirst, type TakeIntake } from './intakeFile';
import type { Store } from './store';

export type CatalogRequest = {
  name: string;
  input: unknown;
  submissionId?: string;
  base?: unknown;
  fileGrant?: string;
};
export type ActionOutcome =
  | { kind: 'command'; opId: string; unchanged?: boolean; navigate?: string }
  | { kind: 'action'; data: unknown }
  | { kind: 'canceled' }
  | { kind: 'reloadWindow' }
  | { kind: 'questionEditor'; actor: string }
  | { kind: 'qaImportRestore'; form: QaKept; message: string }
  | ComposerSent
  | WindowUnresolvedOutcome | import('./windowDraftAcceptance').WindowDraftRefusal
  | QaImportReopened | import('./windowCloseSettled').WindowCloseRefusal
  | import('./windowResponseMerge').WindowMergeOutcome
  | ConfirmationPreview;

// #1739: A syntactically valid value for sibling validation when lookup failed. It never reaches execution.
const validationDealId = 'd_00000000000000000000000000';

type InputEntry = { kind: CatalogEntry['kind']; name: string; input: z.ZodType };

function lookupRefusal(entry: InputEntry, input: unknown, slot: ReferenceSlot, refusal: Failure) {
  const parsed = entry.input.safeParse(input);
  if (!parsed.success) {
    return entry.kind === 'command' ? commandParseFailure(parsed.error) : actionParseFailure(parsed.error);
  }
  if (refusal.kind === 'invalid' && entry.kind === 'command') {
    return fail(invalid(refusal.message, { [slot]: refusal.message }));
  }
  return fail(refusal);
}

function adaptInput(
  store: Store, entry: InputEntry, raw: unknown, slot?: ReferenceSlot, hosted = false,
): Result<unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ok(raw);
  const input = raw as Record<string, unknown>;
  // #1739: The deal creation follow-up owns the flag that suppresses Undo.
  if (!hosted && entry.name === 'AddDealItems' && Object.hasOwn(input, 'fresh')) {
    const message = 'The creation flag is supplied by the deal creation follow-up';
    return fail(invalid(message, { fresh: message }));
  }
  // #1739: A caller's request cannot supply the observed deletion snapshot.
  if (!hosted && entry.name === 'DeleteDeal' && Object.hasOwn(input, 'seen')) {
    const message = 'The deletion snapshot is supplied by the host';
    return fail(invalid(message, { seen: message }));
  }
  const reference = slot ? input[slot] : undefined;
  if (!slot || typeof reference !== 'string') return ok(input);
  // #1739: ResolveConflict uses the literal empty deal ID for the firm list.
  if (entry.name === 'ResolveConflict' && reference === '') return ok(raw);
  const resolved = resolveDealReference(store.get(), reference);
  if (resolved.ok) return ok({ ...input, [slot]: resolved.value });
  return lookupRefusal(entry, { ...input, [slot]: validationDealId }, slot, resolved.error);
}

export function parseHostedRequest(store: Store, request: CatalogRequest) {
  return parseCatalogRequest(store, request, { mode: 'hosted' });
}

type CatalogMode = { mode: 'hosted' } | { mode: 'inProcess'; context: CallContext };

function parseCatalogRequest(store: Store, request: CatalogRequest, selection: CatalogMode) {
  const { name } = request;
  const hosted = selection.mode === 'hosted';
  const policy = hosted ? hostedPolicy(name) : admittedPolicy(name, selection.context.kind);
  const entry = hosted ? hostedEntry(name) : CATALOG.find((candidate) => candidate.name === name);
  if (!entry || !policy) return fail(notFound('Catalog entry not found', request.name));
  // #1739: Folder selection belongs to the separate file intake workflow.
  const creation = hosted && name === 'CreateDeal' ? { input: request.input } : undefined;
  if (creation && isFolderCreation(creation.input)) return fail(notFound('Catalog entry not found', name));
  const refused = catalogAdmission(store, entry, policy, hosted);
  if (refused) return refused;
  const input = creation ? creation.input : request.input;
  const parsed = parseCatalogInput(store, entry, input, policy.reference, hosted);
  return parsed.ok ? ok({ entry, policy, input: parsed.value, submissionId: request.submissionId }) : parsed;
}

function parseCatalogInput(
  store: Store, entry: Parameters<typeof hostedInput>[0], input: unknown, slot: ReferenceSlot | undefined,
  hosted: boolean,
) {
  const schema = hosted ? hostedInput(entry) : entry.input;
  const adapted = adaptInput(store, { ...entry, input: schema }, input, slot, hosted);
  if (!adapted.ok) return adapted;
  const parsed = schema.safeParse(adapted.value);
  if (!parsed.success) {
    return entry.kind === 'command' ? commandParseFailure(parsed.error) : actionParseFailure(parsed.error);
  }
  return ok(hosted ? structuredClone(parsed.data) : parsed.data);
}

function catalogAdmission(
  store: Store, entry: Pick<CatalogEntry, 'name' | 'kind'>, policy: { writeAction?: boolean }, hosted: boolean,
) {
  if (entry.kind === 'command' || policy.writeAction || entry.name === 'DiscardOperation') {
    const quiet = hosted && (entry.name === 'Retry' || entry.name === 'DiscardOperation');
    return store.commandAdmission(entry.name, { quiet });
  }
}

function isFolderCreation(input: unknown): boolean {
  const folders = (input as { folders?: unknown } | undefined)?.folders;
  return Array.isArray(folders) && folders.length > 0;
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

/** #1739: Keep existing in-process callers on their original schemas during migration. */
export async function dispatchCatalog(
  store: Store, request: CatalogRequest, context: CallContext,
): Promise<Result<ActionOutcome>> {
  const session = createCatalogSession(store, context, undefined, 'inProcess');
  try {
    return await session.dispatch(request);
  } finally {
    session.dispose();
  }
}

async function dispatchRetainedImport(
  store: Store, request: CatalogRequest, live: () => boolean,
): Promise<Result<ActionOutcome>> {
  const input = retainedQaImportInput.safeParse(request.input);
  if (!input.success) return actionParseFailure(input.error);
  const result = await submitRetainedQaImport(store, input.data, live);
  if (result.ok) return ok({ kind: 'action', data: null });
  return result.restore ? ok({ kind: 'qaImportRestore', form: result.restore, message: result.error.message }) : result;
}

const runNoticeInput = z.strictObject({ intentId: z.uuid() });
const dismissNoticeInput = z.strictObject({ noticeId: z.number().int().positive() });

// #1739: A window can act on its local notices through the same session.
async function dispatchNotice(
  store: Store, request: CatalogRequest, dispatch: (request: CatalogRequest) => Promise<Result<ActionOutcome>>,
  live: () => boolean,
): Promise<Result<ActionOutcome>> {
  if (request.name === 'DismissNotice') {
    const input = dismissNoticeInput.safeParse(request.input);
    if (!input.success) return actionParseFailure(input.error);
    const dismissed = store.dismissToast(input.data.noticeId);
    return dismissed.ok ? ok({ kind: 'action', data: null }) : dismissed;
  }
  const input = runNoticeInput.safeParse(request.input);
  if (!input.success) return actionParseFailure(input.error);
  return store.runNotice(input.data.intentId, (opId) => dispatch({ name: 'Retry', input: { opId } }), live);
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
  if (request.name !== 'AttachSelectedFile') Object.assign(input, { path: file.value.name });
  attachIntake(input, file.value);
  return parsed;
}

/** #1739: Desktop peers keep a catalog session each; the outside peers of a folder runtime share one. */
export function createCatalogSession(
  store: Store, context: CallContext, signal?: AbortSignal, mode: 'hosted' | 'inProcess' = 'hosted',
  receipts?: ReceiptLifetime,
) {
  const isWindow = context.kind === 'desktop' && context.window;
  const refusal = () => isWindow ? folderAdmission(store) : undefined;
  const confirmations = confirmationRegistry(signal, () => !refusal(), receipts);
  let disposed = false;
  const live = () => confirmations.live() && !store.quiescing;
  const admitted = mode === 'inProcess' ? confirmations.live : live;
  // #1739: Checkpoint local drafts even after a replacement has retired folder admission.
  function localExit(request: CatalogRequest) {
    if (isWindow && !disposed && !signal?.aborted) return dispatchLocalExit(store, request);
  }
  // #1739: A late durable draft checkpoint still reaches the keeper after its window closed or the Store is quiescing.
  function lateCheckpoint(request: CatalogRequest) {
    if (!isWindow || mode !== 'hosted') return undefined;
    if (refusal()) return dispatchReplacementCheckpoint(store, request);
    if (!live()) return dispatchLateWindowCheckpoint(store, request);
  }
  const cleanup = new Set<() => void>();
  const checklists = checklistPreviewRegistry(live);
  cleanup.add(checklists.dispose);
  function dispose() {
    if (disposed) return;
    disposed = true;
    confirmations.dispose();
    for (const stop of cleanup) stop();
    cleanup.clear();
    signal?.removeEventListener('abort', dispose);
  }
  signal?.addEventListener('abort', dispose, { once: true });
  // #1739: The owning Store drains an admitted answer even after its window closes.
  function drainedProposal(request: CatalogRequest) {
    if (isWindow && mode === 'hosted' && request.name === 'KeepSuggestionProposal') {
      const envelope = windowActionEnvelope.safeParse(request);
      if (!envelope.success) return actionParseFailure(envelope.error);
      return keepSuggestionProposal('window', store, request.input);
    }
  }
  // #1739: A request may carry its connection's signal, for a session shared by several outside connections.
  async function dispatch(
    request: CatalogRequest, takeIntake?: TakeIntake, connection?: AbortSignal,
  ): Promise<Result<ActionOutcome>> {
    const exit = drainedProposal(request) ?? localExit(request) ?? lateCheckpoint(request);
    if (exit) return exit;
    const refused = refusal();
    if (refused) return refused;
    if (!admitted() || connection?.aborted) return staleWindow();
    if (mode === 'inProcess') return dispatchInProcess(store, request, context);
    if (isWindow) {
      return dispatchWindowAction(store, request, dispatch, confirmations, live, context, cleanup);
    }
    const parsed = parsePeerRequest(store, request, takeIntake);
    if (!parsed.ok) return checklistImportFix(request.name, parsed);
    const owned = ownedBy(confirmations, connection);
    try {
      return await dispatchPublicRequest(store, parsed, request.name, owned.registry, context, checklists);
    } finally {
      owned.release();
    }
  }

  return {
    describe: () => describeCatalog(context.kind, mode),
    dispatch, dispose, hasReceipt: confirmations.hasReceipt,
    confirm: async (receipt: string, answer: unknown) => refusal() ?? confirmations.confirm(receipt, answer),
  };
}

async function dispatchPublicRequest(
  store: Store, parsed: ReturnType<typeof parseHostedRequest>, name: string, confirmations: ConfirmationRegistry,
  context: CallContext, held: ReturnType<typeof checklistPreviewRegistry>,
): Promise<Result<ActionOutcome>> {
  if (!parsed.ok) return checklistImportFix(name, parsed);
  const running = held.dispatch(store, parsed.value) ?? runHostedRequest(store, parsed.value, confirmations, context);
  return checklistImportFix(name, await running);
}

function dispatchInProcess(store: Store, request: CatalogRequest, context: CallContext) {
  const parsed = parseCatalogRequest(store, request, { mode: 'inProcess', context });
  return parsed.ok ? executeHostedRequest(store, parsed.value) : parsed;
}

type WindowSession = {
  store: Store;
  confirmations: ConfirmationRegistry;
  live: () => boolean;
  cleanup: Set<() => void>;
  dispatch: (request: CatalogRequest) => Promise<Result<ActionOutcome>>;
};

function windowRoute<Schema extends z.ZodType>(
  names: readonly string[], schema: Schema,
  run: (session: WindowSession, input: z.output<Schema>) => Promise<Result<ActionOutcome>>,
  invalid = actionParseFailure,
) {
  return {
    names,
    dispatch(session: WindowSession, request: CatalogRequest) {
      const parsed = schema.safeParse(request);
      return parsed.success ? run(session, parsed.data) : invalid(parsed.error);
    },
  };
}

function entryNames(schema: { options: readonly { shape: { name: { value: string } } }[] }) {
  return schema.options.map(({ shape }) => shape.name.value);
}

/**
 * Built on first use, not at load: the schemas it names come from modules that reach this one through the window
 * catalog, so building it at load depends on the order those modules are first imported.
 */
let builtWindowRoutes: ReturnType<typeof buildWindowRoutes> | undefined;
const windowRoutes = () => (builtWindowRoutes ??= buildWindowRoutes());

function buildWindowRoutes() {
  return [
    windowRoute(windowStartupRequest.shape.name.options, windowStartupRequest, (session, input) => {
      const { store, cleanup, live, dispatch } = session;
      return dispatchWindowStartup(store, input, (stop) => cleanup.add(stop), live, dispatch);
    }),
    windowRoute(entryNames(windowRecordRequest), windowRecordRequest, ({ store, confirmations, live }, input) =>
      dispatchWindowRecord(store, input, confirmations, live), commandParseFailure),
    windowRoute(entryNames(windowDealOperation), windowDealOperation, ({ store, live }, input) =>
      dispatchWindowDealOperation(store, input, live)),
    windowRoute(entryNames(windowDealRead), windowDealRead, ({ store, live }, input) =>
      dispatchWindowDealRead(store, input, live)),
  ];
}

async function dispatchWindowAction(
  store: Store, request: CatalogRequest, dispatch: (request: CatalogRequest) => Promise<Result<ActionOutcome>>,
  confirmations: ConfirmationRegistry, live: () => boolean, context: CallContext, cleanup: Set<() => void>,
): Promise<Result<ActionOutcome>> {
  const route = windowRoutes().find(({ names }) => names.includes(request.name));
  if (route) return route.dispatch({ store, confirmations, live, cleanup, dispatch }, request);
  const envelope = windowActionEnvelope.safeParse(request);
  if (!envelope.success) return actionParseFailure(envelope.error);
  const lifecycle = dispatchLifecycle('window', store, request);
  if (lifecycle) return lifecycle;
  const setup = dispatchSetup('window', { services: store.services, store, dispatch }, request);
  if (setup) return setup;
  const preferences = dispatchPreferences(store, request);
  if (preferences) return preferences;
  if (request.name === 'RunNotice' || request.name === 'DismissNotice') {
    return dispatchNotice(store, request, dispatch, live);
  }
  if (request.name === 'SubmitRetainedQaImport') return dispatchRetainedImport(store, request, live);
  if (request.name === 'SubmitConversation') return dispatchComposerSend(store, request, live);
  if (request.name === 'AttachConversationFiles') return dispatchConversationFiles(store, request, live);
  const windowOutcome = dispatchDraftCheckpoint(store, request) ?? dispatchWindowDiligence(store, request, live)
    ?? dispatchWindowConversation(store, request, live);
  if (windowOutcome) return windowOutcome;
  if (!['Retry', 'Undo', 'DiscardOperation', 'CheckSuggestion', 'DismissSuggestion'].includes(request.name)) {
    return fail(notFound('Catalog entry not found', request.name));
  }
  const parsed = parseHostedRequest(store, request);
  return parsed.ok ? runHostedRequest(store, parsed.value, confirmations, context) : parsed;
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
  store: Store, request: ParsedRequest, confirmations: ConfirmationRegistry, context: CallContext,
): Promise<Result<ActionOutcome>> {
  const { entry, input, submissionId } = request;
  if (entry.name === 'Retry') return retryOperation(store, input as { opId: string }, confirmations, context);
  if (entry.name === 'Undo') {
    return undoOperation(store, input as { opId: string }, confirmations.live, submissionId);
  }
  if (entry.name === 'DiscardOperation') return previewDiscard(store, (input as { opId: string }).opId, confirmations);
  if (entry.name === 'DeleteDeal') {
    return previewDealDeletion(store, (input as { dealId: string }).dealId, confirmations, submissionId);
  }
  if (entry.confirms || entry.name === 'ResolveConflict') return guardHostedRequest(store, request, confirmations);
  return executeHostedRequest(store, request);
}

async function retryOperation(
  store: Store, { opId }: { opId: string }, confirmations: ConfirmationRegistry, context: CallContext,
): Promise<Result<ActionOutcome>> {
  const result = await store.retryOp(opId, { quietRefusal: () => true }, (operation) => {
    if (!confirmations.live()) return fail(notFound('Catalog session is no longer available'));
    if (context.kind === 'outside' && !hostedPolicy(operation.command) && !isCorrelatedQaImport(operation)) {
      return fail(notFound('Catalog entry not found', operation.command));
    }
  });
  if (!result.ok) return result;
  const { reopened, ...command } = result.value;
  return ok(reopened ?? { kind: 'command', ...command });
}

async function guardHostedRequest(
  store: Store, request: ParsedRequest, confirmations: ConfirmationRegistry,
): Promise<Result<ActionOutcome>> {
  const { entry, policy, input, submissionId } = request;
  const actor = store.get().user?.name;
  if (policy.loadRecords || entry.name === 'DraftAll') {
    const load = recordsLoader(policy.loadRecords);
    const ready = await load(store, input as Parameters<typeof prepareChecklistEdit>[1]);
    if (!ready.ok) return ready;
  }
  if (!confirmations.live()) return fail(notFound('Catalog session is no longer available'));
  if (!samePerson(store.get().user?.name, actor)) return fail({ kind: 'conflict', message: 'Sign-in changed' });
  const refused = store.commandAdmission(entry.name);
  if (refused) return refused;
  if (entry.name === 'DraftAll') return previewDraftBatch(store, (input as { dealId: string }).dealId, confirmations);
  const handler = guardedWorkflows.get(entry.name);
  if (!handler) return fail(notFound('Catalog entry not found', entry.name));
  const prepared = await handler(store, input, submissionId);
  if (!prepared.ok) return prepared;
  if (!confirmations.live()) return fail(notFound('Catalog session is no longer available'));
  if (!samePerson(store.get().user?.name, actor)) return fail({ kind: 'conflict', message: 'Sign-in changed' });
  const { confirms, affected, impact, run } = prepared.value;
  if (!confirms) return run();
  // #1773: Changing accepted matches prepares a fresh receipt for this deal.
  const replace = entry.name === 'ApplyQaImport' ? `ApplyQaImport:${(input as { dealId: string }).dealId}` : undefined;
  return confirmations.publish('approve', affected, run, impact, undefined, replace);
}

async function executeHostedRequest(store: Store, { entry, policy, input, submissionId }: ParsedRequest) {
  if (entry.kind === 'action' && 'runParsed' in entry) {
    const result = await entry.runParsed(store, input, 'hosted');
    return result.ok ? ok({ kind: 'action' as const, data: result.value }) : result;
  }
  if (entry.kind !== 'command') return fail(notFound('Catalog entry not found'));
  const prepare = recordsLoader(policy.loadRecords);
  const result = await store.dispatchParsed(entry, input, { submissionId }, policy.loadRecords
    ? (input) => prepare(store, input)
    : undefined);
  return result.ok ? ok({ kind: 'command' as const, ...result.value }) : result;
}

const guardedWorkflows = new Map<string, (
  store: Store, input: any, submissionId?: string,
) => ReturnType<typeof prepareMembership> | Promise<ReturnType<typeof prepareMembership>>>([
  ['CreateDeal', prepareCreation],
  ['SetDealMember', prepareMembership],
  ['EditDeal', prepareEdit],
  ['RemoveFolder', prepareFolderRemoval],
  ['DeleteQuestion', prepareQuestionDelete],
  ['DeleteFinding', prepareFindingDelete],
  ['UseAsResponse', prepareChatResponse],
  ['RemoveIssuesList', prepareListRemoval],
  ['ResolveConflict', prepareConflict],
  ['AcceptDraft', prepareDraftAcceptance],
  ['ApplyQaImport', prepareHostedQaImport],
  ['CloseSettledQuestions', prepareHostedCloseSettled],
  ['UndoLastImport', prepareHostedUndoLastImport],
]);
