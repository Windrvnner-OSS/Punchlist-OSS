// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { libreOfficeConverter } from '../../src/backend/convert';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { pastedRows } from './hostConfirmationPortfolio';
import { hasHostOffice } from './hostWorkData';
import { connectLocal } from '../../src/host/localSocket';
import { ownershipEndpoint } from '../../src/host/ownership';
import { readFrames, writeFrame, type WireFrame } from '../../src/host/socketFrames';
import { rawPublicHello } from './publicHelloFixture';
import { stageFileAtPath } from '../../src/host/stageFile';
import { resultValue } from '../../src/domain/result';
import {
  buildFixture, cleanFixture, fixture, fixtureConnector, processHost, processTimeout, seed,
  registerLifecycleHostCleanup,
} from './hostLifecycleHarness';

let enabled: string;
beforeAll(async () => {
  enabled = await buildFixture();
}, processTimeout);
afterAll(() => cleanFixture(enabled), processTimeout);

test('staging requires a name and a bytes frame', async () => {
  const options = fixture();
  const host = await processHost(options);
  const connect = await fixtureConnector(enabled);
  const outside = resultValue(await connect(options.install));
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
  // An unmapped Notes column keeps unread cells in the file; the 450 MiB test covers file size.
  const grid = [['No.', 'Question', 'Submitted by', 'Notes'], ...questions.map(({ n, text, askedBy }) =>
    [String(n), text, askedBy, randomBytes(24).toString('hex')])];
  const { bytes } = resultValue(await libreOfficeSheets(convert).write('Q&A', grid));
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
  const owner = resultValue(await connect(options.install));
  const other = resultValue(await connect(options.install));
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
    const reconnected = resultValue(await connect(options.install));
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
  const outside = resultValue(await connect(options.install));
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
  const outside = resultValue(await connect(options.install));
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

async function rawCatalog(install: ReturnType<typeof fixture>['install']) {
  const peer = await connectLocal(await ownershipEndpoint(install));
  const frames = readFrames(peer);
  try {
    await rawPublicHello(peer, frames, install);
  } catch (error) {
    peer.destroy();
    throw error;
  }
  let nextId = 0;
  return {
    close: () => peer.destroy(),
    async send(
      method: 'catalog.stageFile' | 'catalog.dispatch',
      payload: Extract<WireFrame, { kind: 'request' }>['payload'],
      bytes?: Uint8Array,
    ) {
      const id = String(++nextId);
      await writeFrame(peer, { kind: 'request', id, method, payload, ...(bytes === undefined ? {} : { bytes }) });
      const { value } = await frames.next();
      expect(value).toMatchObject({ kind: 'response', id });
      if (value?.kind !== 'response') throw new Error('Expected a catalog response');
      return value.payload;
    },
  };
}

test('a different chunk name drops staging and a dispatch needs a completed grant', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const host = await processHost(options);
  const peer = await rawCatalog(options.install);
  const bytes = Uint8Array.of(1);
  try {
    expect(await peer.send('catalog.stageFile', { name: 'first.bin', last: false }, bytes)).toEqual({
      ok: true, value: { received: 1 },
    });
    expect(await peer.send('catalog.dispatch', { name: 'AttachSelectedFile', input: { dealId } })).toMatchObject({
      ok: false, error: { kind: 'invalid' },
    });
    expect(await peer.send('catalog.stageFile', { name: 'different.bin', offset: 1 }, bytes)).toMatchObject({
      ok: false, error: { kind: 'invalid' },
    });
    expect(await peer.send('catalog.stageFile', { name: 'first.bin', last: false }, bytes)).toEqual({
      ok: true, value: { received: 1 },
    });
  } finally {
    peer.close();
    await host.close();
  }
}, processTimeout);

test('disconnecting mid-staging leaves a clean connection that accepts a single-frame upload', async () => {
  const options = fixture();
  const host = await processHost(options);
  const first = await rawCatalog(options.install);
  const bytes = Uint8Array.of(1, 2);
  try {
    expect(await first.send('catalog.stageFile', { name: 'partial.bin', last: false }, bytes)).toEqual({
      ok: true, value: { received: 2 },
    });
    first.close();
    await host.control.next('public retired');
    const next = await rawCatalog(options.install);
    try {
      expect(await next.send('catalog.stageFile', { name: 'legacy.bin' }, bytes)).toMatchObject({
        ok: true, value: { fileGrant: expect.any(String) },
      });
    } finally {
      next.close();
    }
  } finally {
    first.close();
    await host.close();
  }
}, processTimeout);

test('a 450 MiB file stages over the socket and attaches with the exact bytes', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const host = await processHost(options);
  const connect = await fixtureConnector(enabled);
  const outside = resultValue(await connect(options.install));
  try {
    // A valid PDF followed by padding after its end marker, so the attach reads it as a real document.
    const pdf = readFileSync('tests/fixtures/data-room-away/e2e/Legal A/Agreement 0.pdf');
    const bytes = Buffer.allocUnsafe(pdf.length + 450 * 1024 * 1024);
    pdf.copy(bytes);
    bytes.fill(0x5a, pdf.length);
    // Distinct boundary bytes distinguish reordered chunks from an exact copy.
    for (let index = pdf.length, mark = 0; index + 4 <= bytes.length; index += 1024 * 1024, mark += 1) {
      bytes.writeUInt32BE(mark, index);
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    const grant = resultValue(await outside.catalog.stageFile({ name: 'Large.pdf', bytes }));
    expect(await outside.catalog.dispatch({ name: 'AttachSelectedFile', input: { dealId }, ...grant }))
      .toMatchObject({ ok: true, value: { kind: 'action' } });
    const folder = path.join(options.folder, 'attachments', dealId);
    const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    expect(files).toHaveLength(1);
    const stored = createHash('sha256');
    for await (const chunk of createReadStream(path.join(files[0].parentPath, files[0].name))) {
      stored.update(chunk);
    }
    expect(stored.digest('hex')).toBe(digest);
  } finally {
    await outside.close();
    await host.close();
  }
}, processTimeout);

registerLifecycleHostCleanup();
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
