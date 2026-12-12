import { expect, it } from 'vitest';
import { LogRepository } from '../../src/backend/logRepository';
import { clock, Mem, val } from './logRepositoryKit';

function setup() {
  const shared = new Mem();
  const local = new Mem();
  const open = (id = 'pc1') => new LogRepository({
    shared, local, label: 'Office', user: () => 'Reviewer', clock,
    newId: () => id, machine: () => 'M1', place: '/onedrive/team',
  });
  return { local, open, shared };
}

it('leaves an unreadable spare untouched when only its set-aside write is refused', () => {
  const { local, open } = setup();
  const before = open();
  const spare = 'install.spare.json';
  const damaged = '{"id":';
  local.files.set(spare, damaged);
  const write = local.write.bind(local);
  local.write = (name, text) => {
    if (name.startsWith('install.spare.damaged-')) throw new Error('Set-aside refused');
    write(name, text);
  };
  expect(open().id).toBe(before.id);
  expect(local.files.get(spare)).toBe(damaged);
});

it('keeps the unreadable install placement before recording the current place', () => {
  const { local, open } = setup();
  const before = open();
  const name = `place-${before.id}.json`;
  const damaged = '{"place": {"path":"/earlier"}}';
  local.files.set(name, damaged);
  expect(open().id).toBe(before.id);
  const copies = [...local.files].filter(([file]) => file.startsWith(`place-${before.id}.damaged-`));
  expect(copies.map(([, text]) => text)).toEqual([damaged]);
  expect(JSON.parse(local.files.get(name)!)).toMatchObject({ place: '/onedrive/team' });
});

it('recovers its install ID when the shared log has an unterminated JSON tail', async () => {
  const { local, open, shared } = setup();
  const before = open();
  val(await before.transaction({
    writes: [{ kind: 'deal', id: 'd1', data: { name: 'Deal' }, expectedRev: null }],
  }));
  await before.close();
  const name = 'changes-pc1-_-0001.jsonl';
  const complete = shared.files.get(name)!;
  const tail = { ...JSON.parse(complete), seq: 2 };
  shared.files.set(name, complete + JSON.stringify(tail));
  local.files.delete('install.json');
  local.files.delete('install.spare.json');

  const recovered = open('replacement');
  expect(recovered.id).toBe(before.id);
  await recovered.close();
});

it('ranks recovered IDs by their last complete local line', async () => {
  const { local, open, shared } = setup();
  const before = open();
  val(await before.transaction({
    writes: [{ kind: 'deal', id: 'd1', data: { name: 'Deal' }, expectedRev: null }],
  }));
  await before.close();
  const name = 'changes-pc1-_-0001.jsonl';
  const complete = local.files.get(name)!;
  const record = JSON.parse(complete);
  local.files.set(name, complete + JSON.stringify({ ...record, seq: 2, at: '2027-01-01T00:00:00Z' }));
  local.files.set('changes-pc2-_-0001.jsonl', JSON.stringify({ ...record, pc: 'pc2', at: clock() }) + '\n');
  local.files.set('place-pc2.json', local.files.get('place-pc1.json')!);
  local.files.delete('install.json');
  local.files.delete('install.spare.json');
  shared.files.clear();

  const recovered = open();
  expect(recovered.id).toBe('pc2');
  await recovered.close();
});

it('keeps the same machine’s install ID after app data is wiped', async () => {
  const shared = new Mem();
  const machineId = 'machine-guid-fixture';
  let nextId = 0;
  const open = (local: Mem, place = '/team', owner = 'first-user') => {
    const options = {
      shared, local, label: 'Office', user: () => 'Reviewer', clock, place,
      machineId, machine: () => owner, newId: () => `random-${++nextId}`,
    };
    return new LogRepository(options);
  };
  const original = open(new Mem());
  val(await original.transaction({
    writes: [{ kind: 'deal', id: 'd1', data: { name: 'Before wipe' }, expectedRev: null }],
  }));
  await original.close();

  const wiped = new Mem();
  const restored = open(wiped, '/team', 'second-user');
  const restoredId = restored.id;
  const write = await restored.transaction({
    writes: [{ kind: 'deal', id: 'd2', data: { name: 'After wipe' }, expectedRev: null }],
  });
  await restored.close();
  const restarted = open(wiped, '/team', 'second-user');
  const otherFolder = open(new Mem(), '/other');
  await restarted.close();
  await otherFolder.close();

  expect(restoredId).toBe(original.id);
  val(write);
  expect(restarted.id).toBe(restoredId);
  expect(otherFolder.id).not.toBe(restoredId);
  expect([...shared.files].flat().join('\n')).not.toContain(machineId);
});

it('rotates the install ID when another user opens a copied app data folder', async () => {
  const shared = new Mem();
  const local = new Mem();
  const open = (owner: string) => {
    const options = {
      shared, local, label: 'Office', user: () => 'Reviewer', clock, place: '/team',
      machineId: 'machine-guid-fixture', machine: () => owner, newId: () => 'replacement',
    };
    return new LogRepository(options);
  };
  const original = open('first-user');
  await original.close();
  const copied = open('second-user');
  await copied.close();

  expect(copied.id).not.toBe(original.id);
});
