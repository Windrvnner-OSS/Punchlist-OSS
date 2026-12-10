import path from 'node:path';
import { expect, it } from 'vitest';
import { hostPathCaseKey, isWithinHostPath, resolvedHostPathKey } from '../../src/backend/hostPath';

const folders = ['Financing', 'Disclosure', 'Real Estate', 'Insurance', 'Tax'];
const records = ['Side Letter', 'Lease', 'Disclosure Schedule', 'Board Minutes', 'Credit Agreement'];
const labels = folders.flatMap(folder => records.flatMap(record =>
  Array.from({ length: 12 }, (_, index) => ({
    upper: [folder, `Québec  ${record} (Rev ${index + 1})`],
    lower: [folder.toLowerCase(), `québec  ${record.toLowerCase()} (rev ${index + 1})`],
  })),
));

const windows = process.platform === 'win32';
const separator = path.sep;
const cwd = process.cwd().endsWith(separator) ? process.cwd() : process.cwd() + separator;

it('compares native paths with Windows-only case folding and preserves accents and spaces', () => {
  for (const { upper, lower } of labels) {
    const label = upper.join('/');
    expect(hostPathCaseKey(label, 'win32')).toBe(lower.join('/'));
    expect(hostPathCaseKey(lower.join('/'), 'win32')).toBe(lower.join('/'));
    expect(hostPathCaseKey(label, 'linux')).toBe(label);
    expect(hostPathCaseKey(label, 'darwin')).toBe(label);
  }
});

it('keys relative and absolute spellings to the expected native path without realpath', () => {
  const base = windows ? cwd.toLowerCase() : cwd;
  for (const { upper, lower } of labels) {
    const native = upper.join(separator);
    const expected = base + (windows ? lower : upper).join(separator);
    const aliases = [
      native,
      `./archive/../${upper.join('/')}/`,
      `${cwd}${upper[0]}${separator}.${separator}${upper[1]}${separator}`,
      ...(windows ? [upper.join('/'), `.\\${upper.join('\\')}\\`] : []),
    ];
    for (const alias of aliases) {
      expect(resolvedHostPathKey(alias), alias).toBe(expected);
    }
    expect(resolvedHostPathKey(native.replace('Québec  ', 'Quebec  '))).not.toBe(expected);
    expect(resolvedHostPathKey(native.replace('Québec  ', 'Québec '))).not.toBe(expected);
  }
});

it('can select case folding independently of native path resolution', () => {
  const alias = './archive/../Team/Punchlist/';
  const native = cwd + ['Team', 'Punchlist'].join(separator);
  expect(resolvedHostPathKey(alias, 'win32')).toBe(native.toLowerCase());
  expect(resolvedHostPathKey(alias, 'linux')).toBe(native);
});

it('includes exactly the native paths whose segment list starts with the parent segments', () => {
  const root = windows ? 'C:' : '';
  for (const { upper } of labels) {
    const parentSegments = [root, ...upper];
    const parent = parentSegments.join(separator);
    const childSegments = [...parentSegments, 'index.json'];
    const cases = [
      { value: parent, segments: parentSegments },
      { value: childSegments.join(separator), segments: childSegments },
      { value: `${parent}/./index.json`, segments: childSegments },
      { value: `${parent}${separator}`, segments: parentSegments },
      { value: `${parent}/../`, segments: parentSegments.slice(0, -1) },
      { value: `${parent}-old/index.json`, segments: [root, upper[0], `${upper[1]}-old`, 'index.json'] },
      { value: `${parent}/..notes/index.json`, segments: [...parentSegments, '..notes', 'index.json'] },
      ...(windows ? [
        { value: childSegments.join('/'), segments: childSegments },
        { value: `${parent}\\.\\index.json`, segments: childSegments },
        { value: `D:\\${upper.join('\\')}\\index.json`, segments: ['D:', ...upper, 'index.json'] },
      ] : [
        { value: `${parent}\\index.json`, segments: [root, upper[0], `${upper[1]}\\index.json`] },
      ]),
    ];
    for (const { value, segments } of cases) {
      const within = parentSegments.every((segment, index) => segments[index] === segment);
      expect(isWithinHostPath(value, parent), value).toBe(within);
    }
  }
});
