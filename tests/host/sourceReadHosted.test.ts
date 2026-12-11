// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { composeBackend } from '../../src/backend/compose';
import { resultValue } from '../../src/domain/result';
import type { connectOrStart } from '../../src/host/connect';
import type { DocumentFileView } from '../../src/ports';
import type { SheetReadResult } from '../../src/ports/sheetRead';
import { pdf } from '../backend/docsKit';
import {
  base, buildFixture, cleanFixture, fixture, processHost, processTimeout, seed, registerLifecycleHostCleanup,
} from './hostLifecycleHarness';

let directory: string;
beforeAll(async () => { directory = await buildFixture(); }, processTimeout);
afterAll(() => { cleanFixture(directory); }, processTimeout);

const bytes = pdf('Deal source', 2);

async function seedSources(options: ReturnType<typeof fixture>) {
  const { dealId } = await seed(options);
  const backend = composeBackend(options.backendOptions(options.folder));
  try {
    const spreadsheet = resultValue(await backend.docs.attach(dealId, {
      name: 'Source.csv', bytes: Buffer.from('Name,Amount\r\nFees,007\r\nCosts,12'),
    }));
    const document = resultValue(await backend.docs.attach(dealId, { name: 'Source.pdf', bytes }));
    return { dealId, spreadsheet, document };
  } finally {
    await backend.close();
  }
}

const cellText = ({ row, column, text }: SheetReadResult['cells'][number]) => [row, column, text];

test('discovers and dispatches spreadsheet and PDF reads through the outside host', async () => {
  const options = fixture();
  const { dealId, spreadsheet, document } = await seedSources(options);
  const host = await processHost(options, base, {}, undefined, directory);
  try {
    const built = await import(pathToFileURL(path.join(directory, 'connect.mjs')).href);
    const connect: typeof connectOrStart = built.connectOrStart;
    const outside = resultValue(await connect(options.install));
    try {
      const actions = resultValue(await outside.catalog.describe());
      expect(actions).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'ReadSheet', kind: 'action', confirms: false }),
        expect.objectContaining({ name: 'ReadDocumentFile', kind: 'action', confirms: false }),
      ]));
      const read = async <T>(name: string, input: unknown) => {
        const outcome = resultValue(await outside.catalog.dispatch({ name, input }));
        if (outcome.kind !== 'action') throw new Error(`Expected an action result from ${name}`);
        return outcome.data as T;
      };
      const whole = await read<SheetReadResult>('ReadSheet', { dealId, ...spreadsheet });
      expect(whole.rectangle).toEqual({ rows: { first: 1, last: 3 }, columns: { first: 1, last: 2 } });
      expect(whole.cells.map(cellText)).toEqual([
        [1, 1, 'Name'], [1, 2, 'Amount'], [2, 1, 'Fees'], [2, 2, '007'], [3, 1, 'Costs'], [3, 2, '12'],
      ]);
      const rectangle = { rows: { first: 2, last: 3 }, columns: { first: 2, last: 2 } };
      const ranged = await read<SheetReadResult>('ReadSheet', { dealId, ...spreadsheet, ...rectangle });
      expect(ranged.rectangle).toEqual(rectangle);
      expect(ranged.cells.map(cellText)).toEqual([[2, 2, '007'], [3, 2, '12']]);

      const viewed = await read<DocumentFileView>('ReadDocumentFile', { dealId, ...document, page: 2 });
      expect(viewed).toMatchObject({ pages: 2, page: 2 });
      expect(path.isAbsolute(viewed.path)).toBe(true);
      expect(await fs.readFile(viewed.path)).toEqual(Buffer.from(bytes));
    } finally {
      await outside.close();
    }
  } finally {
    await host.close();
  }
}, processTimeout);

registerLifecycleHostCleanup();
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
