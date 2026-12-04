export interface OperationSymbol {
  file: string;
  line: number;
  column: number;
  source: string;
  chain: string;
  occurrence: number;
}

export function scanOperationSymbols(root: string, files: string[]): OperationSymbol[];
