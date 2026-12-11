export type ConversationEvent = { id: string; digest: string };

/** The handle names one exact verified occurrence, even when peers share a logical message ID. */
export function conversationVersion({ id, digest }: ConversationEvent): string {
  return `${id}:${digest}`;
}
