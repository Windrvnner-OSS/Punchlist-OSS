// @vitest-environment node
import { expect, test } from 'vitest';
import { AddDealItems } from '../../src/app/commands/checklist';
import { CreateFinding } from '../../src/app/commands/findings';
import { CreateQuestion } from '../../src/app/commands/questions';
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
      .toMatchObject({
        ok: false, error: { recordId: itemId, message: 'The checklist item changed or could not be read' },
      });
    resultValue(await logLinkedQuestion({ ...input, askOrigin: checklist }));
    expect(Object.values(store.get().questions)).toMatchObject([
      { dealId, linkedFinding: findingId, workstream: 'Legal' },
      { dealId, linkedItem: { id: itemId }, linkedFinding: findingId, workstream: 'Legal' },
    ]);
  });
});

test('record refusals identify the lone question and the deal missing its folder', async () => {
  await usingHostedCatalog(async ({ store }, session) => {
    const dealId = await deal(store);
    const made = resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Only question?' }));
    const questionId = made.created!.id;
    expect(await session.dispatch({ name: 'RenumberQuestion', input: { dealId, questionId } })).toMatchObject({
      ok: false, error: { recordId: questionId, message: 'Q1 is the only question with that number' },
    });
    const path = 'C:\\Absent folder';
    expect(await session.dispatch({ name: 'RemoveFolder', input: { dealId, path } })).toMatchObject({
      ok: false, error: { recordId: dealId, message: expect.stringContaining(path) },
    });
  });
});
