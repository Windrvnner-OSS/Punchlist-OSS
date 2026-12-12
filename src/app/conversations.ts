/**
 * Conversations: a person's own working threads with the AI. Never a record: kept in
 * the person's own files in the shared folder, keyed by scope. The Store only caches them. An answer applies only
 * to the pending
 * message it was requested for, so navigating, retrying or deleting mid-flight
 * cannot misplace it.
 */
export { stopAnswer } from './chatResearch';
export { answerText } from './threads';
export { convKey, type Scope } from './conversationScope';
import { sourcePlaceKey } from '../domain/cite';

export const pageKeyFor = (dealId: string, ref: { doc: string; docId: string; loc: string }) =>
  sourcePlaceKey({ dealId, docId: ref.docId, loc: ref.loc });
