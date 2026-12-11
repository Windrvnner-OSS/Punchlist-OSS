// @vitest-environment node
import { expect, it } from 'vitest';
import { groupOwnChunks, packOwn } from '../../src/backend/ownReads';
import type { DocRecord } from '../../src/backend/documents';
import { items } from './arrivalEvidenceKit';
import { nineSources } from './ownReadsKit';

it('packs and groups read-only selections without changing their order', () => {
  const [first, second] = items;
  const reversed = Object.freeze([...nineSources].reverse());
  const chosen: ReadonlyMap<string, readonly DocRecord[]> = new Map([
    [first.id, reversed], [second.id, Object.freeze([...nineSources])],
  ]);
  expect(packOwn([first, second], chosen, 9)).toEqual([{ items: [first, second], docs: reversed }]);
  expect(groupOwnChunks([first, second], chosen, 8).map(({ docs }) => docs)).toEqual([
    nineSources.slice(0, 8), nineSources.slice(8),
  ]);
  expect(reversed).toEqual([...nineSources].reverse());
});
