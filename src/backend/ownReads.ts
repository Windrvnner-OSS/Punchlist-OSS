// Group checklist evidence into model calls and combine the replies from those calls.
import { SERVICE } from '../control';
import type { Source } from '../domain/model';
import type { ChecklistItem } from './ai';
import type { DocRecord } from './documents';
import { CUT_BEFORE_IT, CUT_ON_IT, type ChangeShare } from './limits';
import type { PieceFacts, RoundState } from './rounds';
import type { PartsDone } from './parts';

export type Seen =
  | { kind: 'ok'; where: Source[] }
  | { kind: 'none'; need: string }
  | {
    kind: 'weak'; why: string; said?: unknown; reason?: string;
    beforeCorrection?: Extract<Seen, { kind: 'ok' | 'finding' }>;
    /** cut off or too long even alone: not asked again in this look */
    last?: boolean;
    /** not asked at all: asked again as a first look */
    unasked?: boolean;
  }
  | { kind: 'finding'; title: string; workstream: string; body: string[]; sources: Source[] };
/** A finding decides the look. Otherwise a weak batch prevents a pass. */
export function combineOwnLooks(previous: Seen | undefined, reply: Seen): Seen {
  if (previous?.kind === 'finding') return previous;
  if (!previous || reply.kind === 'finding') return reply;
  if (previous.kind === 'weak') return previous;
  if (reply.kind === 'weak') return reply;
  if (previous.kind === 'ok' && reply.kind === 'ok') {
    return { kind: 'ok', where: [...previous.where, ...reply.where] };
  }
  return reply.kind === 'ok' ? reply : previous;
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
  fix: boolean;
};
export type Checked = (Map<string, Seen> & { cut?: ChecklistItem[]; docs?: string[]; away?: string[] }) | null;

export type HandfulOptions = {
  redo?: CheckHow['redo'];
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

export function finishHandfuls(
  items: ChecklistItem[], out: Map<string, Seen>, open: Map<string, Seen>, unsent: number, total: number,
) {
  const weakLong: Seen = {
    kind: 'weak', last: true, why: 'A document for it was too long to send.',
    reason: `A document it was to be checked against was too long to send to ${SERVICE}.`,
  };
  for (const it of items) {
    if (out.has(it.id)) continue;
    const reply = open.get(it.id);
    if (unsent === total || (unsent && reply)) out.set(it.id, weakLong);
    else if (reply) out.set(it.id, reply);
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
export type OwnReader = (items: ChecklistItem[], docs: DocRecord[]) => Promise<Map<string, Seen> | null>;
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
export function groupOwnChunks(items: ChecklistItem[], own: Map<string, DocRecord[]>, width: number): OwnGroup[] {
  const groups = new Map<string, OwnGroup>();
  for (const item of items) {
    const docs = [...own.get(item.id)!].sort((left, right) =>
      left.docId < right.docId ? -1 : left.docId > right.docId ? 1 : 0);
    for (let at = 0; at < docs.length; at += width) addOwnGroup(groups, item, docs.slice(at, at + width));
  }
  return [...groups.keys()].sort().map((key) => groups.get(key)!);
}

export function collectOwnBatch(
  part: OwnGroup, replies: Map<string, Seen> | null, readFor: ReadonlyMap<string, Set<string>>,
  seen: Map<string, Seen>, sent: Map<string, Set<string>>, next: Map<string, OwnGroup>,
) {
  for (const item of part.items) {
    const readIds = readFor.get(item.id);
    const all = sent.get(item.id)!;
    for (const id of readIds ?? []) all.add(id);
    seen.set(item.id, combineOwnLooks(seen.get(item.id), replies?.get(item.id) ?? weakOne));
    const unread = part.docs.filter((doc) => !readIds?.has(doc.docId));
    if (unread.length && unread.length < part.docs.length) addOwnGroup(next, item, unread);
  }
}

export function unreadOwnIds(docs: DocRecord[], sent: ReadonlySet<string>): string[] {
  return docs.filter((doc) => !sent.has(doc.docId)).map((doc) => doc.docId);
}

/** Keep a specific model-path failure, such as a file refused as too long. */
export function markMissingOwnReply(seen: Map<string, Seen>, id: string, reason: string) {
  const previous = seen.get(id);
  if (previous?.kind === 'weak') {
    if (!previous.reason) seen.set(id, { ...previous, reason });
  } else {
    seen.set(id, combineOwnLooks(previous, { ...weakOne, reason }));
  }
}

export function indexedOwnDocs(ids: Iterable<string>, byId: ReadonlyMap<string, DocRecord>): DocRecord[] {
  return [...ids].map((id) => byId.get(id)).filter((record): record is DocRecord => !!record);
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

/**
 * These items in rounds on their own documents, put in the store. A document that cannot be reached now for another
 * reason (a drive that dropped) holds back only the items whose own include it (`lost`, with them); the rest of its
 * round go in rounds of their own, and if one of those cannot be sent either, its items wait too.
 */
export function ownEvidenceRounds(
  width: number, sendable: (docs: DocRecord[], unsent: string[]) => Promise<DocRecord[]>,
  away: (ids: string[]) => string[],
) {
  return async (items: ChecklistItem[], own: Map<string, DocRecord[]>) => {
    const rounds: (OwnGroup & { chosen: DocRecord[]; unsent: string[] })[] = [];
    const lost: [ChecklistItem, string[]][] = [];
    for (const r of packOwn(items, own, width)) {
      const round = await loadOwnEvidence(r, sendable);
      const gone = new Set(away(round.unsent));
      // A closed folder holds back only the items that depended on it.
      if (!gone.size) {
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
