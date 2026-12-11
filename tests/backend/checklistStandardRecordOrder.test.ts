// @vitest-environment node
import { expect, it } from 'vitest';
import { collectStandardRecords } from '../../src/backend/checklistEvidence';
import type { ChosenRecords } from '../../src/backend/checklistReadPolicy';
import { doc } from './reviewKit';

it('preserves empty required selections and original wide-marker positions', () => {
  const items = [
    { id: 'held', text: 'Confirm the amendment' },
    { id: 'wide', text: 'Confirm the agreement and schedules' },
    { id: 'candidate', text: 'Confirm the permit' },
    { id: 'unselected', text: 'Confirm the lease' },
  ];
  const wide = [doc(1, 'Agreement.pdf'), doc(2, 'Schedule.pdf')];
  const candidateDocs = [doc(3, 'Permit.pdf')];
  const required: ChosenRecords = new Map([['wide', wide], ['held', []]]);
  const candidate: ChosenRecords = new Map([['candidate', candidateDocs]]);

  const selected = collectStandardRecords(items, required, candidate);

  expect([...selected.keys()]).toEqual(['held', 'wide', 'candidate']);
  expect(selected.get('held')).toEqual([]);
  expect(selected.get('wide')).toBe(wide);
  expect(selected.get('candidate')).toBe(candidateDocs);
  expect(selected.has('unselected')).toBe(false);
  expect([...required]).toEqual([['wide', wide], ['held', []]]);
  expect([...candidate]).toEqual([['candidate', candidateDocs]]);
});
