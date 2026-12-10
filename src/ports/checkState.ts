import type { CheckSummary } from './checkSummary';

/**
 * Another PC working on a deal, as the person is told of it: the person signed in at it (`who`, as the model service's
 * whoami gives it, such as "jdoe") and the PC's own name (`pc`, its device id). `same` says another PC in the check,
 * this one included, has the same person name, so the device id is needed to tell them apart.
 */
export interface Someone { who?: string; pc: string; same: boolean }
export interface CheckDelivery {
  incomplete: boolean;
  saves: { id: string; stream?: 'journal'; effect?: string; state: 'checking' | 'refused' | 'held'; cause?: string }[];
}
export interface SaveDelivery {
  status: 'committed' | 'pending' | 'refused';
  delivery: CheckDelivery;
}
export interface CheckState {
  delivery?: CheckDelivery;
  /** Null until everything has been checked once. */
  at: string | null;
  /** The last quick check, if it overturned more than `limits.deepOfferPercent` in its spot check. */
  offerDeep: { size: number; overturned: number } | null;
  /**
   * What the latest check left unsettled, when it ended, and whether documents have changed since.
   * Null means it left nothing out. Backends that omit this cannot recheck only those items.
   */
  left?: { items: number; findings: number; at: string; changed: boolean } | null;
  /** The outcome of a check requested here that ended while this PC was out of sync with the team folder, told once. */
  ended?: {
    summary?: CheckSummary;
    failed?: string;
    /** a check asked for while out of sync that no round took up: the host starts it now, as asked */
    restart?: 'quick' | 'deep' | 'rest';
  };
  /** The other PCs in the round and what this PC is waiting for, if anything. */
  checking?: {
    with: Someone[];
    quiet: (Someone & { since: string })[];
    retryUntil?: string;
    /** The foreground retry wait has ended. The check carries on by itself. */
    away?: boolean;
    waitingFor?: Someone;
    signIn?: boolean;
    /** A spend cap, storage fault, or other fault has its own retry wording (#450, #457). */
    why?: { reason: 'quota' | 'storage' | 'other'; message: string; everyMs: number };
  };
}
