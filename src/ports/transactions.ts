import type { AuditEntry, RecordKind } from '../domain/model';

/**
 * expectedRev: number = optimistic check; null = must not exist yet; 'any' = overwrite without a check.
 * `resolves` is set when a person chose between versions of this record: the ids of every version the write replaces.
 */
/**
 * `keepsSchema` updates known fields on the stored record, even on records from a newer build.
 * The record keeps the newer schema.
 */
/**
 * `seen` names the versions the writer saw for a kind whose conflicts have no chooser, such as deletion notes.
 * A new version the writer has not seen causes a conflict refusal.
 * `alongside` and `deletedAlongside` copy existing alternatives beside the `data` of a new record.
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
  /** Write a second version beside the current one, as when restoring from Deleted while the record is live. */
  beside?: boolean;
}
/** A choice to keep a record deleted names every version it replaces in `resolves`. */
export interface Delete {
  kind: RecordKind;
  id: string;
  expectedRev: number | null;
  resolves?: string[];
  /** As on Write. */
  seen?: string[];
  /** Keep the same question if another PC independently imported it. */
  undoesImport?: true;
}

/**
 * One of two or more versions of a record that were written on different PCs, neither knowing of the other.
 * `by` is the person, `from` the PC's name, and `at` the time. `here` marks a version written on this PC.
 * The backend never chooses between them.
 */
/** A deleted version carries its snapshot in `held` when available. */
export interface Version {
  id: string;
  by: string;
  from: string;
  at: string;
  data: unknown;
  here?: boolean;
  deleted?: boolean;
  /** For a delete, the record as the deleting PC had it, from the deletion note written with the delete. */
  held?: unknown;
  /** of a question's version: every draft request its history held, so a choice can tell a draft it never saw (#22) */
  drafts?: string[];
}

export type ExpectedMembers = { dealId: string; kind: RecordKind; ids: string[] };

export interface Transaction {
  writes: Write[];
  deletes?: Delete[];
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
  /** Index membership changes. Removing an ID from the index requires deleting that record in this transaction. */
  index?: { dealId: string; add?: { kind: RecordKind; id: string }[]; remove?: { kind: RecordKind; id: string }[] };
  /** Remove everything filed under this deal, including its history and index. */
  purgeDeal?: string;
  /** With `purgeDeal`, what this PC had seen when deletion began, so other PCs can recover later work. */
  seen?: Seen;
  /** #1739: Refuse a hosted purge if this install wrote to the deal after its observation. */
  checkLocalSeen?: true;
  /** Undo a choice by putting these versions of the record back into conflict in the same transaction. */
  reopen?: { kind: RecordKind; id: string; versions: Version[] }[];
  /** Who made the change when its audit entries cannot identify the actor, as when copying another deal's history. */
  by?: string;
}
