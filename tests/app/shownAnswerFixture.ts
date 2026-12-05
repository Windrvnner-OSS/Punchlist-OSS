import type { Question } from '../../src/domain/model';
import type { Message } from '../../src/app/state';
import type { Store } from '../../src/app/store';
import { createCatalogSession, type CatalogRequest } from '../../src/app/dispatchCatalog';
import { answerText } from '../../src/app/threads';

export function shownAnswer(question: Question, _conversation: string, answer: Message): CatalogRequest {
  const { dealId, id: questionId } = question;
  return {
    name: 'UseAsResponse',
    input: { dealId, questionId, text: answerText(answer), sources: answer.sources ?? [] },
  };
}

export async function applyShownAnswer(store: Store, request: CatalogRequest) {
  const session = createCatalogSession(store, { kind: 'outside' });
  try {
    const result = await session.dispatch(request);
    return result.ok && result.value.kind === 'confirmation'
      ? await session.confirm(result.value.receipt, { kind: 'approve' }) : result;
  } finally {
    session.dispose();
  }
}
