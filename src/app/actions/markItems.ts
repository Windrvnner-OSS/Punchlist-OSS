import { z } from 'zod';
import { ItemId, ItemResolution } from '../../domain/checklist';
import { QuestionId } from '../../domain/model';
import { fail, notFound, ok, rejected, type Result } from '../../domain/result';
import { defineAction } from '../action';
import { ApplyItemResolution, resolutionItem, resolutionQuestion } from '../commands/itemResolution';
import { responseSource } from '../itemStanding';
import { settled } from '../settled';
import type { State } from '../state';
import type { Store } from '../store';
import { dealField, readDeal } from './reads';

const inputSchema = z.strictObject({
  dealId: dealField,
  itemId: ItemId,
  status: z.enum(['resolved', 'not-resolved', 'clear']).describe('The resolution status, or clear to remove the mark'),
  docId: z.string().optional().describe('The ID of the document cited for a resolved mark'),
  page: z.number().optional().describe('The page cited in that document'),
  questionId: QuestionId.optional().describe('The ID of the question whose response supports a resolved mark'),
  note: z.string().optional().describe('The note supporting a resolved mark'),
  reason: z.string().optional().describe('The reason the item remains unresolved'),
});

function selectedResolution(
  input: z.infer<typeof inputSchema>, questions: State['questions'],
): Result<ItemResolution | undefined> {
  const { status, docId, page, questionId, note, reason, itemId } = input;
  const sources = [docId, questionId, note].filter((value) => value !== undefined);
  const invalid = (message: string) => fail(rejected(message, itemId));
  if (status !== 'resolved') {
    if (sources.length || page !== undefined) return invalid('Citations require a resolved mark');
    if (status === 'clear') return reason === undefined ? ok(undefined) : invalid('Clear takes no reason');
    if (!reason?.trim()) return invalid('Give a reason for marking the item not resolved');
    return ok({ status, reason });
  }
  if (reason !== undefined || sources.length !== 1) {
    return invalid('A resolved mark takes one document, response, or note');
  }
  if (page !== undefined && (docId === undefined || !Number.isSafeInteger(page) || page < 1)) {
    return invalid('Give a positive page number with a document ID');
  }
  if (docId?.trim()) return ok({ status, source: { kind: 'document', docId, ...(page !== undefined && { page }) } });
  if (questionId) {
    const question = questions[questionId];
    if (!question) return fail(notFound('Question not found', questionId));
    return ok({ status, source: responseSource(question) });
  }
  if (note?.trim()) return ok({ status, source: { kind: 'note', text: note } });
  return invalid('Give a nonblank document ID or note');
}

/** #2: Only documents the current inventory lists as present can support a new mark. */
export async function resolutionDocuments(store: Store, dealId: string): Promise<Result<Set<string>>> {
  const docs = store.services.docs;
  const list = docs.list;
  if (!list) return fail(rejected('The backend does not list documents'));
  const listed = await settled(() => list.call(docs, dealId));
  if (!listed.ok) return listed;
  return ok(new Set(listed.value.filter(({ state }) => state?.present !== false).map(({ docId }) => docId)));
}

export const MarkItems = defineAction({
  name: 'MarkItems',
  description: 'Mark a checklist item resolved or not resolved, or clear its mark',
  confirms: false,
  input: inputSchema,
  async run(store, input) {
    const { dealId, itemId } = input;
    // The deal is loaded first: a response's mark is read from the question, which is there once its deal is.
    const deal = await readDeal(store, dealId);
    if (!deal.ok) return deal;
    const mark = selectedResolution(input, store.get().questions);
    if (!mark.ok) return mark;
    const item = resolutionItem(store.get(), dealId, itemId);
    if (!item.ok) return item;
    const source = mark.value?.status === 'resolved' ? mark.value.source : undefined;
    const citation = source?.kind === 'response'
      ? resolutionQuestion(store.get(), dealId, source.questionId) : undefined;
    if (citation && !citation.ok) return citation;
    if (source?.kind === 'document') {
      const docs = await resolutionDocuments(store, dealId);
      if (!docs.ok) return docs;
      if (!docs.value.has(source.docId)) return fail(notFound('Document not found in this deal', itemId));
    }

    const question = citation?.value;
    const selection = { itemRev: item.value.rev, question: question && { id: question.id, rev: question.rev } };
    const written = await store.dispatch(ApplyItemResolution, { dealId, itemId, resolution: mark.value, selection });
    if (!written.ok) return written;
    const { opId, unchanged } = written.value;
    return ok({ ...written.value, ...(!unchanged && { undo: { command: 'undo', handle: opId } }) });
  },
});
