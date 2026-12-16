/**
 * A command is a named, schema-validated, pure plan. The executor (store.ts)
 * turns a plan into one repository transaction and applies it to state only
 * after the repository accepted it.
 */
import type { z } from 'zod';
import type { State } from './state';
import { fail, invalid, type Result } from '../domain/result';
import type { RecordKind, AuditEntry, Operation } from '../domain/model';
import type { Seen, Services, Transaction } from '../ports';
import type { Store } from './store';
import { closestIssues } from './parseIssues';

export interface PlanCtx {
  at: string;
  actor: string;
  firm: string;
  opId: string;
  ids: { next(prefix: 'd' | 'q' | 'f' | 'doc' | 'op'): string };
  /** every command by name, so that Undo can find the inverse an operation recorded */
  commands: ReadonlyMap<string, Command<any>>;
}

/** Work that needs a service after the plan committed (an AI call, say). It returns the follow-up command to dispatch, or null. Never touches state itself. */
type Effect = (services: Services, ctx: { opId: string }) => Promise<{ command: string; input: unknown } | null>;

/** expectedRev: the rev the plan read (optimistic check); null means the record must not exist yet */
export interface Upsert { kind: RecordKind; record: { id: string } & Record<string, unknown>; expectedRev: number | null | 'any'; /** version ids this write replaces: a person chose between them */ resolves?: string[]; /** see Write.beside */ beside?: boolean }
/** rev null = delete without an optimistic check (tombstones) */
/** `resolves`: a person chose the deleted version of a record that had two (see Delete.resolves) */
/** `undoesImport`: takes back a question an import made (see Delete in the ports) */
export interface Remove { kind: RecordKind; id: string; rev: number | null; resolves?: string[]; undoesImport?: true }

export type AuditDraft = Omit<AuditEntry, 'at' | 'actor' | 'opId'>;

type CreatedRecord = { id: string; number?: number };
/** One record a committed command wrote or removed, with the revision the write gave it (#2358). */
export type AffectedRecord = NonNullable<Operation['affected']>[number];
export type CommandReceipt = {
  opId: string; unchanged?: boolean; message?: string; created?: CreatedRecord; affected?: AffectedRecord[];
};

/**
 * The records an operation wrote or removed, read from its recorded results (the journal's own records are not
 * listed). A deleted deal is listed once; the records filed under it go with it.
 */
export function affectedOf(results: Operation['results']): AffectedRecord[] {
  return Object.entries(results ?? {}).map(([key, result]): AffectedRecord => {
    const slash = key.indexOf('/');
    const kind = key.slice(0, slash);
    const id = key.slice(slash + 1);
    return result === null ? { kind, id, rev: null, removed: true } : { kind, id, rev: result.rev ?? null };
  });
}

/** Describe the successful command without another read of mutable records. */
export function receiptOf(
  opId: string, created: CreatedRecord | undefined, affected: AffectedRecord[],
): CommandReceipt {
  return created ? { opId, created, affected } : { opId, affected };
}

export interface Plan {
  /** The identity returned for a command that creates one record, only after the write commits. */
  created?: CreatedRecord;
  dealId?: string;
  upserts: Upsert[];
  removes?: Remove[];
  /** remove everything filed under this deal (see Transaction.purgeDeal) */
  purgeDeal?: string;
  /** with `purgeDeal`: what this PC had taken in when the person began deleting (see Transaction.seen) */
  seen?: Seen;
  checkLocalSeen?: true;
  /** index membership changes for records filed under a deal; see Transaction.index.
   * `remove` accompanies deletion and takes nothing off by itself.
   */
  index?: { dealId: string; add?: { kind: RecordKind; id: string }[]; remove?: { kind: RecordKind; id: string }[] };
  /** records the plan read but does not write: refused at commit if one changed (see Transaction.expects) */
  expects?: { kind: RecordKind; id: string; rev: number }[];
  /** the records of a kind under a deal that the plan read: refused at commit if the set changed
   * (see Transaction.expectsMembers)
   */
  expectsMembers?: Transaction['expectsMembers'];
  audit: AuditDraft[];
  /** Undo of a choice between versions: they stand again, unchosen (see Transaction.reopen) */
  reopen?: { kind: RecordKind; id: string; versions: { id: string; by: string; from: string; at: string; data: unknown; here?: boolean }[] }[];
  /** the command that reverses this one, as data */
  inverse?: { command: string; input: unknown };
  /** what the journal keeps of the input once the action is done, when the input is large and nothing reads it after (an import's rows) */
  settledInput?: unknown;
  /** the inverse takes back, record by record, only what is still as this left it, so a change since to one record does not refuse the whole Undo */
  undoesSafely?: true;
  /** Records the inverse changes when an atomic write also saves records the inverse leaves alone. */
  undoRecords?: string[];
  /** short confirmation for the toast; undo is offered when `inverse` exists */
  message?: string;
  /** the part of the message that gives way when the notice is short of room, such as a long deal name (#27) */
  messageCut?: string;
  /** the deals the message names, by id: the notice shortens a long name of these and of no other (#27) */
  dealIds?: string[];
  /** Show success even if the caller handles refusals, or if the person must still be offered Undo. */
  alwaysSay?: boolean;
  /** runs after commit; its follow-up command is dispatched quietly */
  effect?: Effect;
  /** Folder paths to index on the PC that requested this change, once the deal write has committed. */
  indexFolders?: string[];
  /** `false`: the run that indexes those folders owes no lookup and no first check (`--auto-run=false`) */
  autoRun?: boolean;
}

export interface Command<I = unknown, In = I, P extends Plan = Plan> {
  kind: 'command';
  name: string;
  /** one line, for a person: what the command does */
  description: string;
  /**
   * True when the caller may need to approve the command before it runs; the comment on
   * the attribute says when (some commands ask only in some cases)
   */
  confirms: boolean;
  /** every field of the schema carries a `.describe(...)`, which `inputSchemaOf` hands on */
  input: z.ZodType<I, In>;
  /** Replan the effect reply on a peer edit instead of applying to the original revision. */
  replanEffect?: true;
  /** records this command will write; used to sequence operations per record */
  targets(state: State, input: I): string[];
  /** Load inputs that must be current immediately before planning, once the target queue drains. */
  prepare?(store: Pick<Store, 'get' | 'refreshChecklist'>, input: I, context: { retained: boolean }): Promise<void>;
  plan(state: State, input: I, ctx: PlanCtx): Result<P>;
}

export const define = <I, In, P extends Plan = Plan>(
  c: Omit<Command<I, In, NoInfer<P>>, 'kind'>,
): Command<I, In, P> => ({ ...c, kind: 'command' });

export function commandParseFailure(error: z.ZodError): Result<never> {
  const fields: Record<string, string> = {};
  const issues = closestIssues(error.issues);
  for (const issue of issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) fields[[...issue.path, key].join('.')] = 'Unexpected input field';
    } else {
      fields[issue.path.join('.')] = issue.message;
    }
  }
  return fail(invalid(issues[0]?.message ?? 'Invalid input', fields));
}
