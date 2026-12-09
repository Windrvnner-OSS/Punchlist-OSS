// Group checklist evidence into model calls and combine the replies from those calls.
import type { Sent } from './agentKit';
import type { Source } from '../domain/model';
import type { ChecklistItem } from './ai';
import type { DocRecord } from './documents';
import { CUT_BEFORE_IT, CUT_ON_IT, type ChangeShare } from './limits';
import type { PieceFacts, RoundState } from './rounds';
import { inParts, type PartReply, type PartsDone } from './parts';
import { SERVICE } from '../control';
import { chained, expected } from '../domain/errors';
import { causeOf, unreachable } from './aiFailure';
import { firstEvidenceBatch, leadingEvidenceHalf } from './comparisonEvidence';
import { isCutOff, isTooLong } from './limits';
import { reassessmentBatches } from './reassessReads';
import type { ConfirmPresent, MissingSource } from './presentSources';

export type Seen =
  | { kind: 'ok'; where: Source[] }
  | { kind: 'none'; need: string }
  | {
    kind: 'weak'; why: string; said?: unknown; reason?: string; away?: true;
    unshownCitation?: true;
    beforeCorrection?: Extract<Seen, { kind: 'ok' | 'finding' }>;
    /** cut off or too long even alone: not asked again in this look */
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
  explicit?: boolean;
  earlierSent?: ReadonlyMap<string, Sent>;
  fix: boolean;
};
export type Checked = (Map<string, Seen> & {
  cut?: ChecklistItem[]; docs?: string[]; sent?: Sent[]; away?: string[];
}) | null;

export type HandfulOptions = {
  redo?: CheckHow['redo'];
  earlier?: CheckHow['earlier'];
  fix?: boolean;
  quick?: boolean;
  track?: boolean;
  own?: ReadonlyMap<string, DocRecord[]>;
  isolated?: Set<string>;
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
  items: ChecklistItem[], out: Map<string, Seen>, open: Map<string, Seen>, omitted = 0, total = 0,
) {
  const refused: Seen = {
    ...weakOne, last: true, reason: `A document it was to be checked against was too long to send to ${SERVICE}.`,
  };
  for (const { id } of items) {
    const reply = open.get(id);
    if (out.has(id)) continue;
    if (omitted && (reply || omitted === total)) out.set(id, refused);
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

export type OwnGroup = { items: ChecklistItem[]; docs: DocRecord[] };
type OwnReader = (
  items: ChecklistItem[], docs: DocRecord[], earlier: ReadonlyMap<string, Seen>,
) => Promise<Map<string, Seen> | null>;
function addOwnGroup(groups: Map<string, OwnGroup>, it: ChecklistItem, docs: DocRecord[]) {
  const key = JSON.stringify(docs.map((doc) => doc.docId));
  const group = groups.get(key);
  if (group) group.items.push(it);
  else groups.set(key, { items: [it], docs });
}

export const weakOne: Extract<Seen, { kind: 'weak' }> = { kind: 'weak', why: 'Your reply could not be read.' };

export function isWideOwn(item: ChecklistItem, own: Map<string, DocRecord[]>, width: number) {
  return (own.get(item.id)?.length ?? 0) > width;
}

/** Pack narrow items in checklist order, with wide items ending the current round. */
export function packOwn(items: ChecklistItem[], own: Map<string, DocRecord[]>, width: number): OwnGroup[] {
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
  items: ChecklistItem[], own: Map<string, DocRecord[]>, width: number, clean = new Map<string, DocRecord>(),
): OwnGroup[] {
  const groups = new Map<string, OwnGroup>();
  for (const item of items) {
    const docs = [...own.get(item.id)!].sort((left, right) =>
      left.docId < right.docId ? -1 : left.docId > right.docId ? 1 : 0);
    const batches = reassessmentBatches(docs.map((rec) => ({ dealId: '', rec })), clean, width);
    for (const { recs } of batches) addOwnGroup(groups, item, recs.map(({ rec }) => rec));
  }
  return [...groups.keys()].sort().map((key) => groups.get(key)!);
}

export function collectOwnBatch(
  part: OwnGroup, replies: Map<string, Seen> | null, readFor: ReadonlyMap<string, Set<string>>,
  seen: Map<string, Seen>, sent: Map<string, Set<string>>, next: Map<string, OwnGroup>,
  own?: Map<string, DocRecord[]>,
) {
  for (const item of part.items) {
    const readIds = readFor.get(item.id);
    const all = sent.get(item.id)!;
    for (const id of readIds ?? []) all.add(id);
    const reply = replies?.get(item.id) ?? weakOne;
    seen.set(item.id, combineOwnLooks(seen.get(item.id), reply));
    const expected = own?.get(item.id) ?? part.docs;
    const unread = part.docs.filter((doc) => expected.includes(doc) && !readIds?.has(doc.docId));
    if (reply.kind !== 'weak' && unread.length && unread.length < part.docs.length) addOwnGroup(next, item, unread);
  }
}

/** #417: Share identical batches, carrying each item's conclusion into its next batch. */
export async function readOwnChain(
  items: ChecklistItem[], own: Map<string, DocRecord[]>, width: number, clean: Map<string, DocRecord>,
  readFor: Map<string, Set<string>>,
  sendable: (docs: DocRecord[]) => Promise<DocRecord[]>, read: OwnReader, explicit = true,
) {
  const sent = new Map(items.map(({ id }) => [id, new Set<string>()]));
  const seen = new Map<string, Seen>();
  for (const batch of groupOwnChunks(items, own, width, clean)) {
    const docs = await sendable(batch.docs);
    for (const { id } of batch.items) readFor.delete(id);
    await readOwnParts({ items: batch.items, docs }, read, readFor, seen, sent);
    if (!explicit) continue;
    for (const { id } of batch.items) {
      const missing = batch.docs.filter((doc) => !sent.get(id)?.has(doc.docId));
      if (!missing.length) continue;
      seen.set(id, incompleteOwnLook(seen.get(id), missing));
    }
  }
  for (const [id, docs] of sent) readFor.set(id, docs);
  return seen;
}

function incompleteOwnLook(previous: Seen | undefined, missing: DocRecord[]): Seen {
  const weak = previous?.kind === 'weak' ? previous : undefined;
  const cause = weak?.reason || 'The documents could not be read.';
  const reason = `${missing.map(({ name }) => name).join(', ')}: ${cause}`;
  return { ...weakOne, reason, ...(weak?.away ? { away: true } : {}) };
}

/** #417: A refusal can split even a group that fit the configured width. */
export async function readOwnGroup(
  batch: OwnGroup, own: Map<string, DocRecord[]>, readFor: Map<string, Set<string>>, read: OwnReader,
) {
  const sent = new Map(batch.items.map(({ id }) => [id, new Set<string>()]));
  const seen = new Map<string, Seen>();
  for (const { id } of batch.items) readFor.delete(id);
  await readOwnParts(batch, read, readFor, seen, sent, own);
  for (const [id, docs] of sent) {
    readFor.set(id, docs);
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
  seen: Map<string, Seen>, sent: Map<string, Set<string>>, own?: Map<string, DocRecord[]>,
) {
  let pending = batch.docs.length ? [batch] : [];
  while (pending.length) {
    const next = new Map<string, OwnGroup>();
    for (const part of pending) {
      const replies = await read(part.items, part.docs, seen);
      collectOwnBatch(part, replies, readFor, seen, sent, next, own);
    }
    pending = [...next.values()];
  }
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

/** #1553: An earlier pass is a baseline, but a first-pass or peer-look list is not itself required. */
export function usesChecklistBaseline(
  baseline: string[], look: LookDocuments | undefined, recorded: boolean, width: number, round?: RoundState,
) {
  if (round?.def.kind === 'first' || !baseline.length) return false;
  if (!look?.docs) return recorded || !!look?.held || (!!look && baseline.length > width);
  return baseline.length > width || look.docs.every((id) => baseline.includes(id));
}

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

/**
 * These items in rounds on their own documents, put in the store. A document that cannot be reached now for another
 * reason (a drive that dropped) holds back only the items whose own include it (`lost`, with them); the rest of its
 * round go in rounds of their own, and if one of those cannot be sent either, its items wait too.
 */
export function ownEvidenceRounds(
  width: number, sendable: (docs: DocRecord[], unsent: string[]) => Promise<DocRecord[]>,
) {
  return async (items: ChecklistItem[], own: Map<string, DocRecord[]>, explicit = true) => {
    const rounds: (OwnGroup & { chosen: DocRecord[]; unsent: string[] })[] = [];
    const lost: [ChecklistItem, string[]][] = [];
    for (const r of packOwn(items, own, width)) {
      const round = await loadOwnEvidence(r, sendable);
      const gone = new Set(round.unsent);
      // A closed folder holds back only the items that depended on it.
      if (!explicit || !gone.size) {
        rounds.push(round);
        continue;
      }
      const rest = splitAwayItems(r.items, own, gone, lost);
      await loadRemainingOwnEvidence(packOwn(rest, own, width), sendable, rounds, lost);
    }
    return { rounds, lost };
  };
}

function splitAwayItems(
  items: ChecklistItem[], own: Map<string, DocRecord[]>, gone: ReadonlySet<string>,
  lost: [ChecklistItem, string[]][],
): ChecklistItem[] {
  const rest: ChecklistItem[] = [];
  for (const item of items) {
    const ids = (own.get(item.id) ?? []).map(({ docId }) => docId).filter((id) => gone.has(id));
    if (ids.length) lost.push([item, ids]);
    else rest.push(item);
  }
  return rest;
}

async function loadOwnEvidence(
  group: OwnGroup, sendable: (docs: DocRecord[], unsent: string[]) => Promise<DocRecord[]>,
) {
  const unsent: string[] = [];
  const docs = await sendable(group.docs, unsent);
  return { items: group.items, chosen: group.docs, docs, unsent };
}

async function loadRemainingOwnEvidence(
  groups: OwnGroup[], sendable: (docs: DocRecord[], unsent: string[]) => Promise<DocRecord[]>,
  rounds: (OwnGroup & { chosen: DocRecord[]; unsent: string[] })[], lost: [ChecklistItem, string[]][],
): Promise<void> {
  for (const group of groups) {
    const next = await loadOwnEvidence(group, sendable);
    if (group.docs.length && !next.docs.length) {
      for (const item of group.items) lost.push([item, next.unsent]);
    } else {
      rounds.push(next);
    }
  }
}

/** #417: Reconfirm every explicit source when accepting the final decision, including earlier batches. */
export async function recheckOwnEvidence(
  confirm: ConfirmPresent | undefined, note: MissingSource, dealId: string,
  required: Map<string, DocRecord[]>, seen: Map<string, Seen>,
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

type HandfulRoom = { docs: number; items: number; stuck: number; whole?: boolean };
type ReadHandful = (items: ChecklistItem[], docs: DocRecord[]) => Promise<Checked>;
type RememberHandful = (items: ChecklistItem[], seen: NonNullable<Checked>) => void;

function readHandfulPart(
  batch: { docs: DocRecord[] }, clean: Map<string, DocRecord>, size: HandfulRoom,
  check: ReadHandful, remember: RememberHandful,
) {
  return async (items: ChecklistItem[]): Promise<PartReply<Seen>> => {
    for (;;) {
      try {
        return collectHandfulPart(items, await check(items, batch.docs), remember);
      } catch (error) {
        if (!isTooLong(error)) throw error;
        const half = leadingEvidenceHalf(batch.docs, clean);
        if (!half.length) {
          const names = batch.docs.map(({ name }) => name).join(', ');
          throw Object.assign(chained(`${names}: too long to send`, error), { code: 'doctoolong' });
        }
        expected(error, 'toolong');
        batch.docs = half;
        size.docs = half.length;
      }
    }
  };
}

type HandfulRead = {
  room: HandfulRoom;
  clean: Map<string, DocRecord>;
  check: ReadHandful;
  remember: RememberHandful;
  sizeOf: (items: ChecklistItem[]) => number;
  isolate: (items: ChecklistItem[]) => Promise<Map<string, Seen | undefined>>;
  explicit: boolean;
  refused: Set<string>;
  keepRefusal: (error: unknown) => void;
};

async function readChecklistPart(
  todo: ChecklistItem[], batch: { docs: DocRecord[] }, read: HandfulRead,
  out: Map<string, Seen>, open: Map<string, Extract<Seen, { kind: 'none' }>>,
) {
  const { room, clean, check, remember, sizeOf, isolate } = read;
  const size = sizeOf(todo);
  const done = await inParts(todo, size, readHandfulPart(batch, clean, room, check, remember), room);
  if (unreachable(done.stopped)) throw done.stopped;
  const alone = (done.stopped as { code?: string } | undefined)?.code === 'doctoolong';
  if (done.size < size && !alone) room.items = done.size;
  const next = collectHandfulReplies(todo, done, await isolate(todo), out, open);
  return { done, alone, next };
}

/** Optional candidates can be left out. Required evidence is continued by the carried chain instead. */
export async function readChecklistHandfuls(items: ChecklistItem[], docs: DocRecord[], read: HandfulRead) {
  const { room, clean, explicit, refused, keepRefusal } = read;
  const out = new Map<string, Seen>();
  const open = new Map<string, Extract<Seen, { kind: 'none' }>>();
  let todo = items;
  let rest = explicit ? docs : docs.filter(({ docId }) => !refused.has(docId));
  while (todo.length && rest.length) {
    const batch = { docs: firstEvidenceBatch(rest, clean, room.docs)?.recs.map(({ rec }) => rec) ?? [] };
    const { done, alone, next } = await readChecklistPart(todo, batch, read, out, open);
    if (alone) {
      keepRefusal(done.stopped);
      if (explicit) return finishStoppedHandfuls(todo, done, true, out, open);
      for (const { docId } of batch.docs) refused.add(docId);
      room.docs = Infinity;
      rest = docs.filter(({ docId }) => !refused.has(docId));
      todo = [...next, ...done.left.map((index) => todo[index])];
      continue;
    }
    if (explicit || done.stopped !== undefined) return finishStoppedHandfuls(todo, done, false, out, open);
    rest = rest.filter((doc) => !batch.docs.includes(doc));
    todo = next;
  }
  return finishHandfuls(items, out, open, docs.filter(({ docId }) => refused.has(docId)).length, docs.length);
}

function collectHandfulPart(
  items: ChecklistItem[], seen: Checked, remember: (items: ChecklistItem[], seen: NonNullable<Checked>) => void,
): PartReply<Seen> {
  if (!seen) return { got: new Map() };
  remember(items, seen);
  const got = new Map(items.flatMap(({ id }, index) => seen.has(id) ? [[index, seen.get(id)!]] : []));
  const cut = seen.cut?.map((item) => items.indexOf(item));
  return { got, ...(cut ? { cut } : {}) };
}

function finishStoppedHandfuls(
  items: ChecklistItem[], done: PartsDone<Seen>, alone: boolean, out: Map<string, Seen>, open: Map<string, Seen>,
) {
  if (alone) {
    const reason = causeOf(done.stopped);
    for (const item of items) if (!out.has(item.id)) out.set(item.id, { ...weakOne, last: true, reason });
  } else if (isCutOff(done.stopped)) {
    markCutItems(items, done, out, open);
  } else if (done.stopped !== undefined) {
    for (const item of items) if (!out.has(item.id)) open.delete(item.id);
  }
  return finishHandfuls(items, out, open);
}
