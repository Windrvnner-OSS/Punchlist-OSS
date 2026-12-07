import type { Result } from '../domain/result';

/** One failure, with what the service itself said. */
export interface FailureLine {
  at: string;
  /** what was being done, such as "draft" */
  what: string;
  /** the record it was done for */
  id: string;
  /** the failure's words, with what the service said */
  cause: string;
  /** the model's reply when the app could not use it, exactly as it came */
  reply?: string;
}

/** This PC's failure log, kept in its own files outside the preferences. */
export interface FailureLog {
  /** Keep one failure; the oldest go first once the log passes its size cap. */
  record(line: FailureLine): Result<void>;
  /** Every kept failure, oldest first; a damaged line is returned as it is, never dropped. */
  read(): FailureLine[];
}
