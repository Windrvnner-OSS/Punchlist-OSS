import { docsHash, type RoundDef } from '../../src/backend/rounds';
import { doc, Mem } from './reviewKit';

export const terms = { id: 'terms', text: 'Confirm the agreement terms' };
export const permit = { id: 'permit', text: 'Confirm the permit terms' };
export const agreement = doc(1, 'Agreement.pdf');
export const license = doc(2, 'Permit.pdf');

export function seedNamedWork(
  shared: Mem, docList = [agreement.docId, license.docId], empty = false, named = [agreement.docId],
) {
  const plan: RoundDef = {
    id: 'r_peer', by: 'peer', kind: 'quick', docs: docsHash(docList), docList,
    sample: { percent: 10, least: 5 }, block: 1,
    pieces: [
      { key: 'item:terms', text: terms.text, stage: 'glance', reason: 'new', also: named },
      { key: 'item:permit', text: permit.text, stage: 'glance', reason: 'new' },
    ],
  };
  const looked = {
    round: plan.id,
    items: [terms, permit].map(({ id }) => ({
      item: id, result: empty && id === terms.id ? 'held' : 'finding', same: false,
      docs: empty && id === terms.id ? [] : [license.docId],
    })),
  };
  for (const [index, entry] of [{ plan }, { looked }].entries()) {
    shared.append('checks-peer-d1.jsonl', JSON.stringify({
      v: 1, at: '2026-11-12T09:00:00.000Z', pc: 'peer', n: index + 1, ...entry,
    }) + '\n');
  }
}
