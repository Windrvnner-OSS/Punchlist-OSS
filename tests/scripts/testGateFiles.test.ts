// @vitest-environment node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import timings from '../../.vitest-timings.json' with { type: 'json' };

const repo = fileURLToPath(new URL('../..', import.meta.url));
const exists = (file: string) => fs.existsSync(new URL(file, `file://${repo}/`));

it('every file with a recorded duration still exists (#95)', () => {
  const files = Object.keys(timings).map((key) => key.slice(key.indexOf(':') + 1));
  expect(files.filter((file) => !exists(file))).toEqual([]);
});

it('every file the Vitest config isolates still exists (#95)', () => {
  const config = fs.readFileSync(new URL('../../vitest.config.ts', import.meta.url), 'utf8');
  const named = [...config.matchAll(/'(tests\/[^']+\.test\.ts)'/g)].map((match) => match[1]);
  expect(named.length).toBeGreaterThan(0);
  expect(named.filter((file) => !exists(file))).toEqual([]);
});
