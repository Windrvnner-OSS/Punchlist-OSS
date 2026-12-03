import { fail, invalid, notFound, ok, type Failure, type Result } from '../domain/result';
import { actionParseFailure } from './action';
import { loadedDeal } from './actions/loadedDeal';
import { CATALOG, type CallContext, type CatalogEntry } from './catalog';
import { admittedPolicy, type ReferenceSlot } from './catalogPolicy';
import { EditDeal } from './commands/deals';
import { commandParseFailure } from './command';
import { resolveDealReference } from './dealReference';
import type { Store } from './store';

export type CatalogRequest = { name: string; input: unknown; submissionId?: string };
export type ActionOutcome =
  | { kind: 'command'; opId: string; unchanged?: boolean }
  | { kind: 'action'; data: unknown };

// #1739: A syntactically valid value for sibling validation when lookup failed. It never reaches execution.
const validationDealId = 'd_00000000000000000000000000';

function lookupRefusal(entry: CatalogEntry, input: unknown, slot: ReferenceSlot, refusal: Failure) {
  const parsed = entry.input.safeParse(input);
  if (!parsed.success) {
    return entry.kind === 'command' ? commandParseFailure(parsed.error) : actionParseFailure(parsed.error);
  }
  if (refusal.kind === 'invalid' && entry.kind === 'command') {
    return fail(invalid(refusal.message, { [slot]: refusal.message }));
  }
  return fail(refusal);
}

function adaptInput(store: Store, entry: CatalogEntry, raw: unknown, slot?: ReferenceSlot): Result<unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ok(raw);
  const input = raw as Record<string, unknown>;
  // #1739: The deal creation follow-up owns the flag that suppresses Undo.
  if (entry.name === 'AddDealItems' && Object.hasOwn(input, 'fresh')) {
    const message = 'The creation flag is supplied by the deal creation follow-up';
    return fail(invalid(message, { fresh: message }));
  }
  // #1739: A caller's request cannot supply the observed deletion snapshot.
  if (entry.name === 'DeleteDeal' && Object.hasOwn(input, 'seen')) {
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
  const prepare = policy.loadRecords === 'checklistEdit' ? prepareChecklistEdit : prepareRecords;
  const outcome = await store.dispatch(entry, input.value, { submissionId: request.submissionId }, policy.loadRecords
    ? (input) => prepare(store, input)
    : undefined);
  return outcome.ok ? ok({ kind: 'command', ...outcome.value }) : outcome;
}
