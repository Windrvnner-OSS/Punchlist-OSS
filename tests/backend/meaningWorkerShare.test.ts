// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildCli } from '../../scripts/cli-build.mjs';
import { errorNotesTo } from '../../src/backend/errorNotesToLog';
import { failureLog } from '../../src/backend/failureLog';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { MEANING_SHARE_FORMAT } from '../../src/backend/meaningShare';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { hostMeaning, type MeaningWorkerOptions } from '../../src/host/meaningWorkerClient';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import { expectOk } from '../expectOk';
import { buildWorker, fakeModels } from './meaningWorkerBuildKit';

const deal = 'deal';
const docs = Array.from({ length: 200 }, (_, index) => `doc-${index}`);
let root: string;
let program: string;
let manifest: string;
let fixture: string;

beforeAll(async () => {
  const out = path.resolve('out');
  await mkdir(out, { recursive: true });
  const models = fakeModels(out);
  ({ root, manifest } = models);
  program = path.join(root, 'dist-cli');
  fixture = path.join(root, 'fixture.mjs');
  await buildCli(program, { realModel: false, models: { ...models, cache: path.join(root, 'cache') } });
  await buildWorker('tests/backend/meaningWorkerShareFixture.ts', fixture);
});
afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function usingWorker(
  name: string, folder: string, use: (search: MeaningSearch, notes: ErrorNote[]) => Promise<void>, faultAt?: string,
) {
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  const spawn = (options: MeaningWorkerOptions) => new Worker(fixture, {
    workerData: { ...options, faultAt },
  });
  const settings = { meaningSearch: true, meaningModel: 'small' } as const;
  const search = hostMeaning(path.join(root, name), settings, program, spawn, folder)!;
  try {
    await use(search, notes);
  } finally {
    try {
      await search.close();
    } finally {
      installErrorNotes(undefined);
    }
  }
}

async function* page() {
  yield ['The signed credit agreement'];
}

async function index(search: MeaningSearch) {
  for (const doc of docs) await search.put(deal, doc, page());
  await search.cover(deal, { completeListing: true, docIds: docs, unreadableIds: [] });
}

test('publishes packs under the key derived from the built CLI manifest', async () => {
  const shared = path.join(root, 'shared');
  await mkdir(shared);
  await usingWorker('publisher', shared, index);
  const key = createHash('sha256').update(await readFile(manifest)).update(String(MEANING_SHARE_FORMAT))
    .digest('hex').slice(0, 16);
  expect(await readdir(shared)).toEqual([expect.stringMatching(`^meaning-pack1-small-${key}-`)]);
});

test.each(['setup', 'publish'])('records the chained %s failure while local indexing succeeds', async (operation) => {
  const shared = path.join(root, operation);
  await mkdir(shared);
  await usingWorker(operation + '-local', shared, async (search, notes) => {
    await index(search);
    const { result } = await search.rank(deal, 'credit', docs);
    expectOk(result);
    expect(result.value.size).toBe(docs.length);
    expect(notes).toContainEqual({
      what: operation === 'setup' ? 'opening shared meaning packs' : 'Publishing a meaning pack for deal',
      text: `${operation} fault: ${operation} disk failure`,
    });
  }, operation);
});

test.each(['read', 'adopt'])('records the chained %s failure while the request succeeds', async (operation) => {
  const shared = path.join(root, operation + '-share');
  await mkdir(shared);
  await usingWorker(operation + '-publisher', shared, index);
  await usingWorker(operation + '-reader', shared, async (search, notes) => {
    const wanted = operation === 'read' ? docs : docs.slice(0, 1);
    expect(await search.adopt(deal, wanted)).toEqual([]);
    expect(notes).toContainEqual({
      what: expect.stringMatching(operation === 'read' ? /^Reading the meaning pack directory/ : /^Adopting /),
      text: `${operation} fault: ${operation} disk failure`,
    });
    if (operation === 'adopt') {
      expect(notes).toContainEqual({
        what: expect.stringMatching(/^Closing /),
        text: 'cleanup fault: cleanup disk failure',
      });
    }
  }, operation);
});

test('records a missing manifest while local search continues unshared', async () => {
  const shared = path.join(root, 'unshared');
  await mkdir(shared);
  const shippedManifest = path.join(program, 'meaning-models', 'SHA256SUMS');
  const movedManifest = path.join(root, 'moved-SHA256SUMS');
  await rename(shippedManifest, movedManifest);
  onTestFinished(() => rename(movedManifest, shippedManifest));
  await usingWorker('unshared-local', shared, async (search) => {
    const log = failureLog(nodeFolder(path.join(root, 'log')));
    installErrorNotes(errorNotesTo(log));
    await index(search);
    const { result } = await search.rank(deal, 'credit', docs);
    expectOk(result);
    expect(result.value.size).toBe(docs.length);
    expect(await readdir(shared)).toEqual([]);
    expect(log.read()).toContainEqual(expect.objectContaining({
      what: 'opening shared meaning packs',
      cause: `ENOENT: no such file or directory, open '${shippedManifest}'`,
    }));
  });
});
