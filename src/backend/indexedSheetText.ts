import fs from 'node:fs';
import type { Sheet } from '../domain/sheets';
import { csvCellPieces } from './csvFile';
import { MeaningWindow, meaningLines, meaningWindows } from './meaningChunks';
import { ingestMeaning } from './meaningIngest';
import type { MeaningSearch } from './meaningSearch';
import { COMMENT_WORKBOOK, sheetComments } from './sheetComments';
import { WordTally, type WordIndex } from './wordIndex';
import { countInto, mostUsed } from './words';

interface SheetSource {
  name: string;
  pieces(): Iterable<readonly string[]> | AsyncIterable<readonly string[]>;
}

async function sheetSources(at: string, sheetsOf: () => Promise<Sheet[]>): Promise<SheetSource[]> {
  if (/\.csv$/i.test(at)) return [{ name: 'Sheet1', pieces: () => csvCellPieces(at) }];
  return (await sheetsOf()).map((sheet) => ({ name: sheet.name, pieces: () => sheet.grid }));
}

const titled = (sheet: SheetSource) => !/^Sheet\d+$/.test(sheet.name);

function* cellWindows(builder: MeaningWindow, cell: string): Iterable<string> {
  for (const line of meaningLines(cell)) {
    const passage = builder.add(line);
    if (passage !== undefined) yield passage;
  }
}

async function* sheetWindows(sheets: SheetSource[], comments: string[]): AsyncIterable<string> {
  for (const sheet of sheets) {
    const builder = new MeaningWindow();
    if (titled(sheet)) yield* cellWindows(builder, sheet.name);
    for await (const piece of sheet.pieces()) {
      for (const cell of piece) yield* cellWindows(builder, cell);
    }
    const tail = builder.tail();
    if (tail !== undefined) yield tail;
  }
  for (const text of comments) yield* meaningWindows(meaningLines(text));
}

export async function indexedSheetText(
  at: string, dealId: string, docId: string, sheetsOf: () => Promise<Sheet[]>,
  index: WordIndex | undefined, meaning: MeaningSearch | undefined,
): Promise<{ words: string[]; comments: number; embed?: () => Promise<boolean> }> {
  const tally = new WordTally();
  const used = new Map<string, number>();
  const take = (text: string) => {
    tally.add(text);
    countInto(used, text);
  };
  const sheets = await sheetSources(at, sheetsOf);
  // Count sheet names first for the word index title, as before.
  for (const sheet of sheets) if (titled(sheet)) take(sheet.name);
  for (const sheet of sheets) {
    for await (const piece of sheet.pieces()) {
      for (const cell of piece) take(cell);
    }
  }
  const comments = COMMENT_WORKBOOK.test(at) ? sheetComments(fs.readFileSync(at)).map(({ text }) => text) : [];
  for (const text of comments) take(text);
  index?.add(dealId, docId, tally.words());
  // #1823: Publish the word read first. CSV embedding streams a second pass over the same file.
  const embed = meaning && (() => ingestMeaning(meaning, dealId, docId, sheetWindows(sheets, comments)));
  return { words: mostUsed(used), comments: comments.length, embed };
}
