import type { ActualReads, ChecklistAttemptPolicy, ChosenRecords } from './checklistReadPolicy';
// Group checklist evidence into model calls and combine the replies from those calls.
import { noted } from '../ports/errorNotes';
import type { Sent } from './agentKit';
import type { Batch } from './agentBatches';
import type { Source } from '../domain/model';
import type { ChecklistItem } from './ai';
import type { DocRecord } from './documents';
import { CUT_BEFORE_IT, CUT_ON_IT, type ChangeShare } from './limits';
import type { PieceFacts, RoundState } from './rounds';
import { inParts, type PartsDone } from './parts';
import { checklistRefusal } from './checklistRunState';
import {
  orderedUnitKey, recordOversizedUnit, recordRowSources, unitRefusals, type SourceLossLedger,
} from './checklistLosses';
import { isGenericRefusal } from './modelError';
import { causeOf, unreachable } from './aiFailure';
import { firstEvidenceBatch } from './comparisonEvidence';
import {
  readHandfulPart, finishStoppedHandfuls, type HandfulCarry, type HandfulRoom, type ReadHandful, type RememberHandful,
} from './handfulParts';
import { reassessmentBatches } from './reassessReads';
import type { ConfirmPresent, MissingSource } from './presentSources';

export type Seen =
  | { kind: 'ok'; where: Source[] }
  | { kind: 'none'; need: string }
  | {
    kind: 'weak'; why: string; said?: unknown; reason?: string; away?: true;
    unshownCitation?: true;
    beforeCorrection?: Extract<Seen, { kind: 'ok' | 'finding' }>;
    /** Verdict from the evidence read before a refusal, not a completed check or correction attempt (#417). */
    interruptedPrefix?: Extract<Seen, { kind: 'ok' | 'finding' }>;
    /** Required sources not read before the checklist refusal stopped the chain. */
    interrupted?: true;
    /** terminal for this look, including a generic refusal or a limit hit even alone */
    last?: boolean;
    /** not asked at all: asked again as a first look */
    unasked?: boolean;
  }
  | { kind: 'finding'; title: string; workstream: string; body: string[]; sources: Source[] };
export function checklistPlaces(reply: Seen | undefined): Source[] {
  return reply?.kind === 'ok' ? reply.where : reply?.kind === 'finding' ? reply.sources : [];
}

/** #417: The latest conclusion decides, but a failed batch cannot settle the item. */
export function combineOwnLooks(previous: Seen | undefined, reply: Seen): Seen {
  if (previous?.kind === 'weak') return previous;
  // An unshown citation cannot overturn a supported problem, but a partial pass cannot clear the item (#417).
  if (previous?.kind === 'finding' && reply.kind === 'weak' && reply.unshownCitation) return previous;
  if (previous?.kind === 'ok' && reply.kind === 'ok') {
    return { kind: 'ok', where: [...previous.where, ...reply.where] };
  }
  return reply;
}

/** #417: A citation rejection does not hide a different failure in an earlier attempt. */
export function keepBatchRejection(reply: Seen, ...attempts: Seen[]): Seen {
  if (reply.kind !== 'weak' || !reply.unshownCitation) return reply;
  return attempts.find((attempt) => attempt.kind === 'weak' && !attempt.unshownCitation) ?? reply;
}

/** how a handful of checklist items is checked: the tracked changes `share` leaves (#1381), and items sent back */
export type CheckHow = {
  model: string;
  share: ChangeShare;
  shared?: string;
  cacheDocuments?: boolean;
  /** party scoping (partyScope.ts): the rule the check is told, and the deal's parties file the code decides by */
  scope?: { rule: string; parties: string };
  quick: boolean;
  redo?: Map<string, { why: string; said?: unknown }>;
  earlier?: ReadonlyMap<string, Seen>;
  attempt: ChecklistAttemptPolicy;
  earlierSent?: ReadonlyMap<string, Sent>;
  priorReads?: ActualReads;
  fix: boolean;
};
export type SeenChecked = Map<string, Seen> & { readFor?: ActualReads };
export type Checked = (SeenChecked & {
  cut?: ChecklistItem[]; docs?: string[]; sent?: Sent[]; away?: string[];
}) | null;

export type HandfulOptions = {
  redo?: CheckHow['redo'];
  earlier?: CheckHow['earlier'];
  fix?: boolean;
  quick?: boolean;
  track?: boolean;
  chosen?: ChosenRecords;
  attempt: ChecklistAttemptPolicy;
  continueChosen: boolean;
  own?: ChosenRecords;
  isolated?: Set<string>;
  batch?: Batch;
};
// Isolated items have finished their own evidence read and never continue through the pooled documents (#464).
export function collectHandfulReplies(
  todo: ChecklistItem[], done: PartsDone<Seen>, isolated: Map<string, Seen | undefined>,
  out: Map<string, Seen>, open: Map<string, Extract<Seen, { kind: 'none' }>>,
): ChecklistItem[] {
  const next: ChecklistItem[] = [];
  const left = new Set(done.left);
  for (const [index, reply] of done.got) {
    const item = todo[index];
    if (isolated.has(item.id)) {
      open.delete(item.id);
      const ownReply = isolated.get(item.id);
      if (ownReply) out.set(item.id, ownReply);
    } else if (reply.kind === 'none') {
      if (!open.has(item.id)) open.set(item.id, reply);
      next.push(item);
    } else {
      open.delete(item.id);
      out.set(item.id, reply);
    }
  }
  // An item this handful did not answer must be asked again, regardless of any earlier open reply (#464).
  todo.forEach((item, index) => {
    if (!done.got.has(index) && !left.has(index)) open.delete(item.id);
  });
  return next;
}

export const checklistLook = (quick: boolean) => quick ? 'glance' : 'check';

export function finishChecklistRows(out: NonNullable<Checked>, items: ChecklistItem[], cut: boolean) {
  const missing = items.filter(({ id }) => !out.has(id));
  if (cut) out.cut = missing;
  else for (const { id } of missing) out.set(id, { kind: 'weak', why: 'It was missing from your reply.' });
  return out;
}

export function finishHandfuls(
  items: ChecklistItem[], out: Map<string, Seen>, open: Map<string, Seen>, omitted?: ReadonlyMap<string, Error>,
) {
  for (const { id } of items) {
    const reply = open.get(id);
    if (out.has(id)) continue;
    const refusal = omitted?.get(id);
    if (refusal) out.set(id, { ...weakOne, last: true, reason: causeOf(refusal) });
    else if (reply) out.set(id, reply);
  }
  return out;
}
export function markCutItems(
  items: ChecklistItem[], cut: { left: number[]; unasked: number[] },
  out: Map<string, Seen>, open: Map<string, Seen>,
) {
  for (const index of cut.left) {
    const id = items[index].id;
    open.delete(id);
    out.set(id, {
      kind: 'weak', last: true, why: 'Your reply on it was cut off at the length limit.', reason: CUT_ON_IT,
    });
  }
  // Items never reached can be asked afresh.
  for (const index of cut.unasked) {
    const id = items[index].id;
    open.delete(id);
    out.set(id, { kind: 'weak', unasked: true, why: 'It was not asked yet.', reason: CUT_BEFORE_IT });
  }
}

export type OwnGroup = { items: ChecklistItem[]; docs: DocRecord[]; batch?: Batch };
type OwnReader = (
  items: ChecklistItem[], docs: DocRecord[], earlier: ReadonlyMap<string, Seen>, batch?: Batch,
) => Promise<Map<string, Seen> | null>;
function addOwnGroup(groups: Map<string, OwnGroup>, it: ChecklistItem, batch: Batch) {
  const docs = batch.recs.map(({ rec }) => rec);
  const key = JSON.stringify(batch.units.map(({ recs }) => recs.map(({ rec }) => rec.docId)));
  const group = groups.get(key);
  if (group) group.items.push(it);
  else groups.set(key, { items: [it], docs, batch });
}

export const weakOne: Extract<Seen, { kind: 'weak' }> = { kind: 'weak', why: 'Your reply could not be read.' };

export function isWideOwn(item: ChecklistItem, own: ChosenRecords, width: number) {
  return (own.get(item.id)?.length ?? 0) > width;
}

/** Pack narrow items in checklist order, with wide items ending the current round. */
export function packOwn(items: ChecklistItem[], own: ChosenRecords, width: number): OwnGroup[] {
  const rounds: OwnGroup[] = [];
  let current: OwnGroup = { items: [], docs: [] };
  const finishRound = () => {
    if (current.items.length) rounds.push(current);
    current = { items: [], docs: [] };
  };
  for (const item of items) {
    if (isWideOwn(item, own, width)) {
      finishRound();
      continue;
    }
    const docs = own.get(item.id) ?? [];
    const newDocs = () => docs.filter((doc) => !current.docs.includes(doc));
    if (current.items.length && current.docs.length + newDocs().length > width) finishRound();
    current.items.push(item);
    current.docs.push(...newDocs());
  }
  finishRound();
  return rounds;
}

/** Share identical chunks and read them in code-unit order, including across items. */
export function groupOwnChunks(
  items: ChecklistItem[], own: ChosenRecords, width: number,
  clean = new Map<string, DocRecord>(), dealId = '',
): OwnGroup[] {
  const groups = new Map<string, OwnGroup>();
  for (const item of items) {
    const docs = [...own.get(item.id)!].sort((left, right) =>
      left.docId < right.docId ? -1 : left.docId > right.docId ? 1 : 0);
    const batches = reassessmentBatches(docs.map((rec) => ({ dealId, rec })), clean, width);
    for (const batch of batches) addOwnGroup(groups, item, batch);
  }
  return [...groups.values()].sort((left, right) => {
    const key = (group: OwnGroup) => JSON.stringify(group.docs.map(({ docId }) => docId));
    return key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0;
  });
}

function collectOwnBatch(
  part: OwnGroup, replies: Map<string, Seen> | null, readFor: ReadonlyMap<string, Set<string>>,
  seen: Map<string, Seen>, sent: Map<string, Set<string>>,
) {
  for (const item of part.items) {
    const readIds = readFor.get(item.id);
    const all = sent.get(item.id)!;
    for (const id of readIds ?? []) all.add(id);
    const reply = replies?.get(item.id) ?? weakOne;
    seen.set(item.id, combineOwnLooks(seen.get(item.id), reply));
  }
}

export type OwnCompleteness = boolean | ((itemId: string) => boolean);

/** #417: Recheck required sources only for rows that need a complete read. */
export function acceptCompleteOwn(
  own: ChosenRecords, seen: Map<string, Seen>, requireComplete: OwnCompleteness,
  accept: (selected: ChosenRecords, verdicts: Map<string, Seen>) => Promise<Map<string, Seen>>,
) {
  if (typeof requireComplete === 'function') {
    return accept(new Map([...own].filter(([id]) => requireComplete(id))), seen);
  }
  return requireComplete ? accept(own, seen) : seen;
}

/** #417: Share identical batches, carrying each item's conclusion into its next batch. */
export async function readOwnChain(
  items: ChecklistItem[], own: ChosenRecords, width: number, clean: Map<string, DocRecord>,
  readFor: Map<string, Set<string>>,
  read: OwnReader, requireComplete: OwnCompleteness = true, dealId = '',
  recheck?: (
    seen: Map<string, Seen>, items: readonly ChecklistItem[], reads: Map<string, Set<string>>,
  ) => Promise<void>,
) {
  const needsComplete = typeof requireComplete === 'function' ? requireComplete : () => requireComplete;
  const sent = new Map(items.map(({ id }) => [id, new Set<string>()]));
  const seen = new Map<string, Seen>();
  const batches = groupOwnChunks(items, own, width, clean, dealId);
  for (const [index, batch] of batches.entries()) {
    if (!checklistRefusal() && recheck) await recheck(seen, batch.items, sent);
    const refusal = checklistRefusal();
    if (refusal) {
      keepInterruptedOwnLooks(batches.slice(index), needsComplete, sent, seen, refusal);
      break;
    }
    for (const { id } of batch.items) readFor.delete(id);
    await readOwnParts(batch, read, readFor, seen, sent);
    keepIncompleteOwnLooks(batch, needsComplete, sent, seen);
  }
  for (const [id, docs] of sent) readFor.set(id, docs);
  return seen;
}

/** #417: A refusal leaves the chain incomplete for owners with unread required sources. */
function keepInterruptedOwnLooks(
  suffix: OwnGroup[], needsComplete: (id: string) => boolean, sent: ActualReads,
  seen: Map<string, Seen>, refusal: Error,
) {
  const unread = new Map<string, Map<string, string>>();
  for (const { items, docs } of suffix) {
    for (const { id } of items) {
      if (!needsComplete(id)) continue;
      for (const doc of docs) {
        if (sent.get(id)?.has(doc.docId)) continue;
        const names = unread.get(id) ?? new Map<string, string>();
        names.set(doc.docId, doc.name);
        unread.set(id, names);
      }
    }
  }
  const cause = causeOf(refusal);
  for (const [id, names] of unread) {
    const previous = seen.get(id);
    const weak = previous?.kind === 'weak' ? previous : undefined;
    const notice = `${[...names.values()].join(', ')}: ${cause}`;
    const reason = [notice, weak?.reason].filter(Boolean).join(' ');
    const interruptedPrefix = previous?.kind === 'ok' || previous?.kind === 'finding' ? previous : undefined;
    seen.set(id, {
      ...weakOne, last: true, interrupted: true, reason,
      ...(weak?.away ? { away: true } : {}),
      ...(interruptedPrefix ? { interruptedPrefix } : {}),
    });
  }
}

/** #417: Check completeness only for owners still using that policy. */
function keepIncompleteOwnLooks(
  batch: OwnGroup, needsComplete: (id: string) => boolean, sent: ActualReads, seen: Map<string, Seen>,
) {
  for (const { id } of batch.items) {
    if (!needsComplete(id)) continue;
    const missing = batch.docs.filter((doc) => !sent.get(id)?.has(doc.docId));
    if (!missing.length) continue;
    const previous = seen.get(id);
    const weak = previous?.kind === 'weak' ? previous : undefined;
    const cause = weak?.reason || 'The documents could not be read.';
    const reason = `${missing.map(({ name }) => name).join(', ')}: ${cause}`;
    seen.set(id, { ...weakOne, reason, ...(weak?.away ? { away: true } : {}) });
  }
}

/** #417: A refusal can split even a group that fit the configured width. */
export async function readOwnGroup(
  batch: OwnGroup, own: ChosenRecords, readFor: Map<string, Set<string>>, read: OwnReader,
  requireComplete = true,
) {
  const sent = new Map(batch.items.map(({ id }) => [id, new Set<string>()]));
  const seen = new Map<string, Seen>();
  for (const { id } of batch.items) readFor.delete(id);
  await readOwnParts(batch, read, readFor, seen, sent);
  for (const [id, docs] of sent) {
    readFor.set(id, docs);
    if (!requireComplete) continue;
    const missing = own.get(id)?.filter(({ docId }) => !docs.has(docId)) ?? [];
    const reply = seen.get(id);
    if (!missing.length || (reply?.kind === 'weak' && reply.reason)) continue;
    const reason = missing.map(({ name }) => name).join(', ');
    seen.set(id, { ...weakOne, reason: `The documents could not be read: ${reason}` });
  }
  return seen;
}

async function readOwnParts(
  batch: OwnGroup, read: OwnReader, readFor: Map<string, Set<string>>,
  seen: Map<string, Seen>, sent: Map<string, Set<string>>,
) {
  if (!batch.docs.length || checklistRefusal()) return;
  const replies = await read(batch.items, batch.docs, seen, batch.batch);
  collectOwnBatch(batch, replies, readFor, seen, sent);
}

function docsFromLook(look: NonNullable<PieceFacts['look']>, round: RoundState, key: string) {
  if (look.result === 'held') {
    const arrivals = round.pieces.find((piece) => piece.key === key)?.also;
    return arrivals?.length ? [...new Set([...look.docs, ...arrivals])] : undefined;
  }
  if ((look.result === 'ok' || look.result === 'finding') && look.docs.length) return look.docs;
  return undefined;
}

export type LookDocuments = { docs?: string[]; held?: true };

/** Documents from the fast look and named arrivals held for Standard (#1162, #1553, #464). */
export function citedByLooks(on: ChecklistItem[], facts: Map<string, PieceFacts>, round: RoundState) {
  const out = new Map<string, LookDocuments>();
  for (const it of on) {
    const key = `item:${it.id}`;
    const look = facts.get(key)?.look;
    if (!look) continue;
    const docs = docsFromLook(look, round, key);
    out.set(it.id, { docs, ...(look.result === 'held' ? { held: true } : {}) });
  }
  return out;
}

/** #417: Reconfirm every explicit source when accepting the final decision, including earlier batches. */
export async function recheckOwnEvidence(
  confirm: ConfirmPresent | undefined, note: MissingSource, dealId: string,
  required: ChosenRecords, seen: Map<string, Seen>,
) {
  if (!confirm) return seen;
  const judged = [...seen.keys()].filter((id) => seen.get(id)?.kind !== 'weak');
  const ids = new Set(judged.flatMap((id) => (required.get(id) ?? []).map(({ docId }) => docId)));
  if (!ids.size) return seen;
  const { missing } = await confirm(dealId, [...ids]);
  for (const source of missing) note({ dealId, rec: source }, source.reason);
  const reason = new Map(missing.map((source) => [source.docId, source.reason]));
  for (const id of judged) {
    const absent = (required.get(id) ?? []).flatMap(({ docId }) => reason.has(docId) ? [reason.get(docId)!] : []);
    if (absent.length) seen.set(id, { ...weakOne, away: true, reason: absent.join(' ') });
  }
  return seen;
}

type HandfulRead = Pick<HandfulCarry, 'planned' | 'earlier' | 'recheckCarry'> & {
  losses: SourceLossLedger;
  room: HandfulRoom;
  clean: Map<string, DocRecord>;
  batch?: Batch;
  dealId?: string;
  check: ReadHandful;
  remember: RememberHandful;
  sizeOf: (items: ChecklistItem[]) => number;
  isolate: (items: ChecklistItem[]) => Promise<Map<string, Seen | undefined>>;
  model: string;
  keepRefusal: (error: unknown, what?: string) => void;
};

async function readChecklistPart(
  todo: ChecklistItem[], batch: Batch, read: HandfulRead,
  out: Map<string, Seen>, open: Map<string, Extract<Seen, { kind: 'none' }>>, failed: Map<string, Error>,
  required?: HandfulCarry['required'],
) {
  const { room, check, remember, sizeOf, isolate, losses } = read;
  const size = sizeOf(todo);
  const refusals = unitRefusals(losses);
  const completedOnStop = new Map<ChecklistItem, Seen>();
  const carry: HandfulCarry = {
    ...read, failed, completedOnStop, required,
    sent: (batch, active) => recordRowSources(losses, batch.recs, active),
    oversized: (unit, error) => {
      const refused = refusals.get(read.model) ?? new Map<string, Error>();
      refused.set(orderedUnitKey(unit.recs), error);
      refusals.set(read.model, refused);
      recordOversizedUnit(unit, error, losses);
      read.keepRefusal(error);
      room.docs = Infinity;
    },
    refusal: (records) => refusals.get(read.model)?.get(orderedUnitKey(records)),
  };
  const done = await inParts(todo, size, readHandfulPart(batch, room, carry, check, remember), room);
  for (const [item, seen] of completedOnStop) done.got.set(todo.indexOf(item), seen);
  const stop = checklistRefusal();
  // A concurrent outage is still recorded below, but recovery must not reschedule a terminally refused share.
  if (!stop && unreachable(done.stopped)) throw done.stopped;
  if (done.size < size) room.items = done.size;
  // D3: Keep completed replies, but don't start isolation calls once the ask has been refused.
  if (stop && done.stopped && done.stopped !== stop) noted(done.stopped, 'in-flight checklist part');
  if (stop) done.stopped = stop;
  const refusedAsk = !!stop || isGenericRefusal(done.stopped);
  const next = collectHandfulReplies(todo, done, refusedAsk ? new Map() : await isolate(todo), out, open);
  return { done, next, refusedAsk };
}

/** A required read finishes its packed batch. The calling evidence chain owns any other batches. */
export async function readRequiredChecklistHandful(
  items: ChecklistItem[], docs: DocRecord[], read: HandfulRead, required: NonNullable<HandfulCarry['required']>,
) {
  const out = new Map<string, Seen>();
  if (!items.length || !docs.length) return out;
  const open = new Map<string, Extract<Seen, { kind: 'none' }>>();
  const batch = read.batch ?? firstEvidenceBatch(docs, read.clean, Infinity, read.dealId)!;
  const { done, refusedAsk } = await readChecklistPart(items, batch, read, out, open, new Map(), required);
  return finishChecklistPart(items, read, done, refusedAsk, out, open);
}

function finishChecklistPart(
  todo: ChecklistItem[], read: HandfulRead, done: PartsDone<Seen>, refusedAsk: boolean,
  out: Map<string, Seen>, open: Map<string, Seen>,
) {
  if (refusedAsk && !checklistRefusal()) read.keepRefusal(done.stopped, 'check ask refused');
  return finishStoppedHandfuls(todo, done, refusedAsk, out, open);
}

/** Optional candidates can be left out. Required evidence is continued by the carried chain instead. */
export async function readChecklistHandfuls(items: ChecklistItem[], docs: DocRecord[], read: HandfulRead) {
  const { room, clean } = read;
  const failed = new Map<string, Error>();
  const out = new Map<string, Seen>();
  const open = new Map<string, Extract<Seen, { kind: 'none' }>>();
  let todo = items;
  let rest = docs;
  while (todo.length && rest.length) {
    const packed = rest.length === docs.length ? read.batch : undefined;
    const selected = packed ?? firstEvidenceBatch(rest, clean, room.docs, read.dealId)!;
    const { done, next, refusedAsk } = await readChecklistPart(todo, selected, read, out, open, failed);
    if (refusedAsk || done.stopped !== undefined) {
      return finishChecklistPart(todo, read, done, refusedAsk, out, open);
    }
    rest = rest.filter((doc) => !selected.recs.some(({ rec }) => rec === doc));
    const continuing = new Set(next);
    todo = todo.filter((item) => continuing.has(item) || (failed.has(item.id) && !out.has(item.id)));
  }
  return finishHandfuls(items, out, open, failed);
}
