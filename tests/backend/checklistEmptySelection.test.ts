// @vitest-environment node
import { expect, it } from 'vitest';
import { dispatchChecklistRows } from '../../src/backend/checklistDispatch';
import { narrowChecklistPlace } from '../../src/backend/checklistReadPolicy';
import { keyOf, prepareSources } from '../../src/backend/presentSources';
import { agreement, license, notice, oversizedNotice, permit, terms, uploadError } from './checklistKnownLossKit';
import { unnamedLossWork } from './checklistUnnamedLossKit';
import { checkLines, deal, doc, itemsIn, sentNames, val } from './reviewKit';

it.each([
  ['upload', notice],
  ['oversized', oversizedNotice],
  ['live', `Agreement.pdf: ${uploadError}`],
  ['in flight', `Agreement.pdf: ${uploadError}`],
  ['at acceptance', `Agreement.pdf: ${uploadError}`],
] as const)('does not settle a row on peer evidence after total %s loss', async (kind, exact) => {
  const check = unnamedLossWork(kind, false, [agreement]);
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    const rows = checkLines(check.shared);
    const owner = rows.find(({ item }) => item === terms.id);
    expect(owner).toMatchObject({ result: 'unsettled', docs: [], why: expect.stringContaining(exact) });
    expect(owner?.why?.split(exact)).toHaveLength(2);
    expect(owner?.where).toBeUndefined();
    expect(rows.find(({ item }) => item === permit.id)).toMatchObject({
      result: 'ok', docs: [license.docId], where: [{ docId: license.docId }],
    });
    const peerOnly = check.calls.filter((call) => sentNames(call).join() === license.name);
    const tags = peerOnly.flatMap(itemsIn).map(({ tag }) => tag);
    expect(tags).toEqual(kind === 'in flight' || kind === 'at acceptance' ? [] : [permit.id]);
  } finally {
    check.restoreSelection();
    await check.ai.close();
  }
});

it('accepts a pooled peer citation when another file from the row’s own selection survives', async () => {
  const survivor = doc(3, 'Schedule.pdf');
  const check = unnamedLossWork('upload', false, [agreement, survivor]);
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(checkLines(check.shared).find(({ item }) => item === terms.id)).toMatchObject({
      result: 'ok', docs: expect.arrayContaining([survivor.docId, license.docId]),
      where: [{ docId: license.docId }], why: notice,
    });
  } finally {
    check.restoreSelection();
    await check.ai.close();
  }
});

it('keeps an uncited own read eligible when a later pooled part loses the remaining selection', async () => {
  const prior = { dealId: 'd1', rec: agreement };
  const lost = { dealId: 'd1', rec: doc(3, 'Schedule.pdf') };
  const peer = { dealId: 'd1', rec: license };
  const preparation = prepareSources([lost, peer]);
  preparation.missing.set(keyOf(lost), 'Schedule.pdf left the deal.');
  const result = await dispatchChecklistRows({
    items: [terms, permit], using: [peer], preparation, ledger: new Map(),
    planned: new Map([[terms.id, new Set([agreement.docId, lost.rec.docId])], [permit.id, new Set([license.docId])]]),
    priorReads: new Map([[terms.id, [prior]]]),
    attempt: { ...narrowChecklistPlace(new Map()).attempt, requireOwnSurvivor: true },
    ask: async (items) => new Map(items.map(({ id }) => [id, { kind: 'ok', where: [] }])),
  });
  expect([...result?.keys() ?? []]).toEqual([terms.id, permit.id]);
});
