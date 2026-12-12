import type { quotaFailure } from './aiFailure';

export type ShareFault = 'service' | 'storage' | 'access' | 'other';

/** what this PC is doing in a deal's round */
export interface Mine {
  round: string;
  epoch: number;
  lastRenew: number;
  rejoin: boolean;
  timer: ReturnType<typeof setInterval> | null;
  running: Promise<unknown> | null;
  ticking: boolean;
  tries: number;
  failingSince?: number;
  nextTry?: number;
  /** the last batch failed because nobody is signed in to the model service, not because it is out of reach */
  signedOut?: boolean;
  noOwnerSince?: number;
  /** what the last failed share said, kept for the check's refusal when this PC leaves */
  lastCause?: string;
  lastQuota?: ReturnType<typeof quotaFailure>;
  lastFault?: ShareFault;
  left: boolean;
}

/** Service health belongs to the PC and carries over when it joins an older round (#2009). */
export const serviceHealthOf = (from?: Mine) => from ? {
  tries: from.tries,
  failingSince: from.failingSince,
  nextTry: from.nextTry,
  signedOut: from.signedOut,
  lastCause: from.lastCause,
  lastQuota: from.lastQuota,
  lastFault: from.lastFault,
} : {};
