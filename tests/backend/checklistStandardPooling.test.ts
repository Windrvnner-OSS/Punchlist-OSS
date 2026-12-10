// @vitest-environment node
import { expect, it } from 'vitest';
import { chooseChecklistEvidence } from '../../src/backend/checklistEvidence';
import type { DocRecord } from '../../src/backend/documents';
import { view } from '../../src/backend/rounds';
import { doc } from './reviewKit';

it('keeps baseline and candidate selection unchanged at the selector boundary', () => {
  const row = { id: 'terms', text: 'Confirm the agreement terms' };
  const clean = doc(1, 'Agreement.pdf');
  const blackline = doc(2, 'Agreement Blackline.pdf');
  const attachment = doc(3, 'Amendment.pdf');
  const peer = doc(4, 'Permit.pdf');
  const first = view([{
    at: '2026-01-01T00:00:00Z', pc: 'office', n: 1,
    plan: {
      id: 'first', kind: 'first', by: 'office', docs: '', docList: [], pieces: [],
      sample: { percent: 0, least: 0 }, block: 1,
    },
  }]).rounds.get('first');
  expect(first?.def.kind).toBe('first');
  const own = new Map<string, DocRecord[]>();
  const optional = new Map<string, DocRecord[]>();
  const named = new Map<string, string[]>();
  const legacyStandardHolds = new Map<string, string>();
  const deps = {
    named,
    baselineIds: () => [blackline.docId],
    standardOwn: (_item: typeof row, ids: string[]) => ids.includes(blackline.docId)
      ? { docs: [clean, blackline, ...(ids.includes(attachment.docId) ? [attachment] : [])] }
      : { docs: [], hold: 'Cannot open the named source' },
    candidates: (ids: string[]) => ids.includes(peer.docId) ? [peer] : [],
    requiredCheckIds: (ids: string[]) => ids.filter((id) => id === attachment.docId),
    width: 3,
    requiredPlaceIds: new Map<string, ReadonlySet<string>>(),
    legacyStandardHolds,
  };

  chooseChecklistEvidence(deps, row, { docs: [blackline.docId] }, false, own, optional);
  expect(own.get(row.id)).toEqual([clean, blackline]);
  own.clear();
  const firstSelection = { ...deps, round: first, width: 1, baselineIds: () => [blackline.docId, clean.docId] };
  chooseChecklistEvidence(firstSelection, row, { docs: [peer.docId] }, true, own, optional);
  expect([...own]).toEqual([]);
  expect(optional.get(row.id)).toEqual([peer]);

  optional.clear();
  named.set(row.id, [attachment.docId]);
  chooseChecklistEvidence(deps, row, { docs: [attachment.docId] }, false, own, optional);
  expect(own.get(row.id)).toEqual([clean, blackline, attachment]);
  chooseChecklistEvidence({ ...deps, baselineIds: () => [] }, row, undefined, false, own, optional);
  expect(own.get(row.id)).toEqual([]);
  expect(legacyStandardHolds.get(row.id)).toBe('Cannot open the named source');
  named.clear();
  chooseChecklistEvidence(deps, row, { docs: ['unavailable'] }, false, own, optional);
  expect([...optional]).toEqual([]);
});
