// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { causeOf } from '../../src/backend/aiFailure';
import * as losses from '../../src/backend/checklistLosses';
import { agreement, license, oversizedNotice, permit, terms } from './checklistKnownLossKit';
import { unnamedLossWork } from './checklistUnnamedLossKit';
import { checkLines, deal, sentNames, val } from './reviewKit';

it('keeps a terminal Standard size refusal as an exact, scoped error rather than upload or live loss', async () => {
  const check = unnamedLossWork('oversized');
  const record = vi.spyOn(losses, 'recordOversizedUnit');
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(check.calls.some((call) => call.model === 'standard' && sentNames(call).join() === agreement.name))
      .toBe(true);
    expect(record).toHaveBeenCalledTimes(1);
    const [unit, classified, ledger] = record.mock.calls[0];
    expect(unit.recs.map(({ dealId, rec }) => [dealId, rec.docId])).toEqual([['d1', agreement.docId]]);
    expect(ledger.has(`d1/${agreement.docId}`)).toBe(false);
    expect(classified).toBeInstanceOf(Error);
    expect(classified.cause).toBe(check.refusal);
    expect(causeOf(classified)).toBe(oversizedNotice);
    expect(losses.unitRefusals(ledger).get('standard')?.get(JSON.stringify([`d1/${agreement.docId}`])))
      .toBe(classified);
    expect(losses.oversizedNotices(ledger, 'd1', terms.id)).toEqual([oversizedNotice]);
    expect(checkLines(check.shared).find(({ item }) => item === permit.id))
      .toMatchObject({ result: 'ok', docs: [license.docId] });
  } finally {
    record.mockRestore();
    check.restoreSelection();
    await check.ai.close();
  }
});
