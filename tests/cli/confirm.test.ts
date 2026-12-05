// @vitest-environment node
import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import type { ConfirmationAnswer, ConfirmationPreview } from '../../src/app/actionConfirmation';
import { confirmHere } from '../../src/cli/confirm';
import type { CatalogClient } from '../../src/cli/main';
import { fail, invalid, ok } from '../../src/domain/result';

const affected = [{ kind: 'deal' as const, id: 'd_1', label: 'Project Atlas', rev: 1 }];
const preview = (stage: ConfirmationPreview['stage'], receipt: string): ConfirmationPreview => ({
  kind: 'confirmation', receipt, stage, affected,
});

/** A host that wants the exact name, then a final approval, as a deal delete does. */
function dealDelete(answers: { receipt: string; answer: ConfirmationAnswer }[]): CatalogClient {
  return {
    dispatch: async () => fail(invalid('not used')),
    stageFile: async () => fail(invalid('not used')),
    async confirm(receipt, answer) {
      answers.push({ receipt, answer });
      if (answer.kind === 'typeName') {
        return answer.name === 'Project Atlas' ? ok(preview('deleteFinal', 'R2')) : fail(invalid('Wrong name'));
      }
      return answer.kind === 'approve' ? ok({ kind: 'command', opId: 'op_1' }) : ok({ kind: 'canceled' });
    },
  };
}

/** A terminal that stays open after the typed lines, as a real one does. */
function terminal(lines: string, closes = true) {
  const stdin = new PassThrough();
  if (closes) stdin.end(lines);
  else stdin.write(lines);
  return { stdin, stdout: new PassThrough() };
}

test('every stage is answered on one connection: the exact name, then the final approval', async () => {
  const answers: { receipt: string; answer: ConfirmationAnswer }[] = [];
  const { stdin, stdout } = terminal('Project Atlas\ny\n');
  const result = await confirmHere(dealDelete(answers), preview('typeDealName', 'R1'), stdin, stdout);
  expect(result).toEqual(ok({ kind: 'command', opId: 'op_1' }));
  expect(answers).toEqual([
    { receipt: 'R1', answer: { kind: 'typeName', name: 'Project Atlas' } },
    { receipt: 'R2', answer: { kind: 'approve' } },
  ]);
});

test('a wrong name is refused by the host and ends the confirmation with that refusal', async () => {
  const answers: { receipt: string; answer: ConfirmationAnswer }[] = [];
  const { stdin, stdout } = terminal('Project Atlantis\ny\n');
  const result = await confirmHere(dealDelete(answers), preview('typeDealName', 'R1'), stdin, stdout);
  expect(result).toMatchObject({ ok: false, error: { message: 'Wrong name' } });
  expect(answers).toHaveLength(1);
});

test('anything but yes cancels, and the terminal is released so the program can exit', async () => {
  const answers: { receipt: string; answer: ConfirmationAnswer }[] = [];
  const { stdin, stdout } = terminal('n\n', false);
  const result = await confirmHere(dealDelete(answers), preview('approve', 'R1'), stdin, stdout);
  expect(result).toEqual(ok({ kind: 'canceled' }));
  expect(answers).toEqual([{ receipt: 'R1', answer: { kind: 'cancel' } }]);
  expect(stdin.isPaused()).toBe(true);
});

test('the terminal is released after an approval too', async () => {
  const { stdin, stdout } = terminal('y\n', false);
  await confirmHere(dealDelete([]), preview('approve', 'R1'), stdin, stdout);
  expect(stdin.isPaused()).toBe(true);
  expect(stdin.listenerCount('data')).toBe(0);
});

test('a terminal that closes before an answer cancels instead of hanging', async () => {
  const { stdin, stdout } = terminal('');
  const result = await confirmHere(dealDelete([]), preview('approve', 'R1'), stdin, stdout);
  expect(result).toEqual(ok({ kind: 'canceled' }));
});

test('the impact the host reports is shown before the answer is asked for', async () => {
  const { stdin, stdout } = terminal('n\n');
  const shown: string[] = [];
  stdout.on('data', (chunk) => shown.push(String(chunk)));
  const withImpact = { ...preview('approve', 'R1'), impact: { changedSinceImport: 3 } };
  await confirmHere(dealDelete([]), withImpact, stdin, stdout);
  expect(shown.join('')).toContain('Impact: {"changedSinceImport":3}');
});
