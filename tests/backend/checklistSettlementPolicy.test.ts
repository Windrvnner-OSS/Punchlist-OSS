// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { makeSettleReply } from '../../src/backend/checklistSettlement';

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
    missingArrival: () => missing,
    leaveForArrival, gap, needs,
    pass: async () => expect.unreachable(),
    raise: async () => expect.unreachable(),
    weak: async () => expect.unreachable(),
  });
  expect(await settle(item, { kind: 'ok', where: [] }, false)).toBe(false);
  expect(leaveForArrival).toHaveBeenCalledExactlyOnceWith(item);
  expect(await settle(item, { kind: 'none', need }, false)).toBe(true);
  expect(needs.get(item.id)).toBe(need);
  expect(gap).not.toHaveBeenCalled();
  expect(await settle(item, { kind: 'none', need }, true)).toBe(false);
  expect(gap).toHaveBeenCalledExactlyOnceWith(item);
});
