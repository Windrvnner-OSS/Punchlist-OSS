// @vitest-environment node
import { expect, it } from 'vitest';
import { readOwnGroup, type Seen } from '../../src/backend/ownReads';
import { items } from './arrivalEvidenceKit';
import { nineSources } from './ownReadsKit';

it('keeps the read and its verdict when completeness is disabled', async () => {
  const [item] = items;
  const docs = nineSources.slice(0, 2);
  const chosen = new Map([[item.id, docs]]);
  const credit = new Set([docs[1].docId]);
  const readFor = new Map<string, Set<string>>();
  const reply: Seen = { kind: 'none', need: 'The signed schedule' };
  const seen = await readOwnGroup({ items: [item], docs }, chosen, readFor, async () => {
    readFor.set(item.id, credit);
    return new Map([[item.id, reply]]);
  }, false);
  expect(seen.get(item.id)).toEqual(reply);
  expect(readFor.get(item.id)).toEqual(credit);
});
