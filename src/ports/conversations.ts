import type { ConversationEvent } from '../domain/conversationEvent';
import type { AnswerEnding } from '../domain/answerEnding';
import type { Source } from '../domain/model';
import type { Result } from '../domain/result';
import type { SuggestedEntry } from '../domain/suggested';
import type { Research } from './index';
import type { ModelThread } from './modelThread';

export type { ConversationEvent } from '../domain/conversationEvent';

export interface KeptMessage {
  /** Exact occurrence returned by replay. An edit sends this occurrence back as its predecessor. */
  event?: ConversationEvent;
  /** An explicit predecessor. A pending AI replacement starts a new run even when its content is unchanged. */
  replaces?: ConversationEvent;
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
  /** The exact transcript and prompt used to build the retained model thread. */
  contextEvents?: ConversationEvent[];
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
/**
 * A person's conversations follow them between PCs. The backend uses the synced folder
 * (`conversationLog.ts`). Without this port, the Store keeps them in local storage
 * (`localConversations` in `app/threads.ts`). Each read returns the signed-in person's history.
 */
export type ConversationDelivery = {
  pending: { id: string; cause?: string }[];
  incomplete: boolean;
  causes?: string[];
};

export type ConversationHistory = {
  message: KeptMessage;
  event: ConversationEvent;
  supersededBy: ConversationEvent[];
};

export type ConversationFollowUpInput = {
  dealId: string;
  taken: string[];
  suggestions: { id: string; text: string }[];
};
export type ConversationFollowUp = {
  id: string;
  key: string;
  message: KeptMessage;
  input: ConversationFollowUpInput;
  replaces: ConversationEvent;
};

export type FollowUpOutcome = { kind: 'applied' } | { kind: 'refused'; cause: unknown };
export type FollowUpStatus =
  | { kind: 'done' }
  | { kind: 'ready'; cause?: string }
  | { kind: 'held'; cause: string };

/**
 * A saved entry the app could not read and keeps untouched. `key` names the chat and `slot` the entry in its list;
 * both are absent when the whole saved root is damaged. The entry's content is never part of this.
 */
export type ConversationDamage = {
  saved: 'messages' | 'suggestions';
  key?: string;
  slot?: number;
  reason: string;
};

type ConversationThreads = Record<string, KeptMessage[]>;
type ConversationSuggestions = Record<string, SuggestedEntry[]>;

export interface ConversationStore {
  followUps?(): ConversationFollowUp[];
  followUpStatus?(id: string, effect: 'taken' | 'suggestions'): FollowUpStatus;
  dispatchFollowUp?(
    id: string, effect: 'taken' | 'suggestions', run: () => Promise<FollowUpOutcome>, ready: () => boolean,
  ): Promise<boolean>;
  history?(key: string, refresh?: boolean): Promise<Result<ConversationHistory[]>>;
  delivery?(): ConversationDelivery;
  /** What the saved conversations hold that could not be read, kept as saved. */
  damage?(): ConversationDamage[];
  checkDelivery?(): Promise<Result<ConversationDelivery>>;
  /** every conversation of the person signed in, by conversation key, oldest message first */
  load(): Promise<Result<ConversationThreads>>;
  /** Read both projections in one poll so they share the same delivery status. */
  loadSnapshot?(): Promise<Result<{ threads: ConversationThreads; suggestions: ConversationSuggestions }>>;
  /**
   * Keep new or changed messages, including pending replies. An answer may finish under its original account.
   * A shared-folder refusal carries `keptLocally` when every line committed in the PC copy.
   */
  committedThread?(key: string): KeptMessage[] | undefined;
  savedEvent?(message: KeptMessage): ConversationEvent | undefined;
  save(key: string, messages: KeptMessage[], person?: string, followUp?: ConversationFollowUpInput):
    Promise<Result<void> & { keptLocally?: true }>;
  /** Keep one suggestion fact. Recovery copies only missing facts and returns the current pair if skipped. */
  saveSuggested(key: string, entry: SuggestedEntry, mode?: 'copy'): Promise<Result<void> & {
    keptLocally?: true;
    existing?: SuggestedEntry;
  }>;
  /** The signed-in person's folded suggestion facts, by conversation key. */
  loadSuggested(): Promise<Result<ConversationSuggestions>>;
  /** another PC added to the person's conversations; returns a function that stops listening */
  watch?(onChange: () => void): () => void;
}
