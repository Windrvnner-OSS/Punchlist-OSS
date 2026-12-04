import type { Question } from '../domain/model';
import type { Message } from './state';
import type { Store } from './store';
import { answerText } from './threads';
import type { AnswerWrite } from './windowAnswerWrites';
import { windowApprovalFailure, windowCatalog } from './windowCatalog';

export type { AnswerWrite } from './windowAnswerWrites';

export function shownAnswer(question: Question, conversation: string, answer: Message): AnswerWrite {
  const { dealId, id: questionId, linkedFinding, response } = question;
  return {
    name: 'UseAsResponse',
    input: {
      dealId, questionId, text: answerText(answer), sources: answer.sources ?? [],
      over: response.trim() ? response : '',
    },
    base: { conversation, answerId: answer.id, linkedFinding: linkedFinding ?? null },
  };
}

export async function applyShownAnswer(store: Store, request: AnswerWrite) {
  const report = windowApprovalFailure(store);
  const result = await windowCatalog(store).dispatch(request);
  if (!result.ok && !('reason' in result.error && result.error.reason === 'busy')) report(result.error);
  return result;
}
