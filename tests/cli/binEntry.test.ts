// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import manifest from '../../package.json';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildCli } from '../../scripts/cli-build.mjs';

let program: string;

beforeAll(async () => {
  mkdirSync('out', { recursive: true });
  program = mkdtempSync(path.resolve('out/cli-bin-'));
  await buildCli(program, { realModel: false });
}, processTimeout);

afterAll(() => rmSync(program, { recursive: true, force: true }), processTimeout);

test('package.json bin names the built program as the punchlist command', () => {
  expect(manifest.bin).toEqual({ punchlist: 'dist-cli/punchlist.mjs' });
});

test('the built entry starts with a Node shebang so a linked command runs it', () => {
  const entry = readFileSync(path.join(program, 'punchlist.mjs'), 'utf8');
  expect(entry.startsWith('#!/usr/bin/env node\n')).toBe(true);
});

test('only the command entry carries the shebang', () => {
  const host = readFileSync(path.join(program, 'host.mjs'), 'utf8');
  expect(host.startsWith('#!')).toBe(false);
});

// A rebuild empties the output folder, so the entry a linked `punchlist` points at must come back executable.
test.skipIf(process.platform === 'win32')('a rebuild leaves the command entry executable', async () => {
  await buildCli(program, { realModel: false });
  expect(statSync(path.join(program, 'punchlist.mjs')).mode & 0o111).toBe(0o111);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
