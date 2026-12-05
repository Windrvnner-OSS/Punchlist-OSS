// @vitest-environment node
import { expect, it } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { POSITIONALS } from '../../src/cli/positionals';
import { setup } from './runnerHarness';

const descriptions = describeCatalog('outside');
const folderCli = (cwd = '/Terminal/Project', pathStyle: 'win32' | 'posix' = 'posix') => setup({
  cwd, pathStyle, rows: TYPED_NAMES, descriptions, positionals: POSITIONALS,
});

it('resolves typed paths from the terminal cwd without changing absolute spelling', async () => {
  const cli = folderCli();
  const absolute = '/Archive/./Contracts/';
  expect(await cli.go('add', 'folders', '--preview', '--paths', '../Data Room', '--paths', absolute)).toBe(0);
  expect(cli.wrote('ScanDealFolder')[0]?.input).toEqual({ paths: ['/Terminal/Data Room', absolute] });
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
