// @vitest-environment node
import { expect, it } from 'vitest';
import { checkUnusable } from '../../src/backend/checklistEvidence';
import { combineOwnLooks, keepBatchRejection } from '../../src/backend/ownReads';
import { base } from './arrivalEvidenceKit';
import { citedItems, nineSources, sourceChecklist, quotedPlace, seedBaseline, sourceItem } from './ownReadsKit';
import { checkLines, deal, itemsIn, listedIds, Mem, setup, val } from './reviewKit';

it('keeps an earlier finding when only an unshown citation invalidates a later batch', () => {
  const finding = { kind: 'finding' as const, title: 'Issue', workstream: 'Legal', body: [], sources: [] };
  const rejected = { kind: 'weak' as const, why: 'Unshown citation.', unshownCitation: true as const };
  const contrary = { kind: 'ok' as const, where: [{ doc: base.name, docId: base.docId, loc: 'p. 1' }] };
  const kept = combineOwnLooks(finding, rejected);
  expect(kept).toBe(finding);
  expect(combineOwnLooks(kept, contrary)).toBe(contrary);
  const failed = { kind: 'weak' as const, why: 'The reply was empty.' };
  expect(combineOwnLooks(finding, keepBatchRejection(rejected, failed))).toBe(failed);
});

it('validates a carried citation only for its own item while the document is present', () => {
  const carried = { dealId: 'd1', rec: base };
  let present = true;
  const unusable = checkUnusable(
    [{ id: 'first' }, { id: 'second' }], () => [],
    (id) => id === 'first' && present ? [carried] : [], () => [], (rec) => rec.name,
  );
  const answer = (id: string) => JSON.stringify({
    items: [{ id, result: 'ok', where: [{ doc: base.docId, page: 1 }] }],
  });
  expect(unusable(answer('first'))).toBe(false);
  expect(unusable(answer('second'))).toContain(base.docId);
  present = false;
  expect(unusable(answer('first'))).toContain(base.docId);
});

it('carries an earlier checklist finding into the next batch and accepts the final conclusion', async () => {
  const shared = new Mem();
  seedBaseline(shared);
  const earlier = 'Earlier evidence does not satisfy this item.';
  const later = nineSources.at(-1)!;
  const s = setup((call) => {
    const ids = listedIds(call);
    if (ids.includes(later.docId)) {
      expect(call.prompt).toContain(earlier);
      return citedItems(call);
    }
    return {
      items: itemsIn(call).map(({ tag }) => ({
        id: tag, result: 'finding', title: 'Coverage is incomplete', workstream: 'Legal',
        body: [`${earlier} [^1]`], sources: ids.slice(0, 1).map(quotedPlace),
      })),
    };
  }, { d1: nineSources }, { shared, installId: 'pc', checklist: sourceChecklist });
  await deal(s.repo);
  val(await s.ai.checkAll({ dealId: 'd1' }));
  const look = checkLines(shared).flatMap((line) => line.looked?.items ?? []).at(-1);
  expect(look).toMatchObject({ result: 'ok', same: true });
});

it('carries the first half into the second when a narrow explicit check is refused', async () => {
  const shared = new Mem();
  const pair = nineSources.slice(0, 2);
  seedBaseline(shared, [sourceItem], () => pair);
  const earlier = 'The first term is not supported.';
  const s = setup((call) => {
    const ids = listedIds(call);
    if (ids.length > 1) throw Object.assign(new Error('Request too long'), { code: 'toolong' });
    if (ids.includes(pair[1].docId)) {
      expect(call.prompt).toContain(earlier);
      return citedItems(call);
    }
    return { items: itemsIn(call).map(({ tag }) => ({
      id: tag, result: 'finding', title: 'Coverage is incomplete', workstream: 'Legal',
      body: [`${earlier} [^1]`], sources: ids.slice(0, 1).map(quotedPlace),
    })) };
  }, { d1: pair }, { shared, installId: 'pc', checklist: sourceChecklist });
  await deal(s.repo);
  val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
  const check = checkLines(shared).filter((line) => line.item === sourceItem.id).at(-1);
  expect(check).toMatchObject({ result: 'ok' });
  expect(check?.docs?.sort()).toEqual(pair.map(({ docId }) => docId).sort());
});
