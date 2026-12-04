import { z } from 'zod';
import { FindingId, Source } from '../domain/model';
import { fail, notFound, rejected } from '../domain/result';
import { useAsResponseInput } from './commands/questions';
import { dealIdOf, scopeOfKey, scopeValid } from './conversationScope';
import { viewEqual } from './hostView';
import type { State } from './state';
import { finishedAnswer } from './suggestedQuestion';
import { answerText } from './threads';

export const windowAnswerWrite = z.strictObject({
  name: z.literal('UseAsResponse'),
  input: useAsResponseInput.extend({ sources: z.array(Source.strict()), over: z.string() }).strict(),
  base: z.strictObject({ conversation: z.string(), answerId: z.string(), linkedFinding: FindingId.nullable() }),
});

export type AnswerWrite = z.output<typeof windowAnswerWrite>;

export function checkShownAnswer(state: State, { base, input }: AnswerWrite) {
  const scope = scopeOfKey(base.conversation);
  if (!scope || dealIdOf(scope) !== input.dealId || scopeValid(state, scope) !== true) {
    return fail(notFound('Conversation not found'));
  }
  const question = state.questions[input.questionId];
  if (question?.dealId !== input.dealId) return fail(notFound('Question not found', input.questionId));
  if ((question.linkedFinding ?? null) !== base.linkedFinding) {
    return fail(rejected('The question’s finding changed'));
  }
  if (question.linkedFinding && state.findings[question.linkedFinding]?.dealId !== input.dealId) {
    return fail(notFound('Finding not found', question.linkedFinding));
  }
  const current = finishedAnswer(state, base.conversation, base.answerId);
  if (!current || answerText(current) !== input.text || !viewEqual(current.sources ?? [], input.sources)) {
    return fail(rejected('The answer changed'));
  }
}
