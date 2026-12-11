import { expect, it } from 'vitest';
import { reporter } from '../../src/cli/report';
import { render } from '../../src/cli/output';

it('keeps an input failure cause in JSON while returning a usage exit code', () => {
  const output: string[] = [];
  const cli = reporter({
    stdout: { write: (text) => { output.push(text); } },
    stderr: { write: () => undefined },
  }, 'json');
  const exit = cli.inputFailure('import', null, {
    kind: 'invalid', message: 'Could not read the file', cause: 'EIO: read failed',
  });
  expect(exit).toBe(2);
  expect(JSON.parse(output.join(''))).toMatchObject({
    error: { message: 'Could not read the file', cause: 'EIO: read failed' },
  });
});

it('shows an ordinary hosted validation failure with the existing flag and cause lines', () => {
  const output: string[] = [];
  const stderr: string[] = [];
  const cli = reporter({
    stdout: { write: (text) => { output.push(text); } },
    stderr: { write: (text) => { stderr.push(text); } },
  }, 'text');
  const exit = cli.show('import', null, {
    ok: false,
    error: {
      kind: 'invalid',
      message: 'Invalid input',
      fields: { 'rows.4.text': 'Expected question text' },
      cause: 'Fixture provider (fixture-model): Échec.\nEncore.',
    },
  });
  expect(exit).toBe(1);
  expect(output).toEqual([]);
  expect(stderr.join('')).toBe('--rows (4.text): Expected question text\n'
    + 'Invalid input\n'
    + 'Cause: Fixture provider (fixture-model): Échec.\\nEncore.\n'
    + 'code: invalid\n'
    + 'fields: {"rows.4.text":"Expected question text"}\n'
    + 'Check the arguments with `punchlist import --help`.\n');
});

it('omits the cause line when the failure cause is empty', () => {
  const { text } = render('import', null, {
    ok: false,
    error: { kind: 'failed', message: 'Could not read the file', cause: '' },
  }, 'text');
  expect(text).toContain('Could not read the file');
  expect(text).not.toContain('Cause:');
});

it('keeps the hosted validation hint in the JSON error envelope', () => {
  const { text } = render('import', null, {
    ok: false,
    error: { kind: 'invalid', message: 'Invalid input', fields: { 'rows.4.text': 'Expected question text' } },
  }, 'json');
  expect(JSON.parse(text).error).toMatchObject({
    message: 'Invalid input',
    hint: '--rows (4.text): Expected question text',
  });
});
