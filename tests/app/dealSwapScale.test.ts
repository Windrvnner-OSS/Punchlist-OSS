import { expectOk } from '../expectOk';
import { expect, test, vi } from 'vitest';
import { EditDeal } from '../../src/app/commands/deals';
import { initialState } from '../../src/app/state';
import { Item, leftBehind, turnedOffIn } from '../../src/domain/checklist';
import { Deal } from '../../src/domain/model';

vi.mock('../../src/domain/checklist', async (original) => ({
  ...await original<typeof import('../../src/domain/checklist')>(),
  leftBehind: vi.fn(),
  turnedOffIn: vi.fn(),
}));

const at = '2026-12-01T00:00:00.000Z';
const count = 1_100_000;

test.each([false, true])('plans a checklist swap of 1.1 million candidates with off=%s', (off) => {
  const state = initialState();
  const deal = Deal.parse({
    id: 'd_00000000000000000000000001', name: 'Acquisition', product: 'Debt', rev: 0, createdAt: at, updatedAt: at,
  });
  state.deals[deal.id] = deal;
  state.dealLoad[deal.id] = 'loaded';
  const topics = ['Credit agreement', 'Security package', 'Payment schedule', 'Reporting covenant'];
  const items = Array.from({ length: 512 }, (_, index) => Item.parse({
    id: `i_${String(index).padStart(24, '0')}`, dealId: deal.id, rev: 0,
    createdAt: at, updatedAt: at, text: `Confirm ${topics[index % topics.length]} for facility ${index}`,
    off, offBySwap: off,
  }));
  for (const item of items) state.items[item.id] = item;
  const candidates = Array.from({ length: count }, (_, index) => items[index % items.length]);
  vi.mocked(leftBehind).mockReturnValue(off ? [] : candidates);
  vi.mocked(turnedOffIn).mockReturnValue(off ? candidates : []);
  const plan = EditDeal.plan(state, { dealId: deal.id, product: 'Equity', swap: true }, {
    at, actor: 'Reviewer', firm: 'Example', opId: 'operation', ids: { next: () => '' }, commands: new Map(),
  });
  expectOk(plan);
  if (!plan.ok) return;
  expect(plan.value.upserts.slice(1).map(({ record }) => [record.id, record.off])).toEqual(
    items.map((item) => [item.id, !off]),
  );
}, 30_000);
