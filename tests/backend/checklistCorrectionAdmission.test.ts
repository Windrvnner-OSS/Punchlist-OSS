// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { dispatchChecklistRows } from '../../src/backend/checklistDispatch';
import type { Seen } from '../../src/backend/ownReads';
import { keyOf, prepareSources } from '../../src/backend/presentSources';
import { doc } from './reviewKit';

const owner = { id: 'terms', text: 'Review terms' };
const peer = { id: 'permit', text: 'Review the permit' };
const agreement = { dealId: 'd1', rec: doc(1, 'Agreement.pdf') };
const amendment = { dealId: 'd1', rec: doc(2, 'Amendment.pdf') };
const reason = 'Amendment.pdf: the pages could not  be read';

async function correction(items: typeof owner[], mode = 'missing') {
  const requested = [agreement, amendment];
  const using = mode === 'complete' ? requested : [agreement];
  const preparation = prepareSources(requested);
  if (mode !== 'complete') preparation.missing.set(keyOf(amendment), reason);
  const planned = new Map([[owner.id, new Set(requested.map(({ rec }) => rec.docId))],
    [peer.id, new Set([agreement.rec.docId])]]);
  const ask = vi.fn(async (active: typeof owner[]) => Object.assign(
    new Map(active.map(({ id }): [string, Seen] => [id, { kind: 'ok', where: [] }])), { sent: using }));
  const input = {
    items, using, planned, preparation, ledger: new Map(), ask,
    correction: { requested, redo: new Map(items.map(({ id }) => [id, {}])) },
    attempt: { holdBeforeAsk: false, onReplyLoss: 'withhold' as const, requiredPlaceIds: planned },
  };
  const result = await dispatchChecklistRows(input);
  return { ask, result };
}

it('holds only the correction owner with an unprepared requested prerequisite', async () => {
  const { ask, result } = await correction([owner, peer]);
  expect(ask.mock.calls.map(([items]) => items)).toEqual([[peer]]);
  expect(result?.get(owner.id)).toEqual({ kind: 'weak', away: true, why: reason, reason });
  expect(result?.readFor).toEqual(new Map([[peer.id, new Set([agreement.rec.docId])]]));
});

it('does not dispatch when every correction row is held', async () => {
  const { ask, result } = await correction([owner]);
  expect(ask).not.toHaveBeenCalled();
  expect(result?.get(owner.id)).toEqual({ kind: 'weak', away: true, why: reason, reason });
  expect(result?.readFor).toBeUndefined();
});

it('dispatches an ordinary correction when its requested prerequisites are prepared', async () => {
  const { ask, result } = await correction([owner], 'complete');
  expect(ask.mock.calls.map(([items]) => items)).toEqual([[owner]]);
  expect(result?.get(owner.id)?.kind).toBe('ok');
});

it.each(['unreadable', 'listed', 'prepared', 'outside-unit'] as const)(
  'checks a required blackline against clean drafts requested in this unit (%s)',
  async (clean) => {
    const blackline = {
      dealId: 'd1', rec: doc(3, 'Blackline.pdf'), file: 'blackline',
      requires: {
        docId: amendment.rec.docId, name: amendment.rec.name,
        dependent: 'Blackline.pdf', attach: clean !== 'listed',
      },
    };
    const base = { ...agreement, file: 'base' };
    const draft = clean === 'prepared' ? { ...amendment, file: 'clean' } : amendment;
    const requested = clean === 'outside-unit' ? [blackline, base] : [blackline, draft, base];
    const using = clean === 'prepared' ? requested : [blackline, base];
    const preparation = prepareSources(requested, '', [], undefined,
      clean === 'unreadable' ? new Map([[keyOf(amendment), reason]]) : undefined);
    const ask = vi.fn(async () => Object.assign(
      new Map<string, Seen>([[owner.id, { kind: 'ok', where: [] }]]), { sent: using }));
    const result = await dispatchChecklistRows({
      items: [owner], using, preparation, ask, ledger: new Map(),
      planned: new Map([[owner.id, new Set(requested.map(({ rec }) => rec.docId))]]),
      correction: { requested, redo: new Map([[owner.id, {}]]) },
      attempt: {
        holdBeforeAsk: false, onReplyLoss: 'withhold', requireOwnSurvivor: true,
        requiredPlaceIds: new Map([[owner.id, new Set([blackline.rec.docId])]]),
      },
    });
    const comparison = 'Comparison Blackline.pdf was not read because its clean draft Amendment.pdf is unavailable.';
    if (clean === 'prepared' || clean === 'outside-unit') {
      expect(ask).toHaveBeenCalledOnce();
      expect(result?.get(owner.id)?.kind).toBe('ok');
      return;
    }
    const why = clean === 'unreadable' ? `${comparison} ${reason}` : comparison;
    expect(ask).not.toHaveBeenCalled();
    expect(result?.get(owner.id)).toEqual({ kind: 'weak', away: true, why, reason: why });
    expect(result?.readFor).toBeUndefined();
  });
