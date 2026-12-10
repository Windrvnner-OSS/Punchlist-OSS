// @vitest-environment node
import { expect, it } from 'vitest';
import { checklistLiveFootprint } from '../../src/backend/checklistLiveFootprint';

it('withholds a verdict when an uncited required source is lost at acceptance', async () => {
  const reason = 'Agreement.pdf left the deal.';
  const ledger = new Map();
  const footprint = checklistLiveFootprint({
    confirm: async () => ({ present: ['permit'], missing: [{ docId: 'agreement', reason }] }),
    dealId: 'deal',
    note: () => {},
    ledger: () => ledger,
    required: (row, doc) => row === 'owner' && doc === 'agreement',
  });
  const credit = new Set(['agreement', 'permit']);
  const reply = { kind: 'ok' as const, where: [{ docId: 'permit', doc: 'Permit.pdf', loc: 'p. 1' }] };
  expect(await footprint.accept('owner', reply, new Map([['owner', credit]]))).toEqual({
    kind: 'weak', away: true, why: reason, reason,
  });
  expect([...credit]).toEqual(['permit']);
});
