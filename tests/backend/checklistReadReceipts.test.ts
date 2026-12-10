// @vitest-environment node
import { expect, it } from 'vitest';
import type { Sent } from '../../src/backend/agentKit';
import { dispatchChecklistRows } from '../../src/backend/checklistDispatch';
import { checklistReplySettler } from '../../src/backend/checklistEvidence';
import { narrowChecklistPlace } from '../../src/backend/checklistReadPolicy';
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

it.each([false, true])('keeps only the selected attempt receipt (retained citation=%s)', async (retain) => {
  const agreement = doc(1, 'Agreement.pdf');
  const permit = doc(2, 'Permit.pdf');
  const terms = { id: 'terms', text: 'Review the agreement' };
  const licensing = { id: 'licensing', text: 'Review the permit' };
  const accepted: Extract<Seen, { kind: 'ok' }> = {
    kind: 'ok', where: [{ docId: agreement.docId, doc: agreement.name, loc: 'p. 1', quote: 'Executed' }],
  };
  const first = new Map<string, Seen>([
    [terms.id, { kind: 'weak', why: 'Correct the references', ...(retain ? { beforeCorrection: accepted } : {}) }],
    [licensing.id, { kind: 'none', need: 'Renewal' }],
  ]);
  const second = new Map<string, Seen>([[terms.id, { kind: 'none', need: 'Signed copy' }]]);
  const settle = checklistReplySettler({
    readFor: new Map(), standard: 'standard', thorough: 'thorough', standardRoom: () => undefined,
    ask: async (_items, _docs, _tier, { redo }) => redo
      ? Object.assign(second, { readFor: new Map([[terms.id, new Set<string>()]]) })
      : Object.assign(first, { readFor: new Map([
        [terms.id, new Set([agreement.docId])], [licensing.id, new Set([permit.docId])],
      ]) }),
  });
  const policy = narrowChecklistPlace(new Map());
  const result = await settle([terms, licensing], [agreement, permit], true, undefined, policy);
  expect(result.get(terms.id)).toEqual(retain ? accepted : second.get(terms.id));
  expect(result.readFor?.get(terms.id)).toEqual(new Set(retain ? [agreement.docId] : []));
  expect(result.readFor?.get(licensing.id)).toEqual(new Set([permit.docId]));
});
