import fs from 'node:fs';
import type { Sheet } from '../domain/sheets';
import { csvCellPieces } from './csvFile';
import { MeaningWindow, meaningLines, meaningWindows } from './meaningChunks';
import { ingestWhileReading } from './meaningIngest';
import type { MeaningSearch } from './meaningSearch';
import { COMMENT_WORKBOOK, sheetComments } from './sheetComments';
import { WordTally, type WordIndex } from './wordIndex';
import { countInto, mostUsed } from './words';

interface SheetSource {
  name: string;
  pieces: Iterable<readonly string[]> | AsyncIterable<readonly string[]>;
}

async function sheetSources(at: string, sheetsOf: () => Promise<Sheet[]>): Promise<SheetSource[]> {
  if (/\.csv$/i.test(at)) return [{ name: 'Sheet1', pieces: csvCellPieces(at) }];
  return (await sheetsOf()).map((sheet) => ({ name: sheet.name, pieces: sheet.grid }));
}

function* cellWindows(builder: MeaningWindow, cell: string): Iterable<string> {
  for (const line of meaningLines(cell)) {
    const passage = builder.add(line);
    if (passage !== undefined) yield passage;
  }
}

async function* sheetWindows(
  sheet: SheetSource, header: boolean, take: (text: string) => void, meaning: boolean,
): AsyncIterable<string> {
  const builder = new MeaningWindow();
  if (header && meaning) yield* cellWindows(builder, sheet.name);
  for await (const piece of sheet.pieces) {
    for (const cell of piece) {
      take(cell);
      if (meaning) yield* cellWindows(builder, cell);
    }
  }
  const tail = builder.tail();
  if (tail !== undefined) yield tail;
}

export async function indexedSheetText(
  at: string, dealId: string, docId: string, sheetsOf: () => Promise<Sheet[]>,
  index: WordIndex | undefined, meaning: MeaningSearch | undefined,
): Promise<{ words: string[]; comments: number }> {
  const tally = new WordTally();
  const used = new Map<string, number>();
  const take = (text: string) => {
    tally.add(text);
    countInto(used, text);
  };
  let comments = 0;
  async function* extract(): AsyncIterable<string> {
    const sheets = await sheetSources(at, sheetsOf);
    const titled = (sheet: SheetSource) => !/^Sheet\d+$/.test(sheet.name);
    // Count sheet names first for the word index title, as before.
    for (const sheet of sheets) if (titled(sheet)) take(sheet.name);
    for (const sheet of sheets) yield* sheetWindows(sheet, titled(sheet), take, !!meaning);
    const annotations = COMMENT_WORKBOOK.test(at) ? sheetComments(fs.readFileSync(at)) : [];
    comments = annotations.length;
    for (const { text } of annotations) {
      take(text);
      if (meaning) yield* meaningWindows(meaningLines(text));
    }
  }
  await ingestWhileReading(meaning, dealId, docId, extract());
  index?.add(dealId, docId, tally.words());
  return { words: mostUsed(used), comments };
}
