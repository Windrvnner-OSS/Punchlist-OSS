// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { runSyncOutput } from '../processChild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { libreOfficeConverter } from '../../src/backend/convert';
import { partText, readZip } from '../../src/backend/zipParts';
import { inlineDocuments } from '../../src/backend/inlineDocuments';
import { directWorkbookReader } from '../../src/backend/modelDocuments';
import { modelService } from '../../src/backend/model';
import { tokenHolder } from '../../src/backend/signInToken';
import { colName } from '../../src/domain/sheets';
import { coordinateWorkbook, pagingWorkbook, worksheetPart } from './fixtures/sheetDisplayWorkbook';
import { hasOffice, soffice } from './officePrerequisites';
import { processTimeout } from '../deadlines';

function expectedDisplay(bytes: Uint8Array): Record<string, string> {
  const xml = partText(readZip(bytes), worksheetPart);
  if (!xml) throw new Error(`Missing fixture part ${worksheetPart}`);
  // This fixture uses only inline text and one known number format (built-in format 4).
  const cells = [...xml.matchAll(/<c r="([A-Z]+\d+)"([^>]*)>(.*?)<\/c>/gs)];
  return Object.fromEntries(cells.map(([, address, attributes, content]) => {
    const text = /<t>([^<]*)<\/t>/.exec(content)?.[1];
    if (text !== undefined) return [address, text];
    if (attributes === ' s="1"' && content === '<v>1234.5</v>') return [address, '1,234.50'];
    throw new Error(`Unexpected fixture cell ${address}`);
  }));
}

async function withWorkbook(
  name: string,
  bytes: Uint8Array,
  check: (file: string, converter: ReturnType<typeof libreOfficeConverter>) => Promise<void>,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-display-'));
  try {
    const file = path.join(dir, name);
    fs.writeFileSync(file, bytes);
    const converter = libreOfficeConverter({ soffice, profile: path.join(dir, 'profile') });
    await check(file, converter);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

it('writes a deterministic display-coordinate fixture with all five sentinels', () => {
  const bytes = coordinateWorkbook();
  expect(coordinateWorkbook()).toEqual(bytes);
  expect(expectedDisplay(bytes)).toEqual({
    C3: 'Before hidden column',
    D3: 'In hidden column',
    C4: 'In hidden row',
    E5: 'Merge anchor',
    G7: '1,234.50',
  });
});

it.skipIf(!hasOffice)('keeps display CSV on source coordinates', async () => {
  const bytes = coordinateWorkbook();
  const expected = expectedDisplay(bytes);
  await withWorkbook('SheetDisplayCoordinates.xlsx', bytes, async (file, converter) => {
    const sheets = await converter.sheets!(file, true);
    expect(sheets.map(({ name }) => name)).toEqual(['Display']);
    const { grid } = sheets[0];
    const actual: Record<string, string> = {};
    grid.forEach((row, rowIndex) => {
      row.forEach((text, columnIndex) => {
        if (text !== '') actual[`${colName(columnIndex)}${rowIndex + 1}`] = text;
      });
    });
    // The whole map reports shifted, missing and unexpected coordinates together.
    expect(actual).toEqual(expected);
    expect(grid.slice(0, 2).flat().filter((text) => text !== '')).toEqual([]);
    expect(grid.flatMap((row) => row.slice(0, 2)).filter((text) => text !== '')).toEqual([]);
    expect(grid[4]?.[4]).toBe(expected.E5);
    const inline = inlineDocuments(converter);
    const id = await inline.upload({ name: 'SheetDisplayCoordinates.xlsx', bytes });
    const [text] = inline.parts([id], (file) => file.data);
    expect(text).toContain('3: \t\tBefore hidden column\tIn hidden column');
    expect(text).toContain('5: \t\t\t\tMerge anchor');
    for (const [row, column] of [[4, 5], [5, 4], [5, 5]]) {
      expect(grid[row]?.[column] ?? '', `${colName(column)}${row + 1}`).toBe('');
    }
  });
}, processTimeout);

it.skipIf(!hasOffice)('numbers direct workbook rows at source coordinates and preserves North text', async () => {
  const file = { name: 'Numbered.xlsx', bytes: coordinateWorkbook(true) };
  await withWorkbook(file.name, file.bytes, async (source, converter) => {
    const direct = await directWorkbookReader(converter)(file);
    expect(direct).toMatchObject({ ok: true });
    if (!direct.ok) throw new Error(JSON.stringify(direct.error));
    const rows = direct.value.text.split(/\r?\n/).slice(4);
    expect(rows.map((row) => row.replace(/\t+$/, ''))).toEqual([
      '1: ',
      '2: ',
      '3: \t\tBefore hidden column\tIn hidden column',
      '4: \t\tIn hidden row',
      '5: \t\t\t\tMerge anchor',
      '6: \t\tFirst line',
      'Second line',
      '7: \t\t\t\t\t\t1,234.50',
    ]);

    const uploads: string[] = [];
    const { service } = modelService({
      service: 'north',
      address: 'https://north.example.test',
      token: tokenHolder({ token: 'test-token' }),
      convert: converter,
      fetch: async (_input, request) => {
        const body = request?.body;
        if (!(body instanceof FormData)) throw new Error('Expected a multipart upload');
        const upload = body.get('file');
        if (!(upload instanceof File)) throw new Error('Expected a file in the upload');
        uploads.push(await upload.text());
        return Response.json({ id: 'file', status: 'processed' });
      },
    });
    await service.upload(file);
    // Before direct workbook numbering, North received the display CSV grid as tab-separated text.
    const [display] = await converter.sheets!(source, true);
    const legacyRows = display.grid.map((row) => row.join('\t'));
    expect(uploads).toEqual([['Sheet "Display"', ...legacyRows].join('\n')]);
  });
}, processTimeout);

it.skipIf(!hasOffice)('measures sequential display rereads for spreadsheet ranges', async () => {
  const rowCount = 2048;
  const columnCount = 27;
  const ranges = [
    { firstRow: 1, lastRow: 50, firstColumn: 1, lastColumn: 10 },
    { firstRow: 51, lastRow: 100, firstColumn: 1, lastColumn: 10 },
    { firstRow: 51, lastRow: 100, firstColumn: 11, lastColumn: 20 },
    { firstRow: 1999, lastRow: 2048, firstColumn: 21, lastColumn: 27 },
  ];
  const version = runSyncOutput(soffice, ['--version'], {
    encoding: 'utf8', timeout: 10_000,
  }).trim();
  console.info({
    command: 'npx vitest run tests/backend/sheetDisplayCoordinates.test.ts',
    workbook: { rows: rowCount, columns: columnCount },
    libreOffice: version,
    machine: { platform: os.platform(), release: os.release(), architecture: os.arch(), cpu: os.cpus()[0]?.model },
  });
  await withWorkbook('SheetDisplayPaging.xlsx', pagingWorkbook(rowCount, columnCount), async (file, converter) => {
    for (const [index, range] of ranges.entries()) {
      const started = performance.now();
      const [sheet] = await converter.sheets!(file, true);
      const elapsedMs = Math.round(performance.now() - started);
      console.info({ read: index === 0 ? 'first' : 'reread', range, elapsedMs });
      const page = sheet.grid.slice(range.firstRow - 1, range.lastRow)
        .map((row) => row.slice(range.firstColumn - 1, range.lastColumn));
      expect(page[0][0]).toBe(`Entry ${colName(range.firstColumn - 1)}${range.firstRow}`);
      expect(page.at(-1)?.at(-1)).toBe(`Entry ${colName(range.lastColumn - 1)}${range.lastRow}`);
    }
  });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
