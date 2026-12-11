import { expect, it } from 'vitest';
import { LogRepository } from '../../src/backend/logRepository';
import { clock, Mem } from './logRepositoryKit';

function setup() {
  const shared = new Mem();
  const local = new Mem();
  const open = () => new LogRepository({
    shared, local, label: 'Office', user: () => 'Reviewer', clock,
    newId: () => 'pc1', machine: () => 'M1', place: '/onedrive/team',
  });
  return { local, open };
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
