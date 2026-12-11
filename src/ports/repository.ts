import type { AuditEntry, RecordKind } from '../domain/model';
import type { Result } from '../domain/result';
import type { Loaded } from './loaded';
import type { Seen, Transaction } from './transactions';

/** What a backend that shares records between PCs can say about the others. */
export interface SyncState {
  /** this PC, as the others see it */
  self: {
    id: string;
    label: string;
    /** What the person must know about this PC, shown until it clears, such as a copied install. */
    note?: string;
  };
  /** Other PCs whose changes this one has read, with the time of the newest change received. */
  peers: { id: string; label: string; by: string; lastChangeAt: string | null }[];
  /** Changes held until the versions they depend on arrive. Nothing is blocked meanwhile. */
  waiting: {
    pc: string;
    /** The PC name, or null if none of its changes has arrived. */
    label: string | null;
    from: string[];
    changes: number;
    /** When the newest held change was made, not when the change it waits on was made. */
    since: string;
    deals: string[];
  }[];
  /** When this PC lost touch with the shared folder, absent while in touch. */
  outOfTouchSince?: string;
  /** Records with competing versions, marked where shown once their deal is open. */
  clashes?: { dealId: string; kind: import('../domain/model').ClashKind; id: string }[];
  /** Deals another PC deleted without seeing this PC's changes, until recovery keeps them. */
  unseen?: {
    dealId: string;
    name: string;
    /** Who deleted the deal and on which PC. */
    by: string;
    from: string;
    at: string;
    /** How many local changes the deleting PC had not seen. */
    changes: number;
  }[];
}

/** What `recover` made: the copy's deal id, and each record's id in it by its id in the deleted deal. */
export interface Recovered { dealId: string; ids: Record<string, string> }

export interface Repository {
  get(kind: RecordKind, id: string): Promise<Result<Loaded | null>>;
  /** every record of a kind, optionally limited to one deal's index */
  list(kind: RecordKind, dealId?: string): Promise<Result<Loaded[]>>;
  /** Optional indexed subset for #1571, in the same order as the full question list. */
  draftAnswerCandidates?(dealId: string): Promise<Result<Loaded[]>>;
  /** all-or-nothing; rejects with conflict/storageFull/unreachable */
  transaction(tx: Transaction): Promise<Result<Record<string, number> /* id → new rev */>>;
  audit(recordId: string): Promise<Result<AuditEntry[]>>;
  /** fires when another tab or user changed a record; `{kind: 'sync'}` when what sync() reports has changed */
  watch(onChange: (change: { kind: RecordKind | 'sync'; id: string }) => void): () => void;
  /** Only shared backends report sync state. Asking also means "look again now". */
  sync?(): Promise<Result<SyncState>>;
  /**
   * Optional, with `sync`. Save an unseen deal and all its local records as a new deal in the person's list.
   * Asked again, returns the copy already made.
   */
  recover?(dealId: string, o: { name: string; person: string }): Promise<Result<Recovered>>;
  /** Changes this PC has taken in, observed when starting a deal deletion and submitted with the delete. */
  seen?(dealId?: string): Promise<Result<Seen>>;
  /** #1739: Verify that this install has no new work on the deal since the deletion observation. */
  checkLocalSeen?(dealId: string, seen: Seen): Promise<Result<void>>;
}
