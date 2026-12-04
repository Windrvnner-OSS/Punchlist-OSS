import { z } from 'zod';
import { answerText } from './conversationAnswer';
import type { Message, State } from './state';
import type { Store } from './store';
import { windowCatalog } from './windowCatalog';

const verdict = z.object({ verdict: z.enum(['yes', 'partly', 'no']), why: z.string() });

// #1739: CheckAnswer supplies the model verdict. The answer card keeps it for this session.
export async function askVerdict(store: Store, dealId: string, questionId: string, message: Message) {
  const question = store.get().questions[questionId];
  const key = `${message.id}|${questionId}`;
  if (!store.services.ai.addresses || question?.dealId !== dealId || store.get().ui.verdicts[key] === 'asking') return;
  const set = (value: State['ui']['verdicts'][string]) => {
    store.ui((ui) => ({ verdicts: { ...ui.verdicts, [key]: value } }));
  };
  set('asking');
  const result = await windowCatalog(store).dispatch({
    name: 'CheckAnswer', input: { dealId, question: question.text, answer: answerText(message) },
  });
  const checked = verdict.safeParse(result.ok && result.value.kind === 'action' ? result.value.data : undefined);
  set(checked.success ? checked.data : 'failed');
}
