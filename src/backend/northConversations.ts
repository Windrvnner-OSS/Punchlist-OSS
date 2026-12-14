/**
 * North stores a conversation for every `/v1/chat`, and `hidden` ones too. The one-off chats are deleted
 * (`DELETE /v1/conversations/{id}`: "the conversation, messages, files, snapshots and any other related data"), and a
 * conversation the app kept is looked up (`GET /v1/conversations/{id}`) to tell whether North still has it.
 */
import { noted } from '../ports/errorNotes';
import { redactedCause } from './requestDiagnostics';

/** what North's conversation endpoints need from the connector */
export interface ConversationCalls {
  /** the model the originating call named, so a failure note says which provider and model it came from */
  model: string;
  /** one `DELETE /v1/conversations/{id}`: no sign-in wait, no retry; a failure carries North's code and explanation */
  remove(conversation: string): Promise<void>;
  /** `GET /v1/conversations/{id}`: resolves when North has it, and fails with its status when it does not */
  find(conversation: string): Promise<unknown>;
}

/**
 * Delete the conversation North stored for a one-off call, after its answer is returned. A call that named stored
 * files is left: the app keeps those file ids and names them in later calls (src/backend/storeKeeper.ts `kept`), and
 * the delete may take them. A failure is noted with the provider and model, never thrown.
 */
export function dropOneOffConversation(
  calls: ConversationCalls, conversation: string | undefined, files?: readonly string[],
): void {
  if (!conversation || files?.length) return;
  calls.remove(conversation).catch((error: unknown) => {
    noted(redactedCause(error, [], { provider: 'north', model: calls.model }), 'deleting a one-off conversation');
  });
}

/**
 * The reference names no error code for a conversation that is gone: a chat's 404 is only "Resource not found" (it
 * could as well be a file or an agent). Get Conversation returns the conversation, and its own 404 is "Resource not
 * found": the one documented way to tell, so a 404 there is taken as gone. Any other answer, or none, leaves the
 * chat's own error to be shown.
 */
export async function conversationMissing(calls: ConversationCalls, conversation: string): Promise<boolean> {
  try {
    await calls.find(conversation);
    return false;
  } catch (error) {
    const tagged = redactedCause(error, [], { provider: 'north', model: calls.model });
    noted(tagged, 'checking whether a conversation is gone');
    return (error as { status?: number } | null)?.status === 404;
  }
}
