import { z } from 'zod';
import { DealId, QuestionId } from '../domain/model';
import { isDraftStale } from '../domain/transitions';
import { fail, notFound, ok, rejected } from '../domain/result';
import { changedElsewhere, isChangedElsewhere } from './changedElsewhere';
import { AcceptDraft } from './commands/drafts';
import { responseText, SetResponse } from './commands/questions';
import {
  acknowledgedDraftBase, checkDraftBase, draftAcceptanceBase, type DraftAcceptanceBase,
} from './draftAcceptanceBase';
import { saveThenAcceptDraft } from './draftWriteSequence';
import type { Store } from './store';
import { windowWriteAdmission } from './windowWriteAdmission';

export const windowAcceptDraft = z.strictObject({
  name: z.literal('AcceptDraft'),
  input: z.strictObject({
    dealId: DealId,
    questionId: QuestionId,
    replacement: z.strictObject({ typed: z.string(), over: z.string() }).optional(),
  }),
  base: draftAcceptanceBase,
});

export type WindowDraftRefusal = {
  kind: 'draftAcceptanceRefused';
  refusal: 'responseChanged' | 'textNotSaved' | 'refused';
  message: string;
};

function refusal(refusal: WindowDraftRefusal['refusal'], message: string) {
  return ok<WindowDraftRefusal>({ kind: 'draftAcceptanceRefused', refusal, message });
}

export async function dispatchWindowDraftAcceptance(
  store: Store, request: z.output<typeof windowAcceptDraft>, live: () => boolean,
) {
  const { base, input: { replacement, ...target } } = request;
  const actor = store.get().user?.name;
  const session = windowWriteAdmission(store, live);
  const admit = (expected: DraftAcceptanceBase) => {
    const refused = session();
    if (refused) return refused;
    const state = store.get();
    const question = state.questions[target.questionId];
    if (question?.dealId !== target.dealId) return fail(notFound('Question not found', target.questionId));
    const changed = checkDraftBase(state, target.questionId, expected, actor);
    if (changed) return fail(changed);
    if (question.draft?.status !== 'found' || isDraftStale(question)) {
      return fail(rejected('There is no current draft to take'));
    }
    const linked = expected.linkedFinding;
    if (linked && state.findings[linked]?.dealId !== target.dealId) return fail(notFound('Finding not found', linked));
  };
  const initial = admit(base);
  if (initial && !initial.ok) {
    return refusal(isChangedElsewhere(initial.error) ? 'responseChanged' : 'refused', initial.error.message);
  }
  if (replacement && replacement.over !== base.response) return refusal('responseChanged', '');
  const text = replacement ? responseText(replacement.typed) : base.response;
  let savedText = false;
  const result = await saveThenAcceptDraft({
    save: replacement && text !== base.response ? () => store.dispatch(SetResponse, { ...target, response: text }, {
      quiet: true, over: replacement.over, admit: () => admit(base),
    }) : undefined,
    accept(saved) {
      savedText = !!saved && !saved.unchanged;
      const expected = savedText ? acknowledgedDraftBase(store.get(), target.questionId, base, saved?.opId, text)
        : base;
      if (!expected) return Promise.resolve(fail(changedElsewhere('conflict')));
      return store.dispatch(AcceptDraft, { ...target, replace: !!replacement, over: expected.response }, {
        quiet: !!replacement, quietRefusal: () => true, admit: () => admit(expected),
      });
    },
  }, (failure) => ({ ...failure, saveFailed: true }));
  if (result.ok) return ok({ kind: 'command' as const, ...result.value });
  if (savedText) return refusal('refused', `Your text was saved. The draft wasn’t used. ${result.error.message}`);
  if (isChangedElsewhere(result.error)) return refusal('responseChanged', result.error.message);
  if ('saveFailed' in result) return refusal('textNotSaved', result.error.message);
  return refusal('refused', result.error.message);
}
