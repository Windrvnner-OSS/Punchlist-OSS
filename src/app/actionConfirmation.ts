import { runStoppableResult } from '../backend/stopped';
import { samePerson } from '../domain/names';
import { sameConfirmationValue } from './confirmationValues';
import { z } from 'zod';
import { fail, invalid, notFound, ok, type Result } from '../domain/result';
import { noted } from '../ports/errorNotes';
import type { AffectedRecord } from './confirmationPolicy';
import type { Command, Plan } from './command';
import { bucketOf } from './recordBuckets';
import { storedConflict, type State } from './state';
import type { Store } from './store';
import type { ActionOutcome } from './dispatchCatalog';

export type ConfirmationPreview = {
  kind: 'confirmation';
  receipt: string;
  stage: 'approve' | 'typeDealName' | 'deleteFinal';
  affected: AffectedRecord[];
  impact?: unknown;
};

export const ConfirmationAnswer = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('approve') }),
  z.strictObject({ kind: z.literal('cancel') }),
  z.strictObject({ kind: z.literal('typeName'), name: z.string() }),
]);
export type ConfirmationAnswer = z.infer<typeof ConfirmationAnswer>;

type Continuation = {
  /** When the receipt was issued, by the registry's clock. */
  at: number;
  stage: ConfirmationPreview['stage'];
  replaceKey?: string;
  perform(): Promise<Result<ActionOutcome>>;
  check?(answer: ConfirmationAnswer): Result<void>;
};

const missingReceipt = () => fail(notFound('Confirmation is no longer available'));

export interface ReceiptLifetime {
  /** How long a receipt can be approved after it is issued; with none it lasts until the registry ends. */
  lifetimeMs?: number;
  now?: () => number;
}

// #1739: A registry keeps its receipts until it ends. One shared by the outside peers of a folder runtime also lets
// a receipt expire, so a later run of the command-line program can approve what an earlier run described.
export function confirmationRegistry(
  signal?: AbortSignal, available: () => boolean = () => true,
  // elapsed time is read from a monotonic clock, so a wall-clock change cannot extend a receipt
  { lifetimeMs, now = () => performance.now() }: ReceiptLifetime = {},
) {
  const pending = new Map<string, Continuation>();
  const expired = ({ at }: Continuation) => lifetimeMs !== undefined && now() - at > lifetimeMs;
  const dropExpired = () => {
    for (const [receipt, continuation] of pending) if (expired(continuation)) pending.delete(receipt);
  };
  let disposed = false;
  const live = () => !disposed && !signal?.aborted && available();
  function dispose() {
    disposed = true;
    pending.clear();
    signal?.removeEventListener('abort', dispose);
  }
  signal?.addEventListener('abort', dispose, { once: true });

  function publish(
    stage: ConfirmationPreview['stage'], affected: AffectedRecord[], perform: Continuation['perform'], impact?: unknown,
    check?: Continuation['check'], replaceKey?: string,
  ): Result<ConfirmationPreview> {
    if (!live()) return missingReceipt();
    dropExpired();
    const receipt = globalThis.crypto.randomUUID();
    // #1773: A fresh import confirmation supersedes the one this peer had for the deal.
    for (const [old, continuation] of pending) {
      if (replaceKey !== undefined && continuation.replaceKey === replaceKey) pending.delete(old);
    }
    pending.set(receipt, { at: now(), stage, perform, check, replaceKey });
    return ok(structuredClone<ConfirmationPreview>({ kind: 'confirmation', receipt, stage, affected, impact }));
  }

  async function confirm(receipt: string, rawAnswer: unknown): Promise<Result<ActionOutcome>> {
    dropExpired();
    const continuation = live() ? pending.get(receipt) : undefined;
    if (!continuation) return missingReceipt();
    const parsed = ConfirmationAnswer.safeParse(rawAnswer);
    if (!parsed.success) return fail(invalid('Invalid confirmation answer'));
    const answer = parsed.data;
    if (answer.kind === 'cancel') {
      pending.delete(receipt);
      return ok({ kind: 'canceled' });
    }
    const expected = continuation.stage === 'typeDealName' ? 'typeName' : 'approve';
    if (answer.kind !== expected) return fail(invalid('That answer does not match this confirmation stage'));
    const checked = continuation.check?.(answer);
    if (checked && !checked.ok) return checked;
    pending.delete(receipt);
    return continuation.perform();
  }

  const hasReceipt = (receipt: string) => {
    dropExpired();
    return live() && pending.has(receipt);
  };
  return { live, publish, confirm, hasReceipt, size: () => pending.size, dispose };
}

/**
 * The registry for a workflow whose approved run makes model calls (#2009). Each receipt it publishes runs under the
 * stop scope of the request that approves it, so closing that connection or stopping the host ends the calls. The
 * request that only previewed the work is not the one that can stop it.
 */
export const stoppableReceipts = (registry: ConfirmationRegistry): ConfirmationRegistry => ({
  ...registry,
  publish: (stage, affected, perform, ...rest) =>
    registry.publish(stage, affected, () => runStoppableResult(perform), ...rest),
});

export type Observation = {
  affected: AffectedRecord[];
  expects?: Plan['expects'];
  expectsMembers?: Plan['expectsMembers'];
  impact?: unknown;
  tombstoneRevisions?: ReadonlyMap<string, number>;
};

export type GuardedOptions = Pick<
  import('./store').ExecuteOptions, 'over' | 'quiet' | 'idempotencyKey' | 'retryApproved'
> & { base?: number };

type GuardedRequest<I> = {
  options?: GuardedOptions;
  command: Command<I, any>;
  input: I;
  observe(state: State): Result<Observation>;
  shouldConfirm(observed: Observation, plan: Plan): boolean;
  impact?(plan: Plan, observation: Observation): unknown;
  affected?(observation: Observation, plan: Plan): AffectedRecord[];
  submissionId?: string;
  hostedRequest?: unknown;
  staleMessage?: string | ((state: State, changedIds: string[]) => string);
};

function writeSet(plan: Plan) {
  return {
    upserts: plan.upserts.map(({ kind, record, expectedRev, resolves }) =>
      ({ kind, id: record.id, expectedRev, resolves })),
    removes: plan.removes,
    expects: plan.expects,
    expectsMembers: plan.expectsMembers,
  };
}

// #1739: Conflict choice can rewrite a kept deletion note. Bind its actual journal-independent revision.
function guardTombstones(plan: Plan, revisions: ReadonlyMap<string, number> | undefined): Plan {
  if (!revisions) return plan;
  return {
    ...plan,
    upserts: plan.upserts.map((write) => write.kind === 'tombstone' && write.expectedRev === 'any'
      ? { ...write, expectedRev: revisions.get(write.record.id) ?? null } : write),
    removes: plan.removes?.map((remove) => remove.kind === 'tombstone' && remove.rev === null
      ? { ...remove, rev: revisions.get(remove.id) ?? 0 } : remove),
  };
}

function withObservedReads(plan: Plan, observation: Observation): Plan {
  const writes = new Set([
    ...plan.upserts.map(({ kind, record }) => `${kind}/${record.id}`),
    ...(plan.removes ?? []).map(({ kind, id }) => `${kind}/${id}`),
  ]);
  const expects = new Map<string, NonNullable<Plan['expects']>[number]>();
  for (const dependency of [...observation.expects ?? [], ...plan.expects ?? []]) {
    const key = `${dependency.kind}/${dependency.id}`;
    if (!writes.has(key)) expects.set(key, dependency);
  }
  const membership = [observation.expectsMembers ?? [], plan.expectsMembers ?? []].flat();
  return {
    ...guardTombstones(plan, observation.tombstoneRevisions),
    expects: [...expects.values()],
    expectsMembers: membership.length ? membership : undefined,
  };
}

type Base = Pick<AffectedRecord, 'kind' | 'id' | 'rev'>;

function observedBases(observation: Observation, plan?: Plan): Base[] {
  return [
    ...(observation.expects ?? []),
    ...observation.affected,
    ...(plan?.upserts ?? []).flatMap(({ kind, record, expectedRev }) =>
      expectedRev === 'any' ? [] : [{ kind, id: record.id, rev: expectedRev }]),
    ...(plan?.removes ?? []).map(({ kind, id, rev }) => ({ kind, id, rev })),
  ];
}

function currentRecord(state: State, { kind, id }: Base): { rev?: number } | undefined {
  return bucketOf(state, kind)?.[id];
}

function observedConflict(
  state: State, before: Observation, plan?: Plan, after?: Observation,
  describe: GuardedRequest<unknown>['staleMessage'] = 'Records changed since this request was prepared',
) {
  const bases = observedBases(before, plan);
  const changed = bases.filter((record) => (currentRecord(state, record)?.rev ?? 0) !== (record.rev ?? 0));
  const message = typeof describe === 'function'
    ? describe(state, changed.filter(({ kind }) => bucketOf(state, kind) !== null).map(({ id }) => id))
    : describe;
  const base = changed[0]
    ?? after?.affected.find(({ id }) => !bases.some((record) => record.id === id))
    ?? before.affected[0];
  if (!base) return fail({ kind: 'conflict', message });
  const current = currentRecord(state, base);
  const conflict = state.conflicts[base.id];
  return fail({
    kind: 'conflict', message, recordId: base.id, expected: base.rev ?? undefined, actual: current?.rev,
    current: structuredClone(current ?? null),
    versionConflict: conflict ? structuredClone(storedConflict(conflict)) : undefined,
  });
}

// #1739: Allocate IDs once, then compare the same plan inside the Store queue before journaling.
export function prepareGuardedCommand<I>(store: Store, request: GuardedRequest<I>) {
  const { command, input, observe, shouldConfirm, submissionId } = request;
  const state = store.get();
  const actor = state.user?.name;
  const observation = observe(state);
  if (!observation.ok) return observation;
  const observed = structuredClone(observation.value);
  const context = store.planContext('');
  const ids: string[] = [];
  const preview = command.plan(state, input, {
    ...context, ids: { next(prefix) {
      const id = context.ids.next(prefix);
      ids.push(id);
      return id;
    } },
  });
  if (!preview.ok) return preview;
  const targets = new Set(targetsOf(state, command, input, preview.value, observed));
  const guarded: typeof command = {
    ...command,
    targets: () => [...targets],
    plan(current, canonical, actual) {
      const refused = store.commandAdmission(command.name, { quiet: true });
      if (refused) return refused;
      if (!samePerson(current.user?.name, actor)) return fail({ kind: 'conflict', message: 'Sign-in changed' });
      const latest = observe(current);
      if (!latest.ok) noted(latest.error, `rechecking approval for ${command.name}`);
      if (!latest.ok || !sameConfirmationValue(latest.value, observed)) {
        return observedConflict(
          current, observed, preview.value, latest.ok ? latest.value : undefined, request.staleMessage,
        );
      }
      let next = 0;
      const planned = command.plan(current, canonical, {
        ...actual, ids: { next: (prefix) => ids[next++] ?? actual.ids.next(prefix) },
      });
      if (!planned.ok) return planned;
      const keys = targetsOf(current, command, canonical, planned.value, latest.value);
      if (!matchesWriteSet(preview.value, planned.value, targets, keys)) {
        return observedConflict(current, observed, preview.value, undefined, request.staleMessage);
      }
      return ok(withObservedReads(planned.value, observed));
    },
  };
  const confirms = shouldConfirm(observed, preview.value);
  const retryApproved = confirms && request.options?.retryApproved;
  return ok({
    affected: request.affected?.(observed, preview.value) ?? observed.affected,
    impact: request.impact?.(preview.value, observed) ?? observed.impact,
    confirms,
    validate: () => guarded.plan(store.get(), input, context),
    async run(): Promise<Result<ActionOutcome>> {
      const result = await store.dispatchParsed(guarded, input, {
        ...request.options, submissionId,
        ...(confirms ? {
          noRetry: !retryApproved, hostedRequest: retryApproved ? input : request.hostedRequest ?? input,
        } : {}),
      });
      return result.ok ? ok({ kind: 'command', ...result.value }) : result;
    },
  });
}

function matchesWriteSet(before: Plan, after: Plan, reserved: Set<string>, keys: string[]): boolean {
  return keys.every((key) => reserved.has(key)) && sameConfirmationValue(writeSet(before), writeSet(after));
}

function targetsOf<I>(
  state: State, command: Command<I, any>, input: I, plan: Plan, observation: Observation,
): string[] {
  return [
    ...command.targets(state, input),
    ...plan.upserts.map(({ record }) => record.id),
    ...(plan.removes ?? []).map(({ id }) => id),
    ...(observation.expects ?? []).map(({ id }) => id),
    ...(plan.expects ?? []).map(({ id }) => id),
  ];
}

export type ConfirmationRegistry = ReturnType<typeof confirmationRegistry>;
