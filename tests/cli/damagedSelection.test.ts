// @vitest-environment node
import { processTimeout } from '../deadlines';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { setup } from './runnerHarness';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout'));

test('open reports the preserved damaged selection on the command error stream', async () => {
  const { go, home, err, out } = setup();
  const original = '{"deal":';
  writeFileSync(path.join(home, 'cli.json'), original);
  expect(await go('open', '1', '--format', 'json')).toBe(0);
  const backup = readdirSync(home).find((name) => name.startsWith('cli.json.damaged-'));
  expect(backup && readFileSync(path.join(home, backup), 'utf8')).toBe(original);
  expect(err.join('')).toContain(path.join(home, backup!));
  expect(err.join('')).toContain('Unexpected end of JSON input');
  expect(JSON.parse(out.join(''))).toMatchObject({ ok: true });
}, processTimeout);

test.each(['questions', 'delete'])('%s explains how to choose a deal after recovery', async (command) => {
  const { go, home, err, wrote } = setup();
  const file = path.join(home, 'cli.json');
  const original = '{"deal":';
  writeFileSync(file, original);
  const words = command === 'questions' ? [command] : [command, 'questions', 'q_1'];
  expect(await go(...words)).toBe(2);
  const backup = readdirSync(home).find((name) => name.startsWith('cli.json.damaged-'));
  expect.soft(err.join('')).toContain(path.join(home, backup!));
  expect.soft(err.join('')).toContain('Unexpected end of JSON input');
  expect.soft(err.join('')).toContain('punchlist open <deal>');
  expect.soft(err.join('')).toContain('--deal <number or name>');
  expect(wrote(command === 'questions' ? 'ListQuestions' : 'DeleteQuestion')).toHaveLength(0);
  expect(await go('questions', '--deal', '1')).toBe(0);
  expect(readFileSync(path.join(home, backup!), 'utf8')).toBe(original);
}, processTimeout);
