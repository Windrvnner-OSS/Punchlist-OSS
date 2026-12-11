// @vitest-environment node
import { expect, it } from 'vitest';
import { checklistPlans } from '../../src/backend/checklistEvidence';
import * as losses from '../../src/backend/checklistLosses';
import { agreement, license, permit, terms } from './checklistKnownLossKit';
import { doc } from './reviewKit';

it('keeps notice ownership across a Standard replan', () => {
  const ledger: losses.SourceLossLedger = new Map();
  const planned = new Map<string, ReadonlySet<string>>();
  const select = checklistPlans('deal', planned, () => ledger);
  const replacement = doc(3, 'Signed Agreement.pdf');
  const reason = 'Agreement.pdf: The pages could not be read.';
  select(terms, [license], [agreement.docId, license.docId]);
  losses.recordChecklistSelectionLoss(ledger, 'deal', agreement.docId, reason);
  select(permit, [license], [license.docId]);
  select(terms, [replacement], [replacement.docId]);
  const notices = (id: string) => losses.uploadNotices(ledger, 'deal',
    losses.selectedChecklistIds(ledger, 'deal', id));
  expect(notices(terms.id)).toEqual([reason]);
  expect(notices(permit.id)).toEqual([]);
  expect([...(planned.get(terms.id) ?? [])]).toEqual([replacement.docId]);
});
