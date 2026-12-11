import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { archiveOf } from '../../src/backend/qaLogArchive';

let folder = '';
function folders(...names: string[]): string {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-qalog-archive-'));
  for (const name of names) fs.mkdirSync(path.join(folder, name));
  return folder;
}

afterEach(() => {
  if (folder) fs.rmSync(folder, { recursive: true, force: true });
  folder = '';
});

it.each(['Archive', '02. Archive', 'Old', 'Superseded', 'Prior versions', 'Version history', 'Archived'])(
  'uses the existing archive named %s',
  (name) => expect(path.basename(archiveOf(folders(name, 'Drafts')))).toBe(name),
);

it.each(['Drafts', 'Older site visit', '02 History and Background', 'Old drafts', 'History'])(
  'makes a dedicated archive because %s is not one',
  (name) => {
    const root = folders(name);
    expect(path.basename(archiveOf(root))).toBe('01. Archive');
    expect(fs.readdirSync(root).sort()).toEqual(['01. Archive', name].sort());
  },
);

it.each(['09 - Previous versions', '9 - Previous versions', 'Old versions', 'Archive - Q&A'])(
  'recognizes the full archive title %s',
  (name) => expect(path.basename(archiveOf(folders(name)))).toBe(name),
);

it('does not archive through a link named like the default archive', () => {
  const root = folders('private');
  const alias = path.join(root, '01. Archive');
  fs.symlinkSync(path.join(root, 'private'), alias, 'junction');
  expect(archiveOf(root)).toBe(path.join(root, '01. Archive (2)'));
  expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
  expect(fs.readdirSync(path.join(root, 'private'))).toEqual([]);
});

it('creates 01. Archive alongside several ordinary folders', () => {
  const root = folders('Drafts', 'Older site visit');
  expect(path.basename(archiveOf(root))).toBe('01. Archive');
  expect(fs.readdirSync(root).sort()).toEqual(['01. Archive', 'Drafts', 'Older site visit']);
});
