// @vitest-environment node
import { expect, it, vi } from 'vitest';
import * as liveFootprint from '../../src/backend/checklistLiveFootprint';
import { knownLossWork, license, notice, permit, survivorLoss, terms } from './checklistKnownLossKit';
import { checkLines, deal, val } from './reviewKit';

it('searches once for a lost named arrival without a replacement and retains the pre-search reads', async () => {
  let scratch: Map<string, Set<string>> | undefined;
  const createFootprint = liveFootprint.checklistLiveFootprint;
  const spy = vi.spyOn(liveFootprint, 'checklistLiveFootprint').mockImplementation((sources) => {
    const footprint = createFootprint(sources);
    return {
      ...footprint,
      accept: (id, reply, reads) => {
        scratch = reads;
        return footprint.accept(id, reply, reads);
      },
    };
  });
  const check = knownLossWork('upload', () => {
    const ownerReads = scratch?.get(terms.id);
    expect(ownerReads).toEqual(new Set([license.docId]));
    ownerReads?.clear();
  });

  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(check.events).toEqual([
      'ask terms,permit Permit.pdf', 'write permit ok', 'search terms', 'write terms unsettled',
    ]);
    const lines = checkLines(check.shared);
    const owner = lines.find(({ item }) => item === terms.id);
    expect(owner).toMatchObject({ result: 'unsettled', docs: [license.docId] });
    expect(owner?.why).toBe(notice);
    expect(lines.find(({ item }) => item === permit.id)).toMatchObject({ result: 'ok', docs: [license.docId] });
  } finally {
    spy.mockRestore();
    await check.ai.close();
  }
});

it('drops a saved read when its source leaves during recovery search', async () => {
  const check = knownLossWork('upload', undefined, undefined, true);
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    const owner = checkLines(check.shared).find(({ item }) => item === terms.id);
    expect(owner).toMatchObject({ result: 'unsettled', docs: [] });
    expect(owner?.why?.split(survivorLoss)).toHaveLength(2);
    expect(owner?.why?.split(notice)).toHaveLength(2);
  } finally {
    await check.ai.close();
  }
});
