// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { BatchResult } from '../../src/backend/agentCheck';
import { doc } from './reviewKit';
import { requiredChecklistRead } from '../../src/backend/checklistReadPolicy';
import type { CheckLine } from '../../src/backend/ai';
import {
  makeChecklistKeep, makeRecordAgentGap, makeSettleReply, makePlaceChecklistBatch, makeChecklistWork,
} from '../../src/backend/checklistSettlement';

const item = { id: 'agreement', text: 'Confirm the signed agreement' };
const need = 'The signed copy';

it('accepts first, vetoes a missing arrival, and routes only nonfinal none replies back', async () => {
  const needs = new Map<string, string>();
  let missing = false;
  const leaveForArrival = vi.fn(async () => {});
  const gap = vi.fn(async () => {});
  const settle = makeSettleReply({
    accept: async (reply) => {
      missing = reply.kind === 'ok';
      return reply;
    },
    unreadNamedLossIds: () => new Set(),
    missingArrival: () => missing,
    leaveForArrival, gap, needs,
    pass: async () => expect.unreachable(),
    raise: async () => expect.unreachable(),
    weak: async () => expect.unreachable(),
  });
  expect(await settle(item, { kind: 'ok', where: [] }, false)).toBe(false);
  expect(leaveForArrival).toHaveBeenCalledExactlyOnceWith(item, undefined);
  expect(await settle(item, { kind: 'none', need }, false)).toBe(true);
  expect(needs.get(item.id)).toBe(need);
  expect(gap).not.toHaveBeenCalled();
  expect(await settle(item, { kind: 'none', need }, true)).toBe(false);
  expect(gap).toHaveBeenCalledExactlyOnceWith(item, undefined);
});

it.each(['same', 'changed', 'rejected', 'absent'] as const)('keeps prior support only when eligible (%s)', async (
  mode,
) => {
  const line: CheckLine = {
    v: 1, at: '2026-01-01', result: 'ok', text: mode === 'changed' ? 'Earlier wording' : item.text,
    docs: ['contract'], need, where: [{ docId: 'contract', loc: 'p. 1' }],
  };
  const readFor = new Map<string, Set<string>>();
  const needOf = new Map<string, string>();
  const restore = vi.fn(async () => {});
  const unsettled = vi.fn(async () => {});
  const keep = makeChecklistKeep({
    prior: new Map(mode === 'absent' ? [] : [[item.id, line]]),
    readFor, needOf, trailOf: new Map(),
    rejected: new Set(mode === 'rejected' ? [item.id] : []), restore, unsettled,
  });
  await keep(item, 'Search could not finish');
  if (mode === 'same') {
    expect(restore).toHaveBeenCalledExactlyOnceWith(item, line);
    expect(readFor.get(item.id)).toEqual(new Set(['contract']));
    expect(needOf.get(item.id)).toBe(need);
    expect(unsettled).not.toHaveBeenCalled();
  } else {
    expect(unsettled).toHaveBeenCalledExactlyOnceWith(item, 'Search could not finish');
    expect(restore).not.toHaveBeenCalled();
    expect(readFor.has(item.id)).toBe(false);
    expect(needOf.has(item.id)).toBe(false);
  }
});

it('restores the prior gap search trail when the current check has none', async () => {
  const trail = [{ q: 'Executed agreement', n: 0 }];
  const line: CheckLine = { v: 1, at: '2026-01-01', result: 'gap', text: item.text, trail };
  const trailOf = new Map<string, typeof trail>();
  let restoredTrail: typeof trail | undefined;
  const keep = makeChecklistKeep({
    prior: new Map([[item.id, line]]),
    readFor: new Map(),
    needOf: new Map(),
    trailOf,
    rejected: new Set(),
    restore: async () => {
      restoredTrail = trailOf.get(item.id);
    },
    unsettled: async () => expect.unreachable(),
  });

  await keep(item, 'Search could not finish');
  expect(restoredTrail).toEqual(trail);
});

it('records agent reads and need while a closed folder takes priority over unread files', async () => {
  const readFor = new Map<string, Set<string>>();
  const needOf = new Map<string, string>();
  const write = vi.fn(async () => {});
  const awayWhy = vi.fn(() => 'Could not read the amendment');
  const gap = makeRecordAgentGap({
    readFor, needOf, write, awayWhy, closedWhy: (ids) => `Could not open ${ids.join(', ')}`,
  });
  await gap(item, {
    kind: 'gap', read: ['contract'], need, trail: [], closed: ['Legal'], unread: ['amendment'],
  });
  expect(write).toHaveBeenCalledExactlyOnceWith(item, 'unsettled', 'Could not open Legal');
  expect(awayWhy).not.toHaveBeenCalled();
  expect(readFor.get(item.id)).toEqual(new Set(['contract']));
  expect(needOf.get(item.id)).toBe(need);
});

it('places weak and gap rows and settles selected rows in their original order', async () => {
  const rows = [item, ...['weak', 'gap', 'permit'].map((id) => ({ id, text: id }))];
  const [agreement, weak, gap, permit] = rows;
  const events: string[] = [];
  const trail = new Map();
  const search = [{ q: 'Permit', n: 1 }];
  const place = makePlaceChecklistBatch({
    trail,
    unreplaced: async () => expect.unreachable(),
    keep: async ({ id }) => { events.push(id); },
    gap: async ({ id }) => { events.push(id); },
    select: ({ id }, ids) => {
      expect(ids).toEqual([id]);
      return [];
    },
    settle: async (selected) => {
      events.push(...selected.map(({ id }) => id));
      return [];
    },
  });
  const found = (id: string): BatchResult => ({
    kind: 'ok', where: [{ doc: 'Evidence.pdf', docId: id, loc: 'p. 1' }], trail: search,
  });
  await place(rows, new Map<string, BatchResult>([
    [permit.id, found(permit.id)], [gap.id, { kind: 'gap', trail: search, read: [] }],
    [weak.id, { kind: 'weak', why: 'Search unavailable' }], [agreement.id, found(agreement.id)],
  ]));
  expect(events).toEqual([weak.id, gap.id, agreement.id, permit.id]);
  expect([...trail.keys()]).toEqual([agreement.id, gap.id, permit.id]);
});

it('passes optional companion selections into the required lane before its own lane', async () => {
  const optional = { id: 'permit', text: 'Confirm the issued permit' };
  const source = doc(1, 'Agreement.pdf');
  const back = new Set<string>();
  type SettleOwn = Parameters<typeof makeChecklistWork>[0]['settleOwn'];
  const settleOwn = vi.fn<SettleOwn>(async (_rows, _own, _last, _, extra) => {
    if (!extra) return [];
    expect(extra.records.get(optional.id)).toEqual([source]);
    extra.records.delete(optional.id);
    return [item];
  });
  const search = vi.fn(async () => {});
  const work = makeChecklistWork({
    chooseChecklistEvidence: (row, _look, _recorded, own, candidates) => {
      (row.id === item.id ? own : candidates).set(row.id, [source]);
    },
    settleOwn, rejected: back, search, narrow: requiredChecklistRead, width: 3, eligible: () => false,
  });
  await work([item, optional]);
  expect(settleOwn.mock.calls[0]?.[0]).toEqual([item]);
  expect(settleOwn.mock.calls[1]?.[0]).toEqual([]);
  expect(back).toEqual(new Set([item.id]));
  expect(search).toHaveBeenCalledExactlyOnceWith([item]);
});
