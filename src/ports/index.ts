/**
 * Ports: the seams between the application and the outside world. The demo
 * uses test adapters and the production Node backend
 * adapters for the same interfaces. Nothing above this file knows which is
 * in use. Every method returns a Result rather than throwing.
 */
import type { AnswerEnding } from '../domain/answerEnding';
import type { IndexProgress } from './indexProgress';
import type { SheetPreviewOptions, SheetReadResult } from './sheetRead';
import type { MeaningIndexStatus } from '../domain/meaningSearch';
import type { Failure, Result } from '../domain/result';
import type { ConversationStore } from './conversations';
import type { RecordKind, Source, Folder, AuditEntry } from '../domain/model';
import type { SheetReadOptions } from '../domain/sheets';
import type { QaLogFiles } from './qaLogs';
import type { FailureLog } from './failures';
import type { LocalStore } from './local';
import type { FileSystem } from './files';
import type { UsageEntry, UsageFilter } from './usage';
import type { ModelThread } from './modelThread';
import type { Seen, Transaction } from './transactions';
import type { Loaded } from './loaded';
export type { ConversationStore, KeptMessage } from './conversations';
export type { QaLogFiles } from './qaLogs';
export type { FailureLine, FailureLog } from './failures';
export type { Delete, Seen, Transaction, Version, Write } from './transactions';
export type { Loaded } from './loaded';

/** What a backend that shares records between PCs can say about the others. */
export interface SyncState {
  /** this PC, as the others see it */
  self: { id: string; label: string; /** something the person must know about this PC, said on every page until it clears: a copied install, say */ note?: string };
  /** every other PC whose changes this one has read; `lastChangeAt` is the time of the newest change of theirs that has arrived */
  peers: { id: string; label: string; by: string; lastChangeAt: string | null }[];
  /**
   * Changes from other PCs that have arrived but are held back, because they were built on a change from `pc` that has
   * not arrived yet; they are taken in the moment it does. Nothing is blocked meanwhile. `label` is that PC's name, null when
   * nothing of its has arrived; `from` names the PCs that made the held changes; `since`: when the newest of them was made (the change it waits on is older still).
   */
  waiting: { pc: string; label: string | null; from: string[]; changes: number; since: string; /** the deals the held changes are about */ deals: string[] }[];
  /** since when this PC's files have been out of touch with the shared folder (OneDrive not running, the folder out of reach); absent while in touch */
  outOfTouchSince?: string;
  /** every record, in any deal, that has versions nobody has chosen between. Each is marked where it is shown once its deal is open. */
  clashes?: { dealId: string; kind: import('../domain/model').ClashKind; id: string }[];
  /**
   * Deals another PC deleted while this PC had changes to them that the deleting PC had not seen, until `recover` has
   * kept them: `name` is the deal's name here, `by` and `from` who deleted it and on which PC, `at` when, `changes` how many
   * of this PC's changes it had not seen.
   */
  unseen?: { dealId: string; name: string; by: string; from: string; at: string; changes: number }[];
}

/** What `recover` made: the copy's deal id, and each record's id in it by its id in the deleted deal. */
export interface Recovered { dealId: string; ids: Record<string, string> }

export interface Repository {
  get(kind: RecordKind, id: string): Promise<Result<Loaded | null>>;
  /** every record of a kind, optionally limited to one deal's index */
  list(kind: RecordKind, dealId?: string): Promise<Result<Loaded[]>>;
  /** all-or-nothing; rejects with conflict/storageFull/unreachable */
  transaction(tx: Transaction): Promise<Result<Record<string, number> /* id → new rev */>>;
  audit(recordId: string): Promise<Result<AuditEntry[]>>;
  /** fires when another tab or user changed a record; `{kind: 'sync'}` when what sync() reports has changed */
  watch(onChange: (change: { kind: RecordKind | 'sync'; id: string }) => void): () => void;
  /** Optional: only a backend that shares records between PCs has anything to report. Asking also means "look again now". */
  sync?(): Promise<Result<SyncState>>;
  /**
   * Optional, with `sync`. Keep a deal listed in `SyncState.unseen` as a new deal named `name`, in `person`'s list, holding
   * everything this PC had of it. Done once: asked again, it gives the copy already made.
   */
  recover?(dealId: string, o: { name: string; person: string }): Promise<Result<Recovered>>;
  /** what this PC has taken in of every PC's changes, now: taken when a person begins deleting a deal, and given with the delete */
  seen?(dealId?: string): Promise<Result<Seen>>;
  /** #1739: Verify that this install has no new work on the deal since the deletion observation. */
  checkLocalSeen?(dealId: string, seen: Seen): Promise<Result<void>>;
}

/** a point `AiService.phrase` puts as a question: a checklist gap or an open finding, by its record id (#1162) */
export type PhraseItem = { kind: 'gap' | 'finding'; id: string; what: string; need: string };

export type RankedDocuments = { items: RankedDocument[]; meaningIndex: MeaningIndexStatus };
type RankedDocument = { docId: string; name: string; folder: string; rank: number };

export type KeyInformationResult = {
  sent: number;
  parties: { role: string; name: string; sources: Source[]; reason?: string }[];
  details: string;
};

export type DraftReply = { status: 'found' | 'none'; text: string; quotation?: string; sources: Source[] };

/** Unanswered rows with the same diagnostics a complete refusal would return. */
export type ReviewMiss = (
  | Omit<Extract<Failure, { kind: 'failed' }>, 'message'>
  | Omit<Extract<Failure, { kind: 'unreachable' }>, 'message'>
) & { at: number[] };

export interface AiService {
  usageLog(filter?: UsageFilter): Promise<UsageEntry[]>;
  /** One deal's document ranking before chat batching, with one-based positions and index coverage. */
  rankDocuments?(dealId: string, query: string): Promise<Result<RankedDocuments>>;

  /**
   * `read`, where the backend gives it, is how many documents the answer was read from, out of how many the deal (or deals) hold.
   * `research`, where the backend gives it, is what it did to find the answer (the chat agent's steps), shown above the answer.
   * `runId` names this answer while it is being worked on, so that `research` can be asked how far it has got.
   */
  /** `dealIds`: asked across deals, only these (the person's own deals); every deal in the shared folder when left out */
  /** `thread`: the conversation the model service keeps for this chat, from the last answer; the answer gives back the one to keep next */
  answer(input: {
    dealId?: string;
    dealIds?: string[];
    /** asked on Home: where the person's own attached files are kept (ownFilesId) */
    files?: string;
    findingId?: string;
    questionId?: string;
    message: string;
    history: { role: 'me' | 'ai'; text: string }[];
    model: string;
    attachments?: DocumentRef[];
    runId?: string;
    thread?: ModelThread;
    /** the conversation, as the caller names it: a folder read carries on within it */
    conversation?: string;
  }): Promise<Result<{
    text: string;
    ending?: AnswerEnding;
    notes?: string;
    sources: Source[];
    read?: { docs: number; of: number };
    research?: Research;
    thread?: ModelThread;
    /** an action the model proposes, unchecked (app/answerOffer.ts) */
    offer?: unknown;
    /**
     * The questions the model took from what the person pasted, each exactly as they wrote it, in a deal's own
     * conversation (domain/pastedQuestions.ts): the app adds them to the Q&A log once the answer is good.
     */
    questions?: string[];
  }>>;
  /**
   * Optional. The steps an answer still being worked on has taken so far (the `runId` it was asked with), for the
   * "Researching" view; null when no answer by that name is being worked on. Read-only and cheap: no model call.
   */
  research?(runId: string): Promise<Result<Research | null>>;
  /**
   * Optional. The person stops an answer still being worked on (the `runId` it was asked with): nothing new is started,
   * and the answer comes back at once from what was found so far. False when no answer by that name is being worked on.
   */
  stop?(runId: string): Promise<Result<boolean>>;
  /** Propose deal parties and details from indexed documents, retaining parties that could not be cited. */
  keyInformation?(dealId: string): Promise<Result<KeyInformationResult>>;
  draft(input: { dealId: string; questionId: string; questionText: string }): Promise<Result<DraftReply>>;
  reassess(input: { dealId: string; findingId: string }): Promise<Result<{ body: string[]; sources: Source[] }>>;
  /** Two short paragraphs on a deal's findings. A phrase may be marked {phrase|findingId} to link it. */
  dealBrief(dealId: string): Promise<Result<{ paragraphs: string[] }>>;
  /** Checklist items with no document behind them. */
  gaps(dealId: string): Promise<Result<{ title: string }[]>>;
  /**
   * Optional. The deal memo's model-written parts: a short summary of facts (a memo without one fails), and a rating
   * of each open finding, by id, against the control file's definitions. A rating holds until the finding's words
   * change. An open finding the model could not rate is left out, and the memo lists it unrated.
   */
  memo?(dealId: string): Promise<Result<{ summary: string[]; ratings: Record<string, import('../domain/memo').Rating>; /** the open findings grouped into risks, the key ones written up (domain/memo `RiskGroup`); absent from a service that does not group them */ risks?: import('../domain/memo').RiskGroup[] }>>;
  /**
   * Optional. Whether an answer from a conversation addresses a question on the deal, asked only when a
   * person requests a check on a suggested open question. The backend judges from the two texts, with no documents,
   * and chooses the model. Only a verdict for the person to read, `why` in one short sentence: it changes nothing.
   */
  addresses?(input: { dealId: string; question: string; answer: string }): Promise<Result<{ verdict: 'yes' | 'partly' | 'no'; why: string }>>;
  /**
   * Optional. Which of a deal's open questions, if any, an answer from a conversation addresses: their ids, none
   * when it addresses none. Asked once an answer finishes, for the suggested open question card (#1120). The backend
   * shows the questions to the model by their ids, in calls sized to the model's input limit, and keeps what every call
   * named. Only a proposal.
   */
  suggestQuestion?(input: {
    dealId: string; answer: string; questions: { id: string; text: string }[];
  }): Promise<Result<string[]>>;
  /** Search eligible questions and propose one permanent id, or null if none clearly asks the same thing. */
  askedAlready?(input: {
    dealId: string; point: string; questions: readonly { id: string; text: string }[];
  }): Promise<Result<string | null>>;
  /**
   * Optional. Given the top of each sheet of a spreadsheet, propose where the Q&A table is: which sheet, which row holds the
   * headings, and which heading is which field (by the heading's own text). It is a proposal only: the app checks it against
   * the file, reports it in the import preview, and the person can change every part before importing.
   *
   * The backend decides how to ask: from `sheets` (the top rows as text, which keeps exact row numbers), or by uploading
   * `bytes` the way other documents are. No model is named: this is a small job for the backend's cheapest model.
   */
  layout?(input: { fileName: string; bytes: Uint8Array; sheets: SheetPreview[]; fields: string[] }): Promise<Result<{ sheet: string; headerRow: number; fields: Record<string, string> }>>;
  /**
   * Optional. Clearer wording for checklist items that are unclear, as a checklist is brought in. `at` is the item's
   * place in `items`; an item that reads well is left out. Proposals only: each is shown beside its wording and used
   * only if a person checks it. No model is named: this is the fast model's job.
   */
  reword?(input: { items: string[] }): Promise<Result<{ at: number; text: string }[]>>;
  /**
   * Optional. Which of the firm's `workstreams` each checklist item belongs to, as a checklist is brought in. `at` is
   * the item's place in `items`, and `workstream` a name from the list in its own spelling; an item the model could not
   * place is left out. No model is named: this is the fast model's job.
   */
  matchWorkstreams?(input: {
    items: { text: string; section?: string; subsection?: string }[]; workstreams: readonly string[];
  }): Promise<Result<{
    matches: { at: number; workstream: string }[];
    /** the places of the items no reply answered, and why; the call fails when none was answered */
    missed?: ReviewMiss;
  }>>;
  /**
   * Optional. What each line of a list is, as a firm's list is brought in, read whole in one call: a section or
   * subsection heading, an item, the rest of the item above it, a table's heading row, or not an item; and for a table,
   * the columns that hold the item, section and subsection. Each line is given to the model by a handle (such as
   * `L12`), numbered from 1, and answered by handle. The read is made in halves when the service refuses the list as
   * too long or cuts the reply off. `thorough` asks the thorough model, when the standard model's reading left lines
   * unplaced. Proposals only: the app words every item as its line and accounts for every line (domain/listRead).
   */
  readList?(input: { lines: string[]; thorough?: boolean }): Promise<Result<import('../domain/listRead').ListReply>>;
  /**
   * Optional. Questions for the counterparty, one for each thing `items` lists as unresolved on a deal: a checklist item
   * with no document that settles it (`need` says what would), or an open finding (`what` is its title, `need` its next
   * step). Each question asks plainly for what would settle it, in the deal team's voice. A reply cut off or
   * missing items is asked for again in smaller parts; an item that gets no question even when asked alone is null, for
   * the preview to identify, and the run fails only when no item got one (linking design, section 13). The fast
   * model's job.
   * `id` is the item's record id, which the model is shown it by: a checklist item id for a gap, a finding id for a
   * finding (#1162).
   */
  phrase?(input: { dealId: string; items: PhraseItem[] }): Promise<Result<(string | null)[]>>;
  /**
   * Optional. Pairs of checklist items that ask for the same thing, as a checklist is brought in: within `items`, and between
   * an item of `items` and one of `against` (the general list, when a structure, sector or technology list is brought in).
   * Strict: only pairs the model is sure of. Nothing is removed unless a person checks it. The list is asked about in
   * one call where it can be, and in parts where it cannot (a very long list, or a reply too long for the service): when
   * some parts could not be asked and others were, the pairs found are kept and `missed` lists the items that were not
   * compared (`at`), and why. `only` asks about just those items again, so that no pair is left unasked.
   */
  sameMeaning?(input: { items: string[]; against: string[]; only?: number[] }): Promise<Result<{
    pairs: { a: number; b: number; inAgainst: boolean; why: string }[];
    missed?: ReviewMiss;
  }>>;
  /**
   * Optional. The points of an issues list, read from a file a person attached to the deal (`doc`): a PDF, a Word
   * file or an email. Each point keeps its own number on the list (`n`, as the list writes it, or its place when the list
   * numbers nothing) and its words as written (`text`), with a short title and one of `workstreams` for the finding it
   * becomes. `same` names what the point already raises: one of `findings` (by id) or an earlier point (by its place in
   * `points`). Only what the model is sure of is named. The whole list is compared in one call where it can be, as
   * `sameMeaning` does. Proposals only: nothing is recorded until a person imports. No model is named: the fast model's job.
   */
  issuesList?(input: {
    dealId: string;
    doc: DocumentRef;
    bytes?: Uint8Array;
    findings: { id: string; title: string; text: string }[];
    workstreams: readonly string[];
  }): Promise<Result<{ points: IssuePoint[] }>>;
  /**
   * Optional. Check everything on a deal again, because a person asked: every checklist item and every open finding
   * against the documents as they are now. The quick check uses the cheapest model throughout, has the standard model
   * confirm whatever it flags, and has it check a sample of what it passed. `deep` uses the standard model on everything.
   * This check does not rewrite a finding: one that may no longer stand is marked (`updated`, with `updatedWhy`) for a
   * person to reassess. New findings and marks reach the app through `watch`, as the first pass's do.
   */
  checkAll?(input: {
    dealId: string;
    deep?: boolean;
    /** only what the latest check left out, while the documents are the ones it checked */
    only?: 'left';
    /** only these checklist items, judged again as a deep check judges them; nothing else changes */
    items?: string[];
  }): Promise<Result<CheckSummary>>;
  /** Optional. When everything on the deal was last checked, and whether that check's sample suggests the deep one. Read-only and cheap: no model call. */
  checked?(dealId: string): Promise<Result<CheckState>>;
  /**
   * Optional. Told whenever a response may have been recorded on one of the deal's questions. The backend follows
   * through the responses on questions linked to no finding: it works out which open findings such a response could
   * change and marks for reassessment those that no longer stand (`heard` are the questions it looked at this time,
   * `marked` the findings). A response it has looked at is not looked at again, so telling it twice costs nothing.
   * The marks reach the app through `watch`. A response on a question linked to a finding marks that finding in the
   * app itself.
   */
  responses?(dealId: string): Promise<Result<{ heard: string[]; marked: string[] }>>;
  /** Optional. How far the review of a deal has got, from what is recorded. Read-only and cheap: no model call. */
  progress?(dealId: string): Promise<Result<DealProgress>>;
  /** Optional. Every checklist item of a deal and how it stands, from what is recorded. Read-only and cheap: no model call. */
  checklist?(dealId: string): Promise<Result<ChecklistRow[]>>;
}
/**
 * One step the chat agent took: a search of the documents, findings or Q&A, or documents given to it whole. `text` says
 * what it did, in the past tense ("Searched documents for “lock-up”", "Read Credit agreement.pdf"); `result` says what
 * came of it in a few words ("214 listed · 5 opened · 3 passages": for documents, every one that answers to a word
 * of the search; "p. 41"); `found` are the passages a search
 * returned, each with where it is. `done` is false only for the step being taken now.
 */
/**
 * The conversation the model service keeps for a chat (decisions: Long conversations), kept with each answer so
 * that the next question carries it on, on whichever PC asks it. `opened` are the documents the model was shown in it,
 * which a later answer may cite by their ids (#1162). `transcript` is the file in the service's store
 * that holds the conversation as it was when it was last compacted. `call` is the tool call the answer was given by, when
 * the model called tools natively: the next question answers it first.
 */
export type { ModelThread };
export interface ResearchStep { /** 'stop': the person stopped the answer */ kind: 'search' | 'read' | 'stop'; text: string; result: string; done: boolean; found?: { where: string; quote: string }[] }
/** What the chat agent did for one answer: its steps, in order, how long it took in all (milliseconds), and how many of the deal's (or deals') documents a model was given (`read.docs` of `read.of`). */
export interface Research { steps: ResearchStep[]; ms: number; read?: { docs: number; of: number } }
/**
 * One checklist item as it stands. `satisfied`, `finding` and `gap` are results a check came to; `unsettled` is a check
 * that could not come to one; `unchecked` is an item no check has reached. `findingId` is the finding an item came to,
 * `need` what a gap said would settle it, and `docs` the documents that were read for the item when it came to its result.
 */
/**
 * `sources` are the places a satisfied item was settled on: the document, the page (or sheet and cell) and the passage,
 * so that a person can open the page and see it. `why` says what stopped an item that could not be checked. `at` is when
 * the item was last checked. A backend that does not give them is shown without them; nothing is made up in their place.
 */
/** A place a satisfied item stands on, with the result of checking its quote. */
interface ChecklistSource {
  doc: string;
  docId: string;
  loc: string;
  quote?: string;
  quoteConfirmed?: true;
  quoteUnconfirmed?: true;
  quoteUnchecked?: true;
}
export interface ChecklistRow {
  id: string;
  text: string;
  result: 'satisfied' | 'finding' | 'gap' | 'unsettled' | 'unchecked';
  findingId?: string;
  need?: string;
  docs: { docId: string; name: string }[];
  /** on a gap: given documents marked unreadable (`DocListing.unreadable`), so not read and not in `docs` (#1661) */
  unread?: { docId: string; name: string }[];
  sources?: ChecklistSource[];
  why?: string;
  at?: string;
  /** on a gap: what the check's search looked for, and how many documents answered each */
  searched?: { q: string; n: number }[];
}
/**
 * `read` counts documents that were given to the model in a check of a checklist item that came to a result. Indexed
 * is not read, and described is not read. `folder` is the folder's path as the deal lists it. `unsettled` are checklist
 * items with no result yet. `copies` counts documents already counted at their first place.
 */
export interface DealProgress {
  folders: { folder: string; files: number; read: number; copies?: number }[];
  checklist: { items: number; satisfied: number; findings: number; gaps: number; unsettled: number };
  /**
   * set when other deals hold more than `limits.dealOverlapPercent` percent of this deal's documents (at least
   * `limits.dealOverlapLeast`, none held by `limits.dealOverlapCommonIn` or more deals), the same files by content:
   * `docs` of its `of` documents, and the deals holding them, the one with most first
   */
  alsoIn?: { docs: number; of: number; deals: { dealId: string; docs: number }[] };
}
/** What a check of everything did. `sample` is the spot check: how many of the cheap model's passes the standard model looked at, and how many it overturned. */
/**
 * `unchecked` is what the check could not check: checklist items left unsettled, and findings no model gave a usable
 * answer on. Only when both are zero was everything checked, and only then is `at` given; otherwise it is null and
 * the date of the last complete check stands. A backend that leaves `unchecked` out is taken to have checked everything.
 */
/**
 * What a check came to. `checklistItems` is every item on the checklist. `itemsInRound` and `findingsInRound` are what
 * this round went over: an item that already has a finding is checked through that finding, so it is not in
 * `itemsInRound`, and findings with no item are in `findingsInRound`; a first pass or a check of what was left out goes
 * over only some of the items. `unchecked` is the part of the round that got no usable answer.
 */
export interface CheckSummary {
  at: string | null;
  checklistItems: number;
  itemsInRound: number;
  findingsInRound: number;
  toReassess: number;
  newFindings: number;
  sample: { size: number; overturned: number } | null;
  offerDeep: boolean;
  unchecked?: { items: number; findings: number };
  /**
   * folders in the data room this PC could not open and no PC has read, as paths inside their deal folder:
   * while there are any the check is not complete
   */
  unread?: string[];
}
/**
 * `at` is null until everything has been checked once. `offerDeep` is the spot check that overturned more than
 * `limits.deepOfferPercent`, if the last check was a quick one and it did.
 */
/**
 * Another PC working on a deal, as the person is told of it: the person signed in at it (`who`, as the model service's
 * whoami gives it, such as "jdoe") and the PC's own name (`pc`, its device id). `same` says another PC in the check,
 * this one included, has the same person name, so the device id is needed to tell them apart.
 */
export interface Someone { who?: string; pc: string; same: boolean }
export interface CheckState {
  at: string | null; offerDeep: { size: number; overturned: number } | null;
  /** what the latest check left out that is still not settled, when it ended, and whether the documents have changed since; null when it left nothing out. A backend that leaves it out is not asked to check only those. */
  left?: { items: number; findings: number; at: string; changed: boolean } | null;
  /** a check this PC was asked for that ended while it was out of sync with the shared folder, as it came out; told once */
  ended?: {
    summary?: CheckSummary;
    failed?: string;
    /** a check asked for while out of sync that no round took up: the host starts it now, as asked */
    restart?: 'quick' | 'deep' | 'rest';
  };
  /** The other PCs in the round and what this PC is waiting for, if anything. */
  checking?: {
    with: Someone[];
    quiet: (Someone & { since: string })[];
    retryUntil?: string;
    /** The foreground retry wait has ended. The check carries on by itself. */
    away?: boolean;
    waitingFor?: Someone;
    signIn?: boolean;
    /** A spend cap, storage fault, or other fault has its own retry wording (#450, #457). */
    why?: { reason: 'quota' | 'storage' | 'other'; message: string; everyMs: number };
  };
}
/** The first rows of one sheet, cells cut short: enough to see where a table starts. `first` is the sheet row number of rows[0]. */
export interface SheetPreview { name: string; first: number; rows: string[][] }

/**
 * How one indexing run spent its time, given once it has finished. `brought` files were read from the data room in this
 * run (copied to this PC first when it has a working folder, read where they are when it has none), `atOnce` at a time;
 * `bytes` is the number of bytes that came across, not the sizes in the listing. `known` needed no reading: already
 * recorded, or known from this session not to turn into pages. `readMs` is the time during which at least one file was
 * being copied across (0 when files are read where they are). `workMs` is the time spent converting and reading pages
 * and words on this PC, including any wait for another conversion; it runs in parallel with the reading, so the two can
 * add up to more than `totalMs`.
 */
export interface IndexTiming { files: number; brought: number; known: number; bytes: number; totalMs: number; readMs: number; workMs: number; atOnce: number }

export type DocumentFileView = { path: string; pages: number; page: number };

export interface DocumentService {
  /** Refuse paths that are not fully qualified on this PC, before any folder is read or placed. */
  checkFolderPaths?(paths: readonly string[]): Result<void>;
  scanFolder(path: string): Promise<Result<{ files: number; size: string }>>;
  /** start indexing; progress is read back through poll() */
  index(dealId: string, folders: Folder[]): Promise<Result<void>>;
  /**
   * How far indexing has got, for every folder of the deal this PC has been asked to index, whichever run covered it.
   * With nothing ever asked here: no folders, `done` true. `done` is true only when no asked folder is unfinished.
   * `stopped` is set when indexing is not running but had not finished (the app was closed part-way, or the run
   * failed). `deferred` means the run ended normally but changing files are left for the next look.
   */
  poll(dealId: string): Promise<Result<IndexProgress>>;
  /**
   * Look at the folders this PC has indexed for a deal again: each is listed, nothing opened, and compared with what
   * the last run read. When anything was added, changed or removed, indexing starts on that folder and is followed through
   * poll(), as any run. `same` when nothing changed or no folder could be listed; `running` when a run is under way;
   * `unknown` for a deal this PC has never been asked to index. Left out, folders are read only when indexing is asked for.
   * `quietUntil` (ms since 1970): a check of everything starts by then, so a run this look starts that ends before it starts
   * no first pass of its own (the check reads the new documents).
   */
  freshen?(dealId: string, opts?: { quietUntil?: number }): Promise<Result<'same' | 'running' | 'unknown'>>;
  /** Display data from the indexed revision of a spreadsheet, optionally limited to a requested rectangle. */
  readSheet(dealId: string, ref: DocumentRef, options: SheetPreviewOptions): Promise<Result<SheetReadResult>>;
  /** Local PDF and one-based page. Converted files stay until the next startup sweep. */
  readDocumentFile(dealId: string, ref: DocumentRef, page?: number): Promise<Result<DocumentFileView>>;
  /**
   * One page of one document, for reading mode. The document is addressed by id. It may no longer be in the store: the backend fetches it from the data
   * room again, by its recorded location or else by content hash. `notFound` means no such file exists.
   */
  page(dealId: string, doc: DocumentRef, loc: string): Promise<Result<PageView>>;
  /**
   * Index one file into the deal and return its name and id. Chat validates the incoming format before saving or reusing it.
   * Other callers can keep attached sheets whose indexing read needs to be retried.
   */
  attach(
    dealId: string, file: { name: string; bytes: Uint8Array }, options?: { requireReadable?: true },
  ): Promise<Result<{ doc: string; docId: string }>>;
  /**
   * A deal deleted on another PC has been kept here as a copy: the files attached on the deal become the copy's too
   * (#117). Left out, a copy has no attached files of its own. The result says how many lines were written and how
   * many files still cannot be sent from the copy, so a carry that wrote nothing is not taken as finished (#744).
   */
  carryAttached?(fromDealId: string, toDealId: string): Promise<Result<{ written: number; unresolved: number }>>;
  /** Of these documents, those whose file this PC can't send now (#671). Left out, every document is sendable. */
  unsendable?(dealId: string, docIds: string[]): Promise<Result<string[]>>;
  /** Cheap ranking pre-filter. It does not confirm what is on disk. */
  hasLocalSighting?(dealId: string, docId: string): boolean;
  /** Confirm a locally sighted data-room document or an accessible shared attachment on disk. */
  usableHere?(dealId: string, docId: string): Promise<boolean>;
  confirmPresent?(dealId: string, docIds: readonly string[]): Promise<{
    present: string[];
    missing: { docId: string; reason: string }[];
  }>;
  /** ids of the documents loaded in this user's store right now, across all deals. Read-only; changes as the store rotates. */
  cached(): Promise<Result<string[]>>;
  /**
   * Every document known in a deal that is still on it, each once, with where its first place is: its name, its
   * `folder` inside the data room (as `places` gives it) and its pages when it has them. A detail read may include
   * the requested departed document. Read-only.
   */
  list?(dealId: string, includeGone?: string): Promise<Result<DocListing[]>>;
  /** Draft families and the stored links that need review. */
  families?(dealId: string): Promise<Result<{ families: DraftFamily[]; problems: FamilyLinkProblem[] }>>;
  /** Queue the listed draft ids for the ordinary background description read. */
  queueFamilyDescriptions?(dealId: string, docIds: string[]): Promise<Result<void>>;
  /**
   * The unranked drafts of the document's family, the document itself among them; empty when it is
   * in no family. `date` is the one read from its folder's name, if any; `folder` is its folder inside the data room.
   */
  drafts(dealId: string, docId: string): Promise<Result<DraftRef[]>>;
  /**
   * Every place the document sits in the deal's folders, its first place first: more than one when the same file is in several
   * places, none when the deal no longer has it. `folder` is its folder inside the data room.
   */
  places(dealId: string, docId: string): Promise<Result<DocPlaceRef[]>>;
  /**
   * Where the deals' folders are on this PC. Each folder not at the path its deal records is looked for at the paths
   * this PC has learned (from folders located here before) and under this person's profile; one found there, with every
   * recorded document there and those checked the same, is used from then on without asking. What is still missing comes back grouped by the top
   * folder a person can point at (`tops`), with how many were placed by this call.
   */
  findFolders(dealIds: string[]): Promise<Result<FolderSearch>>;
  /**
   * A person pointed `top` at `picked`: every missing folder of these deals that this places, here or by the rule it
   * teaches (`X:\Deals\2026` at `\\server\deals\2026` means `X:\` is `\\server\deals`), and whose documents checked
   * are the same there (it may have changed since it was read, and is read again once used). Nothing is saved: the person confirms with placeFolders. `notFound` when `picked` cannot be opened.
   */
  locateTop(dealIds: string[], top: string, picked: string): Promise<Result<FolderPlace[]>>;
  /** Use these places from now on, on this PC, each checked once more; returns how many were saved. What they teach is kept for findFolders. */
  placeFolders(places: FolderPlace[]): Promise<Result<number>>;
  /**
   * The deals among `dealIds` whose data room these folders hold: most of a fixed sample of their files matched by
   * name and size, confirmed by fingerprinting a few. Best first; empty when none. Asked before a new deal is created.
   */
  sameRoom?(paths: string[], dealIds: string[]): Promise<Result<RoomMatch[]>>;
}
export interface FolderPlace { dealId: string; folder: string; local: string }
/** `tops` holds every folder to locate: those missing and those that read as empty (`empty`), which are there with nothing in them */
export interface FolderSearch { placed: number; missing: number; tops: { top: string; folders: { dealId: string; folder: string }[] }[]; empty?: { dealId: string; folder: string }[] }
/** a deal holding the same data room: `matched` of the new folders' `files` */
export interface RoomMatch { dealId: string; files: number; matched: number }
export interface DocumentRef { doc: string; docId: string }
/** One point of an issues list, as `issuesList` reads it. `same`: the finding (`finding`, by id) or the earlier point (`point`, its place in the list) it repeats. */
export interface IssuePoint { n: string; text: string; title: string; workstream: string; same?: { finding: string } | { point: number } }
export type DocumentState = {
  present: boolean;
  read: { kind: 'read' } | { kind: 'unreadable'; reason: string } | { kind: 'undescribed'; tries: number };
};
export interface DocListing {
  state?: DocumentState;
  docId: string;
  name: string;
  folder: string;
  pages?: number;
  /** set only when the service rejected the document on every try (#1661) */
  unreadable?: { at: string; error: string; service: string };
}
export interface DraftFamily {
  name: string;
  mode: 'auto' | 'linked';
  drafts: { docId: string; path: string; current: boolean; gone: boolean; clues: { kind: string; text: string }[] }[];
}
interface FamilyLinkVersion {
  id: string;
  by: string;
  from: string;
  at: string;
  here?: boolean;
  deleted?: boolean;
}
/** A `conflict` also carries the record id and versions that `ResolveConflict` takes (#1804). */
export interface FamilyLinkProblem {
  docId: string;
  reason: 'conflict' | 'severalCurrent';
  recordId?: string;
  versions?: FamilyLinkVersion[];
}
export interface DocPlaceRef {
  folder: string;
  name: string;
  /** The last recorded place of a document no longer seen in the deal. */
  gone?: true;
}
export interface DraftRef {
  doc: string;
  docId: string;
  date: string | null;
  folder: string;
  current?: boolean;
  gone?: boolean;
  clues?: { kind: string; text: string }[];
}
/** `pages` is the document's page count when it is known. */
export type PageView = { kind: 'pdf'; url: string | null; page: number; pages?: number } | { kind: 'sheet'; name: string; cols: string[]; rows: { r: number; cells: string[] }[]; cell?: string };

export * from './local';

export type { FileSystem } from './files';

/** LibreOffice exchanges spreadsheets and exports deal memos. The lightweight adapter reads and writes CSV. */
export interface SpreadsheetCodec {
  /**
   * `lines[i]` is the sheet row number of `rows[i]` (the header is row 1 of a sheet that starts at the top); blank rows are
   * left out of `rows`. `opts.sheet` and `opts.headerRow` (a sheet row number) are the person's own choice; without them
   * the reader picks the sheet and finds the heading row, and reports both so the person can see and change them.
   */
  read(bytes: Uint8Array, fileName: string, opts?: SheetReadOptions): Promise<Result<{
    columns: string[];
    /** the sheet column of each column */
    cols?: number[];
    rows: string[][];
    lines: number[];
    sheets?: string[];
    sheet?: string;
    headerRow?: number;
    lastRow?: number;
    previews?: SheetPreview[];
  }>>;
  /** an export: the file's bytes, and the kind of file they make */
  write(sheetName: string, rows: (string | number)[][]): Promise<Result<{ bytes: Uint8Array; ext: 'xlsx' | 'csv' }>>;
  /** Optional: reads a Word, OpenDocument text, or RTF file as lines for checklist import. */
  text?(bytes: Uint8Array, fileName: string): Promise<Result<string>>;
  /** Optional: the deal memo, given as an OpenDocument text in one file (domain/memoDoc), as a Word file and a PDF. Without it the memo is saved as that file. */
  document?(fodt: string): Promise<Result<{ docx: Uint8Array; pdf: Uint8Array }>>;
}

export interface SessionValue {
  user: { name: string; initials: string };
  lastSeen: string;
  models: { id: string; name: string }[];
  defaultModel: string;
}

export interface Session {
  /** Load the current profile and model choices. */
  load(o?: { retry?: boolean }): Promise<Result<SessionValue>>;
  /** Open with the local profile and no model choices. */
  offline(): Result<SessionValue>;
}

export interface SharedFolderStatus {
  path: string | null;
  found: string[];
  suggested: string | null;
  missing?: string;
}

/** The team's shared folder on this PC. */
export interface SharedPlace {
  /**
   * The folder in use (null until one is connected), the Punchlist folders on this PC that already hold the team's
   * records (looked for afresh on each call), the Punchlist folder in OneDrive to suggest when there are none (null
   * without OneDrive), and why the folder in use cannot be opened, if it cannot.
   */
  get(): Promise<Result<SharedFolderStatus>>;
  /**
   * Use this folder on this PC.
   * Within a host catalog request, success reserves the switch until after the reply.
   */
  use(path: string): Promise<Result<SharedFolderStatus | void>>;
}

export interface SignInStatus {
  signedIn: boolean;
  waiting: boolean;
  sso: boolean;
  apiKey: boolean;
  problem?: string;
  /** Changes whenever a sign-in or key replaces the one in use; the app loads the session again when it does. */
  revision?: number;
  /** where to approve an account sign-in that waits for the person */
  link?: string;
}

/**
 * Signing in to Intelligence on the host. Available methods come
 * from the control file (signIn.sso, signIn.apiKey); `status` reports which are available.
 */
export interface AiSignIn {
  /** Whether credentials are present, available methods and any SSO problem. */
  status(): Promise<Result<SignInStatus>>;
  /** Start browser sign-in. Account attempts return a link and stay pending across client connections.
   * Other browser sign-ins are canceled if the requesting client disconnects. */
  signIn(connection?: AbortSignal): Promise<Result<void>>;
  /** Use an API key the person pasted, once the service has accepted it.
   *  A refused key fails as `invalid`, no answer as `unreachable`; either way the key in use stays. */
  paste(token: string): Promise<Result<void>>;
  /** finish a waiting account sign-in with the address the browser ended on; absent where not offered */
  complete?(address: string): Promise<Result<void>>;
  /** sign out: the credential in use and any saved account sign-in go; absent where not offered */
  signOut?(): Promise<Result<void>>;
}

export interface Clock { now(): string }
export interface Ids { next(prefix: 'd' | 'q' | 'f' | 'doc' | 'op'): string }

export interface Services {
  repo: Repository;
  ai: AiService;
  docs: DocumentService;
  fs: FileSystem;
  sheets: SpreadsheetCodec;
  session: Session;
  local: LocalStore;
  /** where conversations are kept for every PC the person uses; without it they stay in `local` */
  conversations?: ConversationStore;
  /** the shared folder on this PC */
  place?: SharedPlace;
  /** signing in to Intelligence */
  signin?: AiSignIn;
  /** each deal's Q&A log, the team's own file where it lives */
  qaLogs?: QaLogFiles;
  /** this PC's failure log, in its own files; without it failures are not kept */
  failures?: FailureLog;
  clock: Clock;
  ids: Ids;
}
