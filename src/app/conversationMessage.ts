import { conversationVersion, type ConversationEvent } from '../domain/conversationEvent';
import type { Message } from './state';
import type { Store } from './store';
import type { AppliedAgentMemory } from './agentMemory';

export type MessageTarget = { id: string; version?: string };
export type ReplySelection = { target: MessageTarget; snapshot?: Message } & AppliedAgentMemory;

export function messageTarget(message: Message, event = message.event): MessageTarget {
  return event ? { id: message.id, version: conversationVersion(event) } : { id: message.id };
}

export function targetIn(store: Store, message: Message): MessageTarget {
  return messageTarget(message, store.services.conversations?.savedEvent?.(message));
}

export function targetKey(target: MessageTarget) {
  return target.version ?? target.id;
}

/** Only unversioned messages can be identified by logical ID after a target is captured. */
export function selectMessage(
  messages: readonly Message[] | undefined, target: MessageTarget,
  eventOf: (message: Message) => ConversationEvent | undefined = (message) => message.event,
  accepts: (message: Message) => boolean = () => true,
) {
  return messages?.find((message) =>
    message.id === target.id && messageTarget(message, eventOf(message)).version === target.version
    && accepts(message));
}

export function selectIn(store: Store, key: string, target: MessageTarget) {
  return selectMessage(store.get().threads[key], target, store.services.conversations?.savedEvent);
}
