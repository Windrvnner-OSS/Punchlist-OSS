/** Revisions are for ordering snapshots and watch messages from one backend. */
export interface LocalSnapshot {
  revision: number;
  values: Record<string, unknown>;
}

export interface LocalChange {
  revision: number;
  key: string;
  value: unknown;
}

export interface LocalReceipt {
  change: LocalChange;
  stale?: true;
}
