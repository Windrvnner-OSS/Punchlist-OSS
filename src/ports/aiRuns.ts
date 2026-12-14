import type { CallFilter, CallLogEntry } from './calls';
import type { JobRunner } from './jobs';
import type { UsageEntry, UsageFilter } from './usage';

export interface AiRuns {
  jobs: JobRunner;
  callLog(filter?: CallFilter): Promise<CallLogEntry[]>;
  usageLog(filter?: UsageFilter): Promise<UsageEntry[]>;
}
