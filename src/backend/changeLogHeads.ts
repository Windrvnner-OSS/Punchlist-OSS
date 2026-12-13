/**
 * The rules that settle a record's current versions (see `Combined.state` in changeLog.ts), one helper per rule. Each
 * takes the versions still standing and returns those that stand after it: versions that say the same thing are one,
 * an import made on two PCs is one import, and a Recently deleted entry gives way where it should. Nothing here picks a
 * winner between two versions that say different things: those stay a choice for a person.
 */
import { appendAll } from '../domain/appendAll';
import { namesMatch } from '../domain/names';
import { sameContent } from '../domain/versions';
import { foldedWordingKey } from '../domain/checklist';
import type { RecordKind } from '../domain/model';
import type { Ver } from './changeLines';

/** The versions taken in so far, as the rules read them. */
export interface VersionGraph {
  version(ver: string): Ver | undefined;
  /** whether the version has been withdrawn, as if never written (the undo of a choice) */
  withdrawn(ver: string): boolean;
}

/** the versions a version was based on that have been taken in and not withdrawn, delete markers included */
export function standingParents(graph: VersionGraph, version: Ver): Ver[] {
  const out: Ver[] = [];
  for (const ver of version.base) {
    const parent = graph.version(ver);
    if (parent && !graph.withdrawn(ver)) out.push(parent);
  }
  return out;
}

/**
 * Compare imported questions without their numbers. Wording uses the existing import ID key; Submitted by, Workstream,
 * Responded by and the response's author use the name rule: a spelling that differs only in capitals or accents is the
 * same name (#262).
 */
function sameImported(a: unknown, b: unknown): boolean {
  const other = withNamesOf(a, b);
  return sameContent(asImportReadsIt(a), asImportReadsIt(other));
}

const importRecord = (data: unknown) =>
  data && typeof data === 'object' ? data as Record<string, unknown> : {};

/** `b` with each name `a` spells differently only in capitals or accents written as `a` spells it */
function withNamesOf(a: unknown, b: unknown): unknown {
  const first = importRecord(a);
  const second = importRecord(b);
  const spelled = (left: unknown, right: unknown) =>
    typeof left === 'string' && typeof right === 'string' && namesMatch(left, right) ? left : right;
  const author = spelled(importRecord(first.provenance).actor, importRecord(second.provenance).actor);
  return {
    ...second,
    askedBy: spelled(first.askedBy, second.askedBy),
    workstream: spelled(first.workstream, second.workstream),
    respondedBy: spelled(first.respondedBy, second.respondedBy),
    ...(second.provenance ? { provenance: { ...importRecord(second.provenance), actor: author } } : {}),
  };
}

/** what an import's id is made from, so two PCs' imports of the same row read the same */
function asImportReadsIt(data: unknown): unknown {
  if (!data || typeof data !== 'object') return data;
  const question = data as { text?: unknown; body?: unknown; onLists?: unknown };
  return {
    ...data,
    n: undefined,
    text: words(question.text),
    ...(Array.isArray(question.body) ? { body: question.body.map(words) } : {}),
    ...(question.onLists ? { onLists: marksAsImportReadsThem(question.onLists) } : {}),
  };
}

const words = (value: unknown) => (typeof value === 'string' ? foldedWordingKey(value) : value);

/**
 * A finding an issues list made is read the same way: counsel's words in its detail and on its marks, as its id
 * reads them. A mark's list is its file's id: the name each PC saved the same file under is only what is shown.
 */
function marksAsImportReadsThem(marks: unknown): unknown {
  if (!Array.isArray(marks)) return marks;
  return marks.map((mark) => {
    if (!mark || typeof mark !== 'object') return mark;
    const ofFile = (mark as { doc?: unknown }).doc ? { list: undefined } : {};
    return { ...mark, text: words((mark as { text?: unknown }).text), ...ofFile };
  });
}

/** how many versions lie behind a version, itself included, deletes counted */
function depth(graph: VersionGraph, version: Ver): number {
  const seen = new Set<string>();
  const walk = [{ current: version, level: 1 }];
  let deepest = 0;
  while (walk.length) {
    const { current, level } = walk.pop()!;
    deepest = Math.max(deepest, level);
    if (seen.has(current.ver)) continue;
    seen.add(current.ver);
    // #2277: keep the original depth-first parent order without growing the call stack.
    for (const parent of standingParents(graph, current).reverse()) {
      walk.push({ current: parent, level: level + 1 });
    }
  }
  return deepest;
}

/** Two versions say the same: both delete, or both write the same content (#2275) */
export const sameVersion = (a: Ver, b: Ver) => !!a.del === !!b.del && (!!a.del || sameContent(a.data, b.data));

/**
 * Versions that say the same thing are one version, and the oldest stands for them (the rev, counted in state(), never
 * goes back when an equal version written with less history arrives). For a question or a finding the furthest
 * along stands for them instead, so a PC's own edit stays what it shows (and can undo) when another PC's equal import
 * arrives.
 */
export function oneOfEqual(heads: Ver[], kind: RecordKind, graph: VersionGraph): Ver[] {
  const distinct: Ver[] = [];
  for (const head of heads) {
    const i = distinct.findIndex((d) => sameVersion(d, head));
    if (i < 0) {
      distinct.push(head);
      continue;
    }
    const furthestStands = kind === 'question' || kind === 'finding';
    if (furthestStands && depth(graph, head) > depth(graph, distinct[i])) distinct[i] = head;
  }
  return distinct;
}

/** A question, deterministic checklist item, or finding from an issues list can be created on two PCs. */
const madeTwice = (kind: RecordKind, version: Ver) => {
  if (kind === 'question' || kind === 'item') return true;
  return kind === 'finding' && !version.del && (version.data as { aiTitle?: unknown } | undefined)?.aiTitle === true;
};
/** A version that created the record independently of any other version. */
const isCreation = (kind: RecordKind, version: Ver) =>
  !version.del && !version.beside && version.base.length === 0 && madeTwice(kind, version);
const sameQuestion = (a: Ver, b: Ver) => sameImported(a.data, b.data);

/** whether the rule of `oneImport` has anything to do: a creation or an import's Undo stands beside another version */
export function mayBeOneImport(heads: Ver[], kind: RecordKind): boolean {
  if (kind !== 'question' && kind !== 'finding') return false;
  return heads.length > 1 && heads.some((head) => isCreation(kind, head) || head.undoesImport);
}

/**
 * A question made on two PCs that says the same thing is one question, even after one PC changed or deleted its
 * copy: the other PC's creation is set aside as the same creation, and the change stands. The two imports may have
 * numbered it differently (one PC already held the file's number, or the row had none). The display number can
 * differ and still refer to the same question,
 * never a choice for a person. The higher number stands, in every PC alike: a PC gives a row a number other than the
 * file's only past numbers it holds. Findings an issues list made are set aside the same way: the creation the
 * model titled on the other PC is the same creation, so a person's close or edit before the sync stands and nobody is
 * asked to choose again.
 */
export function oneImport(heads: Ver[], kind: RecordKind, graph: VersionGraph): Ver[] {
  let standing = withoutTwinCreations(heads, kind);
  standing = withoutUndoneTwins(standing, kind, graph);
  const made = creationsBelow(
    standing.flatMap((head) => head.base),
    kind,
    graph,
  );
  if (!made.length) return standing;
  return standing.filter((head) => !isCreation(kind, head) || !made.some((m) => sameQuestion(m, head)));
}

/** of two creations that are the same question, the one with the higher number stands, else the one listed first */
function withoutTwinCreations(heads: Ver[], kind: RecordKind): Ver[] {
  const number = (version: Ver) => Number((version.data as { n?: unknown } | undefined)?.n) || 0;
  const creations = heads.filter((head) => isCreation(kind, head));
  const outranks = (other: Ver, head: Ver) => {
    if (number(other) !== number(head)) return number(other) > number(head);
    return heads.indexOf(other) < heads.indexOf(head);
  };
  return heads.filter((head) => {
    if (!isCreation(kind, head)) return true;
    return !creations.some((other) => other !== head && sameQuestion(other, head) && outranks(other, head));
  });
}

/**
 * An import's Undo takes back only its own PC's copy: where another PC imported the same question, that one still
 * stands, as it would have had the two never met. Only an Undo: a person's delete of the question stands over the other
 * copy.
 */
function withoutUndoneTwins(heads: Ver[], kind: RecordKind, graph: VersionGraph): Ver[] {
  // what another PC made and still holds: its creation standing as it is, or the creation under a later edit of it
  const held = heads
    .filter((head) => !head.del)
    .flatMap((head) => {
      if (head.base.length > 0) return creationsBelow(head.base, kind, graph);
      return isCreation(kind, head) ? [head] : [];
    });
  return heads.filter((head) => {
    if (!head.del || !head.undoesImport) return true;
    const undone = creationsBelow(head.base, kind, graph);
    return !undone.some((creation) => held.some((other) => sameQuestion(creation, other)));
  });
}

/** The versions behind these, excluding withdrawn branches. */
function versionsBelow(bases: string[], graph: VersionGraph): Ver[] {
  const out: Ver[] = [];
  const seen = new Set<string>();
  const walk = [...bases];
  while (walk.length) {
    const ver = walk.pop()!;
    if (seen.has(ver) || graph.withdrawn(ver)) continue;
    seen.add(ver);
    const version = graph.version(ver);
    if (!version) continue;
    out.push(version);
    appendAll(walk, version.base);
  }
  return out;
}

const creationsBelow = (bases: string[], kind: RecordKind, graph: VersionGraph) =>
  versionsBelow(bases, graph).filter((version) => isCreation(kind, version));

type Snapshot = { kind?: unknown; snapshot?: unknown; removedWith?: unknown; undoesImport?: unknown };
const noteOf = (version: Ver) => version.data as Snapshot | undefined;

/**
 * The rules for the notes in Recently deleted, in order. `questionLive`: whether the question of the same id is live.
 */
export function tombstoneHeads(heads: Ver[], questionLive: () => boolean): Ver[] {
  let standing = heads;
  if (standing.length > 1) standing = oneNoteForTwinDeletes(standing);
  if (standing.length) standing = undoNoteGivesWay(standing, questionLive);
  if (standing.length > 1) standing = newestCopyFirst(standing);
  return standing;
}

/**
 * Two PCs that each undid their import of the same question each put it in Recently deleted: one deletion, the oldest.
 * So too two PCs that each removed the same issues list: each made the same finding's deletion, even when an
 * earlier removal's Undo left the deletion a history (removed, undone, then removed again on both PCs).
 */
function oneNoteForTwinDeletes(heads: Ver[]): Ver[] {
  const twinable = heads.filter((head) => {
    if (head.del) return false;
    const note = noteOf(head);
    const undoneImport = head.base.length === 0 && note?.kind === 'question';
    return undoneImport || (note?.kind === 'finding' && typeof note?.removedWith === 'string');
  });
  return heads.filter((head) => {
    if (!twinable.includes(head)) return true;
    const sameNote = (other: Ver) => sameImported(noteOf(other)?.snapshot, noteOf(head)?.snapshot);
    return !twinable.some((other) => heads.indexOf(other) < heads.indexOf(head) && sameNote(other));
  });
}

/**
 * An import's Undo puts what it took back in Recently deleted, marked as an Undo's. Such a deletion gives way:
 * to a person's deletion of the same question (whose copy may hold what they typed), and to the question itself when
 * another PC's import of it still stands, so the question is not both live and deleted.
 */
function undoNoteGivesWay(heads: Ver[], questionLive: () => boolean): Ver[] {
  const byUndo = (head: Ver) => !head.del && noteOf(head)?.undoesImport === true;
  if (heads.some((head) => !head.del && !byUndo(head))) return heads.filter((head) => !byUndo(head));
  if (heads.every(byUndo) && questionLive()) return [];
  return heads;
}

/**
 * A record deleted on two PCs has two deletion notes, and nobody is asked to choose between those. The note
 * whose copy of the record has the higher version number comes first, the same on every PC. Where one PC deleted a
 * version built on the one the other PC deleted (it edited, then deleted), that is the later one, so Restore brings
 * back the last thing typed whichever PC's clock says it deleted first. Two notes of edits that never met follow the same order;
 * notes of the same version number stay oldest first.
 */
function newestCopyFirst(heads: Ver[]): Ver[] {
  const revOfCopy = (head: Ver) => Number((noteOf(head)?.snapshot as { rev?: unknown } | undefined)?.rev) || 0;
  return heads
    .map((head, index) => ({ head, index }))
    .sort((a, b) => revOfCopy(b.head) - revOfCopy(a.head) || a.index - b.index)
    .map((x) => x.head);
}

/** #2: Fold equivalent re-creations before equal heads can obscure a person's edit, including Clear. */
function itemRecreationsGiveWay(heads: Ver[], graph: VersionGraph): Ver[] {
  if (heads.length < 2) return heads;
  const origins = heads.filter((head) => !head.del && !head.beside && head.base.length)
    .flatMap((later) => creationsBelow(later.base, 'item', graph));
  return heads.filter((head) => !isCreation('item', head)
    || !origins.some((origin) => origin.ver !== head.ver && sameContent(origin.data, head.data)));
}

/** The bases of a write that changed only item bookkeeping. */
function bookkeepingParents(head: Ver, graph: VersionGraph): Ver[] {
  if (head.del || head.beside) return [];
  const parents = standingParents(graph, head);
  return parents.length === head.base.length && parents.every((parent) => !parent.del
    && sameContent(parent.data, head.data)) ? parents : [];
}

/** #2: A bookkeeping edit gives way only when another tip already carries the history it preserves. */
function bookkeepingCovered(head: Ver, other: Ver, graph: VersionGraph): boolean {
  const walk = bookkeepingParents(head, graph);
  if (!walk.length || other.del || other.beside || sameContent(head.data, other.data)) return false;
  const history = versionsBelow(other.base, graph);
  const known = new Set(history.map(({ ver }) => ver));
  const creations = history.filter((version) => isCreation('item', version));
  while (walk.length) {
    const parent = walk.pop()!;
    if (known.has(parent.ver)) continue;
    known.add(parent.ver);
    const twin = isCreation('item', parent) && creations.some((origin) => sameContent(origin.data, parent.data));
    if (twin) continue;
    const bases = bookkeepingParents(parent, graph);
    if (!bases.length) return false;
    appendAll(walk, bases);
  }
  return true;
}

function bookkeepingGivesWay(heads: Ver[], graph: VersionGraph): Ver[] {
  const changed = heads.filter((head) =>
    !heads.some((other) => other !== head && bookkeepingCovered(head, other, graph)));
  return changed.length ? changed : heads;
}

/** Resolve duplicate and bookkeeping item writes while preserving competing content edits. */
export function itemHeads(tips: Ver[], graph: VersionGraph): Ver[] {
  if (tips.length < 2) return tips;
  const recreated = itemRecreationsGiveWay(tips, graph);
  return oneOfEqual(bookkeepingGivesWay(recreated, graph), 'item', graph);
}

/**
 * A finding put back from Deleted on two PCs, each from the same deletion, as it was then: one PC went on to change
 * or delete it before the other's restore arrived (an issues list's Undo on one PC, a restore by hand on the other).
 * The restore that went no further brings nothing the other has not: it gives way, so the change stands with nothing
 * to choose (#401). Two changes made after the restores stay two versions for a person to choose between.
 */
export function restoredTwiceGivesWay(heads: Ver[], graph: VersionGraph): Ver[] {
  return heads.filter((head) => !heads.some((other) => other !== head && wentOnFrom(head, other, graph)));
}

/** whether `later` descends from a restore, other than `restore` itself, of the same deletion to the same content */
function wentOnFrom(restore: Ver, later: Ver, graph: VersionGraph): boolean {
  if (!isRestore(restore, graph)) return false;
  const sameDeletion = (version: Ver) => version.base.length === restore.base.length
    && version.base.every((ver) => restore.base.includes(ver));
  const seen = new Set<string>();
  const walk = [later];
  while (walk.length) {
    const version = walk.pop()!;
    if (seen.has(version.ver)) continue;
    seen.add(version.ver);
    const twin = version !== restore && !version.del && sameDeletion(version);
    if (twin && sameContent(version.data, restore.data)) return true;
    appendAll(walk, standingParents(graph, version));
  }
  return false;
}

/** a version that puts the record back: based only on delete markers */
function isRestore(version: Ver, graph: VersionGraph): boolean {
  if (version.del || !version.base.length) return false;
  const parents = standingParents(graph, version);
  return parents.length === version.base.length && parents.every((parent) => parent.del);
}
