import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { instrumentHostLifecycle } from './hostLifecycleHarness';

test('instruments host source with CRLF line endings', () => {
  const source = readFileSync('src/host/main.ts', 'utf8').replace(/\r?\n/g, '\r\n');
  const { transform } = instrumentHostLifecycle();
  const transformed = transform(source, '/src/host/main.ts');
  expect(transformed).toContain("fixture.control.send('public retired');");
});
