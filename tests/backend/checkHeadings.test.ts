// @vitest-environment node
// A checklist item's section and subsection headings reach every prompt that lists the item.
import { expect, it } from 'vitest';
import { checkBatch, checkText } from '../../src/backend/agentCheck';
import { asRecord } from '../../src/backend/documentData';
import { itemWords } from '../../src/backend/aiRepositoryReads';
import { itemSubjects } from '../../src/backend/partyScope';
import { checkPrompt, documentImpactPrompt } from '../../src/backend/fencedPrompts';
import { deal, doc, setup, val, type Call } from './reviewKit';

const AMENDED = { id: 'i_1', text: 'Latest version, with all amendments', heads: 'Material Contracts / Offtake' };

it('lists an item with its headings in brackets, and one without as before', () => {
  expect(checkText(AMENDED)).toBe('[Material Contracts / Offtake] Latest version, with all amendments');
  expect(checkText({ text: 'Org chart' })).toBe('Org chart');
});

it('puts the headings in the quick-check, deep-check and affects prompts', () => {
  expect(checkPrompt('documents', [AMENDED], false)).toContain('[Material Contracts / Offtake] Latest version');
  const listed = [{ id: AMENDED.id, text: checkText(AMENDED) }];
  const affects = documentImpactPrompt('arrivals', [], false, listed, undefined);
  expect(`${affects.shared}${affects.prompt}`).toContain('[Material Contracts / Offtake] Latest version');
});

it('sends 2,000 items to the check agent each with its own headings', async () => {
  const items = Array.from({ length: 2000 }, (_, i) =>
    ({ id: `i_${i}`, text: `Point ${i}`, heads: `Section ${i % 40} / Part ${i % 7}` }));
  const messages: string[] = [];
  const agent = {
    check: async (question: { message: string }) => {
      messages.push(question.message);
      return { outcome: 'done', items: [], docs: [], unread: [], closed: [], trail: [] };
    },
  };
  await checkBatch({ agent, model: 'm', dealId: 'd1' } as never, items);
  expect(messages).toHaveLength(1);
  items.forEach((_item, i) => {
    expect(messages[0]).toContain(asRecord(`i_${i}`, `[Section ${i % 40} / Part ${i % 7}] Point ${i}`));
  });
});

it('keeps the headings of a supplied checklist item through the merged list', async () => {
  const seen: string[] = [];
  const s = setup((c: Call) => { seen.push(c.prompt); return { items: [] }; }, { d1: [doc(1, 'A.pdf')] }, {
    checklist: () => ({ broad: [{ id: 'c1', text: 'Offtake terms', section: 'Contracts', subsection: 'Offtake' }],
      product: [], sector: [] }),
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  expect(seen.join('\n')).toContain('[Contracts / Offtake] Offtake terms');
});

it('reads an item\'s party from its headings as well as its words, as the model is shown it', () => {
  const parties = '- Target: Bluefin Marine Ltd\n- Buyer: Orchid Holdings';
  const item = { text: 'Constitutional documents', heads: 'Buyer / Corporate documents' };
  expect(itemWords(item)).toBe('Buyer / Corporate documents: Constitutional documents');
  expect(itemSubjects(parties, item.text)).toEqual(['Bluefin Marine Ltd']);
  expect(itemSubjects(parties, itemWords(item))).toBeUndefined();
  expect(itemWords({ text: 'Org chart' })).toBe('Org chart');
});
