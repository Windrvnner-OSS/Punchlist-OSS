// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { narrowChecklistPlace, withOwnSurvivor } from '../../src/backend/checklistReadPolicy';
import { makeSettleOwn } from '../../src/backend/checklistSettlement';
import { failureLog } from '../../src/backend/failureLog';
import { classify } from '../../src/backend/modelError';
import { fromStoreName } from '../../src/backend/storeKeeper';
import { control } from '../../src/control';
import { items } from './arrivalEvidenceKit';
import { nineSources, seedBaseline } from './ownReadsKit';
import { deal, doc, itemsIn, Mem, sentNames, setup, val } from './reviewKit';

it('keeps the wide barrier in packed-only settlement', async () => {
  const [first, wide, second, empty] = items;
  const sources = nineSources.slice(0, 1);
  const chosen = new Map([
    [first.id, sources], [wide.id, nineSources], [second.id, sources], [empty.id, []],
  ]);
  const recovery = { queue: new Map<string, ReadonlySet<string>>(), packedOnly: true } as const;
  const policy = withOwnSurvivor(narrowChecklistPlace(new Map()));
  type Settlement = Parameters<typeof makeSettleOwn>[0]['settle'];
  const settle = vi.fn<Settlement>(async () => []);
  const readWide = vi.fn(async () => new Map());
  const settleReply = vi.fn(async () => false);
  const settleOwn = makeSettleOwn({
    width: 2, heldOwn: new Map(), hold: async () => expect.unreachable(), readWide, settleReply, settle,
  });

  await settleOwn([first, wide, second, empty], chosen, false, policy, undefined, undefined, recovery);

  expect(readWide).not.toHaveBeenCalled();
  expect(settleReply).not.toHaveBeenCalled();
  const packed = settle.mock.calls.filter(([, docs]) => docs.length);
  expect(packed).toHaveLength(2);
  expect(packed.map(([rows, docs]) => [rows, docs])).toEqual([[[first], sources], [[second], sources]]);
  for (const [, , , , , , packedRecovery] of packed) {
    expect(packedRecovery && 'queue' in packedRecovery && packedRecovery.queue).toBe(recovery.queue);
  }
  expect(settle.mock.calls.filter(([, docs]) => !docs.length).map(([rows, docs]) => [rows, docs]))
    .toEqual([[[empty], []]]);
});

it('refuses the first wide chunk before preparing packed evidence', async () => {
  const [packed, wide] = items;
  const packedSource = doc(30, 'Permit.pdf');
  const shared = new Mem();
  const failures = failureLog(new Mem());
  const text = 'Access denied for this request.\nContact support.';
  seedBaseline(shared, [packed, wide], (item) => item === wide ? nineSources : [packedSource]);
  const check = setup(() => {
    throw classify({ provider: 'claude', status: 403, text });
  }, { d1: [...nineSources, packedSource] }, {
    shared, failures, width: 2, installId: 'pc', checklist: () => ({ broad: [packed, wide], product: [], sector: [] }),
  });
  const upload = vi.spyOn(check.svc, 'upload');
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));

    expect(check.calls.map(({ model }) => model)).toEqual(['standard']);
    const [ask] = check.calls;
    expect(itemsIn(ask).map(({ tag }) => tag)).toEqual([wide.id]);
    const firstChunk = nineSources.slice(0, 2).map(({ name }) => name).sort();
    expect(sentNames(ask)).toEqual(firstChunk);
    expect(upload.mock.calls.map(([file]) => fromStoreName(file.name)?.name).sort()).toEqual(firstChunk);
    const cause = `${control.models.service} (standard): ${text}`;
    expect(failures.read().map(({ what, cause }) => ({ what, cause })))
      .toEqual([{ what: 'check ask refused', cause }]);
    const rows = val(await check.ai.checklist!('d1'));
    expect(rows.find(({ id }) => id === packed.id)).toMatchObject({ result: 'unsettled', why: cause });
  } finally {
    await check.ai.close();
  }
});
