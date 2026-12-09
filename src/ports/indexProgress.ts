import type { Folder } from '../domain/model';
import type { IndexTiming } from './index';

export interface IndexProgress {
  folders: Folder[];
  log: string[];
  done: boolean;
  stopped?: boolean;
  /** The run ended normally, with files left for the next look. */
  deferred?: boolean;
  /** With stopped, what stopped the last run when known. */
  why?: string;
  timing?: IndexTiming;
}

/** A run may stop doing work normally before every file is ready to read. */
export function indexRunEnded(progress: IndexProgress): boolean {
  return progress.done || progress.deferred === true;
}
