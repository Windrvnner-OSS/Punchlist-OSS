import { MemoryKeptImports } from '../../src/adapters/keptImports';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { initializeKeptImports, keptImportsReady } from '../../src/app/keptImports';
import type { QaChoices } from '../../src/app/qaImport';
import type { ImportTable } from '../../src/app/transfer';

export const NAME = 'Portfolio lender requests.csv';

export async function useKeptPort(port = new MemoryKeptImports()) {
  initializeKeptImports(port);
  await keptImportsReady;
  return port;
}

export async function csvFile(rows: string[][]) {
  const encoded = await csvCodec.write('Sheet1', rows);
  if (!encoded.ok) throw new Error(encoded.error.message);
  return new File([encoded.value.bytes.slice().buffer], NAME);
}

export function choicesFor(table: ImportTable, path: string | null, makeLog = false): QaChoices {
  return { mapping: table.mapping, path, mode: 'append', answered: true, makeLog, touched: true };
}
