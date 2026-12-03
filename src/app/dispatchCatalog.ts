import type { z } from 'zod';
import { fail, invalid, notFound, ok, type Failure, type Result } from '../domain/result';
import { confirmationRegistry, type ConfirmationPreview, type ConfirmationRegistry } from './actionConfirmation';
import {
  prepareCreation, prepareMembership, prepareEdit, prepareFolderRemoval, prepareQuestionDelete,
  prepareFindingDelete, prepareChatResponse, prepareListRemoval, prepareConflict, previewDealDeletion,
  previewDraftBatch, prepareDraftAcceptance,
} from './confirmationPolicy';
import { actionParseFailure } from './action';
import { loadedDeal } from './actions/loadedDeal';
import { CATALOG, describeCatalog, hostedEntry, hostedInput, type CallContext, type CatalogEntry } from './catalog';
import { admittedPolicy, hostedPolicy, type ReferenceSlot } from './catalogPolicy';
import { EditDeal } from './commands/deals';
import { commandParseFailure } from './command';
import { resolveDealReference } from './dealReference';
import { previewDiscard, undoOperation } from './operationControls';
import type { Store } from './store';

export type CatalogRequest = { name: string; input: unknown; submissionId?: string };
export type ActionOutcome =
  | { kind: 'command'; opId: string; unchanged?: boolean }
  | { kind: 'action'; data: unknown }
  | { kind: 'canceled' }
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
  const entry = hostedEntry(request.name);
  const policy = hostedPolicy(request.name);
  if (!entry || !policy) return fail(notFound('Catalog entry not found', request.name));
  // #1739: Folder selection belongs to the separate file intake workflow.
  const creation = entry.name === 'CreateDeal' ? { input: request.input } : undefined;
  if (creation && isFolderCreation(creation.input)) {
    return fail(notFound('Catalog entry not found', request.name));
  }
  if (entry.kind === 'command' || policy.writeAction || entry.name === 'DiscardOperation') {
    const refused = store.commandAdmission(entry.name);
    if (refused) return refused;
  }
  const input = creation ? creation.input : request.input;
  const schema = hostedInput(entry);
  const adapted = adaptInput(store, { ...entry, input: schema }, input, policy.reference, true);
  if (!adapted.ok) return adapted;
  const parsed = schema.safeParse(adapted.value);
  if (!parsed.success) {
    return entry.kind === 'command' ? commandParseFailure(parsed.error) : actionParseFailure(parsed.error);
  }
  return ok({ entry, policy, input: structuredClone(parsed.data), submissionId: request.submissionId });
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

/** #1739: The context comes from the host. Submission identity travels separately from schema input. */
export async function dispatchCatalog(
  store: Store, request: CatalogRequest, context: CallContext,
): Promise<Result<ActionOutcome>> {
  const { name } = request;
  const policy = admittedPolicy(name, context.kind);
  const entry = policy && CATALOG.find((candidate) => candidate.name === name);
  if (!policy || !entry) return fail(notFound('Catalog entry not found', name));
  if (entry.kind === 'command' || policy.writeAction) {
    const refused = store.commandAdmission(name);
    if (refused) return refused;
  }
  const input = adaptInput(store, entry, request.input, policy.reference);
  if (!input.ok) return input;
  if (entry.kind === 'action') {
    const outcome = await entry.run(store, input.value, 'hosted');
    return outcome.ok ? ok({ kind: 'action', data: outcome.value }) : outcome;
  }
  const prepare = recordsLoader(policy.loadRecords);
  const outcome = await store.dispatch(entry, input.value, { submissionId: request.submissionId }, policy.loadRecords
    ? (input) => prepare(store, input)
    : undefined);
  return outcome.ok ? ok({ kind: 'command', ...outcome.value }) : outcome;
}

/** #1739: Both hosted transports keep a catalog session for each peer on its current Store. */
export function createCatalogSession(store: Store, context: CallContext, signal?: AbortSignal) {
  const confirmations = confirmationRegistry(signal);
  async function dispatch(request: CatalogRequest): Promise<Result<ActionOutcome>> {
    if (!confirmations.live()) return fail(notFound('Catalog session is no longer available'));
    const parsed = parseHostedRequest(store, request);
    if (!parsed.ok) return parsed;
    return runHostedRequest(store, parsed.value, confirmations);
  }

  return {
    describe: () => describeCatalog(context.kind),
    dispatch, confirm: confirmations.confirm, dispose: confirmations.dispose,
  };
}

type ParsedRequest = Extract<ReturnType<typeof parseHostedRequest>, { ok: true }>['value'];

function runHostedRequest(
  store: Store, request: ParsedRequest, confirmations: ConfirmationRegistry,
): Promise<Result<ActionOutcome>> {
  const { entry, input, submissionId } = request;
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
  if (store.get().user?.name !== actor) return fail({ kind: 'conflict', message: 'Sign-in changed' });
  const refused = store.commandAdmission(entry.name);
  if (refused) return refused;
  if (entry.name === 'DraftAll') return previewDraftBatch(store, (input as { dealId: string }).dealId, confirmations);
  const handler = guardedWorkflows.get(entry.name);
  if (!handler) return fail(notFound('Catalog entry not found', entry.name));
  const prepared = await handler(store, input, submissionId);
  if (!prepared.ok) return prepared;
  if (!confirmations.live()) return fail(notFound('Catalog session is no longer available'));
  if (store.get().user?.name !== actor) return fail({ kind: 'conflict', message: 'Sign-in changed' });
  const { confirms, affected, impact, run } = prepared.value;
  if (!confirms) return run();
  return confirmations.publish('approve', affected, run, impact);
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
]);
