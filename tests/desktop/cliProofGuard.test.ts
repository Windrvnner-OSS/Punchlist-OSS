import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { hasHostOffice } from './hostWorkData';
import { typedNameOf } from '../cli/proof/program';

const office = test.skipIf(!hasHostOffice);

/** Typed names the proof leaves to other tests, each with the reason (nothing is left out silently). */
const INTERRUPTED = 'Needs an interrupted operation, which only a crash in the middle of a write leaves; '
  + 'tests/desktop/hostLifecycle.test.ts.';
const LEFT_OUT: Record<string, string> = {
  retry: INTERRUPTED,
  discard: INTERRUPTED,
  'place edits': 'Needs a retained edit, which only a log saved over during an update leaves; '
    + 'tests/app/qaLogKept.test.ts.',
};

/** The first words of every program call the proof scenarios make, read from their source. */
function calledNames(): Set<string> {
  const proofDir = path.join(__dirname, '..', 'cli', 'proof');
  const files = [
    ...readdirSync(__dirname).filter((file) => /^cliProof(?!Guard).*\.test\.ts$/.test(file))
      .map((name) => path.join(__dirname, name)),
    ...readdirSync(proofDir).filter((file) => file !== 'standIn.ts').map((f) => path.join(proofDir, f)),
  ];
  const quoted = "((?:'[^']*',?\\s*){1,3})";
  const program = `(?:\\.json|\\.run|approved)\\(\\s*(?:\\w+,\\s*)?\\[?${quoted}`;
  const terminal = `\\.terminal\\(\\s*\\[[^\\]]*\\],\\s*${quoted}`;
  const call = new RegExp(`${program}|${terminal}`, 'g');
  const names = new Set<string>();
  for (const file of files) {
    for (const match of readFileSync(file, 'utf8').matchAll(call)) {
      const spelled = [...(match[1] ?? match[2]).matchAll(/'([^']*)'/g)].map((word) => word[1]);
      const name = typedNameOf(spelled);
      if (name) names.add(name);
    }
  }
  return names;
}

office('every public command is run through the built program by a proof scenario or has a stated reason', () => {
  const called = calledNames();
  const publicNames = TYPED_NAMES.filter((row) => !row.planned).map((row) => row.name);
  const missing = publicNames.filter((name) => !called.has(name) && !(name in LEFT_OUT));
  expect(missing).toEqual([]);
  for (const name of Object.keys(LEFT_OUT)) expect(publicNames).toContain(name);
});
