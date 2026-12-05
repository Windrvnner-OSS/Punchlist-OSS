// @vitest-environment node
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { libreOfficeConverter } from '../../src/backend/convert';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { pastedRows } from './hostConfirmationPortfolio';
import { hasHostOffice } from './hostWorkData';
import { stageFileAtPath } from '../../src/host/stageFile';
import { resultValue } from '../../src/domain/result';
import {
  buildFixture, cleanFixture, fixture, fixtureConnector, processHost, processTimeout, seed,
} from './hostLifecycleHarness';

let enabled: string;
beforeAll(async () => {
  enabled = await buildFixture();
}, processTimeout);
afterAll(() => cleanFixture(enabled));

test('staging requires a name and a bytes frame', async () => {
  const options = fixture();
  const host = await processHost(options);
  const connect = await fixtureConnector(enabled);
  const outside = resultValue(await connect(options.install, 'outside'));
  try {
    expect(await outside.catalog.stageFile({ name: 'é log.csv', bytes: new Uint8Array() })).toMatchObject({
      ok: true, value: { fileGrant: expect.any(String) },
    });
    expect(await outside.catalog.stageFile({ name: '', bytes: new Uint8Array() })).toMatchObject({
      ok: false, error: { kind: 'invalid' },
    });
    expect(await outside.catalog.stageFile({ name: 'log.csv', bytes: undefined as never })).toMatchObject({
      ok: false, error: { kind: 'invalid' },
    });
  } finally {
    await outside.close();
    await host.close();
  }
}, processTimeout);

async function workbook(options: ReturnType<typeof fixture>, soffice: string) {
  const convert = libreOfficeConverter({ soffice, profile: path.join(options.home, 'workbook-profile') });
  const questions = pastedRows();
  // The unmapped cells make this a multi-megabyte workbook without changing the expected questions.
  const grid = [['No.', 'Question', 'Submitted by', 'Notes'], ...questions.map(({ n, text, askedBy }) =>
    [String(n), text, askedBy, randomBytes(1536).toString('hex')])];
  const { bytes } = resultValue(await libreOfficeSheets(convert).write('Q&A', grid));
  expect(bytes.byteLength).toBeGreaterThan(3 * 1024 * 1024);
  const file = path.join(options.home, 'Questions été.xlsx');
  writeFileSync(file, bytes);
  return { file, questions };
}

const workbookTest = test.skipIf(!hasHostOffice);

workbookTest('outside file reads require a scoped one-use selection', async () => {
  const options = fixture();
  const soffice = options.install.soffice();
  if (!soffice) throw new Error('LibreOffice is required for host workbook intake');
  const { dealId } = await seed(options);
  const { file, questions } = await workbook(options, soffice);
  const host = await processHost(options, undefined, { PUNCHLIST_FIXTURE_SOFFICE: soffice });
  const connect = await fixtureConnector(enabled);
  const owner = resultValue(await connect(options.install, 'outside'));
  const other = resultValue(await connect(options.install, 'outside'));
  try {
    const input = { dealId, page: 96 };
    const preview = { name: 'PreviewQaImport', input };
    const name = path.basename(file);
    const bytes = readFileSync(file);
    const { fileGrant } = resultValue(await owner.catalog.stageFile({ name, bytes }));
    unlinkSync(file);
    await expect(other.catalog.dispatch({ ...preview, fileGrant })).resolves.toMatchObject({
      ok: false, error: { kind: 'notFound' },
    });
    const results = await Promise.all([owner.catalog.dispatch({ ...preview, fileGrant }),
      owner.catalog.dispatch({ ...preview, fileGrant })]);
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(results.find(({ ok }) => ok)).toMatchObject({
      ok: true, value: { kind: 'action', data: { total: 2376, items: [
        { input: { n: 2376, text: questions[2375].text } },
      ] } },
    });
    const unused = resultValue(await owner.catalog.stageFile({ name, bytes }));
    await owner.close();
    const reconnected = resultValue(await connect(options.install, 'outside'));
    try {
      expect(await reconnected.catalog.dispatch({ ...preview, ...unused })).toMatchObject({
        ok: false, error: { kind: 'notFound' },
      });
    } finally {
      await reconnected.close();
    }
  } finally {
    await owner.close();
    await other.close();
    await host.close();
  }
}, processTimeout);

test('one approved attachment carries exact bytes', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const host = await processHost(options);
  const connect = await fixtureConnector(enabled);
  const outside = resultValue(await connect(options.install, 'outside'));
  try {
    const bytes = readFileSync('tests/fixtures/data-room-away/e2e/Legal A/Agreement 0.pdf');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const grant = resultValue(await outside.catalog.stageFile({ name: 'Accord été.pdf', bytes }));
    const request = { name: 'AttachSelectedFile', input: { dealId }, ...grant };
    expect(await outside.catalog.dispatch(request)).toMatchObject({
      ok: true, value: { kind: 'action', data: { docId: 'doc_' + digest.slice(0, 24) } },
    });
    expect(await outside.catalog.dispatch(request)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  } finally {
    await outside.close();
    await host.close();
  }
}, processTimeout);

test('a typed path stages caller bytes and reports filesystem errors', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const host = await processHost(options);
  const connect = await fixtureConnector(enabled);
  const outside = resultValue(await connect(options.install, 'outside'));
  const file = path.join(options.home, 'Questions été.csv');
  const csv = 'No.,Question,Submitted by\n2,Provide the signed agreement.,Counsel';
  writeFileSync(file, csv);
  try {
    const relative = path.relative(process.cwd(), file);
    const { name, fileGrant } = resultValue(await stageFileAtPath(outside, relative));
    expect(name).toBe('Questions été.csv');
    const preview = await outside.catalog.dispatch({ name: 'PreviewQaImport', input: { dealId }, fileGrant });
    expect(preview).toMatchObject({
      ok: true, value: { data: { items: [{ input: { text: 'Provide the signed agreement.' } }] } },
    });
    expect(await stageFileAtPath(outside, file + '.missing')).toMatchObject({
      ok: false, error: { kind: 'failed', message: expect.stringContaining('ENOENT') },
    });
    expect(await stageFileAtPath(outside, options.home)).toMatchObject({ ok: false, error: { kind: 'failed' } });
  } finally {
    await outside.close();
    await host.close();
  }
}, processTimeout);
