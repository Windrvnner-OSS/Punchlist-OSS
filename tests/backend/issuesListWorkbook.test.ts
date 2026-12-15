// @vitest-environment node
import { expect, it } from 'vitest';
import { directWorkbookReader, storable } from '../../src/backend/modelDocuments';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';
import { doc, Mem, setup, val } from './reviewKit';

type Point = { text: string; n?: string; sheet: string; cell: string };

async function importGrid(grid: string[][], extract: (text: string, round: number) => Point[]) {
  const record = doc(201, 'Issues.xlsx');
  const sheets = [{ name: 'Issues', grid }];
  const bytes = modelWorkbookFixture(sheets);
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const service = Object.assign(new StandInService(), { prepareWorkbook: directWorkbookReader(convert) });
  const upload = service.upload.bind(service);
  service.upload = async (file) => upload({ ...file, ...await storable(file, convert, true) });
  const reads: string[] = [];
  service.script = (call) => {
    if (!call.files.length) {
      const named = /For each of points ([P\d, ]+):/.exec(call.prompt);
      const points = named ? named[1].split(', ') : [...call.prompt.matchAll(/^(P\d+): /gm)].map((m) => m[1]);
      return JSON.stringify({
        points: points.map((p) => ({
          p: Number(p.slice(1)), title: `Issue at row ${p.slice(1)}`, workstream: 'Legal',
        })),
      });
    }
    const [file] = call.files;
    reads.push(file.text);
    return JSON.stringify({ points: extract(file.text, reads.length) });
  };
  const s = setup(() => ({}), { d1: [record] }, {
    service, keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0 }),
    wanted: async () => [{ docId: record.docId, name: record.name, read: () => bytes }],
  });
  const result = await s.ai.issuesList!({
    dealId: 'd1', doc: { doc: record.name, docId: record.docId }, findings: [], workstreams: ['Legal'],
  });
  return { reads, result };
}

it.each([1, 2, 14])('reads every issues-list range with %i columns and keeps points once', async (width) => {
  const rows = width === 14 ? 201 : 2001;
  const grid = Array.from({ length: rows }, (_, row) => [
    width === 14 && !row ? 'Issue' : `Point ${row + 1}`,
    ...(width > 1 ? [row ? String(row) : 'Reference'] : []),
    ...Array.from({ length: width === 14 ? 12 : 0 }, (_, column) => `Person ${column + 1}, row ${row + 1}`),
  ]);
  const { reads, result } = await importGrid(grid, (text, round) => {
    const points = [...text.matchAll(/^(\d+): (Point \d+)(?:\t.*)?$/gm)].map((match) => ({
      n: '', text: match[2], sheet: 'Issues', cell: `A${match[1]}`,
    }));
    if (width === 2 && round === 2) {
      return [{ sheet: 'Issues', cell: 'A1', text: 'Outline only' }];
    }
    return [...points, points[0]];
  });
  expect(reads).toHaveLength(width === 2 ? 4 : 2);
  if (width === 2) expect(reads[2]).toBe(reads[1]);
  const shown = new Set(reads.join('\n').split('\n'));
  for (const [index, row] of grid.entries()) expect(shown.has(`${index + 1}: ${row.join('\t')}`)).toBe(true);
  expect(val(result).points.map(({ text }) => text)).toEqual(
    grid.map(([point]) => point).filter((point) => point !== 'Issue'),
  );
});

it('keeps separate numbered points in one cell and removes a repeated point', async () => {
  const first = { n: 'a', text: 'Supply the permit.', sheet: 'Issues', cell: 'A1' };
  const second = { ...first, n: 'b', text: 'Confirm renewal.' };
  const { result } = await importGrid([['a. Supply the permit. b. Confirm renewal.']], () => [first, second, first]);
  expect(val(result).points.map(({ text }) => text)).toEqual([first.text, second.text]);
});

it('fails an issues-list import with the failed range and provider reason', async () => {
  const grid = Array.from({ length: 2001 }, () => ['Supply the permit.']);
  const { result } = await importGrid(grid, (_text, round) => {
    if (round > 1) throw new Error('Provider refused permit list');
    return [{ sheet: 'Issues', cell: 'A1', text: 'Supply the permit.' }];
  });
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).toContain('Provider refused permit list');
  expect(JSON.stringify(result)).toContain('2001');
});

it.each([1, 1001])('retries invalid issue locations on a two-row sheet with %i columns', async (width) => {
  const grid = [['Supply the permit.'], Array.from({ length: width }, () => 'Terms')];
  const point = { sheet: 'Issues', cell: 'A1', text: 'Supply the permit.' };
  const { result, reads } = await importGrid(grid, (_, round) => {
    if (round === 1) return [point, { ...point, cell: 'A999', text: 'Wrong row' }];
    if (round === 2) return [point, { ...point, sheet: 'Missing', text: 'Wrong sheet' }];
    return round === 3 ? [point] : [];
  });
  expect(val(result).points.map(({ text }) => text)).toEqual([point.text]);
  expect(reads).toHaveLength(width === 1 ? 3 : 4);
});
