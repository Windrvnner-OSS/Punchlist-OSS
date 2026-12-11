import { z } from 'zod';
import { commandLabel } from '../commandLabels';
import { define, type Plan, type PlanCtx } from '../command';
import { OpId, Question, type Operation } from '../../domain/model';
import { fingerprint } from '../../domain/versions';
import { ok, fail, notFound, rejected, type Failure, type Result } from '../../domain/result';
import type { State } from '../state';
import { bucketOf } from '../recordBuckets';

/**
 * The records an action wrote that are no longer as it left them, by `kind/id`: changed, gone, or back (a tombstone shares
 * its record's id, so each is read in its own kind). Null when one is of a kind this build does not keep, so it cannot tell.
 */
export function changedSince(state: Parameters<typeof bucketOf>[0], results: NonNullable<Operation['results']>): string[] | null {
  const moved: string[] = [];
  for (const [key, was] of Object.entries(results)) {
    const cut = key.indexOf('/'); const kind = key.slice(0, cut); const id = key.slice(cut + 1);
    const bucket = bucketOf(state, kind);
    if (!bucket) return null;
    const cur = bucket[id];
    const same = was === null ? !cur : !!cur && (was.rev === undefined || cur.rev === undefined || cur.rev === was.rev) && (was.at === undefined || (kind === 'tombstone' ? cur.at : cur.updatedAt) === was.at) && (was.sig === undefined || fingerprint(cur) === was.sig);
    if (!same) moved.push(key);
  }
  return moved;
}

/**
 * Undo is an ordinary operation that runs the inverse recorded by the
 * original one. It refuses when any target has moved on since (someone else
 * changed it), so an undo never clobbers newer work. The Store passes its
 * commands in the plan context.
 */
export const Undo = define({
  name: 'Undo',
  description: 'Take back an action by running the inverse it recorded, refused if its records changed since',
  confirms: false,
  input: z.object({ opId: OpId.describe('The id of the action to take back') }),
  targets: (s, i) => s.ops[i.opId]?.targets ?? [],
  plan(state, input, ctx): Result<Plan> {
    const op = state.ops[input.opId];
    return planUndo(state, op, ctx);
  },
});

const questionNumber = Question.pick({ n: true });

// #560: A workbook update names deleted questions by their retained number, too.
function deletedLogQuestionName(state: State, id: string): string | undefined {
  const snapshot = questionNumber.safeParse(state.tombstones[id]?.snapshot);
  if (snapshot.success) return `Q${snapshot.data.n}`;
}

function undoRecordName(state: State, id: string, command: string): string | undefined {
  const question = state.questions[id];
  if (question) return `Q${question.n}`;
  if (command === 'TakeFromQaLog' && state.tombstones[id]?.kind === 'question') {
    return deletedLogQuestionName(state, id);
  }
  return state.findings[id]?.title || state.deals[id]?.name || state.tombstones[id]?.title
    || state.items[id]?.text || state.firmList[id]?.name;
}

// #560: Refused Undo names the action without attributing the change to an actor.
export function undoRefusal(command: string, reason: string, input?: unknown, recordId?: string) {
  const message = `Not undone: “${commandLabel(command, input)}” still stands because ${reason}.`;
  return { kind: 'rejected' as const, message, ...(recordId !== undefined && { recordId }) };
}

type UndoAction = Pick<Operation, 'command' | 'input' | 'dealId'>;

export function undoChangeMessage(state: State, op: UndoAction, ids: string[]) {
  // A record and its tombstone can both have changed, but they represent one affected record.
  const records = [...new Set(ids)];
  const dealName = op.dealId ? state.deals[op.dealId]?.name || state.tombstones[op.dealId]?.title : undefined;
  const named = records.map((id) => undoRecordName(state, id, op.command))
    .filter((name): name is string => Boolean(name)).slice(0, 3);
  const remaining = records.length - named.length;
  const more = remaining ? ` and ${remaining} more` : '';
  const scope = dealName ? ` in “${dealName}”` : '';
  const unnamed = records.length === 1 ? 'a record' : `${records.length} records`;
  const affected = named.length ? named.map((name) => `“${name}”`).join(', ') + more : unnamed + scope;
  return undoRefusal(op.command, `${affected} changed since`, op.input, records.length === 1 ? records[0] : undefined);
}

// #560: A revision conflict at commit gets the same wording as one found before writing.
export function undoWriteRefusal(state: State, plan: Plan, opId: string, error: Failure): Failure {
  if (error.kind !== 'conflict' || !error.recordId || error.expected === undefined) return error;
  const original = plan.upserts.find(({ kind, record }) => kind === 'op' && record.undoneBy === opId)?.record;
  if (!original || original.id === error.recordId || typeof original.command !== 'string') return error;
  const { command, input, dealId } = original;
  const action = { command, input, dealId: typeof dealId === 'string' ? dealId : undefined };
  return { ...error, message: undoChangeMessage(state, action, [error.recordId]).message };
}

function undoBaseRefusal(state: State, op: Operation) {
  if (op.results) {
    const moved = changedSince(state, op.results);
    if (moved === null) return rejected('This action cannot be undone on this version of Punchlist');
    if (moved.length) {
      return undoChangeMessage(state, op, moved.map((key) => key.slice(key.indexOf('/') + 1)));
    }
    return;
  }
  if (!op.resultRevs) {
    return rejected('This action cannot be undone any more: Punchlist can no longer tell whether it has changed since');
  }
  // Operations recorded before the journal kept per-kind result identities.
  for (const [id, rev] of Object.entries(op.resultRevs)) {
    const current = state.questions[id] ?? state.findings[id] ?? state.deals[id];
    const time = op.resultAt?.[id];
    if (current && (current.rev !== rev || (time !== undefined && current.updatedAt !== time))) {
      return undoChangeMessage(state, op, [id]);
    }
  }
}

function inverseRefusal(op: Operation, message: string) {
  const recordId = op.targets.length === 1 ? op.targets[0] : undefined;
  return fail({ kind: 'rejected', message, ...(recordId !== undefined && { recordId }) });
}

export function planUndo(
  state: State, op: Operation | undefined, ctx: PlanCtx, revision: number | 'any' = 'any',
): Result<Plan> {
  if (!op) return fail(notFound('That action is no longer available to undo'));
  if (op.state !== 'succeeded') return fail(rejected('Only a completed action can be undone'));
  if (op.undoneBy) return fail(rejected('Already undone'));
  if (!op.inverse) return fail(rejected('This action cannot be undone'));
  const stale = undoBaseRefusal(state, op);
  if (stale) return fail(stale);
  const command = ctx.commands.get(op.inverse.command);
  if (!command) return inverseRefusal(op, `Unknown inverse ${op.inverse.command}`);
  const input = command.input.safeParse(op.inverse.input);
  if (!input.success) return inverseRefusal(op, 'Inverse input invalid');
  const planned = command.plan(state, input.data, ctx);
  if (!planned.ok) return planned;
  const plan = planned.value;
  const label = commandLabel(op.command, op.input);
  return ok({
    ...plan,
    // #1739: A hosted Undo marks the exact journal revision as undone in the inverse transaction.
    upserts: [...plan.upserts, { kind: 'op', record: { ...op, undoneBy: ctx.opId }, expectedRev: revision }],
    audit: plan.audit.map((entry) => ({
      ...entry, kind: 'undone' as const, text: entry.text ?? `Undid ${label}`, undoes: op.id,
    })),
    inverse: undefined,
    message: plan.message ? `Undone · ${plan.message}` : 'Undone',
  });
}
