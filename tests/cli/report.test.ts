import { expect, it } from 'vitest';
import { reporter } from '../../src/cli/report';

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
