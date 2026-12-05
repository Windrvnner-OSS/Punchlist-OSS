import type { Question } from '../../src/domain/model';
import type { Message } from '../../src/app/state';
import type { Store } from '../../src/app/store';
import { answerText } from '../../src/app/threads';
import type { AnswerWrite } from '../../src/app/windowAnswerWrites';
import { windowApprovalFailure, windowCatalog } from '../../src/app/windowCatalog';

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
