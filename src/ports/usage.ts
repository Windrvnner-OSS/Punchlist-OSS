/** Counts for one kind of model call, summed within a run. */
export interface UsageLine {
  kind: string;
  model: string;
  calls: number;
  docs: number;
  sent: number;
  received: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  unreported: number;
}

export interface UsageRun { run: string; dealId?: string; at: string; calls: UsageLine[] }

export type UsageWriteFailure = { error: string; entry: UsageRun };

/** A damaged line cannot be reliably filtered, so it appears in every read. */
export type UsageEntry = UsageRun | { line: number; raw: string; error: string } | UsageWriteFailure;
export type UsageFilter = { dealId?: string; since?: string };
