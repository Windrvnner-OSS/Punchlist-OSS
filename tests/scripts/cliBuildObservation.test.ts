// @vitest-environment node
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
// @ts-expect-error The builder is a standalone JavaScript script.
import { stopProofObservation } from '../../scripts/cli-build.mjs';

const id = '/src/backend/ai.ts';
const source = readFileSync(new URL('../../src/backend/ai.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const watcher = "    } catch (error) { noted(error, 'looking at the rounds'); /* looked at again next time */ }";

it.each([['LF', '\n'], ['CRLF', '\r\n']])('adds the proof observer at the %s watcher', (_label, ending) => {
  const input = source.replaceAll('\n', ending);
  const result = stopProofObservation('./proof.mjs', input, id);
  expect(result.code).toBe('import { observeProofWatch } from "./proof.mjs";\n'
    + input.replace(watcher + ending + '    finally { looking = false;',
      watcher + ending + '    finally { looking = false; observeProofWatch();'));
});

it.each(['missing', 'duplicated'])('rejects a %s watcher anchor', (kind) => {
  const input = kind === 'missing' ? source.replace(watcher, '') : source + source;
  expect(() => stopProofObservation('./proof.mjs', input, id)).toThrow('Expected one proof observation point');
});
