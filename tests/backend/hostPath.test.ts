import path from 'node:path';
import { expect, it } from 'vitest';
import { hostPathCaseKey, isWithinHostPath, resolvedHostPathKey } from '../../src/backend/hostPath';

it('compares native paths with Windows-only case folding and preserves accents and spaces', () => {
  const folders = ['Financing', 'Disclosure', 'Real Estate', 'Insurance', 'Tax'];
  const records = ['Side Letter', 'Lease', 'Disclosure Schedule', 'Board Minutes', 'Credit Agreement'];
  for (const folder of folders) {
    for (const record of records) {
      for (let revision = 1; revision <= 12; revision++) {
        const label = `${folder}/Québec  ${record} (rev ${revision})`;
        const lower = label.toLowerCase();
        expect(hostPathCaseKey(label, 'win32')).toBe(lower);
        expect(hostPathCaseKey(lower, 'win32')).toBe(lower);
        expect(hostPathCaseKey(label, 'linux')).toBe(label);
        expect(hostPathCaseKey(label, 'darwin')).toBe(label);
        expect(resolvedHostPathKey(`./archive/../${label}/`))
          .toBe(process.platform === 'win32' ? path.resolve(label).toLowerCase() : path.resolve(label));
      }
    }
  }
});

it('includes self and descendants, excluding parents and siblings', () => {
  const parent = path.resolve('shared');
  expect(isWithinHostPath(parent, parent)).toBe(true);
  expect(isWithinHostPath(path.join(parent, '..notes', 'index.json'), parent)).toBe(true);
  expect(isWithinHostPath(path.dirname(parent), parent)).toBe(false);
  expect(isWithinHostPath(path.resolve('shared-old', 'index.json'), parent)).toBe(false);
});
