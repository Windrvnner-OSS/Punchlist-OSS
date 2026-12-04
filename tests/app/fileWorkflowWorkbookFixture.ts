// @vitest-environment node
import { accessSync, constants, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import type { CatalogRequest } from '../../src/app/dispatchCatalog';
import { dealQuestions } from '../../src/app/state';
import { windowCatalog, type WindowCatalog } from '../../src/app/windowCatalog';
import { libreOfficeConverter } from '../../src/backend/convert';
import { ok, resultValue } from '../../src/domain/result';
import { spreadsheetDocument } from '../../src/domain/sheets';
import { hostServices, type FolderRuntime } from '../../src/host/runtime';
import { soffice } from '../backend/officePrerequisites';
import { seedCatalogPortfolio, withCatalogHost } from '../desktop/dispatchCatalogFixture';

export const QUESTIONS = 2376;
const CONFLICTS = 101;
export const SHEET = 'Reviewed Q&A';
export const HEADINGS = ['#', 'Question', 'Response', 'Status', 'Notes', 'Calculation'];
export async function workbookPortfolio(work: (fixture: Awaited<ReturnType<typeof workbookFixture>>) => Promise<void>) {
  accessSync(soffice, constants.X_OK);
  let seed: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
  let output = '';
  let converter: ReturnType<typeof libreOfficeConverter>;
  await withCatalogHost(async (host) => {
    await work(await workbookFixture(host.active()!, seed.dealId, output, converter));
  }, async (options) => {
    output = options.home;
    converter = libreOfficeConverter({ soffice, profile: path.join(output, 'office') });
    seed = await seedCatalogPortfolio(options);
    const backendOptions = options.backendOptions.getMockImplementation()!;
    options.backendOptions.mockImplementation((folder) => ({ ...backendOptions(folder), convert: converter }));
  }, (backend) => {
    const services = hostServices(backend);
    services.fs.readPath = async (file) => ok({ name: path.basename(file), bytes: readFileSync(file) });
    services.fs.save = async (name, bytes) => {
      const file = path.join(output, name);
      writeFileSync(file, bytes);
      return ok({ path: file });
    };
    return services;
  });
}

async function workbookFixture(
  { store, backend }: FolderRuntime, dealId: string, output: string, converter: ReturnType<typeof libreOfficeConverter>,
) {
  await store.loadDeal(dealId);
  const snapshot = async () => resultValue(await backend.repo.list('question', dealId));
  const before = await snapshot();
  expect(before).toHaveLength(QUESTIONS);
  expect(before.filter(({ conflict }) => conflict)).toHaveLength(CONFLICTS);
  const questions = dealQuestions(store.get(), dealId);
  expect(questions).toHaveLength(QUESTIONS);
  const file = path.join(output, 'Portfolio Q&A.xlsx');
  // #1739: Exercise the planned requests at the existing window boundary before its typed union is extended.
  const dispatch = (request: CatalogRequest) =>
    windowCatalog(store).dispatch(request as Parameters<WindowCatalog['dispatch']>[0]);
  return { store, dealId, file, output, converter, dispatch, questions, snapshot, before };
}

export type WorkbookFixture = Awaited<ReturnType<typeof workbookFixture>>;

export async function writeSource(
  { file, questions, converter }: WorkbookFixture, change: (rows: (string | number)[][]) => void,
) {
  const rows = questions.map(({ n, text }) => [n, text, '', 'Open', 'Keep this note', '']);
  change(rows);
  const book = spreadsheetDocument([
    { name: 'Cover', rows: [['Portfolio Q&A'], ['Keep this cover note']] },
    { name: SHEET, rows: [['Reviewed by the lenders'], HEADINGS, ...rows] },
  ]);
  const formula = '<table:table-cell table:style-name="c" table:formula="of:=LEN([.B3])" '
    + 'office:value-type="float" office:value="0"><text:p>0</text:p></table:table-cell>';
  const formulaNamespace = 'xmlns:of="urn:oasis:names:tc:opendocument:xmlns:of:1.2"';
  const flatWorkbook = book.replace('<office:document ', `<office:document ${formulaNamespace} `);
  const note = '<text:p>Keep this note</text:p></table:table-cell>';
  const empty = '<table:table-cell table:style-name="c" office:value-type="string">'
    + '<text:p></text:p></table:table-cell>';
  const source = await converter.workbook!(flatWorkbook.replace(note + empty, note + formula));
  writeFileSync(file, source);
  return Buffer.from(source);
}

