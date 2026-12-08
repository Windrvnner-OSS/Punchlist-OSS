/**
 * The cells of a CSV file on disk, read a piece at a time, so the file is never held in memory whole: the reader keeps
 * one piece and the cell being read, and what grows with the file is only what the caller keeps of its cells.
 * The encoding is decided by `encodingOf`, as `decodeText` decides it, from the start of the file. The start alone
 * cannot say whether all of a file is UTF-8, so a file that is not UTF-16 is read once through to find out. A file
 * with no byte-order mark that is not UTF-8 is Windows-1252; one whose mark names an encoding it is not valid in is
 * refused with `decodeText`'s message (#382).
 */
import fs from 'node:fs';
import { CsvCells } from '../domain/csvCells';
import { encodingOf, invalidTextMessage } from '../domain/textEncoding';
import { expected } from '../domain/errors';

const PIECE = 1 << 20;

function head(at: string): Uint8Array {
  const fd = fs.openSync(at, 'r');
  try {
    const bytes = new Uint8Array(4096);
    return bytes.subarray(0, fs.readSync(fd, bytes, 0, bytes.length, 0));
  } finally {
    fs.closeSync(fd);
  }
}

async function* pieces(at: string, skip: number): AsyncIterable<Uint8Array> {
  let left = skip;
  for await (const chunk of fs.createReadStream(at, { highWaterMark: PIECE }) as AsyncIterable<Uint8Array>) {
    const cut = Math.min(left, chunk.length);
    left -= cut;
    if (cut < chunk.length) yield chunk.subarray(cut);
  }
}

async function isUtf8(at: string, skip: number): Promise<boolean> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    for await (const piece of pieces(at, skip)) decoder.decode(piece, { stream: true });
    decoder.decode();
    return true;
  } catch (error) {
    expected(error, 'ERR_ENCODING_INVALID_ENCODED_DATA');
    return false;
  }
}

/** the file's encoding as a TextDecoder label, and the length of the byte-order mark to skip */
async function labelOf(at: string): Promise<{ label: string; skip: number }> {
  const encoding = encodingOf(head(at));
  const label = encoding.replace('-bom', '');
  const wide = label.startsWith('utf-16');
  const skip = encoding.endsWith('-bom') ? (wide ? 2 : 3) : 0;
  if (wide) return { label, skip };
  if (await isUtf8(at, skip)) return { label: 'utf-8', skip };
  if (skip > 0) throw new Error(invalidTextMessage(label));
  return { label: 'windows-1252', skip };
}

/** Parse with the existing cell visitor, pausing between decoded pieces. */
async function* parsePieces(at: string, cells: CsvCells): AsyncIterable<void> {
  const { label, skip } = await labelOf(at);
  const decoder = new TextDecoder(label, { fatal: true });
  const decode = (piece?: Uint8Array): string => {
    try {
      return piece ? decoder.decode(piece, { stream: true }) : decoder.decode();
    } catch (error) {
      expected(error, 'ERR_ENCODING_INVALID_ENCODED_DATA');
      throw new Error(invalidTextMessage(label), { cause: error });
    }
  };
  for await (const piece of pieces(at, skip)) {
    cells.push(decode(piece));
    yield;
  }
  cells.push(decode());
  cells.end();
  yield;
}

/** Each cell of a CSV file, in order, handed to the visitor as it ends. */
export async function eachCsvCell(at: string, onCell: (cell: string) => void, onRow?: () => void): Promise<void> {
  for await (const _ of parsePieces(at, new CsvCells(onCell, onRow))) { /* visitation happens inside the splitter */ }
}

/** Pull cells from the same visitor without keeping more than one piece of completed cells. */
export async function* csvCellPieces(at: string): AsyncIterable<readonly string[]> {
  let completed: string[] = [];
  const cells = new CsvCells((cell) => completed.push(cell));
  for await (const _ of parsePieces(at, cells)) {
    yield completed;
    completed = [];
  }
}

/** thrown from the cell handler to end the read once the wanted cell is in hand */
class CellFound extends Error {}

/** the cell at a 0-based row and column of a CSV file, read a piece at a time up to that cell; null when none */
export async function csvCellAt(at: string, row: number, column: number): Promise<string | null> {
  let rowNow = 0;
  let columnNow = 0;
  let found: string | null = null;
  const onCell = (cell: string): void => {
    if (rowNow === row && columnNow === column) {
      found = cell;
      throw new CellFound();
    }
    columnNow++;
  };
  const onRow = (): void => {
    rowNow++;
    columnNow = 0;
  };
  try {
    await eachCsvCell(at, onCell, onRow);
  } catch (error) {
    if (!(error instanceof CellFound)) throw error;
  }
  return found;
}
