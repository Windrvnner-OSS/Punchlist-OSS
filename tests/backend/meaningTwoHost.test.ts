// @vitest-environment node
// The checkout has no bundled meaning weights, so the CLI runs in process with a counting local encoder.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { expect, it } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { watchIndexing } from '../../src/app/indexing';
import { resultValue } from '../../src/domain/result';
import { openMeaningPc, type MeaningPc } from './meaningTwoHostKit';

const query = 'permit renewal';
const count = 300;

it('uses shared meaning vectors through the CLI after adoption, reopen and a damaged pack', async (test) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meaning-two-host-'));
  test.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = path.join(root, 'shared');
  const firstRoom = path.join(root, 'room-a');
  const secondRoom = path.join(root, 'room-b');
  writeRoom(firstRoom, secondRoom);

  const open = (pc: string) => openMeaningPc(test, root, pc, shared);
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

  await home.close();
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

/** A pack the second host cannot use never stops its search: it embeds the document itself and records the error. */
async function checkDamagedPack(
  { office, reopened, shared, rooms, search }: {
    office: MeaningPc; reopened: MeaningPc; shared: string; rooms: string[];
    search: (peer: MeaningPc) => ReturnType<MeaningPc['command']>;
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
