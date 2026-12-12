import { expect, test } from 'vitest';
import type { ShownNote } from '../../src/app/commands/keptVersions';
import { initialState, nextQuestionNumber } from '../../src/app/state';

test('reserves the highest number held by a deleted question copy at deal scale', () => {
  const dealId = 'd_01HPRBFXXXXXXXXXXXT0000001';
  const state = initialState();
  for (let n = 1; n <= 2_400; n++) {
    const id = `q_${n}`;
    const at = '2026-12-12T00:00:00Z';
    const note: ShownNote = {
      id, dealId, kind: 'question', title: 'Covenant', at, actor: 'Analyst', snapshot: { n },
      copies: [{ ver: 'peer', from: 'Other PC', at, actor: 'Reviewer', snapshot: { n: n + 2_400 } }],
    };
    state.tombstones[id] = note;
  }

  expect(nextQuestionNumber(state, dealId)).toBe(4_801);
});
