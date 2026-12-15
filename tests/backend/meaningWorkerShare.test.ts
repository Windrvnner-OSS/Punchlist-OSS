// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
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

async function usingWorker<T>(
  name: string, folder: string, use: (search: MeaningSearch, notes: ErrorNote[]) => Promise<T>, faultAt?: string,
) {
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  let starts = 0;
  const spawn = (options: MeaningWorkerOptions) => new Worker(fixture, {
    workerData: {
      ...options, faultAt, stopOnAdopt: faultAt === 'restart' && starts++ === 0,
      passages: passageLog(name), listings: path.join(root, name + '-list.txt'),
    },
  });
  const settings = { meaningSearch: true, meaningModel: 'small' } as const;
  const search = hostMeaning(path.join(root, name), settings, program, spawn, folder)!;
  try {
    return await use(search, notes);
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
  await indexDocuments(search, docs);
}

async function indexDocuments(search: MeaningSearch, ids: string[]) {
  for (const doc of ids) await search.put(deal, doc, page());
  await search.cover(deal, { completeListing: true, docIds: ids, unreadableIds: [] }, 1);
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
    expect(await search.adopt(deal, wanted, 1)).toEqual([]);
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

function passageLog(name: string) {
  return path.join(root, name + '-passages.txt');
}

async function trackPassages(name: string) {
  await writeFile(passageLog(name), '');
}

async function ranking(search: MeaningSearch) {
  const { result } = await search.rank(deal, 'credit', docs);
  expectOk(result);
  expect(result.value.size).toBe(docs.length);
  return result.value;
}

test('a new worker reuses published packs and the original worker reopens its local index', async () => {
  const shared = path.join(root, 'restart-share');
  const original = 'restart-original';
  const peer = 'restart-peer';
  await mkdir(shared);
  await trackPassages(original);
  const expected = await usingWorker(original, shared, async (search) => {
    await index(search);
    return ranking(search);
  });
  expect((await readFile(passageLog(original), 'utf8')).trim().split('\n')).toHaveLength(docs.length);
  expect(await readdir(shared)).toEqual([expect.stringMatching(/^meaning-pack1-/)]);

  await trackPassages(peer);
  await usingWorker(peer, shared, async (search) => {
    expect(await search.adopt(deal, docs, 1)).toEqual(docs);
    await search.cover(deal, { completeListing: true, docIds: docs, unreadableIds: [] }, 1);
    expect(await ranking(search)).toEqual(expected);
  });
  expect(await readFile(passageLog(peer), 'utf8')).toBe('');

  await rename(shared, shared + '-offline');
  await trackPassages(original);
  await usingWorker(original, shared, async (search) => {
    expect(await ranking(search)).toEqual(expected);
  });
  expect(await readFile(passageLog(original), 'utf8')).toBe('');
});

test('an unreadable pack preserves local search and sharing resumes after repair', async () => {
  const shared = path.join(root, 'unreadable-share');
  const original = 'unreadable-original';
  const extra = 'new-credit-agreement';
  await mkdir(shared);
  const expected = await usingWorker(original, shared, async (search) => {
    await index(search);
    return ranking(search);
  });
  const before = await readdir(shared);
  await usingWorker('unreadable-publisher', shared, (search) => indexDocuments(search, [extra]));
  const added = (await readdir(shared)).filter((name) => !before.includes(name));
  expect(added).toEqual([expect.stringMatching(/^meaning-pack1-/)]);
  const [name] = added;
  const pack = path.join(shared, name);
  const parked = path.join(root, 'parked-pack');
  await rename(pack, parked);
  await mkdir(pack);

  await trackPassages(original);
  await usingWorker(original, shared, async (search, notes) => {
    expect(await search.missing(deal, [extra], 1)).toEqual([extra]);
    expect(await search.adopt(deal, [extra], 1)).toEqual([]);
    expect(await ranking(search)).toEqual(expected);
    expect(notes).toContainEqual({
      what: `Reading the meaning pack directory in ${name}`,
      text: `Invalid meaning pack file: ${pack}`,
    });

    await rm(pack, { recursive: true });
    await rename(parked, pack);
    await search.endPass(1);
    expect(await search.missing(deal, [extra], 2)).toEqual([extra]);
    expect(await search.adopt(deal, [extra], 2)).toEqual([extra]);
  });
  expect(await readFile(passageLog(original), 'utf8')).toBe('');
});

test('a suspended worker pass uses its own candidates after two later passes', async () => {
  const shared = path.join(root, 'passes');
  await mkdir(shared);
  const later = docs.map((doc) => 'later-' + doc);
  const reader = 'pass-reader';
  await usingWorker(reader, shared, async (search) => {
    expect(await search.missing(deal, docs, 1)).toEqual(docs);
    await usingWorker('pass-publisher', shared, (peer) => indexDocuments(peer, docs));
    expect(await search.missing(deal, docs, 2)).toEqual(docs);
    await search.endIngestion();
    await search.endPass(2);
    await usingWorker('later-publisher', shared, (peer) => indexDocuments(peer, later));
    expect(await search.missing(deal, later, 3)).toEqual(later);
    expect(await search.adopt(deal, later, 3)).toEqual(later);
    await search.endIngestion();
    await search.endPass(3);
    expect(await search.adopt(deal, docs, 1)).toEqual([]);
    await search.endPass(1);
  });
  expect(await readFile(path.join(root, reader + '-list.txt'), 'utf8')).toBe('list\n'.repeat(3));
});

test('the next worker pass finds a pack delivered after an empty missing check', async () => {
  const shared = path.join(root, 'empty-pass');
  await mkdir(shared);
  const reader = 'empty-pass-reader';
  await trackPassages(reader);
  await usingWorker(reader, shared, async (search) => {
    expect(await search.missing(deal, [], 1)).toEqual([]);
    await usingWorker('empty-pass-publisher', shared, index);
    expect(await search.adopt(deal, docs, 1)).toEqual([]);
    expect(await search.needs(deal, docs[0], 2)).toBe(false);
  });
  expect(await readFile(passageLog(reader), 'utf8')).toBe('');
});


test('ending a worker pass releases its listing snapshot', async () => {
  const shared = path.join(root, 'released-pass');
  await mkdir(shared);
  await usingWorker('released-pass-reader', shared, async (search) => {
    expect(await search.missing(deal, docs, 1)).toEqual(docs);
    await search.endPass(1);
    await usingWorker('released-pass-publisher', shared, index);
    expect(await search.adopt(deal, docs, 1)).toEqual(docs);
    await search.endPass(1);
  });
});

test('a replacement worker lists afresh when adopting for an open pass', async () => {
  const shared = path.join(root, 'replacement-pass');
  await mkdir(shared);
  const reader = 'replacement-reader';
  await trackPassages(reader);
  await usingWorker(reader, shared, async (search) => {
    expect(await search.missing(deal, docs, 1)).toEqual(docs);
    await usingWorker('replacement-publisher', shared, index);
    expect(await search.adopt(deal, docs, 1)).toEqual(docs);
    await search.endPass(1);
  }, 'restart');
  expect(await readFile(path.join(root, reader + '-list.txt'), 'utf8')).toBe('list\n'.repeat(2));
  expect(await readFile(passageLog(reader), 'utf8')).toBe('');
});

test('a locally indexed document still starts the worker pass listing', async () => {
  const shared = path.join(root, 'locally-indexed-pass');
  await mkdir(shared);
  await usingWorker('locally-indexed-reader', shared, async (search) => {
    await search.put(deal, 'local-document', page());
    expect(await search.needs(deal, 'local-document', 1)).toBe(false);
    await usingWorker('locally-indexed-publisher', shared, index);
    expect(await search.adopt(deal, docs, 1)).toEqual([]);
    await search.endPass(1);
    expect(await search.adopt(deal, docs, 2)).toEqual(docs);
    await search.endPass(2);
  });
});
