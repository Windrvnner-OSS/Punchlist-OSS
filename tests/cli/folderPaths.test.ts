// @vitest-environment node
import { readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { expect, it } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { POSITIONALS } from '../../src/cli/positionals';
import { put, tmp } from '../backend/docsKit';
import { setup } from './runnerHarness';

const descriptions = describeCatalog();
const folderCli = (cwd = '/Terminal/Project', pathStyle: 'win32' | 'posix' = 'posix') => setup({
  cwd, pathStyle, rows: TYPED_NAMES, descriptions, positionals: POSITIONALS,
});

const given = './Data Room';
const absolute = '/Archive/./Contracts/';
const folders = JSON.stringify([{ path: given, label: 'Signed agreements' }, { path: absolute }]);
const resolved = [{ path: '/Terminal/Project/Data Room', label: 'Signed agreements' }, { path: absolute }];

it.each([
  ['ScanDealFolder', ['add', 'folders', '--preview', '--paths', given, '--paths', absolute],
    { paths: ['/Terminal/Project/Data Room', absolute] }],
  ['AddFolders', ['add', 'folders', '--deal', '1', '--folders', folders], { dealId: 'd_a', folders: resolved }],
  ['CreateDeal', ['add', 'deals', '--name', 'Birch', '--folders', folders], { name: 'Birch', folders: resolved }],
] as const)('%s resolves newly typed folders from the terminal cwd', async (entry, args, input) => {
  const cli = folderCli();
  expect(await cli.go(...args)).toBe(0);
  expect(cli.wrote(entry)[0]?.input).toEqual(input);
});

it('resolves a drive-looking relative name from the POSIX terminal cwd', async () => {
  const cli = folderCli();
  expect(await cli.go('add', 'folders', '--preview', '--paths', 'C:/Contracts')).toBe(0);
  expect(cli.wrote('ScanDealFolder')[0]?.input).toEqual({ paths: ['/Terminal/Project/C:/Contracts'] });
});

const folder = 'Recorded/Legal/';
const local = 'Local/Legal';
const resolvedLocal = '/Terminal/Project/Local/Legal';

it.each([
  ['LocateDealFolder', ['--folder', folder, '--path', local], { folder, path: resolvedLocal }],
  ['UseLocatedFolders', ['--use', '--placements', JSON.stringify({ folder, local })],
    { placements: [{ folder, local: resolvedLocal }] }],
] as const)('%s resolves only the selected local folder', async (entry, args, input) => {
  const cli = folderCli();
  expect(await cli.go('locate', 'folders', '--deal', '1', ...args)).toBe(0);
  expect(cli.wrote(entry)[0]?.input).toEqual({ dealId: 'd_a', ...input });
});

it('leaves restored-folder references unchanged', async () => {
  const cli = folderCli();
  expect(await cli.go('restore', 'folders', '--deal', '1', '--path', folder)).toBe(0);
  expect(cli.wrote('RestoreFolder')[0]?.input).toEqual({ dealId: 'd_a', path: folder });
});

it('uses the calling drive for root-only and same-drive relative Windows paths', async () => {
  const cli = folderCli('D:\\Terminal\\Project', 'win32');
  const paths = ['\\Room', '/Room', 'd:Room', '..\\Room'];
  expect(await cli.go('add', 'folders', '--preview', '--paths', JSON.stringify(paths))).toBe(0);
  expect(cli.wrote('ScanDealFolder')[0]?.input).toEqual({
    paths: ['D:\\Room', 'D:\\Room', 'd:\\Terminal\\Project\\Room', 'D:\\Terminal\\Room'],
  });
});

it('keeps the spelling of qualified Windows paths', async () => {
  const cli = folderCli('D:\\Terminal\\Project', 'win32');
  const paths = ['c:/Archive/./Room/', '\\\\server\\Room\\'];
  expect(await cli.go('add', 'folders', '--preview', '--paths', JSON.stringify(paths))).toBe(0);
  expect(cli.wrote('ScanDealFolder')[0]?.input).toEqual({ paths });
});

it('does not guess the working directory on a different Windows drive', async () => {
  const cli = folderCli('D:\\Terminal\\Project', 'win32');
  expect(await cli.go('add', 'folders', '--preview', '--paths', 'C:Room')).toBe(2);
  expect(cli.wrote('ScanDealFolder')).toEqual([]);
  expect(cli.err.join('')).toContain('Give the full path of the data room folder');
});

it('leaves missing, empty and malformed fields for catalog validation', async () => {
  const cli = folderCli();
  const folders = [{ path: '' }, { label: 'Unspecified' }, { path: 42 }, 'Room'];
  expect(await cli.go('add', 'deals', '--name', 'Birch', '--folders', JSON.stringify(folders))).toBe(0);
  expect(cli.wrote('CreateDeal')[0]?.input).toEqual({ name: 'Birch', folders });
});

function symlinkedRoom() {
  const root = realpathSync.native(tmp());
  const cwd = `${root}/caller`;
  const parent = `${root}/physical`;
  put(cwd, 'contents.txt', 'Wrong folder');
  put(parent, 'contents.txt', 'Chosen folder');
  put(parent, 'child/contents.txt', 'Child folder');
  symlinkSync(`${parent}/child`, `${cwd}/link`, 'dir');
  return { root, cwd, parent, cli: folderCli(cwd) };
}

it.skipIf(process.platform === 'win32').each([
  ['link/..', '', 'Chosen folder'],
  ['link/..//', '', 'Chosen folder'],
  ['link/..//child', '/child', 'Child folder'],
])('follows a POSIX symlink before resolving %s', async (selected, suffix, contents) => {
  const { cwd, parent, cli } = symlinkedRoom();
  expect(readFileSync(`${cwd}/${selected}/contents.txt`, 'utf8')).toBe(contents);
  expect(await cli.go('add', 'folders', '--preview', '--paths', selected)).toBe(0);
  const input = cli.wrote('ScanDealFolder')[0]?.input as { paths: string[] };
  expect(input.paths).toEqual([`${parent}${suffix}`]);
  expect(readFileSync(`${input.paths[0]}/contents.txt`, 'utf8')).toBe(contents);
});

it.skipIf(process.platform === 'win32')('refuses a missing POSIX prefix instead of skipping it', async () => {
  const { cli } = symlinkedRoom();
  expect(await cli.go('add', 'folders', '--preview', '--paths', 'missing/..')).toBe(1);
  expect(cli.wrote('ScanDealFolder')).toEqual([]);
  expect(cli.err.join('')).toContain('missing/..');
});

it.skipIf(process.platform === 'win32')('leaves a missing leaf after POSIX parent traversal for the host', async () => {
  const { root, parent, cli } = symlinkedRoom();
  const paths = JSON.stringify(['link/../missing', '../unlisted']);
  expect(await cli.go('add', 'folders', '--preview', '--paths', paths)).toBe(0);
  expect(cli.wrote('ScanDealFolder')[0]?.input).toEqual({ paths: [`${parent}/missing`, `${root}/unlisted`] });
});
