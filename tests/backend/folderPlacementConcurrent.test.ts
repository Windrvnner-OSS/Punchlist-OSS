import path from 'node:path';
import { expect, it } from 'vitest';
import { folderPlacement } from '../../src/backend/folderPlacement';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { deferred } from '../fixtures/deferred';
import { tmp } from './docsKit';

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

it.each(['mapping', 'reset', 'placement', 'search'] as const)('retains the malformed slot before %s', async (kind) => {
  const root = tmp();
  const files = nodeFolder(root);
  const remote = path.join(root, 'Remote');
  const moved = path.join(root, 'Moved');
  const folder = path.join(remote, 'Lease');
  const local = path.join(moved, 'Lease');
  const file = 'folders.json';
  const saved = JSON.stringify({ deal: { [folder]: { unreadable: true }, '/untouched': '/kept' } }, null, 2);
  files.write(file, saved);
  files.write('folder-rules.json', JSON.stringify([{ from: remote, to: moved }]));
  const placement = folderPlacement({
    local: files, folders: async () => [folder], here: () => false, same: (_id, _folder, at) => at === local,
  });

  if (kind === 'search') {
    expect(await placement.findFolders(['deal'])).toMatchObject({ ok: true, value: { placed: 1 } });
  } else if (kind === 'placement') {
    expect(await placement.placeFolders([{ dealId: 'deal', folder, local }])).toEqual({ ok: true, value: 1 });
  } else placement.saveMapping('deal', folder, kind === 'reset' ? folder : local);

  const backups = files.list().filter((name) => name.startsWith(file + '.damaged-'));
  expect(backups.map((name) => files.read(name))).toEqual([saved]);
  expect(JSON.parse(files.read(file)!)).toEqual({
    deal: kind === 'reset' ? { '/untouched': '/kept' } : { '/untouched': '/kept', [folder]: local },
  });
});
