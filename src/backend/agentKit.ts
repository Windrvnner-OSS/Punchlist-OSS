/** What the chat agent (agent.ts) is given: the AI runners it works through, its options and the question. */
import type { ReplySchema } from './replySchema';
import { control } from '../control';
import type { Preparation } from './presentSources';
import type { Result } from '../domain/result';
import type { ChatSummary, ModelThread, ResearchStep } from '../ports';
import type { Deal, Source } from '../domain/model';
import type { ComparisonBacking } from './families';
import type { DocRecord } from './documents';
import type { ListedRef } from './recordIds';
import type { Earlier, ToolResult, ToolSpec } from './service';
import type { QaRecord } from './qaRow';
import type { ChangeShare } from './limits';
import type { TreeKit } from './agentTreeKit';
import type { CitationCheck } from './quoteCheck';
import type { meaningRecords } from './meaningRecords';
import type { recordWordCounts } from './recordSearch';
import type { SendBack } from './reportTypes';
import type { MemorySource } from './memoryDirectory';
import type { WorkbookPage } from './modelWorkbook';
import type { PageRange } from './pdfSections';
import type { SheetPreviewOptions } from '../ports/sheetRead';

/** a document a model was given, cited by its id (recordIds.ts `docHandle`, #1162) */
export interface Sent {
  dealId: string;
  rec: DocRecord;
  workbook?: WorkbookPage;
  /** #49: only these pages of a PDF are sent, because the service refused the whole as too long */
  section?: PageRange;
  reportBacking?: ComparisonBacking;
}
/** Prepare the ranges for a one-shot workbook attachment. */
export type WorkbookProjection = (doc: Sent) => Promise<Result<WorkbookPage>>;
/** A document of a deal, before it is given to a model. */
export interface DealDoc { dealId: string; rec: DocRecord }
export interface ChatDocumentRanking {
  rows: DealDoc[];
  filtered?: number;
  meaning: { ranked: number; unembedded: number } | null;
}
/** a citation as a model writes it */
export interface Cited {
  doc?: unknown;
  document?: unknown;
  page?: unknown;
  cell?: unknown;
  sheet?: unknown;
  quote?: unknown;
}
/** Fitted display text and the original positions of citations that could not be placed. */
export interface FittedAnswer {
  text: string;
  sources: Source[];
  unplaced?: number[];
  sourceRefs?: ReadonlyMap<number, number>;
  invalid: number[];
  missing?: string[];
}
export type FitOptions = { withDeal?: boolean; once?: boolean; keepInvalid?: boolean };
export type FitAnswer = (
  text: string, cited: Cited[] | undefined, sent: Sent[], options?: FitOptions,
) => FittedAnswer;

/**
 * Whether a reply, as its text, is one its caller cannot use however it reads, such as one naming a question id it was
 * not shown: a failed reply, asked again as an empty one is (retry.ts; #1105). A text is the reason it cannot be used
 * (the ids it named without being given them), which the next try's prompt carries (#1665); true says none.
 */
export type Unusable = (
  text: string, reply?: Record<string, unknown> | null,
) => boolean | string | Promise<boolean | string>;
export type Ask = {
  kind: string; model: string; system?: string; prompt: string; files?: string[];
  preparation?: Preparation; unusable?: Unusable;
  /** the JSON Schema of the reply, sent in the provider's structured-output field (replySchema.ts) */
  schema?: ReplySchema;
  /** where a read that gave no reply puts why, as an error with the model that gave it */
  why?: { error?: Error };
};
/** one turn of a kept conversation, as `talk` takes it */
export type TalkAsk = Ask & {
  conversation?: string;
  tools?: ToolSpec[];
  results?: ToolResult[];
  tried?: number;
  /** why the last try of this turn failed, told to the first try of its new conversation (#1665) */
  reason?: string;
  alreadyMissing?: ReadonlySet<string>;
  earlier?: Earlier;
  compactAt?: number;
};
/** what a turn of a kept conversation gives back */
export type Talked = {
  reply: Record<string, unknown> | null; conversation: string; tokens?: number; extraTokens?: number; calls?: string[];
  /** why `reply` is null: the model's reply, refused or not JSON */
  unread?: Error;
  /** the service summarized the conversation's earlier content: what was attached before is no longer held */
  compacted?: true;
};
/** the documents in a folder a person named, as `folder` finds them; `asked` is the name it was found by (#1678) */
export type FolderFound = { folders: string[]; docs: DealDoc[]; near: string[]; asked?: string };
/** what the search helper read: its reply and the documents it gave the model */
export type Looked = Result<{ reply: Record<string, unknown>; sent: Sent[]; comparisonNotices?: string[] }>;
type FindingRecord = { id: string; title: string; body: string[]; status: string };
/** a question of the Q&A log as the store holds it (qaRow.ts) */
export type QuestionRecord = QaRecord;

/** what the agent needs of the AI runners (ai.ts), which make it */
export interface AgentKit {
  models(): Promise<{ fast: string }>;
  memoryTopics?(dealId: string): Promise<Deal['memory']>;
  inputLimit?(model: string): number;
  summaryTier?(): Promise<{ model: string; limit: number }>;
  inlineTextBytes?(files: readonly string[]): number;
  /**
   * ask and read one JSON object, repairing it once if need be; null when it cannot be read. Throws when the service
   * fails.
   */
  askJson(
    input: Ask, keys: string[], shape: string, citations?: CitationCheck, complete?: SendBack['complete'],
  ): Promise<Record<string, unknown> | null>;
  records(dealId: string): DocRecord[];
  shut?(dealId: string, docIds: string[]): ReadonlyMap<string, string>;
  rejectedJournalLines?(dealId: string): number;
  explicitEvidence(dealId: string, ids: string[]): Promise<{
    available: DocRecord[]; missing: { docId: string; name: string; reason?: string }[];
  }>;
  /**
   * the documents in the folder a person named, in the order to read them for `what`; `near` are folders that are
   * there, when none answers to the name
   */
  folder(deals: string[], said: string, what: string): Promise<FolderFound>;
  /**
   * The chat's document ranking before batching, with full-query meaning coverage when enabled.
   */
  ranking(deals: string[], query: string): Promise<Result<ChatDocumentRanking>>;
  /** the search helper's reading of one page of that ranking, on the service, as it is: no pick, one round */
  readPage(deals: string[], model: string, ask: string, docs: DealDoc[]): Promise<Looked>;
  /**
   * Optional: the deal's documents as the check agent's tree tools see them (agentTreeKit.ts): what this person may
   * open, with summaries and draft families, and a search of them that asks no model
   */
  tree?(dealId: string): TreeKit;
  /** the words of a text as a search compares them; with `dealId`, the deal's short names given their long form too */
  words(text: string): Set<string>;
  /**
   * put documents in the store and list them for a prompt, each by its id (`spansDeals`: with its deal), a draft's
   * tracked changes as `share` leaves them (#1381); `got` are those really there. Use `retryRef` to name a clean
   * draft that was not attached: its path, and its handle when the displayed path is shared (#1685).
   */
  prepareWorkbook?(
    doc: DealDoc, options?: SheetPreviewOptions,
  ): Promise<Result<WorkbookPage>>;
  send(
    sent: Sent[], spansDeals: boolean, share: ChangeShare, retryRef: (doc: DealDoc) => ListedRef, model: string,
    chatEvidence?: boolean, projectWorkbook?: WorkbookProjection,
  ):
    Promise<{ files: string[]; preparation?: Preparation; listing: string; got: Sent[];
      listedHandles?: string[]; comparisonNotices?: string[] }>;
  /** keep the citations that can be stood behind, renumbering the markers in the text */
  fit(
    text: string,
    cited: Cited[] | undefined,
    sent: Sent[],
    options?: FitOptions,
  ): Promise<FittedAnswer>;
  /** a document's path from its deal's folder, as prompts show it */
  where(rec: DocRecord, dealId: string): string;
  /** each blackline of a deal, by id, with its clean draft: a blackline is read with its clean draft */
  cleanDrafts?(dealId: string): Map<string, DocRecord>;
  /** null when the deal's records cannot be read just now: the agent is told so, never that the deal has none */
  findings(dealId: string): Promise<FindingRecord[] | null>;
  /** Local record meaning search, absent when no meaning engine is configured. */
  recordMeaning?: ReturnType<typeof meaningRecords>;
  /** Only the Q&A search tool may be used for the filtered gap check. */
  gapSearch?: boolean;
  /** Non-chat consumers require a completed search answer. */
  requireSearchAnswer?: boolean;
  recordWords?: ReturnType<typeof recordWordCounts>;
  questions(dealId: string): Promise<QuestionRecord[] | null>;
  dealName(dealId: string): Promise<string>;
  /**
   * the deal's catch-up: two short paragraphs on what matters most in its open findings (ai.ts dealBrief), in plain
   * words with no finding links; none when it has no open findings
   */
  brief(dealId: string): Promise<Result<string[]>>;
  /**
   * Optional: one turn of a conversation the model service keeps, read as askJson reads a reply and repaired once in
   * the same conversation; `conversation` left out starts a new one. Throws with `code: 'gone'` when the service no
   * longer has it.
   */
  talk?(input: TalkAsk, keys: string[], shape: string): Promise<Talked>;
  /** Optional: the run has finished with a conversation `talk` began, so the service can drop it (#2275). */
  release?(conversation: string): void;
  /** how to call tools for this model; a turn with tools or results the model refuses throws with `code: 'tools'` */
  toolMode?(model: string): ToolMode;
  /**
   * the model refused a way of calling tools: it is called the next way down from now on; `sure` false: only if it
   * happens again
   */
  steppedDown?(model: string, to: ToolMode, sure?: boolean): void;
  /**
   * how many times a failed call may be asked again (decisions: Retries): 0 when retries are off
   */
  retries?(): number;
  /** the service compacts a long conversation itself, so a new conversation is sent the earlier chat as messages */
  serverCompaction?: boolean;
  /** the rules every answer keeps: citations, no ids, plain math */
  rules: string;
  now(): number;
}
/** how the chat agent calls its tools: the JSON block in the reply, or tool calls and tool results */
export type ToolMode = 'inline' | 'native';
export interface AgentOptions {
  /** about how many turns the main session takes before it is asked to answer with what it has (25) */
  turns?: number;
  /** most documents attached in one read, and in one batch of a folder review (8) */
  width?: number;
  /** a folder of more documents than this is read only once the person has agreed (200) */
  folderDocs?: number;
  /** findings or questions one search of them gives a page (control.limits.searchPage: 25) */
  searchPage?: number;
  /**
   * tokens at which a kept conversation is compacted (control.limits.compactAt: 125k), or that for each model, so that
   * a conversation never outgrows what one call may send
   */
  compactAt?: number | ((model: string) => number);
}
/**
 * The limits both the chat loop and the check loop run under: what the caller gave, else the control file's (#2275).
 * The chat adds its own `folderDocs` to them.
 */
export function agentLimits(opts: Omit<AgentOptions, 'folderDocs'>) {
  return {
    turns: Math.max(1, opts.turns ?? control.limits.chatTurns),
    width: Math.max(1, opts.width ?? control.limits.docsPerCall),
    searchPage: Math.max(1, opts.searchPage ?? control.limits.searchPage),
    compactAt: (model: string) => (typeof opts.compactAt === 'function'
      ? opts.compactAt(model) : opts.compactAt ?? control.limits.compactAt),
  };
}
/**
 * `history` is the conversation's last messages as text, for a service that keeps no conversation; `earlier` all of
 * its finished messages, for one that does; `thread` the
 * service's conversation as the last answer left it
 */
export interface AgentQuestion {
  deals: string[];
  withDeal: boolean;
  model: string;
  message: string;
  about: string;
  history: string;
  must: Record<string, string[]>;
  mustNames?: Record<string, string>;
  runId?: string;
  thread?: ModelThread;
  earlier?: Earlier;
  /** the checkpoint kept by an earlier answer: the messages before `upTo` as a summary */
  summary?: ChatSummary;
  /** the person's message being answered, where a summary of the whole earlier chat is kept up to */
  asked?: string;
  /** the conversation this question is in, as the caller names it: what a folder read carries on in */
  conversation?: string;
  /**
   * Given only in a deal's own conversation: what the person wrote there, this message last. The add_questions tool is
   * offered then, and takes a text only if it is exactly in one of these (domain/pastedQuestions.ts).
   */
  pasted?: string[];
  /** The topics available to this run, grouped by deal for all-deals chat. */
  memory?: MemorySource;
}
/** an answer being worked on: its steps so far, when it started, and whether the person has stopped it */
export type Run = { steps: ResearchStep[]; t0: number; stopped: boolean; toolStop: AbortController };
/** the error code a service or the agent's own tools threw with, if any */
export const codeOf = (error: unknown) => (error as { code?: string })?.code;
