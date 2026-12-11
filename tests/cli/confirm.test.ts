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
function dealDelete(
  answers: { receipt: string; answer: ConfirmationAnswer }[], name = 'Project Atlas',
): CatalogClient {
  return {
    dispatch: async () => fail(invalid('not used')),
    stageFile: async () => fail(invalid('not used')),
    async confirm(receipt, answer) {
      answers.push({ receipt, answer });
      if (answer.kind === 'typeName') {
        return answer.name === name ? ok(preview('deleteFinal', 'R2')) : fail(invalid('Wrong name'));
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

test('untrusted labels and impact stay on their own lines without changing the confirmation answers', async () => {
  const name = 'Project\tAtlas';
  const answers: { receipt: string; answer: ConfirmationAnswer }[] = [];
  const { stdin, stdout } = terminal(`${name}\ny\n`);
  const shown: string[] = [];
  stdout.on('data', (chunk) => shown.push(String(chunk)));
  const first: ConfirmationPreview = {
    ...preview('typeDealName', 'R1'),
    affected: [{ ...affected[0], label: name }, { kind: 'finding', id: 'f_1', rev: 1, label: 'Note\u0007\nCopy' }],
    impact: { name: 'Archived\u2028Copy' },
  };
  expect(await confirmHere(dealDelete(answers, name), first, stdin, stdout))
    .toEqual(ok({ kind: 'command', opId: 'op_1' }));
  expect(answers).toEqual([
    { receipt: 'R1', answer: { kind: 'typeName', name } },
    { receipt: 'R2', answer: { kind: 'approve' } },
  ]);
  expect(shown).toEqual([
    '  deal: Project\\tAtlas\n', '  finding: Note\\u0007\\nCopy\n', '  Impact: {"name":"Archived\\u2028Copy"}\n',
    'Type the deal\'s exact name to delete it: ', '  deal: Project Atlas\n', 'Approve? [y/N] ',
  ]);
});

test('a question that could not be shown is never answered: the confirmation is canceled', async () => {
  const answers: { receipt: string; answer: ConfirmationAnswer }[] = [];
  const { stdin } = terminal('y\n');
  const unseen = { write: () => true, delivered: async () => false };
  const result = await confirmHere(dealDelete(answers), preview('approve', 'R1'), stdin, unseen);
  expect(result).toEqual(ok({ kind: 'canceled' }));
  expect(answers).toEqual([{ receipt: 'R1', answer: { kind: 'cancel' } }]);
});

test('a cancel the host could not record is reported with its real error, not as canceled', async () => {
  const { stdin } = terminal('n\n');
  const client: CatalogClient = {
    ...dealDelete([]),
    confirm: async () => fail({ kind: 'unreachable', message: 'Host disconnected while canceling receipt' }),
  };
  expect(await confirmHere(client, preview('approve', 'R1'), stdin, new PassThrough())).toMatchObject({
    ok: false, error: { message: 'Host disconnected while canceling receipt' },
  });
});

test('a terminal that closes without an end event cancels the confirmation instead of waiting', async () => {
  const answers: { receipt: string; answer: ConfirmationAnswer }[] = [];
  const { stdin } = terminal('', false);
  const shown = { write: () => true, delivered: async () => { stdin.destroy(); return true; } };
  const result = await confirmHere(dealDelete(answers), preview('approve', 'R1'), stdin, shown);
  expect(result).toEqual(ok({ kind: 'canceled' }));
  expect(answers).toEqual([{ receipt: 'R1', answer: { kind: 'cancel' } }]);
});

test('a terminal that was already closed when the question came up cancels at once', async () => {
  const answers: { receipt: string; answer: ConfirmationAnswer }[] = [];
  const { stdin } = terminal('', false);
  stdin.destroy();
  await new Promise((resolve) => stdin.once('close', resolve));
  const result = await confirmHere(dealDelete(answers), preview('approve', 'R1'), stdin, new PassThrough());
  expect(result).toEqual(ok({ kind: 'canceled' }));
  expect(answers).toEqual([{ receipt: 'R1', answer: { kind: 'cancel' } }]);
});

test('an answer typed before the terminal closed during delivery is not approved', async () => {
  const answers: { receipt: string; answer: ConfirmationAnswer }[] = [];
  const { stdin } = terminal('y\n', false);
  const shown = { write: () => true, delivered: async () => { stdin.destroy(); return true; } };
  const result = await confirmHere(dealDelete(answers), preview('approve', 'R1'), stdin, shown);
  expect(result).toEqual(ok({ kind: 'canceled' }));
  expect(answers).toEqual([{ receipt: 'R1', answer: { kind: 'cancel' } }]);
});

test('a hang-up right after the answer was typed, while the question is open, is not an approval', async () => {
  const answers: { receipt: string; answer: ConfirmationAnswer }[] = [];
  const { stdin } = terminal('', false);
  const shown = {
    write: () => true,
    delivered: async () => {
      setImmediate(() => { stdin.write('y\n'); stdin.destroy(); });
      return true;
    },
  };
  const result = await confirmHere(dealDelete(answers), preview('approve', 'R1'), stdin, shown);
  expect(result).toEqual(ok({ kind: 'canceled' }));
  expect(answers).toEqual([{ receipt: 'R1', answer: { kind: 'cancel' } }]);
});

test('the displayed confirmation label can be recovered without raw control characters', async () => {
  const label = 'First\nsecond\tcopy\\path\u0007';
  const first = { ...preview('approve', 'R1'), affected: [{ ...affected[0], label }] };
  const { stdin, stdout } = terminal('n\n');
  await confirmHere(dealDelete([]), first, stdin, stdout);
  const shown = String(stdout.read());
  expect(shown).toBe('  deal: First\\nsecond\\tcopy\\\\path\\u0007\nApprove? [y/N] ');
  const [line] = shown.split('\n');
  expect(JSON.parse('"' + line.slice('  deal: '.length) + '"')).toBe(label);
});
