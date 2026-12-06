import { queueConversation } from '../../src/app/conversationIntake';
import type { Scope } from '../../src/app/conversationScope';
import type { Store } from '../../src/app/store';

export async function ask(store: Store, scope: Scope, text: string) {
  const result = await queueConversation(store, { scope, text, attachments: [] }, true);
  if (result.ok) await result.value.done;
}
