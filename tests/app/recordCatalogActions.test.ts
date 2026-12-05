// @vitest-environment node
import { expect, test } from 'vitest';
import { AddDealItems } from '../../src/app/commands/checklist';
import { CreateFinding } from '../../src/app/commands/findings';
import { resultValue } from '../../src/domain/result';
import { deal } from './conversationsKit';
import { usingHostedCatalog } from './recordCatalogFixture';

test('linked Ask logs exactly once through the record catalog', async () => {
  await usingHostedCatalog(async ({ store }, session) => {
    const logLinkedQuestion = (input: unknown, submissionId?: string) =>
      session.dispatch({ name: 'CreateQuestion', input, submissionId });
    const dealId = await deal(store);
    const other = await deal(store, 'Other');
    resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Original', workstream: 'Legal' }));
    const [findingId] = Object.keys(store.get().findings);
    await store.dispatch(AddDealItems, {
      dealId, items: [{ text: 'Read the signed agreement', from: [{ layer: 'broad', value: '' }] }],
    });
    const [itemId] = Object.keys(store.get().items);
    const finding = { kind: 'finding', findingId, itemId: null } as const;
    const checklist = { kind: 'checklist', itemId, findingId } as const;
    const input = { dealId, text: 'What changed?', askOrigin: finding };
    const outcomes = await Promise.all([
      logLinkedQuestion(input, 'same-request'), logLinkedQuestion(input, 'same-request'),
    ]);
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes).toContainEqual(expect.objectContaining({
      ok: false, error: expect.objectContaining({ reason: 'busy' }),
    }));
    expect(await logLinkedQuestion({ ...input, dealId: other })).toMatchObject({ ok: false });
    expect(await logLinkedQuestion({ ...input, askOrigin: { ...finding, itemId } }))
      .toMatchObject({ ok: false });
    resultValue(await logLinkedQuestion({ ...input, askOrigin: checklist }));
    expect(Object.values(store.get().questions)).toMatchObject([
      { dealId, linkedFinding: findingId, workstream: 'Legal' },
      { dealId, linkedItem: { id: itemId }, linkedFinding: findingId, workstream: 'Legal' },
    ]);
  });
});
