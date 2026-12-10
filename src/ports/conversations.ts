import type { AnswerEnding } from '../domain/answerEnding';
import type { Source } from '../domain/model';
import type { Result } from '../domain/result';
import type { SuggestedEntry } from '../domain/suggested';
import type { Research } from './index';
import type { ModelThread } from './modelThread';

/**
 * One message of a conversation, as it is kept. An answer still waiting (`pending`) is kept only in the Store's
 * local store, so another Store shows it waiting.
 */
export interface KeptMessage {
  id: string;
  role: 'me' | 'ai';
  text: string;
  ending?: AnswerEnding;
  notes?: string;
  sources?: Source[];
  state: 'done' | 'pending' | 'failed';
  at: string;
  attached?: { doc: string; docId: string }[];
  /** what the chat agent did for this answer */
  research?: Research;
  /** the model service's conversation as this answer left it */
  thread?: ModelThread;
  model?: string;
  /** The question message this reply answers, even when timestamps tie. */
  replyTo?: string;
  /** the action offered under it */
  offer?: AnswerOffer;
}
export const ANSWER_OFFER_PAGES = ['overview', 'findings', 'checklist', 'qa'] as const;
export type AnswerOfferPage = (typeof ANSWER_OFFER_PAGES)[number];

/**
 * An action offered with an answer (#1054), once the app has checked what the model proposed
 * (app/answerOffer.ts).
 */
export type AnswerOffer =
  | { kind: 'page'; dealId: string; page: AnswerOfferPage }
  | { kind: 'unresolved'; dealId: string }
  | { kind: 'question'; text: string };
export type ConversationSaveResult = Result<void> & {
  /** The whole write committed locally, or the IDs that committed in a torn batch. */
  keptLocally?: true;
  savedMessageIds?: string[];
  /** A write threw and its local file could not be read to verify the outcome. */
  localOutcomeUnknown?: true;
};

/**
 * A person's conversations follow them between PCs. The backend uses the synced folder
 * (`conversationLog.ts`). Without this port, the Store keeps them in local storage
 * (`localConversations` in `app/threads.ts`). Each read returns the signed-in person's history.
 */
export interface ConversationStore {
  /** every conversation of the person signed in, by conversation key, oldest message first */
  load(): Promise<Result<Record<string, KeptMessage[]>>>;
  /**
   * Keep new or changed messages. The synced folder leaves out any still waiting.
   * A shared-folder refusal carries `keptLocally` when every line committed in the PC copy.
   */
  save(key: string, messages: KeptMessage[]): Promise<ConversationSaveResult>;
  /** Keep one suggestion fact. Recovery copies only missing facts and returns the current pair if skipped. */
  saveSuggested(key: string, entry: SuggestedEntry, mode?: 'copy'): Promise<ConversationSaveResult & {
    existing?: SuggestedEntry;
  }>;
  /** The signed-in person's folded suggestion facts, by conversation key. */
  loadSuggested(): Promise<Result<Record<string, SuggestedEntry[]>>>;
  /** another PC added to the person's conversations; returns a function that stops listening */
  watch?(onChange: () => void): () => void;
}
