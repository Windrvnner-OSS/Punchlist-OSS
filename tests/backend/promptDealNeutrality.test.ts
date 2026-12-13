import { readdirSync, readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const dir = new URL('../../src/backend/', import.meta.url);
// the key information request names the sponsor as a recorded input, not as framing of the deal
const recordedInput = /^const REQUEST = /;
const framing = /offtake|sponsor|project company|project.finance|base case|debt service|CFADS|construction loan/i;

test('no prompt in the backend assumes a kind of deal or a role in it', () => {
  const found = readdirSync(dir).filter((name) => name.endsWith('.ts'))
    .flatMap((name) => readFileSync(new URL(name, dir), 'utf8').split('\n')
      .flatMap((line, index) => {
        const framed = framing.test(line) && !recordedInput.test(line);
        return framed ? [`${name}:${index + 1}: ${line.trim()}`] : [];
      }));
  expect(found).toEqual([]);
});
