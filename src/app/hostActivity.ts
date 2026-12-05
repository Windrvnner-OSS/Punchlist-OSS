import type { DealId } from '../domain/model';
import type { FolderSearch, Research } from '../ports';

export interface HostActivity {
  suggestionChecks: Record<string, 'asking' | 'failed'>;
  researching: Record<string, Research>;
  reassessing: string[];
  indexStalled: string[];
  indexWaiting: Record<string, 'away' | 'retry'>;
  indexWhy: Record<string, string>;
  batch: null | { dealId: DealId; total: number; done: number; stopping: boolean };
  memoBusy: string[];
  missingFolders: FolderSearch | null;
}

export const activityKeys = [
  'researching', 'suggestionChecks', 'reassessing', 'indexStalled', 'indexWaiting', 'indexWhy',
  'batch', 'memoBusy', 'missingFolders',
] as const satisfies readonly (keyof HostActivity)[];

export const initialHostActivity = (): HostActivity => ({
  researching: {},
  suggestionChecks: {},
  reassessing: [],
  indexStalled: [],
  indexWaiting: {},
  indexWhy: {},
  batch: null,
  memoBusy: [],
  missingFolders: null,
});
