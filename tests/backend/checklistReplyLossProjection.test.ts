// @vitest-environment node
import { expect, it } from 'vitest';
import { checklistDispatchSnapshot, checklistReplyLoss } from '../../src/backend/checklistDispatch';
import { narrowChecklistPlace } from '../../src/backend/checklistReadPolicy';
import { type SourceLossLedger, uploadNotices } from '../../src/backend/checklistLosses';
import { keyOf, prepareSources } from '../../src/backend/presentSources';
import { sentAs, unsentCitations } from '../../src/backend/recordIds';
import { doc } from './reviewKit';

it('projects newly lost keys only onto affected owners and citing rows', () => {
  const [lost, live, excluded] = ['Amendment.pdf', 'Agreement.pdf', 'Draft.pdf'].map((name, index) =>
    ({ dealId: 'd1', rec: doc(index, name) }));
  const [owner, citing, incidental, unshown] = ['owner', 'citing', 'incidental', 'unshown'].map((id) =>
    ({ id, text: id }));
  const items = [owner, citing, incidental, unshown];
  const planned = new Map(items.map(({ id }) => [id, new Set([live.rec.docId])]));
  planned.get(owner.id)!.add(lost.rec.docId);
  planned.get(unshown.id)!.add(excluded.rec.docId);
  const preparation = prepareSources([lost, live, excluded]);
  preparation.missing.set(keyOf(excluded), 'Draft.pdf was not available before dispatch.');
  const snapshot = checklistDispatchSnapshot(items, [lost, live, excluded], new Map(), preparation);
  const reason = 'Amendment.pdf left the deal.';
  preparation.missing.set(keyOf(lost), reason);
  const rows = [
    { id: citing.id, result: 'finding', sources: [{ doc: lost.rec.docId }] },
    { id: incidental.id, result: 'ok', where: [{ doc: live.rec.docId }] },
    { id: unshown.id, result: 'ok', where: [{ doc: excluded.rec.docId }] },
  ];
  const ledger: SourceLossLedger = new Map();
  const where = ({ name }: typeof live.rec) => `vdr/${name}`;
  const { attempt } = narrowChecklistPlace(new Map([[owner.id, new Set([lost.rec.docId])]]));
  const held = checklistReplyLoss({ items, planned, carried: snapshot.carried, preparation, ledger },
    snapshot, [live], attempt, { rows: () => rows, resolve: (citation, shown) =>
      sentAs(citation.doc ?? citation.document, shown, where) });

  expect(held && Array.from(held.keys())).toEqual([owner.id, citing.id]);
  expect(held?.get(citing.id)).toMatchObject({ kind: 'weak', away: true, reason });
  expect(unsentCitations(rows[2], [live], false, where)).toEqual([excluded.rec.docId]);
  expect(uploadNotices(ledger, 'd1', planned.get(citing.id)!)).toEqual([]);
});

it('withholds a verdict that depends on its uncited verified carry', () => {
  const lost = { dealId: 'd1', rec: doc(1, 'Amendment.pdf') };
  const live = { dealId: 'd1', rec: doc(2, 'Agreement.pdf') };
  const items = [{ id: 'terms', text: 'Confirm the terms' }];
  const carried = new Map([['terms', [lost]]]);
  const preparation = prepareSources([lost, live]);
  const snapshot = checklistDispatchSnapshot(items, [live], carried, preparation);
  const reason = 'Amendment.pdf left the deal.';
  preparation.missing.set(keyOf(lost), reason);
  const held = checklistReplyLoss(
    { items, planned: new Map([['terms', new Set([live.rec.docId])]]), carried, preparation, ledger: new Map() },
    snapshot, [live], narrowChecklistPlace(new Map()).attempt,
    { rows: () => [{ id: 'terms', result: 'ok' }], resolve: () => undefined },
  );

  expect(held?.get('terms')).toMatchObject({ kind: 'weak', away: true, reason });
});
