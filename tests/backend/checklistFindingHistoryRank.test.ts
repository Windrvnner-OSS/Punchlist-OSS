// @vitest-environment node
import { expect, it } from 'vitest';
import { checklistFindingHistory } from '../../src/backend/presentChecks';

it('prefers the open finding regardless of its position in the history', () => {
  const closed = { envelope: { data: { id: 'closed', itemId: 'agreement', status: 'closed' } } };
  const open = { envelope: { data: { id: 'open', itemId: 'agreement', status: 'open' } } };

  for (const rows of [[closed, open], [open, closed]]) {
    expect(checklistFindingHistory(rows, []).taken.get('agreement')).toEqual({ id: 'open', state: 'open' });
  }
});
