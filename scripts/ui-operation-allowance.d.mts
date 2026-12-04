import type { OperationSymbol } from './ui-operation-symbols.mjs';

export interface AllowanceGroup {
  group: string;
  symbols: string[];
  files: Record<string, { source: string; column: number; chains: number[][] }[]>;
}

type OperationPath = Omit<OperationSymbol, 'line'>;

export function entryKey(entry: OperationPath): string;
export function key(entry: Pick<OperationPath, 'file' | 'chain' | 'occurrence'>): string;
export function allowedPaths(group: AllowanceGroup): OperationPath[];
export function numberedPaths(baseline: AllowanceGroup[]): (OperationPath & { group: string })[];
export function compareHits(hits: OperationSymbol[], baseline: AllowanceGroup[]): string[];
export function checkHistory(
  baseline: AllowanceGroup[], prior: AllowanceGroup[] | null, hits?: OperationSymbol[],
): string[];
