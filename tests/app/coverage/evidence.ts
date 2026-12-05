import { ts } from '@ts-morph/common';
import { hostedEntry } from '../../../src/app/catalog';
import { TYPED_NAMES } from '../../../src/app/typedNames';
import { hasCatalogDispatch } from './catalogDispatchEvidence';
import type { CoverageRow } from './types';

export const typedCoverageName = (spelling: string) =>
  TYPED_NAMES.find(({ name, aliases }) => name === spelling || aliases.includes(spelling));

/** Check the public spelling and the dispatch in its named test without importing that test. */
export function coverageEvidenceProblem(row: CoverageRow, readSource: (file: string) => string | undefined) {
  if (!row.evidence) return;
  const { file, name, entry } = row.evidence;
  const typed = row.command && typedCoverageName(row.command);
  if (row.step !== 'public' || !typed || typed.planned || !typed.entries.includes(entry) || !hostedEntry(entry)) {
    return `${row.id}: ${entry} is not a public hosted entry for ${row.command}`;
  }
  if (!/^tests\/(?:[\w-]+\/)*[\w-]+\.test\.tsx?$/.test(file)) return `${row.id}: not a test source: ${file}`;
  const source = readSource(file);
  if (source === undefined) return `${row.id}: test source not found: ${file}`;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  if (!hasCatalogDispatch(tree, name, entry)) return `${row.id}: ${file} > ${name} does not dispatch ${entry}`;
}
