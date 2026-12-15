// @vitest-environment node
// The checkout has no bundled meaning weights, so the CLI runs in process with a counting local encoder.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { CreateDeal } from '../../src/app/commands/deals';
import { watchIndexing } from '../../src/app/indexing';
import { Store } from '../../src/app/store';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { run } from '../../src/cli/main';
import { POSITIONALS } from '../../src/cli/positionals';
import { ok } from '../../src/domain/result';
import { hostServices } from '../../src/host/runtime';
import { MemoryLocal } from '../adapters/local';
import { composeBackend } from '../../src/backend/compose';
import { openMeaningIndex } from '../../src/backend/meaningIndex';
import { MeaningShare } from '../../src/backend/meaningShare';
import { meaningModelSpec } from '../../src/backend/meaningModels';
import type { MeaningEncoder } from '../../src/backend/meaningSearch';
import { StandInService } from '../../src/backend/service';
import { resultValue } from '../../src/domain/result';

const model = 'medium';

function setup(root: string, pc: string, shared: string) {
  const localPath = path.join(root, pc);
  const { dimensions } = meaningModelSpec(model);
  const encode = vi.fn<MeaningEncoder['encode']>(async (_model, _kind, texts) => {
    const rows = new Float32Array(dimensions * texts.length);
    for (let offset = 0; offset < rows.length; offset += dimensions) rows[offset] = 1;
    return rows;
  });
  const meaning = openMeaningIndex({
    localPath, model, shared: () => new MeaningShare(shared, model, '0123456789abcdef', dimensions),
    encoder: { encode, dispose: async () => {} }, retry: { retries: 0 },
  });
  const backend = composeBackend({
    sharedPath: shared, localPath, workPath: path.join(root, 'work', pc), label: pc,
    user: () => 'analyst', service: new StandInService(), meaning, settleMs: 0,
  });
  const windows = () => encode.mock.calls.flatMap(([, kind, texts]) => kind === 'passage' ? texts : []);
  return { backend, root, encode, windows };
}

function commandLine(peer: ReturnType<typeof setup>) {
  const store = new Store({ ...hostServices(peer.backend), local: new MemoryLocal() });
  const catalog = createCatalogSession(store);
  const command = async (...argv: string[]) => {
    let output = '';
    const status = await run({
      argv: [...argv, '--deal', '1', '--format', 'json'],
      home: peer.root, rows: TYPED_NAMES, positionals: POSITIONALS, descriptions: catalog.describe(), pageSize: 25,
      io: {
        stdin: process.stdin,
        stdout: { write: (line) => { output += line; } },
        stderr: { write: (line) => { output += line; } },
      },
      connect: async () => ok({
        ...catalog,
        stageFile: async () => { throw new Error('Unexpected file upload'); },
      }),
    });
    return { status, body: JSON.parse(output) };
  };
  return {
    store, catalog, command,
    close: () => {
      catalog.dispose();
      store.dispose();
    },
  };
}

const query = 'permit renewal';
const count = 300;

it('uses shared meaning vectors through the CLI after adoption, reopen and a damaged pack', async (test) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meaning-two-host-'));
  const shared = path.join(root, 'shared');
  const firstRoom = path.join(root, 'room-a');
  const secondRoom = path.join(root, 'room-b');
  writeRoom(firstRoom, secondRoom);

  const open = async (pc: string) => {
    const peer = setup(root, pc, shared);
    const cli = commandLine(peer);
    test.onTestFinished(async () => {
      cli.close();
      await peer.backend.close();
    });
    await cli.store.boot();
    return { ...peer, ...cli };
  };
  const office = await open('office');
  resultValue(await office.store.dispatch(CreateDeal, {
    name: 'Acquisition', folders: [{ path: firstRoom, label: 'Room', files: count, size: '1 MB' }], indexHere: true,
  }));
  const dealId = Object.keys(office.store.get().deals)[0];
  await office.backend.drain();
  await watchIndexing(office.store, dealId);
  expect(office.windows().length).toBeGreaterThanOrEqual(count);
  const search = (peer: Awaited<ReturnType<typeof open>>) => peer.command('docs', '--query', query);
  const first = await search(office);
  expect(first).toMatchObject({ status: 0, body: { ok: true, data: { total: count } } });

  const home = await open('home');
  resultValue(await home.catalog.dispatch({
    name: 'UseLocatedFolders', input: { dealId, placements: [{ folder: firstRoom, local: secondRoom }] },
  }));
  await home.backend.drain();
  const scanned = await home.command('scan', 'docs');
  expect(scanned, JSON.stringify(scanned)).toMatchObject({ status: 0, body: { ok: true } });
  expect(home.windows()).toHaveLength(0);
  expect(await search(home)).toEqual(first);
  expect(home.encode.mock.calls.some(([, kind]) => kind === 'query')).toBe(true);

  home.close();
  await home.backend.close();
  const reopened = await open('home');
  expect(await search(reopened)).toEqual(first);
  expect(reopened.windows()).toHaveLength(0);
  expect(reopened.encode.mock.calls.some(([, kind]) => kind === 'query')).toBe(true);

  await checkDamagedPack({ office, reopened, shared, rooms: [firstRoom, secondRoom], search });
}, 60_000);

function damagePack(file: string): void {
  const bytes = fs.readFileSync(file);
  fs.writeFileSync(file, bytes.subarray(0, Math.floor(bytes.length / 2)));
}

function writeRoom(first: string, second: string): void {
  fs.mkdirSync(first);
  for (let number = 1; number <= count; number++) {
    fs.writeFileSync(path.join(first, `Permit ${number}.csv`), `Permit,Renewal\n${number},Annual\n`);
  }
  fs.cpSync(first, second, { recursive: true });
}

type Pc = ReturnType<typeof setup> & ReturnType<typeof commandLine>;

/** A pack the second host cannot use never stops its search: it embeds the document itself and records the error. */
async function checkDamagedPack(
  { office, reopened, shared, rooms, search }: {
    office: Pc; reopened: Pc; shared: string; rooms: string[]; search: (peer: Pc) => ReturnType<Pc['command']>;
  },
): Promise<void> {
  const packsBefore = new Set(fs.readdirSync(shared).filter((name) => name.startsWith('meaning-pack1-')));
  const extra = 'Permit 301.csv';
  for (const room of rooms) fs.writeFileSync(path.join(room, extra), 'Permit,Renewal\n301,Annual\n');
  expect(await office.command('scan', 'docs')).toMatchObject({ status: 0, body: { ok: true } });
  const added = fs.readdirSync(shared).filter((name) => name.startsWith('meaning-pack1-') && !packsBefore.has(name));
  expect(added.length).toBeGreaterThan(0);
  for (const name of added) damagePack(path.join(shared, name));
  const before = reopened.windows().length;
  expect(await reopened.command('scan', 'docs')).toMatchObject({ status: 0, body: { ok: true } });
  expect(reopened.windows().length).toBeGreaterThan(before);
  expect(reopened.windows().length - before).toBeLessThan(count);
  expect(await search(reopened)).toMatchObject({ status: 0, body: { ok: true, data: { total: count + 1 } } });
  // The record names the damaged pack and keeps the exact error text.
  const entries = reopened.backend.failures.read().filter(({ what }) => what.includes('meaning-pack1-'));
  expect(entries.map(({ what }) => what).join('\n')).toContain(added[0]);
  expect(entries.map(({ cause }) => cause)).toContain('Invalid meaning pack directory length.');
}
