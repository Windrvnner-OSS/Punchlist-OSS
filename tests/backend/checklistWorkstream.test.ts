import { expect, it } from 'vitest';
import { raiseFinding } from '../../src/backend/reportsKit';
import { itemId } from '../../src/domain/checklist';
import { scaleMemoInput } from '../fixtures/memoScale';
import { deal, findingsWith, fittingFindingBody, lockupChecklist, setup, FA, val } from './aiKit';

it.each([['', 'Tax'], ['Legal', 'Legal']])('writes model workstream %j as %s', async (reply, expected) => {
  const dealId = 'd_01HZZZZZZZZZZZZZZZZ0000000';
  const { ai, repo } = setup((call) => ({
    items: findingsWith(call, fittingFindingBody).items.map((item) => ({ ...item, workstream: reply })),
  }), { [dealId]: [FA] });
  await deal(repo, dealId);
  const [{ text }] = lockupChecklist.broad;
  const id = itemId(dealId, text);
  const at = scaleMemoInput.deal.createdAt;
  val(await repo.transaction({
    writes: [{
      kind: 'item', id, expectedRev: null,
      data: { id, text, dealId, section: 'Financial', subsection: 'Tax', createdAt: at, updatedAt: at },
    }],
    index: { dealId, add: [{ kind: 'item', id }] },
  }));
  val(await ai.firstPass(dealId));
  const findings = val(await repo.list('finding', dealId));
  expect(findings.map(({ envelope }) => envelope.data)).toMatchObject([
    { itemId: id, workstream: expected, aiWorkstream: true },
  ]);
});

it('does not assign a checklist workstream to a standalone report finding', async () => {
  const { repo } = setup(() => ({}));
  const { deal, findings: [finding] } = scaleMemoInput;
  const { id, title, body, sources } = finding;
  const written = await raiseFinding({ repo, clock: () => deal.createdAt }, deal.id, id, {
    title, body, sources, workstream: '', report: FA.docId,
  });
  expect(written).toBe(true);
  expect(val(await repo.get('finding', id))?.envelope.data)
    .toMatchObject({ workstream: '', aiWorkstream: true, report: FA.docId });
});
