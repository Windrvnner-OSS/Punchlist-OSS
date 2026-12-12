import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { folderPlacement } from '../../src/backend/folderPlacement';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { deferred } from '../fixtures/deferred';
import { tmp } from './docsKit';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

it.each(['mapping', 'placement', 'search'] as const)('keeps overlapping folder saves (%s)', async (kind) => {
  const root = tmp();
  const files = nodeFolder(root);
  const remote = path.join(root, 'Remote');
  const moved = path.join(root, 'Moved');
  const first = { dealId: 'first', folder: path.join(remote, 'Lease'), local: path.join(moved, 'Lease') };
  const second = {
    dealId: 'second', folder: path.join(root, 'Old', 'Permit'), local: path.join(root, 'New', 'Permit'),
  };
  const pending = deferred<string[]>();
  const started = deferred<void>();
  if (kind === 'search') files.write('folder-rules.json', JSON.stringify([{ from: remote, to: moved }]));
  const placement = folderPlacement({
    local: files,
    folders: (id) => {
      if (id === second.dealId) return Promise.resolve([second.folder]);
      started.resolve();
      return pending.promise;
    },
    here: () => false,
    same: (id, _folder, candidate) => candidate === (id === first.dealId ? first.local : second.local),
  });
  const saving = kind === 'search' ? placement.findFolders([first.dealId]) : placement.placeFolders([first]);
  await started.promise;
  if (kind === 'mapping') {
    placement.saveMapping(second.dealId, second.folder, second.local);
  } else {
    expect(await placement.placeFolders([second])).toEqual({ ok: true, value: 1 });
  }
  pending.resolve([first.folder]);
  expect(await saving).toMatchObject({ ok: true });
  expect.soft(JSON.parse(files.read('folders.json')!)).toEqual({
    first: { [first.folder]: first.local },
    second: { [second.folder]: second.local },
  });
  if (kind !== 'mapping') {
    expect(JSON.parse(files.read('folder-rules.json')!)).toContainEqual({
      from: path.dirname(second.folder), to: path.dirname(second.local),
    });
  }
});

const damagedSlots = ['folder', 'deal'] as const;
const placementActions = ['mapping', 'reset', 'placement', 'search'] as const;
const damageCases = damagedSlots.flatMap((slot) => placementActions.map((action) => ({ slot, action })));

it.each(damageCases)('retains the malformed $slot slot before $action', async ({ slot, action }) => {
  const root = tmp();
  const files = nodeFolder(root);
  const remote = path.join(root, 'Remote');
  const moved = path.join(root, 'Moved');
  const folder = path.join(remote, 'Lease');
  const local = path.join(moved, 'Lease');
  const other = { dealId: 'other', folder: path.join(remote, 'Permit'), local: path.join(moved, 'Permit') };
  const intact = { untouched: { '/untouched': '/kept' }, anotherDamaged: ['as saved'] };
  const file = 'folders.json';
  const sibling = slot === 'folder' ? { '/sibling': '/kept' } : {};
  const deal = slot === 'folder' ? { ...sibling, [folder]: { unreadable: true } } : ['unreadable'];
  const saved = JSON.stringify({ ...intact, deal }, null, 2);
  files.write(file, saved);
  files.write('folder-rules.json', JSON.stringify([{ from: remote, to: moved }]));
  const placement = folderPlacement({
    local: files,
    folders: async (id) => [id === 'deal' ? folder : other.folder],
    here: () => false,
    same: (id, _folder, at) => at === (id === 'deal' ? local : other.local),
  });

  if (action === 'search') {
    expect(await placement.findFolders([other.dealId, 'deal'])).toMatchObject({ ok: true, value: { placed: 2 } });
  } else if (action === 'placement') {
    expect(await placement.placeFolders([other, { dealId: 'deal', folder, local }])).toEqual({ ok: true, value: 2 });
  } else placement.saveMapping('deal', folder, action === 'reset' ? folder : local);

  const backups = files.list().filter((name) => name.startsWith(file + '.damaged-'));
  expect(backups.map((name) => files.read(name))).toEqual([saved]);
  expect(JSON.parse(files.read(file)!)).toEqual({
    ...intact,
    ...(action === 'search' || action === 'placement' ? { other: { [other.folder]: other.local } } : {}),
    deal: action === 'reset' ? sibling : { ...sibling, [folder]: local },
  });
});
