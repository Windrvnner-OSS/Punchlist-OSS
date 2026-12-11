// @vitest-environment node
import { expect, it } from 'vitest';
import { directWorkbookReader, storable } from '../../src/backend/modelDocuments';
import { issuesListFile } from '../../src/backend/modelSourceLoading';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import type { Sheet } from '../../src/domain/sheets';
import { expectOk } from '../expectOk';
import { memoryFolder } from '../adapters/memoryFolder';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';

// #2248: an issues list is read in one call with no range tools, so every row of it must reach the model.
it('uploads every point of an issues-list workbook larger than the cell budget', async () => {
  const grid = Array.from({ length: 2001 }, (_, index) => [`Point ${index + 1}`]);
  const sheets: Sheet[] = [{ name: 'Issues', grid } as Sheet];
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const service = Object.assign(new StandInService(), { prepareWorkbook: directWorkbookReader(convert) });
  const rawUpload = service.upload.bind(service);
  service.upload = async (file) => rawUpload({ ...file, ...(await storable(file, convert, true)) });
  const local = memoryFolder();
  const folder = { ...local, write: (key: string, value: string) => { local.files.set(key, value); } };
  const keeper = new StoreKeeper(service, folder, { recheckMs: 0 });
  const bytes = modelWorkbookFixture(sheets);
  const doc = { docId: 'doc_000000000000000000000001', doc: 'Issues.xlsx' };
  const preview = { docId: doc.docId, name: doc.doc, read: () => bytes };
  const o = { docs: { wanted: async () => [], wantedPreview: () => preview }, keeper, service } as never;
  const file = await issuesListFile(o, () => {}, () => {}, { dealId: 'd1', doc, bytes } as never, 'fast');
  expectOk(file);
  const sent = new TextDecoder().decode([...service.files.values()][0].bytes);
  expect(sent).toContain('Point 2001');
  expect(sent).not.toContain('Rectangles not shown');
});
