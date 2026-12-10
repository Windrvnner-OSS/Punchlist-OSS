// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { folder, idOf, later, pc, pdf, put, tmp, val } from './docsKit';
import { processTimeout } from '../deadlines';
import { Mem } from '../adapters/memRepo';

async function index(office: ReturnType<typeof pc>, room: string) {
  val(await office.docs.index('d1', [folder(room)]));
  await office.docs.settled('d1');
  return val(await office.docs.poll('d1'));
}

it('rehashes just the same-size and same-mtime replacement among 2,000 files', async () => {
  const root = tmp();
  const room = path.join(root, 'vdr');
  const target = path.join(room, 'Target.pdf');
  for (let entry = 0; entry < 1_999; entry++) put(room, `Document ${entry}.pdf`, pdf(`Document ${entry}`));
  const original = pdf('Original contract');
  const replacement = pdf('Replaced contract');
  const date = new Date('2026-11-01T00:00:00Z');
  put(room, 'Target.pdf', original);
  fs.utimesSync(target, date, date);
  const office = pc(root, 'office');
  await index(office, room);
  const before = fs.statSync(target);
  fs.rmSync(target);
  put(room, 'Target.pdf', replacement);
  fs.utimesSync(target, date, date);
  const after = fs.statSync(target);
  expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
  const progress = await index(office, room);
  expect(office.docs.records('d1').find(({ name }) => name === 'Target.pdf')?.docId).toBe(idOf(replacement));
  expect(progress.timing).toMatchObject({ brought: 1 });
}, processTimeout);

it('keeps the old sighting when a replacement changes during hashing and retries the replacement', async () => {
  const root = tmp();
  const room = path.join(root, 'vdr');
  const target = path.join(room, 'Target.pdf');
  const old = pdf('Original contract');
  const changing = pdf('Intermediate save');
  const saved = pdf('Final saved contract');
  for (let entry = 0; entry < 1_999; entry++) put(room, `Sibling ${entry}.pdf`, pdf(`Sibling ${entry}`));
  put(room, 'Target.pdf', old);
  const office = pc(root, 'office');
  await index(office, room);
  put(room, 'Target.pdf', changing);
  const stream = fs.createReadStream.bind(fs);
  const mock = vi.spyOn(fs, 'createReadStream').mockImplementation((file, options) => {
    const read = stream(file, options);
    if (file === target) read.once('end', () => put(room, 'Target.pdf', saved));
    return read;
  });
  try {
    const progress = await index(office, room);
    expect(progress.log).toEqual(['Indexed 1,999 files', 'Target.pdf: still changing, read at the next look']);
    const ids = office.docs.records('d1').map(({ docId }) => docId);
    expect(val(await office.docs.list!('d1'))).toContainEqual(expect.objectContaining({
      docId: idOf(old), state: { present: false, read: { kind: 'read' } },
    }));
    expect(ids).toContain(idOf(old));
    expect(ids).not.toContain(idOf(changing));
  } finally {
    mock.mockRestore();
  }
  expect(val(await office.docs.freshen!('d1'))).toBe('running');
  await office.docs.settled('d1');
  expect(office.docs.records('d1').find(({ name }) => name === 'Target.pdf')?.docId).toBe(idOf(saved));
}, processTimeout);

/** Keep real data-room paths and files, but do not fsync fixture journals on every sighting. */
function twoIndexers(root: string) {
  const shared = new Mem();
  const office = pc(root, 'office', undefined, { shared, local: new Mem() });
  const home = pc(root, 'home', undefined, { shared, local: new Mem() });
  return { office, home };
}

it('keeps one place per document after moving 40% and renaming a subfolder', async () => {
  const root = tmp();
  const room = path.join(root, 'vdr');
  for (let entry = 0; entry < 2_000; entry++) {
    put(room, `Original/Document ${entry}.pdf`, pdf(`Document ${entry}`));
  }
  const { office, home } = twoIndexers(root);
  await index(office, room);
  await index(home, room);
  fs.mkdirSync(path.join(room, 'Moved'));
  for (let entry = 0; entry < 800; entry++) {
    const name = `Document ${entry}.pdf`;
    fs.renameSync(path.join(room, 'Original', name), path.join(room, 'Moved', name));
  }
  fs.renameSync(path.join(room, 'Original'), path.join(room, 'Renamed'));
  await index(home, room);
  const records = office.docs.records('d1');
  expect(records).toHaveLength(2_000);
  expect(records.filter((record) => record.rel.startsWith('Moved/'))).toHaveLength(800);
  expect(records.filter((record) => record.rel.startsWith('Renamed/'))).toHaveLength(1_200);
  expect(records.some((record) => record.copies?.length)).toBe(false);
}, processTimeout);

async function freshen(office: ReturnType<typeof pc>) {
  const result = val(await office.docs.freshen!('d1'));
  await office.docs.settled('d1');
  return result;
}

it('supersedes a deleted subfolder but keeps files only an idle PC ever saw', async () => {
  const root = tmp();
  const room = path.join(root, 'vdr');
  const copy = path.join(root, 'copy');
  const departed = pdf('Departed contract');
  const remoteOnly = pdf('Only the idle PC saw this');
  for (let entry = 0; entry < 1_998; entry++) put(room, `Document ${entry}.pdf`, pdf(`Document ${entry}`));
  const deleted = put(room, 'Deleted/Agreement.pdf', departed);
  const remote = put(room, 'Remote.pdf', remoteOnly);
  fs.cpSync(room, copy, { recursive: true });
  fs.rmSync(path.join(copy, 'Remote.pdf'));
  const { office, home } = twoIndexers(root);
  val(await home.docs.mapFolder('d1', room, copy, true));
  await index(office, room);
  fs.rmSync(remote);
  later(31);
  await index(home, room);
  expect(home.docs.records('d1')).toHaveLength(2_000);
  fs.rmSync(path.dirname(deleted), { recursive: true });
  fs.rmSync(path.join(copy, 'Deleted'), { recursive: true });
  await freshen(home);
  expect(office.docs.records('d1')).toHaveLength(1_999);
  const docId = idOf(departed);
  expect(val(await home.docs.list!('d1')).some((row) => row.docId === docId)).toBe(false);
  expect(val(await home.docs.list!('d1', docId))).toContainEqual(expect.objectContaining({
    docId, name: 'Agreement.pdf', state: { present: false, read: { kind: 'read' } },
  }));
  expect(val(await home.docs.places('d1', docId))).toEqual([
    { name: 'Agreement.pdf', folder: 'vdr/Deleted', gone: true },
  ]);
  const remoteId = idOf(remoteOnly);
  expect(val(await home.docs.list!('d1'))).toContainEqual(expect.objectContaining({
    docId: remoteId, name: 'Remote.pdf', state: { present: false, read: { kind: 'read' } },
  }));
  expect(home.docs.hasLocalSighting('d1', remoteId)).toBe(false);
  expect(await home.docs.wanted('d1', [remoteId])).toEqual([]);
  expect(await home.docs.confirmPresent('d1', [remoteId])).toMatchObject({ present: [] });
  await freshen(office);
  expect(home.docs.records('d1')).toHaveLength(1_998);
}, processTimeout);

it('restores an unchanged peer copy after a delayed departure and does not flip-flop', async () => {
  const root = tmp();
  const room = path.join(root, 'vdr');
  const copy = path.join(root, 'copy');
  const agreement = pdf('Agreement');
  const docId = idOf(agreement);
  for (let entry = 0; entry < 1_999; entry++) put(room, `Document ${entry}.pdf`, pdf(`Document ${entry}`));
  const file = put(room, 'Agreement.pdf', agreement);
  fs.cpSync(room, copy, { recursive: true });
  const office = pc(root, 'office');
  const home = pc(root, 'home');
  val(await home.docs.mapFolder('d1', room, copy, true));
  await index(office, room);
  await index(home, room);
  const log = (pcName: string) => path.join(root, 'shared', `docs-${pcName}-d1.jsonl`);
  const before = fs.readFileSync(log('office'));
  later(31);
  fs.rmSync(file);
  await freshen(office);
  const after = fs.readFileSync(log('office'));
  fs.writeFileSync(log('office'), before);
  expect(home.docs.records('d1')).toHaveLength(2_000);
  fs.writeFileSync(log('office'), after);
  expect(home.docs.records('d1')).toHaveLength(1_999);
  expect(home.docs.hasLocalSighting('d1', docId)).toBe(false);
  expect(await freshen(home)).toBe('running');
  expect(office.docs.records('d1')).toHaveLength(2_000);
  expect(home.docs.hasLocalSighting('d1', docId)).toBe(true);
  expect(office.docs.hasLocalSighting('d1', docId)).toBe(false);
  const homeLog = fs.readFileSync(log('home'));
  for (let round = 0; round < 10; round++) {
    expect(await freshen(office)).toBe('same');
    expect(await freshen(home)).toBe('same');
    expect(home.docs.records('d1')).toHaveLength(2_000);
  }
  expect(fs.readFileSync(log('home'))).toEqual(homeLog);
  expect(fs.readFileSync(log('office'))).toEqual(after);
}, processTimeout);

it('checks shared attachments on either PC without requiring a local data-room sighting', async () => {
  const root = tmp();
  const room = path.join(root, 'vdr');
  const copy = path.join(root, 'copy');
  for (let entry = 0; entry < 1_979; entry++) {
    put(room, `Document ${entry}.pdf`, pdf(`Document ${entry}`));
  }
  fs.cpSync(room, copy, { recursive: true });
  const remoteOnly = pdf('Office-only document');
  put(room, 'Office only.pdf', remoteOnly);
  const office = pc(root, 'office');
  const home = pc(root, 'home');
  val(await home.docs.mapFolder('d1', room, copy, true));
  await index(home, room);
  await index(office, room);

  const attached: { docId: string; name: string }[] = [];
  for (let entry = 0; entry < 20; entry++) {
    const name = `Attachment ${entry}.pdf`;
    const { docId } = val(await office.docs.attach('d1', { name, bytes: pdf(`Shared attachment ${entry}`) }));
    attached.push({ docId, name });
  }
  const attachmentIds = attached.map(({ docId }) => docId);
  const remoteId = idOf(remoteOnly);
  const ids = [...attachmentIds, remoteId];
  const listed = val(await home.docs.list!('d1'));
  expect(listed).toHaveLength(2_000);
  const listedPresence = new Map(listed.map(({ docId, state }) => [docId, state?.present]));
  expect.soft(attachmentIds.map((id) => listedPresence.get(id))).toEqual(attachmentIds.map(() => true));
  expect.soft(await Promise.all(attachmentIds.map((id) => home.docs.usableHere('d1', id))))
    .toEqual(attachmentIds.map(() => true));
  expect(listedPresence.get(remoteId)).toBe(false);
  const remoteMissing = { docId: remoteId, reason: expect.stringContaining('Office only.pdf') };
  expect.soft(await home.docs.confirmPresent('d1', ids)).toEqual({
    present: attachmentIds,
    missing: [remoteMissing],
  });

  fs.rmSync(path.join(root, 'shared', 'attachments', 'd1', 'office'), { recursive: true });
  const after = new Map(val(await home.docs.list!('d1')).map(({ docId, state }) => [docId, state?.present]));
  expect(attachmentIds.map((id) => after.get(id))).toEqual(attachmentIds.map(() => false));
  expect(await home.docs.usableHere('d1', attachmentIds[0])).toBe(false);
  expect(await home.docs.confirmPresent('d1', ids)).toEqual({
    present: [],
    missing: [...attached.map(({ docId, name }) => ({ docId, reason: expect.stringContaining(name) })), remoteMissing],
  });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
