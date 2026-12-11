// @vitest-environment node
import { expect, it } from 'vitest';
import { makePlaceChecklistBatch } from '../../src/backend/checklistSettlement';
import { knownLossWork, license, notice, permit, terms } from './checklistKnownLossKit';
import { checkLines, deal, doc, sentNames, val } from './reviewKit';

it('accepts a recovered named arrival verdict after one search', async () => {
  const replacement = doc(4, 'Executed Contract.pdf');
  const check = knownLossWork('upload', undefined, replacement);
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(check.events).toEqual([
      'ask terms,permit Permit.pdf', 'write permit ok', 'search terms',
      'ask terms Executed Contract.pdf', 'write terms ok',
    ]);
    const replacementCalls = check.calls.filter((call) => sentNames(call).includes(replacement.name));
    expect(replacementCalls.map(({ model }) => model)).toEqual(['standard']);
    const lines = checkLines(check.shared);
    const owner = lines.find(({ item }) => item === terms.id);
    expect(owner).toMatchObject({
      result: 'ok', docs: [replacement.docId], where: [{ docId: replacement.docId }], why: notice,
    });
    expect(lines.find(({ item }) => item === permit.id)).toMatchObject({ result: 'ok', docs: [license.docId] });
  } finally {
    await check.ai.close();
  }
});

it('still vetoes a second named arrival that was not routed', async () => {
  const replacement = doc(4, 'Executed Contract.pdf');
  const check = knownLossWork('upload', undefined, replacement, true);
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(check.events).toEqual([
      'ask terms,permit Permit.pdf', 'write permit ok', 'search terms',
      'ask terms Executed Contract.pdf', 'write terms unsettled',
    ]);
    const owner = checkLines(check.shared).find(({ item }) => item === terms.id);
    expect(owner).toMatchObject({ result: 'unsettled', docs: [replacement.docId] });
    expect(owner?.where).toBeUndefined();
    expect(owner?.why).toContain('A named arrival was not read.');
  } finally {
    await check.ai.close();
  }
});

it('does not pass recovery state to unrelated placement', async () => {
  const place = makePlaceChecklistBatch({
    keep: async () => expect.unreachable(),
    unreplaced: async () => expect.unreachable(),
    trail: new Map(),
    gap: async () => expect.unreachable(),
    select: () => [license],
    settle: async (items, _selected, recovery) => {
      expect(items).toEqual([permit]);
      expect(recovery).toBeUndefined();
      return [];
    },
  });
  await place([permit], new Map([[permit.id, {
    kind: 'ok', trail: [], where: [{ doc: license.name, docId: license.docId, loc: 'p. 1' }],
  }]]), { routed: new Map([[terms.id, new Set([license.docId])]]), survivorReads: new Map() });
});
