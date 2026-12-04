// @vitest-environment node
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('keeps the Resolve field default out of the UI', () => {
  const hook = readFileSync('src/ui/useResolveView.ts', 'utf8');
  expect(hook).not.toMatch(/fields\[key\]\s*\?\?\s*['"]app['"]/);
});
