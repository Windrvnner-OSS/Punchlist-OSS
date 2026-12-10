import { readFile } from 'node:fs/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { parseCsvPaced } from '../domain/sheets';
import { decodeText } from '../domain/textEncoding';

export { nextTurn };

// A scheduling unit, not a read limit (#444).
export const CSV_TEXT_SLICE = 256 * 1024;

export async function pacedCsvGrid(file: string): Promise<string[][]> {
  const text = decodeText(await readFile(file));
  return parseCsvPaced(text, CSV_TEXT_SLICE, nextTurn);
}
