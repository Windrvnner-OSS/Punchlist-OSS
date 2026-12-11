import type { AuditEntry, Operation, RecordKind } from '../domain/model';

/**
 * expectedRev: number = optimistic check; null = must not exist yet; 'any' = overwrite without a check.
 * `resolves` is set when a person chose between versions of this record: the ids of every version the write replaces.
 */
/**
 * `keepsSchema`: the write is the stored record as it is, with known fields added or changed (the backend's
 * `updated` mark). It is allowed on a record from a newer build, and the record keeps that build's schema.
 */
/**
 * `seen`: for a kind nobody is shown a choice for (a deletion note, a person's own list of deals), the versions the
 * writer had in front of it when the record had more than one. A write to such a record that has gained a version
 * the writer did not see is refused as a conflict, so a Store that had not yet read another PC's deletion note
 * cannot set it aside.
 * `alongside`, `deletedAlongside`: on a new record only, more versions of it that stand beside `data` as a choice
 * (other data, or the record deleted): a copy of a record that had two
 */
/** the lines taken in, by PC, as runs of line numbers */
export type Seen = Record<string, [number, number][]>;
export interface Write {
  kind: RecordKind;
  id: string;
  data: unknown;
  expectedRev: number | null | 'any';
  resolves?: string[];
  keepsSchema?: boolean;
  seen?: string[];
  alongside?: unknown[];
  deletedAlongside?: boolean;
  /**
   * written beside the record's current version, not after it: the two stand as two versions for a person to choose
   * between (a version brought back from Deleted while the record is there)
   */
  beside?: boolean;
}
/**
 * `resolves` as on Write: a person chose the deleted version of a record that had two; the ids of every version it
 * replaces.
 */
export interface Delete {
  kind: RecordKind;
  id: string;
  expectedRev: number | null;
  resolves?: string[];
  /** as on Write */
  seen?: string[];
  /**
   * `undoesImport`: the delete takes back a question an import made, so the same question imported on another PC
   * still stands
   */
  undoesImport?: true;
}

/**
 * One of two or more versions of a record that were written on different PCs, neither knowing of the other.
 * `by` is the person, `from` the PC's name, `at` when it was written, and `here` is true for the one written on
 * this PC.
 * The backend never chooses between them.
 */
/** `deleted`: this version is the record deleted, by someone who had not seen the other version; it has no data. */
export interface Version {
  id: string;
  by: string;
  from: string;
  at: string;
  data: unknown;
  here?: boolean;
  deleted?: boolean;
  /**
   * of a deleted version: the record as the deleting PC had it (the copy in the deletion note written with the
   * delete), so a person sees what was deleted
   */
  held?: unknown;
  /** of a question's version: every draft request its history held, so a choice can tell a draft it never saw (#22) */
  drafts?: string[];
}

type ExpectedMembers = { dealId: string; kind: RecordKind; ids: string[] };

export interface Transaction {
  writes: Write[];
  deletes?: Delete[];
  /** Complete the operation's first settled receipt after its shared change has assigned the actual revisions. */
  completeReceipt?: (revs: Record<string, number>) => Operation;
  /**
   * Read-only preconditions: each record must still be at this rev (0 when it does not exist) at commit, or the whole
   * transaction is refused with a conflict. Nothing is written to these records (#88).
   */
  expects?: { kind: RecordKind; id: string; rev: number }[];
  /**
   * Read-only set precondition: the records of this kind that exist under the deal at commit must be exactly these ids,
   * so a record that arrived after the plan, which no rev can name, refuses the transaction (#410).
   */
  expectsMembers?: ExpectedMembers | ExpectedMembers[];
  audit?: AuditEntry[];
  /**
   * index membership changes: record ids filed under a deal. `remove` goes with a delete of the same record in the
   * same transaction; on its own it takes nothing off, since a filed record is listed until it is deleted
   */
  index?: { dealId: string; add?: { kind: RecordKind; id: string }[]; remove?: { kind: RecordKind; id: string }[] };
  /**
   * remove everything filed under this deal in the same transaction: its questions, findings and tombstones, their
   * history, and its index
   */
  purgeDeal?: string;
  /**
   * with `purgeDeal`: what this PC had taken in when the person began deleting the deal (`Repository.seen`), so work
   * that arrives while they confirm is kept on the PC that made it
   */
  seen?: Seen;
  /** #1739: Refuse a hosted purge if this install wrote to the deal after its observation. */
  checkLocalSeen?: true;
  /**
   * Undo of a choice between versions: these versions stand again, unchosen. The record is written in the same
   * transaction.
   */
  reopen?: { kind: RecordKind; id: string; versions: Version[] }[];
  /**
   * who made the change, where its history entries do not say (they are a copy of others' history, say); else the
   * first entry's actor
   */
  by?: string;
}
