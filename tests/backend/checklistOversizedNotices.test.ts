// @vitest-environment node
import { expect, it, vi } from 'vitest';
import * as losses from '../../src/backend/checklistLosses';
import { agreement, license, oversizedNotice, permit, terms } from './checklistKnownLossKit';
import { unnamedLossWork } from './checklistUnnamedLossKit';
import { checkLines, deal, val } from './reviewKit';

it('reports an exact size refusal once to its owner and not to an incidental peer', async () => {
  const check = unnamedLossWork('oversized');
  const record = vi.spyOn(losses, 'recordOversizedUnit');
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    const lines = checkLines(check.shared);
    const owner = lines.find(({ item }) => item === terms.id);
    const peer = lines.find(({ item }) => item === permit.id);
    expect(owner).toMatchObject({
      result: 'ok', docs: [license.docId], where: [{ docId: license.docId }], why: oversizedNotice,
    });
    expect(peer).toMatchObject({ result: 'ok', docs: [license.docId] });
    expect(peer?.why).toBeUndefined();

    const [, , ledger] = record.mock.calls[0];
    losses.recordSelectedChecklistIds(ledger, 'd1', terms.id, [license.docId]);
    losses.recordRowSources(ledger, [{ dealId: 'd1', rec: license }], [terms]);
    expect(losses.oversizedNotices(ledger, 'd1', terms.id, new Set([license.docId]), true))
      .toEqual([oversizedNotice]);
    expect(losses.oversizedNotices(ledger, 'd1', terms.id, new Set([agreement.docId]), true)).toEqual([]);
    expect(losses.oversizedNotices(ledger, 'd1', permit.id, new Set([license.docId]), true)).toEqual([]);
  } finally {
    record.mockRestore();
    check.restoreSelection();
    await check.ai.close();
  }
});
