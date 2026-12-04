// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { AddDealItems } from '../../src/app/commands/checklist';
import { EditDeal } from '../../src/app/commands/deals';
import { CreateFinding } from '../../src/app/commands/findings';
import { windowCatalog } from '../../src/app/windowCatalog';
import { resultValue } from '../../src/domain/result';
import { deal } from './conversationsKit';
import { usingWindow } from './windowRecordCatalogFixture';

test('rename retains the displayed name base on Enter and Keep Mine', async () => {
  await usingWindow(async ({ store }) => {
    const { initializeKeptText } = await import('../../src/app/keptText');
    initializeKeptText(store.services.local);
    const dealId = await deal(store);
    const base = store.get().deals[dealId].name;
    const input = { render: vi.fn(), close: vi.fn(), focus: vi.fn() };
    const { DealRename } = await import('../../src/app/dealRename');
    const rename = new DealRename(store, dealId, input);
    const dispatch = vi.spyOn(windowCatalog(store), 'dispatch');
    rename.open();
    rename.typed('Mine');
    await store.dispatch(EditDeal, { dealId, name: 'Peer' });
    await rename.submit('enter');
    expect(dispatch).toHaveBeenCalledWith({ name: 'EditDeal', input: { dealId, name: 'Mine' }, base });
    expect(rename.changedElsewhere).toBe(true);
    expect(rename.text).toBe('Mine');
    expect(input.close).not.toHaveBeenCalled();
    const fresh = store.get().deals[dealId].name;
    await rename.submit('mine');
    expect(dispatch).toHaveBeenCalledWith({
      name: 'EditDeal', input: { dealId, name: 'Mine' }, base: fresh,
    });
    expect(input.close).toHaveBeenCalledTimes(1);
  });
});

test('linked Ask logs exactly once through the record catalog', async () => {
  await usingWindow(async ({ store }) => {
    const { logLinkedQuestion } = await import('../../src/app/windowLinkedQuestion');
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
    const outcomes = await Promise.all([logLinkedQuestion(store, input), logLinkedQuestion(store, input)]);
    expect(outcomes.some((outcome) => outcome.ok)).toBe(true);
    expect(await logLinkedQuestion(store, { ...input, dealId: other })).toMatchObject({ ok: false });
    expect(await logLinkedQuestion(store, { ...input, askOrigin: { ...finding, itemId } }))
      .toMatchObject({ ok: false });
    resultValue(await logLinkedQuestion(store, { ...input, askOrigin: checklist }));
    expect(Object.values(store.get().questions)).toMatchObject([
      { dealId, linkedFinding: findingId, workstream: 'Legal' },
      { dealId, linkedItem: { id: itemId }, linkedFinding: findingId, workstream: 'Legal' },
    ]);
  });
});
