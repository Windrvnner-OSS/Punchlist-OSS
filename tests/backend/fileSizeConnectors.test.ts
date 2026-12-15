// @vitest-environment node
// Every model connector refuses a document over limits.fileMB before any request leaves, through its real upload.
import { afterEach, expect, it, vi } from 'vitest';
import { claudeService } from '../../src/backend/claude';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { storable } from '../../src/backend/modelDocuments';
import { tokenHolder } from '../../src/backend/signInToken';
import type { Converter } from '../../src/backend/convert';
import { commentWorkbook } from './fixtures/commentWorkbook';

const limit = vi.hoisted(() => ({ fileMB: 1 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get fileMB() { return limit.fileMB; } };
  return { ...actual, control: { ...actual.control, limits } };
});
afterEach(() => {
  limit.fileMB = 1;
});

const models = { fast: 'fast', standard: 'standard', thorough: 'thorough' };
const oversized = 1_048_577;
const pdf = (size: number) => Object.assign(new Uint8Array(size), new TextEncoder().encode('%PDF-1.7'));
const text = (size: number) => new TextEncoder().encode('a'.repeat(size));
const refused = { code: 'oversize', message: expect.stringContaining('(limits.fileMB); it was not sent') };

/** a network that records every request and answers none of them well */
function network() {
  const requests: string[] = [];
  const fetch = (async (input: unknown) => {
    requests.push(String(input));
    return Response.json({ id: 'file_1', status: 'processed' });
  }) as typeof globalThis.fetch;
  return { requests, fetch };
}

it('North refuses an oversized PDF and an oversized text file, and sends one at the limit', async () => {
  const { requests, fetch } = network();
  const service = northService({
    address: 'https://north.example.test', token: tokenHolder({ token: 'test-token' }), models, fetch,
    sleep: async () => {}, pollMs: 1,
  });
  await expect(service.upload({ name: 'A.pdf', bytes: pdf(oversized) })).rejects.toMatchObject(refused);
  await expect(service.upload({ name: 'A.txt', bytes: text(oversized) })).rejects.toMatchObject(refused);
  expect(requests).toEqual([]);
  await service.upload({ name: 'A.pdf', bytes: pdf(1_048_576) });
  expect(requests.length).toBeGreaterThan(0);
});

it('the Responses route refuses an oversized file before it leaves, and a stand-alone upload too', async () => {
  const { requests, fetch } = network();
  const azure = openAiService({ base: 'https://models.example/v1', route: 'azure', key: 'k', models, fetch });
  const gateway = openAiService({ base: 'https://models.example/v1', key: 'k', models, fetch });
  await expect(azure.upload({ name: 'A.pdf', bytes: pdf(oversized) })).rejects.toMatchObject(refused);
  await expect(gateway.upload({ name: 'A.pdf', bytes: pdf(oversized) })).rejects.toMatchObject(refused);
  expect(requests).toEqual([]);
});

it('Claude refuses an oversized file before it leaves', async () => {
  const { requests, fetch } = network();
  const service = claudeService({ key: 'k', models, fetch, maxRetries: 0 });
  await expect(service.upload({ name: 'A.pdf', bytes: pdf(oversized) })).rejects.toMatchObject(refused);
  expect(requests).toEqual([]);
});

/** a converter that reads any workbook as one sheet holding the given cell text */
const convertingTo = (cell: string): Converter => Object.assign(async () => '', {
  id: 'stand-in',
  sheets: async () => [{ name: 'Sheet1', grid: [['Item'], [cell]] }],
});

it('judges a spreadsheet by the text it becomes, not by the size of the file', async () => {
  const small = commentWorkbook(1, 2);
  expect(small.length).toBeLessThan(10_000);
  await expect(storable({ name: 'Model.xlsx', bytes: small }, convertingTo('b'.repeat(oversized)))).rejects
    .toMatchObject(refused);
  await expect(storable({ name: 'Model.xlsx', bytes: small }, convertingTo('b'))).resolves.toBeDefined();
});
