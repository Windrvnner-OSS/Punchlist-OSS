// @vitest-environment node
import { expect, it } from 'vitest';
import type { Sent } from '../../src/backend/agentKit';
import { dispatchChecklistRows } from '../../src/backend/checklistDispatch';
import type { Seen } from '../../src/backend/ownReads';
import { prepareSources } from '../../src/backend/presentSources';
import { doc } from './reviewKit';

it('credits only the item-owned files in the effective reply attempt', async () => {
  const agreement = doc(1, 'Agreement.pdf');
  const permit = doc(2, 'Permit.pdf');
  const items = [
    { id: 'terms', text: 'Review terms' },
    { id: 'permit', text: 'Review the permit' },
    { id: 'omitted', text: 'Review the license' },
    { id: 'withheld', text: 'Review the schedule' },
    { id: 'retained', text: 'Review the amendment' },
  ];
  const using: Sent[] = [agreement, permit].map((rec) => ({ dealId: 'd1', rec }));
  const chosen = new Map(items.map(({ id }) => [id, new Set([id === 'terms' ? agreement.docId : permit.docId])]));
  const replies = new Map<string, Seen>([
    ['terms', { kind: 'none', need: 'Executed agreement' }],
    ['permit', { kind: 'none', need: 'Issued permit' }],
    ['withheld', { kind: 'weak', away: true, why: 'Source lost during the request' }],
    ['retained', { kind: 'weak', why: 'Unusable correction', beforeCorrection: { kind: 'ok', where: [] } }],
  ]);
  const seen = await dispatchChecklistRows({
    items, planned: chosen, using, preparation: prepareSources(using), ledger: new Map(),
    attempt: { holdBeforeAsk: false, onReplyLoss: 'withhold' },
    ask: async () => Object.assign(replies, { sent: [using[1]] }),
  });
  expect([...seen?.readFor?.get('terms') ?? []]).toEqual([]);
  expect([...seen?.readFor?.get('permit') ?? []]).toEqual([permit.docId]);
  expect(seen?.readFor?.has('omitted')).toBe(false);
  expect(seen?.readFor?.has('withheld')).toBe(false);
  expect([...seen?.readFor?.get('retained') ?? []]).toEqual([permit.docId]);
});
