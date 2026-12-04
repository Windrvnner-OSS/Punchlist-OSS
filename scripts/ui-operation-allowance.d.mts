import type { OperationSymbol } from './ui-operation-symbols.mjs';

export interface AllowanceGroup {
  group: string;
  symbols: string[];
  files: Record<string, { source: string; column: number; chains: number[][] }[]>;
}

type OperationPath = Omit<OperationSymbol, 'line'>;

export function key(entry: OperationPath): string;
export function allowedPaths(group: AllowanceGroup): OperationPath[];
export function checkHistory(baseline: AllowanceGroup[], prior: AllowanceGroup[] | null): string[];
