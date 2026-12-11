import { queueConversation } from '../../src/app/conversationIntake';
import { convKey, type Scope } from '../../src/app/conversationScope';
import type { Store } from '../../src/app/store';
import type { conversationLog } from '../../src/backend/conversationLog';
import { resultValue } from '../../src/domain/result';
import type { KeptMessage } from '../../src/ports';

export async function ask(store: Store, scope: Scope, text: string) {
  const result = await queueConversation(store, { scope, text, attachments: [] }, true);
  if (result.ok) await result.value.done;
}

export async function saveTakenFollowUp(
  conversations: ReturnType<typeof conversationLog>, dealId: string, ...questions: string[]
) {
  const key = convKey({ kind: 'deal', dealId });
  const pending: KeptMessage = { id: 'reply', role: 'ai', state: 'pending', text: '', at: '2026-01-01' };
  resultValue(await conversations.save(key, [pending]));
  const replaces = conversations.savedEvent(pending)!;
  resultValue(await conversations.save(key, [{ ...pending, state: 'done', text: 'Answer', replaces }], 'jdoe', {
    dealId, taken: questions, suggestions: [],
  }));
  return conversations.followUps!().find((job) => job.key === key)!;
}
