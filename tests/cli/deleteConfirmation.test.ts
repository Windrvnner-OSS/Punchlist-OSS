import { rmSync } from 'node:fs';
import { afterEach, expect, test } from 'vitest';
import type { ConfirmationPreview } from '../../src/app/actionConfirmation';
import { fail, ok, rejected } from '../../src/domain/result';
import { setup, type Options } from './runnerHarness';

const dealName = 'Project Atlas Holdings';
const namePrompt = "Type the deal's exact name to delete it:";
const finalPrompt = 'Approve? [y/N]';
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function stage(stage: ConfirmationPreview['stage'], receipt: string) {
  return ok<ConfirmationPreview>({
    kind: 'confirmation', stage, receipt, affected: [], impact: { dealLabel: dealName },
  });
}

function deletion(options: Options) {
  const fixture = setup({
    reply: ({ name }) => name === 'DeleteDeal' ? stage('typeDealName', 'first') : undefined,
    confirm(receipt, answer) {
      if (answer.kind === 'cancel') return ok({ kind: 'canceled' });
      if (receipt === 'first' && answer.kind === 'typeName') {
        return answer.name === dealName ? stage('deleteFinal', 'last')
          : fail(rejected('Type the deal name exactly to delete it'));
      }
      if (receipt === 'last' && answer.kind === 'approve') return ok({ kind: 'command', opId: 'op_delete' });
      throw new Error('Unexpected confirmation');
    },
    ...options,
  });
  homes.push(fixture.home);
  return { ...fixture, remove: (format: string) => fixture.go('delete', 'deals', '2', '--format', format) };
}

test('terminal JSON asks once on stderr for a one-stage confirmation', async () => {
  const { go, home, confirms, err, out } = setup({
    tty: true,
    stdin: 'y\n',
    reply: ({ name }) => name === 'DeleteQuestion'
      ? ok({ kind: 'confirmation', stage: 'approve', receipt: 'R9', affected: [] }) : undefined,
  });
  homes.push(home);
  expect(await go('delete', 'questions', 'q_1', '--deal', '2', '--format', 'json')).toBe(0);
  expect(confirms).toEqual([{ receipt: 'R9', answer: { kind: 'approve' } }]);
  expect(err.join('').split(finalPrompt)).toHaveLength(2);
  expect(JSON.parse(out.join(''))).toMatchObject({ ok: true, data: { opId: 'op_1' } });
});

test.each(['text', 'json'])('terminal deal deletion confirms both stages with %s output', async (format) => {
  const { remove, out, err, confirms } = deletion({ tty: true, stdin: `${dealName}\ny\n` });
  expect(await remove(format)).toBe(0);
  expect(confirms).toEqual([
    { receipt: 'first', answer: { kind: 'typeName', name: dealName } },
    { receipt: 'last', answer: { kind: 'approve' } },
  ]);
  expect(err.join('')).toContain(namePrompt);
  expect(err.join('')).toContain(finalPrompt);
  expect(err.join('')).toContain(dealName);
  const result = out.join('');
  expect(result).not.toContain(namePrompt);
  expect(result).not.toContain(finalPrompt);
  expect(result).not.toContain('undo');
  if (format === 'json') expect(JSON.parse(result)).toMatchObject({ ok: true, data: { opId: 'op_delete' } });
  else expect(result).toContain('op_delete');
});

test.each([
  { tty: false },
  { tty: true, stderrTty: false },
  { tty: true, stderrTty: false, stdoutTty: true },
])('JSON deletion refuses when input or prompt is not a terminal (%j)', async (terminal) => {
  const { remove, wrote, confirms, out, err } = deletion({ ...terminal, stdin: `${dealName}\ny\n` });
  expect(await remove('json')).toBe(1);
  expect(wrote('DeleteDeal')).toHaveLength(0);
  expect(confirms).toHaveLength(0);
  expect(err.join('')).not.toContain(namePrompt);
  expect(JSON.parse(out.join(''))).toMatchObject({
    ok: false, error: { message: expect.stringContaining('terminal') },
  });
});

test('JSON deletion reports an exact-name mismatch without asking for final approval', async () => {
  const { remove, confirms, out, err } = deletion({ tty: true, stdin: `${dealName} \ny\n` });
  expect(await remove('json')).toBe(1);
  expect(confirms).toEqual([{ receipt: 'first', answer: { kind: 'typeName', name: `${dealName} ` } }]);
  expect(err.join('')).toContain(namePrompt);
  expect(err.join('')).not.toContain(finalPrompt);
  expect(JSON.parse(out.join(''))).toMatchObject({
    ok: false, error: { message: 'Type the deal name exactly to delete it' },
  });
});

test('declining final approval cancels terminal JSON deletion', async () => {
  const { remove, confirms, out, err } = deletion({ tty: true, stdin: `${dealName}\nn\n` });
  expect(await remove('json')).toBe(0);
  expect(err.join('')).toContain(finalPrompt);
  expect(confirms.at(-1)).toEqual({ receipt: 'last', answer: { kind: 'cancel' } });
  expect(JSON.parse(out.join(''))).toMatchObject({ ok: true, data: { kind: 'canceled' } });
});
