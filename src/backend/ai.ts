/**
 * The AI runners: the app's AiService, the first pass, and what follows from new documents and new responses.
 *
 * All of them work the same way. Choose the few documents worth reading, make sure they are in the model service's store,
 * ask one question as text and read one answer as text. The model service searches the documents it is given with its
 * own tools; nothing here chooses passages. The answer must be JSON in a shape given in the prompt; anything in it that
 * cannot be checked against what we hold (a document we did not send, a page the document does not have) is dropped
 * rather than passed on.
 *
 * Which model:
 *   - the fast model does the cheap sorting: which documents a call should read, what a document is (asked only of
 *     documents that are read), where the table is in a spreadsheet;
 *   - the standard model does the answering the backend chooses a model for: the first pass, a reassessment, the brief,
 *     whether an answer addresses a question;
 *   - the thorough model is a fallback only. When the standard model's reply cannot be used it is sent back to the
 *     standard model with what is wrong with it, to be put right; the thorough model is asked only if that fails too;
 *   - a chat answer uses the model the person chose; a draft goes to the standard model.
 *
 * Reading as little as possible:
 *   - indexing asks no model and uploads nothing. Each document is known by its path and by the words it uses most,
 *     which the document service counts on the PC;
 *   - deal-specific short names are learned from paths;
 *   - documents are described when read. A description is a summary and search terms, written once and kept;
 *   - one call is given a handful of documents, eight unless set otherwise: more than about ten and answers get worse.
 *     More documents means more calls, not bigger ones;
 *   - a draft, a memo summary and a memo risk settle which handful by the check agent's reads (`findFor`), with what
 *     they must have first; no document is picked by words, a shortlist or a model's pick;
 *   - a check picks nothing beforehand: the check agent (agentCheckLoop.ts), on the fast model, takes a few items at a
 *     time, opens folders, searches the whole tree by names, paths and summaries, and reads what it needs; the standard
 *     model then judges each item on the documents the agent cites. An item the agent leaves out is a gap with its search
 *     trail, never dropped;
 *   - a chat answer reads a further document only when the answering model says what is missing;
 *   - the deal brief is asked for again only when the findings have changed; gaps cost no call at all.
 *
 * What it costs is counted: every call to the model service is tallied by what it was for and which model took it, and
 * each run reports its tally through `usage` when it ends.
 *
 * Nothing here asks the person a question part-way: every call and every run ends with a result or a failure.
 */
import { checklistWorkstream, workstreamOf } from '../domain/workstreams';
import { foldWhitespace, oneLine } from '../domain/whitespace';
import { sleep as wait, sleepUnlessStopped } from './sleep';
import { personWrote } from '../domain/pastedQuestions';
import { withoutDraftCredits } from './draftReply';
import { MODEL_TEXT_MAX, overTarget } from '../domain/importExport';
import { overlongText } from './overlongText';
import { reasonedTries, unusableSaid } from './retryReason';
import { fencedCommand, fenceCodeReason, withFenceCodes } from './fenceCodes';
import { rewordPrompt } from './rewordPrompt';
import { verifyFindingPrompt } from './verifyFindingPrompt';
import { keepsPlaces, keepsSourcePlaces, draftCitationStart, splitCited, withoutMarkers } from '../domain/cite';
import {
  errorText, failedWith, ok, fail, resultError, resultValue, settled, rejected, signedOut, type Failure, type Result,
} from '../domain/result';
import type {
  AiService, Repository, CheckSummary, CheckState, DealProgress, ChecklistRow, PhraseItem, RankedDocuments,
  FailureLog,
} from '../ports';
import { WORKSTREAMS, CHECK_REASON, type Finding, type Provenance, type Question, type Source } from '../domain/model';
import { replyOfCall, type ConverseInput, type Conversed, type ModelService, type TokenUse } from './service';
import type { ToolMode } from './agent';
import {
  currentStopSignal, trackBackground, withHostStop, withoutSignInRequest, withoutStopSignal, withSignInCap,
} from './signInToken';
import { isStopCut, stopNotOutage, stoppedNow } from './stopped';
import { checkOwnership } from './checkOwnership';
import { stopCut } from './stopCut';
import { readAfterEachAnswer } from './openCheck';
import { roundFor, workShare, type CheckRoundPort } from './checkRoundJoin';
import { roundYield } from './checkRoundYield';
import { refusedCheck, type CheckRefusalPort } from './checkRefusal';
import { describeQueue, descriptionClaim, type DescriptionPort } from './descriptionRound';
import type { UsageRun } from '../ports/usage';
import { addUse } from './usageCount';
import { usageRecorder, usageWhenOn } from './usageRecorder';
import {
  confirmPrepared, documentListingPart, familyPresencePart,
  prepareSources, sourceKey, SOURCE_GONE, type Preparation,
  type ConfirmPresent, type SourceRef,
} from './presentSources';
import { checkPlacedSources, presentCitations, presentPlacedText } from './presentCitations';
import { modelDocumentListing } from './modelDocumentListing';
import type { StoreKeeper, WantedDoc } from './storeKeeper';
import type { LinkRead } from './familyLinks';
import { familyBlock } from './familyClues';
import { findingWithText, issuesListSortPrompt } from './issuesListSortPrompt';
import { meaningRecords } from './meaningRecords';
import type { MeaningSearch } from './meaningSearch';
import { emptyMeaningRanking, rankChatDocuments, rankMeaning, type DocumentRanking } from './meaningRanking';
import type { DocRecord, Review } from './documents';
import { unreadableMark } from './placeTimes';
import { keepFamiliesTogether, statedOf } from './draftOrder';
import type { Folder } from './logRepository';
import { appendOwn, dealFiles, healOwn, wholeLines } from './ownFile';
import { createHash } from 'node:crypto';
import { expected, whenSettled } from '../domain/errors';
import { noted, notedUnless } from '../ports/errorNotes';
import { key } from '../domain/checklist';
import {
  checkedRecords, headsOf, itemWords, readDealContext, readDealItems, UnreadCheckRecords, type DealAbout,
  type DealContext,
} from './aiRepositoryReads';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ulid } from 'ulid';
import {
  json, readJson, unfinished, list as listOf, strings, prose, PARAGRAPH_SEAM, int, pageOf, word, isObject,
} from './lenient';
import { listReadPrompt, listReply, readListInParts } from './listReadAi';
import { matchItems, WORKSTREAM_REPLY_TOKENS } from './workstreamMatchAi';
import { issuesListReplies, type PairPart, type SortedIssuePoint } from './issuesListReplies';
import { cutOff, isCutOff, isTooLong, tokensOf, tooLong, TOO_LONG_ASK,
  withFewerChanges, type ChangeShare } from './limits';
import { UNREAD_REPLY, UNREACHED, UNUSABLE_ON_IT } from './limits';
import { inParts, partSize, type PartReply, type PartsDone } from './parts';
import { askAll, askCut, halveForCutOff, LostItems, Refusals, samePrompt, splitCompare } from './sameSplit';
import type { Compare } from './sameSplit';
import { distinctWordOverlap, fold, searchTerms, tokens } from '../domain/words';
import type { WordIndex } from './wordIndex';
import { DOCUMENT_CITATION_RULE, DOCUMENT_JSON_RULE, SENTENCE_CITATIONS } from './agentPrompts';
import {
  answerProblem, checkPassageCitations, completePassages, confirming, placesNamed, quoteFields, type CitationCheck,
} from './quoteCheck';
import { families, type Family } from './families';
import { ATTACHED, folderReadDeals, foldersNamed, roomPath, shownFolder, shownPath } from './roomPath';
import { cleanDrafts, againstOf, type Against } from './blacklines';
import { shortNamesIn } from './shortNames';
import { sweep as sweepReports, ADVISOR_REPORTS, NOT_ADVISOR_REPORTS, type ReportLine } from './reports';
import {
  ReportSweeps, knownFindings, raiseFinding, citeFinding, reportCandidates,
} from './reportsKit';
import { changeLines, deckCommentLines, notesLines } from './commentLines';
import type { ChangeList } from './convert';
import type { DeckComment } from './deckComments';
import { DIRECT_DECK } from './officeText';
import { isSheetName } from '../domain/sheets';
import { validatedLayout, type LayoutReply } from './layoutReply';
import type { SpeakerNote } from './officeMarginalia';
import { chatAgent, type AgentKit, type Sent, type Cited } from './agent';
import { questionIdsIn, questionsForIds, responseHeader } from './qaRow';
import {
  docHandle, docsUnusable, idsNotGiven, namesOnlyShown, notGivenNote, promptIdsIn, sentAs,
  unknownInPairs, unknownValuesReason, unshownIdsReason, unshownPairsReason,
} from './recordIds';
import { codeOf, type Talked } from './agentKit';
import type { SendBack } from './reportTypes';
import { fittedRead, readReassessment, readReassessmentRound, type ReadAgain } from './reassessReads';
import { createListedSend } from './listedSend';
import type {
  DealDoc, FittedAnswer, FolderFound, Looked, Unusable,
} from './agentKit';
import { askInOrder } from './askInOrder';
import type { ModelGate } from './modelGate';
import { checkBatch, checkText, findDocuments, FIND_FOR, type BatchResult } from './agentCheck';
import { checkAgent } from './agentCheckLoop';
import { dealOverlap, type DealOverlap } from './dealOverlap';
import { treeKit } from './agentTreeKit';
import { briefInParts } from './dealBrief';
import { findingLinkIds, replaceFindingLinks } from './findingLinks';
import { memoWriteUp } from './memoReplies';
import type { RiskGroup } from '../domain/memo';
import { memoStages, memoUnusable, plain, unid, type MemoFinding, type MemoLine } from './memoStages';
export { unid } from './memoStages';
import { SERVICE, control } from '../control';
import {
  causeOf, failure, keepFailure, namedFailure, notRead, quotaFailure, rejectedReply, unreachable, unreadBecause,
  unreadReply,
} from './aiFailure';
import { KEY_INFORMATION, keyInformationReader, readReplyCheck, readSystem } from './keyInformation';
import {
  view, openRounds, serves, coversEverything, factsOf, finishedAt, need, undone, blockOf, unitOf, owner,
  findingIdFor, docsHash, isItem, parseCheckLine, roundsEndedBy,
  itemOf, findingOf, counts, Observer,
  type View, type RoundState, type RoundKind, type RoundDef, type Piece, type RLine, type PieceFacts, type LookedItem,
} from './rounds';
import { lookResult, lookSame, lookBefore } from './roundsLook';
import {
  citedByLooks, collectHandfulReplies, collectOwnBatch, finishHandfuls, groupOwnChunks, indexedOwnDocs,
  isWideOwn, markCutItems,
  markMissingOwnReply, packOwn, unreadOwnIds, weakOne, type Checked, type CheckHow, type HandfulOptions, type OwnGroup,
  type LookDocuments, type OwnReader, type Seen,
} from './ownReads';
import { awayReason, closedWhy, heldCheckGroup, isAway } from './checkAway';
import { PunchlistFolderFault, punchlistJournal } from './punchlistFolderFault';
import { retrier, type RetryOptions } from './retry';
import { asData, asRecord, asRecords, TRANSCRIPT_PREFIX, withDataRule } from './documentData';
import { earlierQuestionSearch } from './earlierQuestionSearch';
import { scopeRule } from './partyScope';
import { citedLabels, scopeVerdict, UNLABELED_REASONS } from './partyScopeVerdict';
import {
  addressesPrompt, answerHistory, checkPrompt, DESCRIPTION_SHAPE, documentImpactPrompt, fencedArrivals, findingAbout,
  findingResponsesPrompt, highlightsPrompt,
  jsonRepairPrompt, phrasePrompt, priorResponses, questionAbout,
  remainingEvidencePrompt, replyCorrection, responseImpactPrompt, riskWriteUpPrompt,
  sharedParties, spreadsheetLayoutPrompt, suggestPrompt, withoutMarks,
} from './fencedPrompts';

/** One thing the first pass checks. `id` is the checklist's own and must stay the same from run to run. */
export interface ChecklistItem {
  id: string;
  text: string;
  /** The item's section and subsection headings, when present. */
  heads?: string;
  section?: string;
  subsection?: string;
}
/**
 * What a deal is checked against. It is written by the firm and supplied from outside this code, in four layers: one
 * broad list for every deal, and one each for the deal's structure (`product`), sector and technology.
 */
export interface Checklist { broad: ChecklistItem[]; product: ChecklistItem[]; sector: ChecklistItem[]; /** the list for the deal's technology, when the firm keeps one */ technology?: ChecklistItem[] }

/** what the runners need of the document service */
export interface AiDocs {
  goneRecords?(dealId: string): DocRecord[];
  records(dealId: string): DocRecord[];
  sightedForModel?(dealId: string, docIds: readonly string[]): ReadonlySet<string>;
  confirmPresent?: ConfirmPresent;
  /** the name the deal's attached folder is shown by, as the listing gives it (one source for list and chat) */
  attachedRoom(dealId: string): string;
  wanted(dealId: string, docIds: string[], mode?: 'model' | 'plan'): Promise<WantedDoc[]>;
  wantedPreview?(
    doc: { docId: string; doc: string }, bytes: Uint8Array,
  ): { docId: string; name: string; read: () => Uint8Array | Promise<Uint8Array> };
  /** which of these documents cannot be read on this PC just now though they have not left the deal (their folder cannot be reached, or the file is locked); without it, none */
  away?(dealId: string, docIds: string[]): string[];
  /** of these documents, those out of reach because a folder they are in may not be opened by this person, with that folder; without it, none */
  shut?(dealId: string, docIds: string[]): Map<string, string>;
  /** folders inside the deal's folders that a PC could not open and whose files no PC has read: no check is complete while there are any */
  unread?(dealId: string): string[];
  /** keep what the fast model said a document is; without it no document is described */
  describe?(dealId: string, docId: string, review: Review): void;
  /** note a failed try to describe a document, so that every PC counts it; without it the tries are counted for this run of the app only */
  undescribed?(dealId: string, docId: string): void;
  /** this PC's index of every word in each document; without it a document is found by its path, most-used words and summary */
  wordIndex?: WordIndex;
  /** whether this PC is indexing the deal's folders now; without it, never */
  indexing?(dealId: string): boolean;
  /**
   * The text of the page or cell a citation names (`loc` as in `Source.loc`); null when it cannot be read just now.
   * Without it no quote is confirmed.
   */
  pageText?(dealId: string, docId: string, loc: string): Promise<string | null>;
  /** A Word file's tracked changes and comments, read from the file. */
  changes?(dealId: string, docId: string): Promise<Result<ChangeList>>;
  deckComments?(dealId: string, docId: string): Promise<Result<DeckComment[]>>;
  notes?(dealId: string, docId: string): Promise<Result<SpeakerNote[]>>;
}
export interface AiOptions {
  /** where a failure that was met and carried on from is kept */
  failures?: FailureLog;
  /** `converse`, where the service has it, makes a chat one conversation there; `upload` and `remove` then keep its transcript at a compaction */
  service: Pick<ModelService, 'complete' | 'models'> &
    Partial<Pick<ModelService, 'converse' | 'upload' | 'remove' | 'outputLimit' | 'inputLimit'>>;
  linksNow?: (dealId: string) => LinkRead[] | null;
  meaning?: MeaningSearch;
  docs: AiDocs; keeper: Pick<StoreKeeper, 'ensure'>; repo: Repository;
  /** notify the Store about a finding the first pass wrote */
  announce?: (kind: 'finding', id: string) => void;
  /** what each run cost in calls, told when the run ends; a run that made no call tells nothing */
  usage?: (entry: UsageRun) => void;
  /** why a document was read: called once per branch-out */
  trace?: (entry: { dealId: string; reason: string; docs: string[] }) => void;
  /** The deal's checklist, in its four layers. Without it the first pass checks nothing and there are no gaps. */
  checklist?: (deal: { id: string; name: string; product: string; sector: string } & Record<string, unknown>) => Checklist | Promise<Checklist>;
  /** where the outcome of each checklist item is kept, so that every PC on the deal shows the same gaps; in memory without it */
  shared?: Pick<Folder, 'list' | 'read' | 'append'> & Partial<Pick<Folder, 'size'>>;
  /** this PC's own folder: a copy of its check log is kept there, so lines the sync client loses can be put back */
  local?: Folder;
  installId?: string;
  /** this PC's name as the others see it, said beside the work it has claimed (see `claim`) */
  label?: string;
  /** the person at this PC, so the others can say who is doing a check with them */
  person?: () => string;
  /** the gate on parallel model work (modelGate.ts): this PC's own; tests give each PC of a pair one of its own */
  gate?: ModelGate;
  /** how many documents one call is given (default: control.limits.docsPerCall) */
  width?: number;
  /** most calls one search run of the chat agent makes (default: control.limits.searchCalls) */
  searchCalls?: number;
  /** percent of passes the standard model checks again, and the fewest it does (default: control.limits.sample*) */
  samplePercent?: number;
  sampleLeast?: number;
  /** a folder of more documents than this is read by the chat agent only once the person agrees (default: control.limits.folderDocs) */
  folderDocs?: number;
  /** findings or questions one search of them gives the chat agent a page (default: control.limits.searchPage) */
  searchPage?: number;
  /** how blacklines are read (default: control.blackline.pipeline): A, the model cannot see strike-through and colors; B, it can */
  blackline?: 'A' | 'B';
  /** about how many turns the chat agent takes before it answers with what it has (default: control.limits.chatTurns) */
  turns?: number;
  /** tokens at which a chat's kept conversation is compacted (default: control.limits.compactAt) */
  compactAt?: number;
  /** how the chat agent calls its tools in a kept conversation (default: control.models.toolCalls) */
  toolCalls?: ToolMode;
  /** how many checklist items are checked in one call (default: control.limits.itemsPerCall) */
  batch?: number;
  clock?: () => string; newId?: () => string;
  /** whether this PC's own check file is in sync with the shared folder (the shell asks Windows); in touch without it */
  inTouch?: () => boolean | Promise<boolean>;
  /** the times rounds work by (docs/architecture.md, Checks, and how PCs share them); the defaults are the design's, tests give short ones */
  timing?: Partial<Timing>;
  /** this PC's clock in milliseconds, for judging who is live; read from `clock` without it */
  now?: () => number;
  /** how a failed or empty AI call is asked again (src/backend/retry.ts); the control file's values unless set, tests give short waits */
  retry?: RetryOptions;
  /** aborted when the host stops: rounds start nothing more and their calls and waits end (#2009) */
  stopping?: AbortSignal;
}
/**
 * The times two or more PCs share a deal's checks by. `lapse`: a PC seen doing nothing for this long has gone, and a PC
 * out of sync with the shared folder for this long stops its part, so the two happen together (Issues
 * 204). `renew`: how often a member says it is still there. `watch`: how often a member looks at the log. `retryFirst`
 * and `retryMax`: the spacing of retries.
 */
export interface Timing {
  lapse: number;
  renew: number;
  watch: number;
  retryFirst: number;
  retryMax: number;
  /** how long a check keeps the person waiting while it cannot reach the model service */
  giveUp: number;
  /** after that, how often it tries again in the background */
  retryEvery: number;
}
/** the design's times, from the control file; tests give short ones through `timing` */
const TIMING: Timing = {
  lapse: control.timings.roundLapse, renew: control.timings.roundRenew, watch: control.timings.roundWatch,
  retryFirst: control.timings.roundRetryFirst, retryMax: control.timings.roundRetryMax, giveUp: control.timings.modelWait, retryEvery: control.timings.modelRetryEvery,
};


/** the library's abbreviations, each with the first long name in its group: searched as their long forms too, as a deal's own short names are */
const libraryShort: Record<string, string> = Object.fromEntries((control.lists.synonyms as string[][]).flatMap((g) => { const long = g.find((m) => /\s/.test(m) || !/^[A-Z][A-Z0-9&]*[A-Z0-9]s?$/.test(m)); return long ? g.filter((m) => m !== long && /^[A-Z][A-Z0-9&]*[A-Z0-9]s?$/.test(m)).map((m) => [m, long]) : []; }));
const SHEET = /\.(xlsx|xlsm|xlsb|xls|ods|csv)$/i;
/** the whole numbers from `from` up to, not including, `to` */
const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, k) => from + k);
/** the object in a reply, however loosely the model wrote it: see lenient.ts. `keys` are the fields that were asked for. */
/**
 * A Satisfied result whose every place has left the deal (or, recorded without places, every document read for it):
 * "Satisfied" always rests on a place that opens, so it shows as not settled, and the next check reads the item again
 * rather than glancing at it
 */
const unmoored = (l: { result?: string; where?: { docId: string }[]; docs?: string[] } | undefined, has: (docId: string) => boolean) =>
  // the places it was settled on decide, when it has any; the documents it was read against count only for a result recorded without places
  l?.result === 'ok' && (l.where?.length ? !l.where.some((x) => has(x.docId)) : !l.docs?.some(has));
/**
 * Whether a reply's JSON was finished: 'closed', 'open' when the service stopped partway (whatever it said of why), or
 * 'none' when the reply holds no JSON to speak of. The JSON starts at the object that holds `key`, or at a list of
 * objects, so brackets in words before it are not taken for it. A reply that ends as a list of objects ends is closed
 * whatever is inside it (a stray quote in a text would otherwise hide the end).
 */
const jsonEnd = (raw: string, key: string): 'closed' | 'open' | 'none' => {
  const named = raw.search(new RegExp(`\\{\\s*"${key}"\\s*:`)); const from = named >= 0 ? named : raw.search(/\[\s*\{/);
  if (from < 0) return 'none';
  // words after the JSON are not its end: looked at up to the last bracket
  if (/\}\s*\]\s*\}?$/.test(raw.slice(from, Math.max(raw.lastIndexOf('}'), raw.lastIndexOf(']')) + 1))) return 'closed';
  let depth = 0, quoted = false;
  for (let k = from; k < raw.length; k++) {
    const ch = raw[k];
    if (quoted) { if (ch === '\\') k++; else if (ch === '"') quoted = false; }
    else if (ch === '"') quoted = true;
    else if (ch === '{' || ch === '[') depth++;
    else if ((ch === '}' || ch === ']') && --depth === 0) return 'closed';
  }
  return 'open';
};
// the reason kept when a suggest-question reply named none of the shown questions and did not say "none"
const NAMES_NONE = 'Your last reply named no question of those shown, and did not say "none". '
  + 'Name one id from the lines that open and close each question, or "none".';
const UNMOORED = 'The documents it was settled on are no longer in this deal.';
/** A run in parts that stopped: a reply that could not be read says so, anything else is a failed call. */
const stoppedOn = (stopped: unknown) => (stopped as { code?: string }).code === 'unread'
  ? fail<never>({ kind: 'failed', message: UNREAD_REPLY, cause: causeOf(stopped) })
  : failure(stopped, UNREACHED);
/** sent after a prompt whose reply was cut off at the length limit, to ask for the whole reply again in less room */
const SHORTER = 'Your reply to this was cut off at the length limit. Send the whole reply again in the same form, about half as long: keep what matters most and say less about the rest.';

const BASE_RULES = `${DOCUMENT_JSON_RULE}
${SENTENCE_CITATIONS}
List the sources in marker order:
"sources": [{"doc": "its id", "page": 12, "quote": "a few words from that page"}]. \
For a spreadsheet give "cell": "Sheet name!B12" in place of "page".
Cite pages only: no clause, section or paragraph numbers. ${DOCUMENT_CITATION_RULE}
Never refer to a finding by an id or a code: say what it is about in words.
A calculation may use plain symbols (+ − × ÷ * / = %) without writing them out in words, like this: "CFADS / debt service = 41.2m / 31.2m = 1.32x". No LaTeX or other math markup: no \\frac, \\times, ^{…} or _{…}, and no $ around a formula.
Keep any one piece of text you write (a response, a finding's detail) under \
${MODEL_TEXT_MAX.toLocaleString('en-US')} characters: each goes into one spreadsheet cell.`;

/**
 * How every read of documents treats an advisor's report: vetted work and an early place to look, neither settled nor
 * above the documents themselves, and standing in for a document the advisor reviewed that the data room lacks.
 */
const ADVISOR_RULE = `Some documents are ${ADVISOR_REPORTS}. ${NOT_ADVISOR_REPORTS} `
  + 'An advisor’s report is vetted work: use it as a basis for your own, as one of the first places to look for an '
  + 'issue or a question, but do not take it as settled or weigh it above the documents themselves. Where the '
  + 'documents it covers are given, check it against them. Where it says it reviewed a document that is not given, '
  + 'name that document in "need" if seeing it would settle the point. If it cannot be had, rely on the report for it, '
  + 'cite the report, and do not call that document missing or raise a gap or finding only because it is not there.';
/** the system text of a read of documents; the issue sweep keeps BASE_RULES to still raise an advisor's own points */
const RULES = `${BASE_RULES}\n${ADVISOR_RULE}`;

type Outcome = 'ok' | 'finding' | 'gap' | 'unsettled';
/** One line of a deal's checklist results: what the first pass made of one item, or that a run got to the end. */
/**
 * `run` names the deal's set of documents when the item was checked, `docs` are the ones it was checked against, and
 * `need` is what a gap said would settle it. A `done` line lists the checklist and the deal's documents as they were.
 * `n` puts the lines in order: each is one more than the highest this PC had read, so a later line comes later
 * whatever the clock on the PC that wrote it says.
 */
interface CheckLine extends RLine, MemoLine {
  v: 1;
  at: string;
  item?: string;
  text?: string;
  result?: Outcome;
  finding?: string;
  run?: string;
  docs?: string[];
  need?: string;
  /** For a satisfied item, the places it was settled on. */
  where?: Omit<Source, 'doc'>[];
  /** For an unsettled item, what stopped it. */
  why?: string;
  /** What the search looked for to settle the item and how many documents answered each search. */
  trail?: { q: string; n: number }[];
  /** `done` is when the round finished, the same whichever PC writes it. */
  full?: FullCheck & { round?: string; done?: string };
  heard?: Heard;
  /** Work this PC has taken on. The claim lapses at `until` unless renewed. */
  claim?: Claim;
  release?: { keys: string[]; pc: string };
  /** A mark that waits for a person to choose between a finding's versions. */
  owed?: Owed;
  /** A mark owed earlier was written or is no longer needed. */
  paid?: Pick<Owed, 'finding' | 'why' | 'round'>;
  /** The memo's rating holds while the finding's words (`key`) stay the same. */
  n?: number;
}
/** a check log line may also say what the third-party reports sweep did (reports.ts) */
interface CheckLine { report?: ReportLine }
/** Paid work a PC has taken on for a deal: a run of checks, or describing documents. Another PC that sees it live leaves that work alone. */
interface Claim { keys: string[]; pc: string; label?: string; until: string }
/** how long a claim holds without being renewed, and how often a long run renews it */
const CLAIM_MS = control.timings.describeLapse, RENEW_MS = control.timings.describeRenew;
interface MarkEvidence {
  questions?: string[];
  round?: string;
}
/** A mark written by the next run on any PC after a person chooses between the finding's versions. */
interface Owed extends MarkEvidence {
  finding: string;
  why: string;
}
/** That a response on a question linked to no finding has been looked at: `said` names the response's wording, `findings` are the open findings it was judged able to change, and `against` every open finding it has been set against, so that it is set against each once. */
interface Heard { question: string; said: string; findings: string[]; against?: string[] }
/** That everything on a deal was checked: by the first pass getting to the end for the first time, or by a check of everything, quick or deep. */
interface FullCheck { mode: 'first' | 'quick' | 'deep'; items: number; findings: number; sample?: { size: number; overturned: number } }
const UNSAVED = 'The finding it raised could not be saved.';
/** the spot check, when more than `limits.deepOfferPercent` of it was overturned: a check of everything is offered */
export const deeper = (f: FullCheck | undefined, percent = control.limits.deepOfferPercent) => (
  f?.mode === 'quick' && f.sample && f.sample.size > 0 && f.sample.overturned * 100 > f.sample.size * percent
    ? f.sample : null
);
/** `weak` is a reply on an item that cannot be used: `why` says what is wrong with it, in words fit to send back, and `said` is what was sent */
/** `where` are the places an "ok" rests on (none when the fast model was only asked whether an item still stands). On a weak reply, `why` is what the model is told and `reason` what a person is told if the item ends up not settled. */
const JSON_ONLY = 'Reply with one JSON object and nothing else.';
/** the id a reply names among the ids shown, or null for "none" (the reply was checked by `namesOneShown`) */
const namedId = (text: string, shown: readonly string[]) =>
  questionIdsIn(text).find((id) => shown.includes(id)) ?? null;
/**
 * Whether a reply to the open-question match can be used: it names an id that was shown and none that was not, or says
 * "none". Any other reply is a failed one, asked again (#1105).
 */
const namesOneShown = (text: string, shown: readonly string[]) =>
  namesOnlyShown(text, shown) && (namedId(text, shown) !== null || /\bnone\b/i.test(text));
/** the rules for a draft from earlier responses alone, when no document bears on the question */
const PRIOR_RULES = 'Answer only from the earlier responses you are given: choose those that answer the question as it is asked. Reply with one JSON object and nothing else. Cite no documents: give "sources": [].';
/**
 * The record ids a page of the chat's document search was given besides its documents: those in its own question,
 * which carries what the main model looked for (#1665); nothing for a read that is not a page, which says its own
 */
const idsOfPage = (page: DealDoc[] | undefined, ask: string): string[] | undefined =>
  (page ? promptIdsIn(ask) : undefined);
/** the ids a brief's links name: {a few words|its id} */
const linkedIds = (text: string) => strings(json(text, 'paragraphs')?.paragraphs)
  .flatMap(findingLinkIds);

/** Remove citation and absence markers, then unwrap the memo's finding links. */
const withoutMemoMarks = (text: string, space = '') =>
  replaceFindingLinks(withoutMarks(text, space), (phrase) => phrase);
const MEMO_RISK_SHAPE = '{"paragraphs": ["one paragraph per string, with [n] or [absent]"], "sources": [...]}';

/** Count paragraph breaks inside strings, including the separator used to fit citations across paragraphs (#659). */
function memoRiskParagraphs(value: unknown): string[] {
  return prose(value).flatMap((paragraph) => paragraph.split(/\r?\n[^\S\r\n]*\r?\n|\u0000/))
    .filter((paragraph) => paragraph.trim());
}

/** Characters the memo file cannot carry; the document builder would drop or choke on them (#659, #806). */
const UNWRITABLE_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/;
const hasUnwritableText = (paragraphs: string[]) => UNWRITABLE_TEXT.test(paragraphs.join(' '));

/** Whether a write-up is within two paragraphs and the word target. Only a retry hangs on this (#806). */
function memoRiskFits(paragraphs: string[], ids: Set<string>): boolean {
  if (!paragraphs.length || paragraphs.length > 2) return false;
  if (hasUnwritableText(paragraphs)) return false;
  const prose = paragraphs.map((paragraph) => withoutMemoMarks(unid(paragraph, ids), ' ')).join(' ');
  const words = prose.match(/\S+/g) ?? [];
  return words.length > 0 && words.length <= control.memo.riskWords;
}

/** A Check verdict, or null when the reply gives none of the three. */
function verdictOf(reply: { verdict?: unknown } | null): 'yes' | 'partly' | 'no' | null {
  const verdict = word(reply?.verdict);
  return verdict === 'yes' || verdict === 'partly' || verdict === 'no' ? verdict : null;
}

/** A reconciled answer exactly as the model wrote it, or '' when the reply is empty. */
async function readCorrection(
  prompt: string, reply: Record<string, unknown> | null, again: Pick<ReadAgain, 'wrong'>,
): Promise<string> {
  if (!reply) return prompt;
  const previous = JSON.stringify(reply);
  const said = typeof again.wrong === 'function' ? await again.wrong(reply) : again.wrong;
  return replyCorrection(prompt, previous, said);
}

/**
 * A write-up is kept as the model gave it, however long, unless it is empty or has characters the memo file cannot
 * carry (never altered: the findings' own words stand instead) (#806). The prompt is the only guard against advice.
 */
function memoRiskKept(reply: Record<string, unknown>): boolean {
  const paragraphs = memoRiskParagraphs(memoWriteUp(reply)?.paragraphs);
  return paragraphs.length > 0 && !hasUnwritableText(paragraphs);
}

/** #810: a source in the list isn't evidence unless the fitted prose actually cites it. */
async function fitMemoRisk(
  group: RiskGroup, { reply, sent }: { reply: Record<string, unknown>; sent: Sent[] },
  ids: Set<string>, fit: ReturnType<typeof confirming>, keep: (why: string) => void,
): Promise<RiskGroup> {
  if (!sent.length) return group;
  if (!memoRiskKept(reply)) {
    keep('The write-up was empty or could not be written to the memo.');
    return group;
  }
  const paragraphs = writtenMemoRisk(reply, ids);
  const out = await fit(paragraphs.join(PARAGRAPH_SEAM), reply.sources as Cited[], sent, false, true);
  if (!splitCited(out.text, out.sources.length).some((piece) => piece.absent || piece.refs.length)) {
    keep('No citation in the write-up could be placed.');
    return group;
  }
  return { ...group, body: out.text.split(PARAGRAPH_SEAM).filter((p) => p.trim()), sources: out.sources };
}

/** A citation correction keeps each memo paragraph's placed evidence. */
export function completeMemoRisk(
  ids: Set<string>, fit: Parameters<typeof fittedRead>[3],
): NonNullable<ReadAgain['complete']> {
  const fitted = (reply: Record<string, unknown>, sent: Sent[]) =>
    fittedRead(writtenMemoRisk(reply, ids), reply, sent, fit);
  return (original, corrected, sent) => keepsPlaces(fitted(original, sent), fitted(corrected, sent));
}

/** The memo paragraphs that remain after removing bare parenthetical finding references. */
function writtenMemoRisk(reply: Record<string, unknown>, ids: Set<string>): string[] {
  return memoRiskParagraphs(reply.paragraphs).map((p) => unid(p, ids)).filter((p) => p.trim());
}

type Alike = { id: string; n: number; text: string; response: string; by: string; ai: boolean };

/** The distinct earlier responses the reply names, in reply order. */
function reusedResponses(reply: Record<string, unknown>, earlier: Alike[]): Alike[] {
  return [...new Set(listOf(reply.reused).map((x) => String(x).trim()))]
    .map((id) => earlier.find((q) => q.id === id))
    .filter((q): q is Alike => !!q);
}

/** Send unusable write-ups through the document reader's retry policy (#659). */
function memoRiskReadOptions(escalate: string, ids: Set<string>, fit: Parameters<typeof fittedRead>[3]) {
  const usable = (reply: Record<string, unknown>) => memoRiskFits(memoRiskParagraphs(reply.paragraphs), ids);
  const wrong = 'it is empty, has characters a document cannot hold, or is longer than '
    + `two paragraphs and ${control.memo.riskWords} words: shorten it to fit`;
  return {
    escalate, usable, wrong, retrySharedModel: true, complete: completeMemoRisk(ids, fit),
    cited: (reply: Record<string, unknown>) => memoRiskParagraphs(reply.paragraphs),
  };
}


/** North can refuse a native tool result with a 500 even after the connector's busy retries (#1886). */
function refusesToolMode(error: unknown, hasResults: boolean): boolean {
  const { code, status } = (error ?? {}) as { code?: string; status?: number };
  if (code === 'unreachable') return hasResults && status === 500 && !quotaFailure(error);
  if (code === 'gone' || code === 'toolong' || code === 'spent' || status === 403) return false;
  return hasResults || status === 400 || status === 422;
}

/** a call that waited for a sign-in as long as it may (src/backend/signInToken.ts): the service may be fine, nobody is signed in to it */
const signedOutErr = (e: unknown) => !!(e as { signedOut?: boolean } | undefined)?.signedOut;

type ShareFault = 'service' | 'storage' | 'other';
const STORAGE_AWAY = "The Punchlist folder can't be reached.";
const PART_FAILED = 'A check part failed.';

function shareFault(error: unknown): ShareFault {
  if (error instanceof PunchlistFolderFault) return 'storage';
  if (error instanceof UnreadCheckRecords && error.refusal.kind === 'unreachable'
    && error.refusal.reason === 'punchlistFolder') return 'storage';
  return unreachable(error) || signedOutErr(error) ? 'service' : 'other';
}

function localShareFailure(kind: 'storage' | 'other', cause: string): Result<never> {
  return fail({ kind: 'failed', message: kind === 'storage' ? STORAGE_AWAY : PART_FAILED, cause });
}

/** what a check asked for ends with when this PC is signed out: never that the service cannot be reached */
const SIGNED_OUT = `Waiting for ${SERVICE} sign-in. The check resumes once someone signs in.`;

/** the items after a part's first that are not in it: what each part of the duplicate check is also shown */
const unasked = (mine: number[], total: number) => {
  const own = new Set(mine);
  return range(mine[0] + 1, total).filter((g) => !own.has(g));
};
/** the size of a part of the issues check's pair comparisons (`limits.issuesBatch`, fewer when the limits are small) */
const pairSize = (pairs: PairPart[], each: (texts: string[]) => number, outLimit: number, inLimit: number) =>
  partSize({
    cap: control.limits.issuesBatch, out: 8, outLimit, in: each(pairs.map((p) => `${p.a} ${p.b}`)), inLimit,
  });
/** `items` in consecutive batches of at most `size` */
const inBatches = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, k) => items.slice(k * size, (k + 1) * size));
/** Each of `parts` asked by one of `most` workers; false once a part is unanswered, and then no more begin. */
async function allAsked<T>(most: number, parts: T[], ask: (part: T) => Promise<boolean>) {
  let next = 0;
  let whole = true;
  await inWorkers(most, parts.length, async () => {
    while (whole && next < parts.length) {
      try {
        whole = (await ask(parts[next++])) && whole;
      } catch (e) {
        whole = false;
        throw e;
      }
    }
  });
  return whole;
}
/** `most` workers (or fewer, when there are fewer `parts`) each run `work` until it has nothing left to take */
function inWorkers(most: number, parts: number, work: () => Promise<void>) {
  return Promise.all(Array.from({ length: Math.min(most, parts) }, work));
}

/** what a description holds, as the model is asked for it */
const describeFields = () => '"summary": two or three sentences: what it is, the parties, its date, what it covers.\n'
  + '"keywords": the terms someone would search for to find it. Include the other '
  + 'words people use for the same things (for a permit: consent, license, licence, approval), since it is found by '
  + 'these words.\n'
  + '"version" and "date": the version and date written inside the document, each as an object with numeric '
  + '"page" and exact "quote", or null if absent. Use the document itself and leave the words as written.';

/** the longest text the model is asked to write, as a person reads it */
const modelTextCells = () => MODEL_TEXT_MAX.toLocaleString('en-US');

/** what a draft of a response asks of the model; `prior` lists the earlier responses, if any were found */
function draftPrompt(questionText: string, prior: string, hasEarlier: boolean) {
  const unanswered = hasEarlier ? 'neither the documents nor those responses answer' : 'the documents do not answer';
  const cells = modelTextCells();
  return `Draft a response to this question from the documents: ${asData(questionText)}${prior}\n`
    + `If ${unanswered} it, say so with "status": "none" and nothing else.\n`
    + `The response must be under ${cells} characters (it goes into one Excel cell); `
    + 'if it would be longer, cut it down to what matters.';
}

/** what a chat says when none of its deals has a document indexed */
const noneIndexed = (inDeal: boolean) =>
  inDeal ? 'No documents have been indexed for this deal yet.' : 'No documents have been indexed yet.';

/**
 * What a chat request sets up for adding the questions a person pasted, which only a deal's own conversation does (not
 * Home, a finding or a question): the texts the model may take, and, with no document indexed, the model still being
 * asked, since adding needs no documents; it is told there are none and says so, in these words, if the question needs
 * them. Every other chat with none indexed gets `reply` at once.
 */
function pastedQuestionsSetup(
  i: Parameters<AiService['answer']>[0], about: string, noneIndexedYet: boolean,
): { about: string; reply?: string; pasted?: string[] } {
  const none = noneIndexed(!!i.dealId);
  const adds = !!i.dealId && !i.findingId && !i.questionId;
  if (noneIndexedYet && !adds) return { about, reply: none };
  const note = `${about}${about ? '\n' : ''}${none} If the question needs documents, answer that: "${none}"`;
  return { about: noneIndexedYet ? note : about, ...(adds ? { pasted: personWrote(i.history, i.message) } : {}) };
}

/** The parts of a check's state that are present: how the last check ended, and the one running now. */
function whatIsOn<Ended, Checking>(ended: Ended, checking: Checking) {
  return { ...(ended ? { ended } : {}), ...(checking ? { checking } : {}) };
}

/** The checklist the service builds from a deal's details, merged with the standard one. */
async function builtItems(
  build: AiOptions['checklist'],
  merge: (checklist: Checklist) => ChecklistItem[],
  dealId: string,
  about: DealAbout,
): Promise<ChecklistItem[]> {
  if (!build) return [];
  const details = { ...about, id: dealId, name: String(about.name ?? ''), product: String(about.product ?? '') };
  return merge(await build({ ...details, sector: String(about.sector ?? '') }));
}

/** Runs a read that may throw: its thrown text follows the lead-in `what` (#1646). */
async function attempt<Value>(what: string, run: () => Promise<Value>): Promise<Result<Value>> {
  try {
    return ok(await run());
  } catch (error) {
    return failedWith(what, error);
  }
}

/** A read of the checklist's results that throws fails with the thrown text kept (#1646). */
function unreadChecks<Args extends unknown[], Value>(read: (...args: Args) => Promise<Result<Value>>) {
  return async (...args: Args): Promise<Result<Value>> => {
    try {
      return await read(...args);
    } catch (error) {
      return failedWith('The checklist results could not be read', error);
    }
  };
}

export function nodeAi(o: AiOptions) {
  function whereIn(dealId: string): (rec: DocRecord) => string {
    let room: string | undefined;
    return (rec) => rec.folder === ATTACHED ? shownPath(rec, room ??= o.docs.attachedRoom(dealId)) : roomPath(rec);
  }

  const where = (rec: DocRecord, dealId: string) => whereIn(dealId)(rec);
  const clock = o.clock ?? (() => new Date().toISOString());
  const L = control.limits;
  const width = o.width ?? L.docsPerCall;
  const batch = Math.max(1, o.batch ?? L.itemsPerCall);
  let offered: Awaited<ReturnType<ModelService['models']>> | null = null;
  const models = async () => (offered ??= await o.service.models());
  // ── the words a search compares ─────────────────────────────────────────────────────────────────────────────────────
  /** a short name as a search compares it: "O&M" and "PPAs" as "om" and "ppa" */
  const shortKey = (k: string) => fold(tokens(k).join(''));
  /** Short names are learned from paths, so edits to indexed words and descriptions leave the cache valid. */
  const shorts = new Map<string, { from: string; map: Map<string, string[]> }>();

  function shortNamesFor(dealId: string): void {
    // #1587: built-in synonyms and learned initials expand a search only when the control file switches them on
    if (!control.search.builtInSynonyms) return;
    const path = whereIn(dealId);
    const paths = o.docs.records(dealId).map((rec) => path(rec));
    const from = JSON.stringify(paths);
    const cached = shorts.get(dealId);
    if (cached?.from === from) return;
    const learned = shortNamesIn(paths);
    const entries = Object.entries({ ...learned, ...libraryShort });
    const map = new Map(entries.map(([key, value]) => [shortKey(key), searchTerms(value)]));
    shorts.set(dealId, { from, map });
  }
  /**
   * The words of a text as they are compared: the word index's split (`indexWords`), with the search's filler words
   * left out, and, with `dealId`, every short name the deal's files use given its long form as well.
   */
  const words = (t: string, dealId?: string): Set<string> => {
    const long = dealId ? shorts.get(dealId)?.map : undefined;
    const out = new Set<string>();
    for (const w of searchTerms(t)) {
      out.add(w);
      for (const x of long?.get(w) ?? []) out.add(x);
    }
    return out;
  };

  // ── what it costs ───────────────────────────────────────────────────────────────────────────────────────────────────
  const costs = usageRecorder({ local: o.local, usage: o.usage && usageWhenOn(o.usage), clock });
  const { count } = costs;
  const logged: typeof costs.logged = (run, dealId, go) =>
    withFenceCodes(() => costs.logged(run, dealId, go));
  /** a call: what it is for (`kind`, for the usage log), and with `split`, a caller that asks about less when a reply is cut off rather than for a shorter reply */
  // `unusable`: a reply its caller cannot use however it reads, asked again as an empty one is (#1105)
  /** the error that says why a read gave no reply: a caller that passes one in `Ask.why` reads it when it gets null */
  type Why = { error?: Error };
  /** `strict`: a read that gives no reply throws, saying why, instead of returning null */
  type Ask = Parameters<ModelService['complete']>[0]
    & {
      kind: string; split?: boolean; unusable?: Unusable; strict?: boolean; why?: Why; first?: string;
      preparation?: Preparation;
    };
  /** the most tokens one reply from this model may hold, and one call to it may send, as the service says (limits.ts) */
  const outLimit = (model: string) => o.service.outputLimit?.(model) ?? control.limits.outputTokens;
  const inLimit = (model: string) => o.service.inputLimit?.(model) ?? control.limits.inputTokens;
  /** about how many tokens each of some texts adds to a request: their average, for sizing a part to the input limit (parts.ts) */
  const tokensEach = (texts: readonly string[]) => (texts.length ? Math.ceil(texts.reduce((n, t) => n + tokensOf(t), 0) / texts.length) + 4 : 0);
  /** The search call budget counts each try. Read-time descriptions run in the background. */
  const budget = new AsyncLocalStorage<{ left: number }>();
  /** counts one call against a search's calls; refuses it when they are spent (a search in a budget only) */
  const spend = (b: { left: number } | undefined) => {
    if (!b || b.left-- > 0) return;
    throw Object.assign(new Error('This search made as many calls as one search may.'), { code: 'spent' });
  };
  /** every call to the model is asked again quietly when it fails or comes back empty (src/backend/retry.ts) */
  const retried = retrier(o.retry);
  /** A failed storage read can recover. Other typed refusals are returned without another attempt. */
  const loadDealContext = (dealId: string) => settled(() =>
    retried(() => readDealContext(o.repo, dealId), (result) => !result.ok && result.error.kind === 'failed'));

  /** A failed annotation read gets another try. A successful partial listing is sent as read (#1780, #1781). */
  const readAnnotations = <T>(name: string, read: () => Promise<Result<T>>): Promise<T> => retried(async () => {
    // Keep filesystem error codes out of the model service's retry decisions.
    const result = await settled(read);
    if (result.ok) return result.value;
    throw new Error(`${name}: ${result.error.message}`);
  });

  /**
   * The comment and note lines a document's prompt entry carries: Word and converted files through the change
   * reader, decks through the deck reader, and speaker notes (#1782, #1784, #1786).
   */
  async function annotationLines(dealId: string, rec: DocRecord, id: string, share: ChangeShare): Promise<string[]> {
    const lines: string[] = [];
    const commentCount = rec.comments ?? 0;
    if (commentCount && DIRECT_DECK.test(rec.name)) {
      const comments = await retried(async () => {
        const result = await o.docs.deckComments?.(dealId, rec.docId);
        if (result?.ok && result.value.length >= commentCount) return result.value;
        const message = result?.ok === false ? result.error.message : 'Comments could not be read';
        throw new Error(`${rec.name}: ${message}`);
      });
      lines.push(...deckCommentLines(id, comments, share));
    } else if ((rec.tracked || rec.comments) && !isSheetName(rec.name)) {
      const changes = o.docs.changes && await readAnnotations(rec.name, () => o.docs.changes!(dealId, rec.docId));
      lines.push(...changeLines(id, commentCount, share, changes));
    }
    if (rec.notes) {
      const notes = o.docs.notes && await readAnnotations(rec.name, () => o.docs.notes!(dealId, rec.docId));
      lines.push(...notesLines(id, rec.notes, share, notes));
    }
    return lines;
  }

  /** keep a failure the work carried on from, in the failure log */
  const keptFailure = (what: string, id: string, error: unknown) => keepFailure(o.failures, what, id, error, clock());
  /**
   * Keep a model reply the app could not use, once for each try, with why, the reply, and the provider and model id
   * (Decision: a failure keeps its reason). `said` is what the call's `Unusable` answered, `true` for an empty reply.
   */
  const keptRejection = (what: string, kind: string, model: string, reply: string, said: boolean | string) =>
    keptFailure(what, kind, rejectedReply(model, reply, said, reply.trim() ? '' : 'The reply was empty.'));
  /**
   * A reply that was read but has nothing the app can use, such as no paragraphs or a text over the target: kept as it
   * came with why (Decision: a failure keeps its reason). Returns the error that says so.
   */
  const unusedReply = (kind: string, model: string, reply: unknown, why: string): Error => {
    const refused = rejectedReply(model, typeof reply === 'string' ? reply : JSON.stringify(reply ?? null), true, why);
    keptFailure('rejected reply', kind, refused);
    return refused;
  };
  /** the failure of a reply that could not be used, with why when it is known */
  const unusableFailure = (refused: Error | undefined) =>
    fail<never>({ kind: 'failed', message: UNREAD_REPLY, ...(refused ? { cause: causeOf(refused) } : {}) });
  /** where a check run keeps why it carried on after an error */
  const keptCheck = (dealId: string) => (cause: string) => keptFailure('check', dealId, cause);
  /** how many model replies have come back; a batch reads the round log again after each (`readAfterEachAnswer`) */
  let modelAnswers = 0;
  function cutOffFenceText(error: unknown, model: string, kind: string, what: string): string {
    const cause = namedFailure(error, model);
    const partial = (error as { text?: string })?.text ?? '';
    if (!isCutOff(error) || !fenceCodeReason(partial)) throw cause;
    keptFailure(what, kind, cause);
    return partial;
  }

  /** a reply that failed, nothing in it or what its caller cannot use (#1105), is asked again (retry.ts) */
  const complete = async ({ kind, split: _split, unusable, first, why, ...input }: Ask): Promise<string> => {
    const b = kind === 'describe' ? undefined : budget.getStore();
    // each try is counted in the usage log and against a search's calls, since each is paid for; a search out of calls is not asked again
    // a call whose last reply failed says why when it asks again: ids it was not given, or text over the target (#1665)
    const tries = reasonedTries(first);
    let fence: string | false = false;
    const raw = await retried(async () => {
      const { kind: _kind, preparation: _preparation, ...prepared } = await confirmPrepared(
        { ...input, kind }, o.docs.confirmPresent, missingSource,
      );
      spend(b);
      const asked = withDataRule(tries.prompted(prepared));
      let sentChars: number | undefined;
      let reply = '';
      let use: TokenUse | undefined;
      try {
        reply = await o.service.complete(
          asked, (reported) => { use = addUse(use, reported); }, (chars) => { sentChars = chars; },
        );
        modelAnswers++;
        return reply;
      } catch (error) {
        reply = cutOffFenceText(error, asked.model, kind, 'cut-off reply');
        return reply;
      } finally {
        count(kind, asked, String(reply ?? ''), use, sentChars);
      }
    }, async (r) => {
      const text = String(r ?? '');
      // one that stops before its end is left to the cut-off handling (`whole`): its last citation may be cut (#1162)
      fence = fenceCodeReason(text);
      const other = !text.trim() || (!unfinished(text) && await unusableSaid(unusable, text));
      const said = fence ? fence + (typeof other === 'string' ? other : '') : other;
      const refused = tries.failed(said, unusable && !fence ? text : undefined);
      // the reason `tries` worked out (such as a length said in numbers) is kept, not only the verdict's yes
      if (refused) keptRejection('rejected reply', kind, input.model, text, tries.reason || said);
      return refused;
    });
    if (!fence) return raw;
    // The retry log holds the raw reply. JSON readers still get to recover with another model or keep earlier text.
    const error = rejectedReply(input.model, undefined, tries.reason, 'It echoed a document fence code.');
    if (!why) throw error;
    why.error = error;
    return '';
  };
  /**
   * Ask, and read the reply. A reply that cannot be read even loosely is sent back once to the model that wrote it, with
   * no documents, to be sent again as valid JSON; what comes back is read the same way. Null when neither can be read.
   * Throws when the service fails. `kind` says what the call is for, for the usage log. With `fix` false there is no
   * second call. A first attempt always has one, since it is the cheapest cure: no documents go with it. The attempts
   * that follow a failed first attempt have none, so that one failure is not paid for three times over.
   */
  /** what `phrase` has phrased for a deal in a run that then failed, by point, so asking again asks only for the rest */
  const phraseKept = new Map<string, Map<string, string>>();
  // points that failed alone, per deal, by their key: asking again (Retry) puts them last, after the points that were only
  // held up beside them, so those come back first; they are still split and asked alone like any other
  const phraseFailed = new Map<string, Set<string>>();
  /** a point `phrase` is asked to put as a question, by its record id (ports: AiService.phrase) */
  type PhrasePoint = PhraseItem;
  /** a point's key, by which `phraseKept` and `phraseFailed` know it from one run to the next */
  const phraseKey = (x: PhrasePoint) => JSON.stringify([x.kind, x.what, x.need]);
  /** a point as one line of a `phrase` call: its kind, what is unresolved, and what would settle it */
  const phraseLine = (x: PhrasePoint) =>
    `[${x.kind}] ${foldWhitespace(x.what)}${x.need ? ` — needed: ${foldWhitespace(x.need)}` : ''}`;
  /** a point as a `phrase` call lists it: by its record id, never a per-prompt label, so parts count the id (#1162) */
  const phrasePromptLine = (x: PhrasePoint) => ({ id: x.id, text: phraseLine(x) });
  /** what `reword` asks for a part of a checklist (#1162) */
  const rewordAsk = (model: string, part: string[]): Ask =>
    ({ kind: 'reword', split: true, model, system: JSON_ONLY, unusable: overlongText, prompt: rewordPrompt(part) });
  /** why a `phrase` reply brought no question back, as the run's failure says it when no point gets one */
  const phraseWhy = (cut: boolean, reply: { items?: unknown } | null) => {
    if (cut) return `${SERVICE}’s reply was cut off, so nothing was added`;
    if (reply && Array.isArray(reply.items)) return `${SERVICE} left a point without a question, so nothing was added`;
    return `${SERVICE}’s reply could not be read, so nothing was added`;
  };
  /** the entries of a `phrase` reply: each one's place in the call, by its id exactly (#1162), and its text */
  const phraseEntries = (reply: { items?: unknown } | null, ids: string[]) => {
    const at = new Map(ids.map((id, m) => [id, m]));
    return (listOf(reply?.items) as { id?: unknown; text?: unknown }[]).map((x) => ({
      m: typeof x?.id === 'string' ? at.get(x.id) : undefined,
      text: typeof x?.text === 'string' && x.text.trim() ? x.text : '',   // as the model wrote it (#1215)
    }));
  };
  /** the places a reply gives more than one question: such a question is not known to belong to either */
  const givenTwice = (items: { m?: number }[]) =>
    new Set(items.filter((x, j) => x.m !== undefined && items.findIndex((y) => y.m === x.m) !== j).map((x) => x.m));
  /**
   * A `phrase` reply that names a point by an id it was not shown, in its words or as an entry's id, or has a question
   * over the target, is asked again (#1162); an entry with no id is left to `phraseGot`, as before
   */
  const phraseUnusable = (ids: string[]) => (text: string) => {
    const entries = listOf(readJson(text, ['items'])?.items) as { id?: unknown }[];
    const named = entries.filter((x) => isObject(x) && x.id !== undefined).map((x) => x.id);
    return unshownIdsReason(text, ids, named) || overlongText(text);
  };
  /**
   * Whether the entries of a `phrase` reply name an id the call did not show, as `phraseUnusable` reads them; the
   * last entry of a cut reply is left out, since it may be cut short, its id with it (#1162)
   */
  const namesUnshown = (
    reply: { items?: unknown } | null, cut: boolean, unusable: (text: string) => boolean | string,
  ) => {
    const entries = listOf(reply?.items);
    return unusable(JSON.stringify({ items: cut ? entries.slice(0, -1) : entries }));
  };
  /**
   * The questions of a `phrase` reply, by place in the call: only an entry with one of the call's ids is kept, even
   * for a point asked alone, so stray text is never taken for a question; the last entry of a cut reply may be cut
   * short, so it is left out
   */
  const phraseGot = (items: { m?: number; text: string }[], cut: boolean) => {
    const twice = givenTwice(items);
    const got = new Map<number, string>();
    let last = -1;
    for (const x of items) {
      if (x.m === undefined || !x.text) continue;
      last = x.m;
      if (!twice.has(x.m)) got.set(x.m, x.text);
    }
    if (cut) got.delete(last);
    return got;
  };
  /**
   * One `phrase` call: the questions that came back whole, by place in `points`, whether the reply was cut off, and
   * why, when none came back. Each point is named by its record id, not a running number, and a question is
   * taken only for an id of this call, so a reply that leaves a point out, or puts two in another order, cannot move a
   * question onto another point. A reply cut off, whether the service says so or its JSON is left open, keeps what
   * came before its last entry; a whole reply with a stray quote in it is read as whole. Any other error is thrown.
   */
  async function askPhrase(model: string, points: PhrasePoint[]) {
    const ids = points.map((x) => x.id);
    const unusable = phraseUnusable(ids);
    const prompt = phrasePrompt(points.map(phrasePromptLine));
    const asked = await phraseText({ kind: 'phrase', model, system: JSON_ONLY, prompt, unusable });
    const reply = json<{ items?: unknown }>(asked.raw, 'items');
    const cut = asked.cut || jsonEnd(asked.raw, 'items') === 'open';
    const said = namesUnshown(reply, cut, unusable);
    // a whole reply was kept by `complete`, try by try; one cut off never reached its check, so it is kept here
    if (said && cut) keptRejection('rejected reply (cut off)', 'phrase', model, asked.raw, said);
    // a reply still naming an id it was not shown when its tries ran out brings nothing: the part fails (#1162)
    if (said) return { got: new Map<number, string>(), cut: false, why: refusedPhraseWhy(said) };
    // prose that `complete` took as a reply, with no `items` in it, is kept as it came (empty ones, by `complete`)
    if (!reply?.items && asked.raw.trim()) keptFailure('unreadable reply', 'phrase', unreadReply(model, asked.raw));
    const got = phraseGot(phraseEntries(reply, ids), cut);
    return { got, cut, why: got.size ? '' : phraseWhy(cut, reply) };
  }
  /** a `phrase` call's reply text, and whether the service said it was cut off; any other error is thrown */
  async function phraseText(ask: Ask): Promise<{ raw: string; cut: boolean }> {
    try {
      return { raw: String(await complete(ask) ?? ''), cut: false };
    } catch (e) {
      if (!isCutOff(e)) throw e;
      return { raw: (e as { text?: string }).text ?? '', cut: true };
    }
  }
  /** why a refused `phrase` reply brought nothing: it is said so, and the failure log says why (#2018) */
  const refusedPhraseWhy = (said: boolean | string) =>
    `${phraseWhy(false, null)}${typeof said === 'string' ? ' (the reply was refused; the failure log says why)' : ''}`;
  /** some points of a `phrase` run, by kind (gaps, then findings), leaving out a kind with none */
  const phraseByKind = (points: PhrasePoint[], part: number[]) =>
    (['gap', 'finding'] as const).map((kind) => part.filter((k) => points[k].kind === kind)).filter((l) => l.length);
  /**
   * A part whose whole reply brought nothing, to ask again: split by kind when it holds both (so a model that fails
   * every finding fails only parts of findings), otherwise in halves; nothing for a single point, offered for Retry
   */
  const splitPhrasePart = (points: PhrasePoint[], part: number[]) => {
    const kinds = phraseByKind(points, part);
    if (kinds.length > 1) return kinds;
    const half = Math.ceil(part.length / 2);
    return part.length > 1 ? [part.slice(0, half), part.slice(half)] : [];
  };
  /**
   * One `phrase` run: its points, what came back for them so far (`out`: a question, null for Retry, or not yet), the
   * deal's kept questions and points that failed alone, the lists still to ask, and why the last reply brought nothing
   */
  type PhraseRun = {
    points: PhrasePoint[];
    had: Map<string, string>;
    failed: Set<string>;
    out: (string | null | undefined)[];
    queue: number[][];
    leftOut: number[];
    why: string;
  };
  /** a `phrase` run: points kept from a failed run are not asked; points that failed alone before are asked last */
  const phraseRunFor = (dealId: string, points: PhrasePoint[]): PhraseRun => {
    const had = phraseKept.get(dealId) ?? new Map<string, string>();
    phraseKept.set(dealId, had);
    const failed = phraseFailed.get(dealId) ?? new Set<string>();
    phraseFailed.set(dealId, failed);
    const out = points.map((x) => had.get(phraseKey(x)));
    const todo = range(0, points.length).filter((k) => out[k] === undefined);
    const was = (k: number) => failed.has(phraseKey(points[k]));
    const queue = [todo.filter((k) => !was(k)), todo.filter(was)].filter((l) => l.length);
    return { points, had, failed, out, queue, leftOut: [], why: '' };
  };
  /**
   * One part of a `phrase` run asked, for inParts: a cut reply is handed to it (parts.ts); what a whole reply leaves
   * is asked again: the points it left out with those the rest of the list leaves (keepPhrased), a part that brought
   * nothing split (splitPhrasePart); a single point that brought nothing is offered for Retry (null)
   */
  const askPhrasePart = async (run: PhraseRun, model: string, part: number[]): Promise<PartReply<string>> => {
    const reply = await askPhrase(model, part.map((k) => run.points[k]));
    run.why = reply.why || run.why;
    const alone = part.length === 1 && !reply.got.size;
    if (alone) run.failed.add(phraseKey(run.points[part[0]]));      // asked last by a later run
    if (reply.cut) return { got: reply.got, cut: range(0, part.length).filter((m) => !reply.got.has(m)) };
    if (alone) run.out[part[0]] = null;
    if (reply.got.size) run.leftOut.push(...part.filter((_, m) => !reply.got.has(m)));
    else run.queue.push(...splitPhrasePart(run.points, part));
    return { got: reply.got };
  };
  /** what one list of a `phrase` run brought back (inParts), kept in the run */
  const keepPhrased = (run: PhraseRun, list: number[], done: PartsDone<string>) => {
    for (const [at, text] of done.got) {
      const key = phraseKey(run.points[list[at]]);
      run.out[list[at]] = text;
      run.had.set(key, text);
      run.failed.delete(key);
    }
    for (const at of done.left) run.out[list[at]] = null;      // cut off even alone (parts.ts): offered for Retry
    // not asked, as three points in a row were cut off alone (parts.ts): asked again as a list of their own
    if (done.unasked.length) run.queue.push(done.unasked.map((at) => list[at]));
    // the points the list's whole replies left out, asked again together, a list for each kind, in parts as any list
    run.queue.push(...phraseByKind(run.points, run.leftOut));
    run.leftOut = [];
  };
  /** a reply's text with its white space collapsed */
  const clean = (t: unknown) => oneLine(String(t ?? ''));
  // #1739: Preview supplies the source bytes without adding an attachment to the deal.
  async function issuesListFile(input: Parameters<NonNullable<AiService['issuesList']>>[0], model: string) {
    const { dealId, doc, bytes } = input;
    try {
      const preview = bytes && o.docs.wantedPreview?.(doc, bytes);
      const wanted = bytes ? (preview ? [preview] : []) : await o.docs.wanted(dealId, [doc.docId], 'model');
      const file = (await o.keeper.ensure(wanted))[doc.docId];
      if (!file) {
        const cause = `${doc.doc} left this PC's copy or is not available here.`;
        missingSource({ dealId, rec: doc }, cause);
        return fail({ kind: 'failed', message: 'The file could not be read', cause });
      }
      const preparation = bytes ? undefined : prepareSources([{ dealId, rec: doc, file }]);
      return ok({ files: [file], preparation });
    } catch (error) {
      const named = namedFailure(error, model);
      keptFailure('sending issues list', doc.docId, named);
      return failure(named, 'The file could not be read');
    }
  }

  /** the findings an issues-list call shows, from and to: a share of them, or all when there is no share */
  type FindingShare = [number, number];
  /** the ids of the findings an issues-list call shows (#1162) */
  const shownFindingIds = (findings: { id: string }[], share?: FindingShare) =>
    findings.slice(...(share ?? [0, findings.length])).map((f) => f.id);
  /** what a point repeats: an earlier point, or a finding by its id, exactly, among those its call showed (#1162) */
  const sameOf = (findings: { id: string }[], said: unknown, k: number, share?: FindingShare) => {
    const point = /^P\s*(\d+)$/i.exec(clean(said));
    if (point) return +point[1] >= 1 && +point[1] <= k ? { point: +point[1] - 1 } : undefined;
    return typeof said === 'string' && shownFindingIds(findings, share).includes(said) ? { finding: said } : undefined;
  };
  /**
   * An issues-list reply whose "same" names a finding its call did not show, asked again (#1162); none ("") and an
   * earlier point are not finding ids
   */
  const sameUnusable = (findings: { id: string }[], share?: FindingShare) => (text: string) => {
    const shown = shownFindingIds(findings, share);
    const rows = listOf(json<{ points?: unknown }>(text, 'points')?.points).filter(isObject);
    const named = rows.map((row) => row.same).filter((v) => clean(v) !== '' && !/^P\s*\d+$/i.test(clean(v)));
    return unshownIdsReason(text, shown, named);
  };

  // Issues-list replies use the shared retry path without a separate model repair (#1887).
  const { askIssueArray, askIssueSort, askIssuePairs } = issuesListReplies((input, keys) =>
    askJson({ ...input, kind: 'issuesList', split: true, system: JSON_ONLY }, keys, undefined, false),
    (reply, said, model) => keptRejection('rejected reply (cut off)', 'issuesList', model, reply, said));

  /**
   * An issues list's points, read from its file in one call, as every other document is read: the model gives each
   * point with the words the list gives it and the number or reference the list gives it (#1026). The reply is
   * not paged, checked against the file's text or matched to it. The shared retry policy asks again for an unreadable
   * reply. A reply cut off at the length limit fails the whole-file read.
   */
  async function readIssuePoints(
    name: string, source: Pick<Ask, 'files' | 'preparation'>, model: Ask['model'],
  ): Promise<Result<{ n: string; text: string }[]>> {
    const prompt = [
      `${name} is an issues list: the points one party raises on a deal's documents. List every point of it, in order.`,
      'For each: "n": its number or reference as the list writes it ("" when it has none); "text": the point, in the',
      'list\'s own words exactly as written. Never reword, shorten or merge. Leave out headings, introductions',
      'and notes that raise no point.',
      'Reply as JSON: {"points": [{"n": "1", "text": "…"}]}',
    ].join('\n');
    const ask = { model, ...source, prompt };
    try {
      const reply = await askIssueArray<{ n?: unknown; text?: unknown }>(ask, 'points');
      // the list's own words, number and point alike, are the reply's as given, spacing and line breaks included;
      // a point with no words (or only white space) is no point (#1059)
      const given = (v: unknown) => (typeof v === 'string' ? v : '');
      return ok(reply.map((p) => ({ n: given(p?.n), text: given(p?.text) })).filter((p) => p.text.trim()));
    } catch (e) {
      if ((e as { code?: string })?.code === 'unread') return unusableFailure(e as Error);
      return failure(e, 'The file could not be read');
    }
  }
  /** a reply read as JSON, or none (`unusable`) when its caller cannot use it once its tries ran out (#1105) */
  async function usableJson<T>(text: string, keys: string[], unusable?: Unusable) {
    const said = unusable ? await unusable(text) : false;
    if (said) return { got: null, unusable: said };
    return { got: json<T>(text, ...keys), unusable: false as const };
  }
  const repairJson = ({ model, preparation }: Ask, raw: string, keys: string[], shape?: string) =>
    complete({ kind: 'fix', model, preparation, system: JSON_ONLY, prompt: jsonRepairPrompt(raw, keys, shape) });

  /** Memo post-fit checks can refuse a parsed reply; keep its original text and the model that actually wrote it. */
  const memoOriginal = Symbol('memo reply as received');
  type MemoOriginal = { model: string; raw: string };
  type DocumentReply = Record<string, unknown> & { paragraphs?: unknown; [memoOriginal]?: MemoOriginal };
  const trackMemoReply = <T>(input: Ask, reply: T, raw: string): T => {
    if ((input.kind === 'memoRisk' || input.kind === 'memoSummary') && reply && typeof reply === 'object') {
      return { ...reply, [memoOriginal]: { model: input.model, raw } };
    }
    return reply;
  };
  const keptMemoReply = (kind: string, dealId: string, original: MemoOriginal | undefined, why: string) => {
    if (original) keptFailure(kind, dealId, rejectedReply(original.model, original.raw, true, why));
  };

  function documentReply(value: DocumentReply, sent: Sent[]) {
    const original = value[memoOriginal];
    if (!original) return ok({ reply: value, sent });
    const { [memoOriginal]: _, ...reply } = value;
    return ok({ reply, sent, original });
  }

  async function askJson<T = Record<string, unknown>>(input: Ask, keys: string[], shape?: string, fix = true): Promise<T | null> {
    const why: Why = input.why ?? {};
    why.error = undefined;   // a reason is for this read only: one asked again does not keep the last one's
    const reply = await readAsked<T>(input, keys, shape, fix, why);
    if (reply || !input.strict) return reply;
    // a caller that cannot go on without a reply is thrown why there is none (Decision: a failure keeps its reason)
    if (codeOf(why.error) === SOURCE_GONE) throw why.error;
    throw unreadError(input.model, why.error);
  }
  async function readAsked<T>(
    input: Ask, keys: string[], shape: string | undefined, fix: boolean, why: Why,
  ): Promise<T | null> {
    const raw = await whole({ ...input, why }, keys).catch((error: unknown) => {
      if (codeOf(error) !== SOURCE_GONE) throw error;
      why.error = error as Error; // confirmPrepared already kept the named omissions.
      return '';
    });
    if (why.error) return null;
    const read = await usableJson<T>(raw, keys, input.unusable);
    // an unusable reply was kept by `complete`, try by try; one that is not JSON is kept here, with what repair gave
    if (read.got) return trackMemoReply(input, read.got, raw);
    if (read.unusable) return unread(why, rejectedReply(input.model, undefined, read.unusable));
    // an empty reply was kept by `complete`, try by try
    if (!String(raw ?? '').trim()) return unread(why, rejectedReply(input.model, undefined, true, 'It was empty.'));
    if (!fix) return keptUnread(input, raw, why);
    const fixed = await repairedText(input, keys, shape, raw, why);
    if (typeof fixed !== 'string') return null;
    if (unfinished(fixed)) {
      keptUnread(input, raw);   // the reply that needed repair, though its repair was cut off
      throw cutReply(cutOff('The repaired reply stopped before its end', fixed), keys);
    }
    return readRepaired<T>(input, keys, raw, fixed, why);
  }
  /** what repair gave for a reply that is not JSON, or null (with `why`) when the repair call itself failed */
  async function repairedText(
    input: Ask, keys: string[], shape: string | undefined, raw: string, why: Why,
  ): Promise<string | null> {
    try {
      return await repairJson(input, raw, keys, shape);
    } catch (e) {
      keptUnread(input, raw, why);   // the reply that needed repair, whatever became of the repair
      if (unreachable(e)) throw e;
      if (isCutOff(e)) throw cutReply(e, keys);
      keptFailure('json reply retry', input.kind, e);
      return unread(why, e as Error);
    }
  }
  /** the error of a read that gave no reply: it says `unread` as the callers that translate it expect, and why */
  const unreadError = (model: string, cause?: Error) =>
    namedFailure(Object.assign(new Error(UNREAD_REPLY, { cause }), { code: 'unread' }), model);
  const unread = (why: Why, error: Error): null => {
    why.error = error;
    return null;
  };
  /** a repaired reply read as any reply is; one refused, or still not JSON, is kept as it came and gives no answer */
  async function readRepaired<T>(
    input: Ask, keys: string[], raw: string, fixed: string, why: Why,
  ): Promise<T | null> {
    const again = await usableJson<T>(fixed, keys, input.unusable);
    if (again.got) {
      keptUnread(input, raw, undefined, 'unreadable reply (repaired)');   // the first reply, though the repair worked
      return trackMemoReply(input, again.got, fixed);
    }
    keptUnread(input, raw);
    // an empty repair was kept by `complete`, try by try, so it is not kept a second time
    if (!again.unusable && !fixed.trim()) return unread(why, unreadReply(input.model));
    if (!again.unusable) return keptUnread(input, fixed, why, 'unreadable reply (after repair)');
    keptRejection('rejected reply', input.kind, input.model, fixed, again.unusable);
    return unread(why, rejectedReply(input.model, undefined, again.unusable));
  }
  /** a reply that could not be read as the JSON asked for, even after repair: kept as it came, and no answer */
  function keptUnread(input: Ask, raw: string, why?: Why, what = 'unreadable reply'): null {
    keptFailure(what, input.kind, unreadReply(input.model, String(raw ?? '')));
    return why ? unread(why, unreadReply(input.model)) : null;
  }
  /**
   * A reply cut off at the output limit, whether the service said so or its JSON stops partway (limits.ts, decisions:
   * Cut-off output): `code: 'cutoff'`, with `partial`, what could be read before the cut. The last entry of a list in it
   * may itself be cut short, so a caller keeps only the entries before it.
   */
  const cutReply = (e: unknown, keys: string[]) => Object.assign(e as Error, { code: 'cutoff', partial: json((e as { text?: string }).text ?? '', ...keys) });
  /**
   * The text of a reply that came to its end. A reply cut off at the output limit is asked for once more, shorter, unless
   * the caller asks about less instead (`split`); one cut off still throws (`cutReply`). A cut reply is never sent on to
   * be repaired, as its repair would read as whole.
   */
  async function whole(input: Ask, keys: string[]): Promise<string> {
    for (let shorter = false; ; shorter = true) {
      let raw: string;
      try { raw = await complete(shorter ? { ...input, prompt: `${input.prompt}\n\n${SHORTER}` } : input); }
      catch (e) { if (!isCutOff(e)) throw e; if (input.split || shorter) throw cutReply(e, keys); continue; }
      if (!unfinished(raw)) return raw;
      if (input.split || shorter) throw cutReply(cutOff('The reply stopped before its end', raw), keys);
    }
  }

  /**
   * One turn of a conversation the model service keeps, read as askJson reads a reply. A reply that cannot be read is
   * sent back once in the same conversation, to be sent again as valid JSON. Throws when the service fails, and with
   * `code: 'gone'` when it no longer has the conversation.
   */
  /** `tried`: tries a turn already had in the conversation it failed in, before the chat asked it again as a new one (agent.ts) */
  type Talk = Ask & ConverseInput & {
    tried?: number; reason?: string; alreadyMissing?: ReadonlySet<string>;
  };
  /** a turn's reply as text: its text, or the tool calls it made */
  const conversedText = (r: Conversed) => r.text || JSON.stringify(r.calls ?? '');
  /**
   * the reply a caller's check of it reads: the tool calls where there are any, as the loop reads them (`replyOf`),
   * else the text; words a service sends along with a call are not the reply
   */
  const checkedText = (r: Conversed) => (r.calls?.length ? JSON.stringify(r.calls) : r.text);
  const conversationReply = (reply: Conversed) => reply.calls?.length
    ? `${reply.text}\n${checkedText(reply)}`
    : reply.text;
  const conversationFenceReason = (reply: Conversed) => fenceCodeReason(conversationReply(reply));

  /** a turn its caller still cannot use fails as an empty one in a conversation does, to be asked again (#1105) */
  async function refuseUnusable(r: Conversed, input: Pick<Talk, 'unusable' | 'model' | 'kind' | 'conversation'>) {
    const said = input.unusable ? await input.unusable(checkedText(r)) : false;
    if (!said) return;
    // a turn inside a kept conversation is not asked again here, so its refusal is kept now; any other was kept
    // try by try in `converse`
    if (!refusalKept.has(r)) {
      keptRejection('rejected reply (kept conversation)', input.kind, input.model, checkedText(r), said);
    }
    // a reason that names ids goes on to the new conversation the turn is asked again in (agentTalk.ts; #1665); the
    // error names the provider and model id, and the refused reply is on the line kept above
    throw rejectedReply(input.model, undefined, said);
  }
  /** the replies whose refusal `converse` has already kept */
  const refusalKept = new WeakSet<Conversed>();
  // Ordinary kept-turn failures are not retried here: the service may already hold the turn and its files.
  // A whole fence echo is different: a correction can continue from that reply without resending the turn.
  const converse = async ({ kind, tried, unusable, reason, alreadyMissing, ...input }: Talk) => {
    const b = budget.getStore();
    const tries = reasonedTries(reason);
    const once = async (
      request: ConverseInput & { preparation?: Preparation },
    ): Promise<Conversed & { cut?: true }> => {
      const { kind: _kind, preparation: _preparation, ...prepared } = await confirmPrepared(
        { ...request, kind }, o.docs.confirmPresent, missingSource, alreadyMissing,
      );
      spend(b);
      const asked = withDataRule(prepared);
      let reply = '';
      let use: TokenUse | undefined;
      try {
        const r = await o.service.converse!(asked, (u) => { use = addUse(use, u); });
        reply = conversedText(r);
        return r;
      } catch (error) {
        reply = cutOffFenceText(error, asked.model, kind, 'cut-off conversation reply');
        return { text: reply, conversation: asked.conversation ?? '', cut: true };
      } finally {
        count(kind, asked, String(reply ?? ''), use);
      }
    };

    const kept = !!(input.results?.length || input.conversation);
    if (kept) {
      const first = await once(tries.prompted(input));
      return correctKeptFence(first, input, kind, tried, once);
    }
    const result = await retried(() => once(tries.prompted(input)), async (r) => {
      const empty = !String(r.text ?? '').trim() && !r.calls?.length;
      const fence = conversationFenceReason(r);
      const said = fence || empty || await unusableSaid(unusable, checkedText(r));
      const refused = tries.failed(said);
      if (refused) {
        const raw = fence ? conversationReply(r) : checkedText(r);
        keptRejection('rejected reply (new conversation)', kind, input.model, raw, said);
        refusalKept.add(r);
      }
      return refused;
    }, tried);
    const fence = conversationFenceReason(result);
    if (fence) throw rejectedReply(input.model, undefined, fence);
    return result;
  };

  /** Reply to the rejected turn itself, including refusals for any tool calls that must receive results. */
  async function correctKeptFence(
    first: Conversed & { cut?: true }, input: ConverseInput, kind: string, tried: number | undefined,
    once: (request: ConverseInput) => Promise<Conversed & { cut?: true }>,
  ): Promise<Conversed> {
    let reply = first;
    let fence = conversationFenceReason(reply);
    if (!fence) return reply;
    const keep = (reason: string) =>
      keptRejection('rejected reply (kept conversation)', kind, input.model, conversationReply(reply), reason);
    keep(fence);
    if (!reply.cut && reply.conversation && (tried ?? 0) < retried.retries()) {
      const corrected = await retried(async () => {
        const prompt = String(fence).trim();
        const results = reply.calls?.map(({ id }) => ({ id, text: prompt }));
        try {
          return { reply: await once({ model: input.model, conversation: reply.conversation, prompt,
            ...(input.tools ? { tools: input.tools } : {}), ...(results?.length ? { results } : {}) }) };
        } catch (error) {
          // Do not replay a correction the service may already have received.
          return { error };
        }
      }, (attempt) => {
        if (!attempt.reply) return false;
        reply = attempt.reply;
        fence = conversationFenceReason(reply);
        if (fence) keep(fence);
        return !!fence && !reply.cut && !!reply.conversation;
      }, (tried ?? 0) + 1);
      if ('error' in corrected) throw corrected.error;
      if (!fence) return reply;
      // This turn already used its quiet retries. Do not replay it in a fresh conversation.
      throw Object.assign(rejectedReply(input.model, undefined, fence), { retryable: false });
    }
    throw rejectedReply(input.model, undefined, fence);
  }
  /** models that refused a way of calling tools in this run of the app, and the way they stepped down to */
  const stepped = new Map<string, ToolMode>();
  /** models and the step down that one unclear refusal suggested, until the model takes tool results again */
  const doubted = new Set<string>();
  /** a turn's reply: the first tool it called, as the JSON block would name it ("answer" is the answer itself), or its text read as that block */
  const replyOf = (r: Conversed, keys: string[]) => {
    const c = r.calls?.[0];
    return c ? replyOfCall(c) : json(r.text, ...keys);
  };
  /** a turn's result: its reply, or null with `unread`, why the model's reply could not be read (agentKit.ts Talked) */
  const out = (r: Conversed, reply: Record<string, unknown> | null, tokens = r.tokens, unread?: Error) => ({
    reply,
    conversation: r.conversation,
    ...(tokens !== undefined ? { tokens } : {}),
    ...(r.calls?.length ? { calls: r.calls.map((c) => c.id) } : {}),
    ...(unread ? { unread } : {}),
  });
  /** the error to throw for a failed turn: a model refusing tool results is said so (`code: 'tools'`) */
  const turnFailure = (e: unknown, input: Talk) =>
    input.tools && refusesToolMode(e, !!input.results?.length) ? Object.assign(e as Error, { code: 'tools' }) : e;
  /** one turn's reply, or the cut-off error that came instead */
  type Turned = { r: Conversed } | { cut: unknown };
  async function turned(asked: Talk, input: Talk): Promise<Turned> {
    try {
      return { r: await converse(asked) };
    } catch (e) {
      if (!isCutOff(e)) throw turnFailure(e, input);
      return { cut: e };
    }
  }
  /** a turn cut off at the output limit, said so or stopping partway, is asked once more for a shorter reply */
  async function converseWhole(input: Talk, keys: string[]): Promise<Conversed> {
    const first = await turned(input, input);
    if ('r' in first && !unfinished(first.r.text ?? '')) return first.r;
    const second = await turned({ ...input, prompt: `${input.prompt}\n\n${SHORTER}` }, input);
    if ('cut' in second) throw cutReply(second.cut, keys);
    if (unfinished(second.r.text ?? '')) {
      throw cutReply(cutOff('The reply stopped before its end', second.r.text), keys);
    }
    return second.r;
  }
  async function talkJson(input: Talk, keys: string[], shape: string): Promise<Talked> {
    const r = await converseWhole(input, keys);
    // the model took tool results: an earlier passing 500 is forgotten
    if (input.results?.length) doubted.delete(`${input.model}\nhybrid`);
    await refuseUnusable(r, input);
    const got = replyOf(r, keys);
    const empty = !String(r.text ?? '').trim();
    // an empty turn inside a conversation: failed, not answered. The chat asks it again as a new conversation (agent.ts;
    // decisions: Retries), since only a turn that begins one is asked again here
    if (!got && input.conversation && empty && !r.calls?.length) {
      // a turn inside a kept conversation never reaches `converse`'s tries, so its empty reply is kept here
      keptRejection('empty reply (kept conversation)', input.kind, input.model, '', true);
      throw namedFailure(new Error('The reply was empty.'), input.model);
    }
    if (got) return out(r, got);
    // an empty reply to a turn that begins a conversation: no answer, and the cause says so
    if (empty) return out(r, null, r.tokens, rejectedReply(input.model, undefined, true, 'It was empty.'));
    return sentBackOnce(input, keys, shape, r);
  }
  /** a reply that could not be read as JSON, kept as it came, with the error that says so */
  function keptUnreadReply(input: Talk, text: string, what: string): Error {
    const error = unreadReply(input.model, text);
    keptFailure(what, input.kind, error);
    return error;
  }
  /** the turn that asks the model to send its last reply again as valid JSON, read as any turn is */
  async function repairedTurn(input: Talk, keys: string[], shape: string, r: Conversed) {
    const f = await converse({
      kind: 'fix',
      model: input.model,
      conversation: r.conversation,
      preparation: input.preparation,
      alreadyMissing: input.alreadyMissing,
      prompt: `Your reply cannot be read as one JSON object in this shape: ${shape}. `
        + 'Send it again as valid JSON, changing nothing else.',
      ...(input.tools ? { tools: input.tools } : {}),
    });
    // a cut repair is never shown either
    if (unfinished(f.text ?? '')) throw cutReply(cutOff('The repaired reply stopped before its end', f.text), keys);
    await refuseUnusable(f, { ...input, kind: 'fix', conversation: r.conversation });
    const fixed = replyOf(f, keys);
    const first = String(r.text ?? '');
    // the first reply is kept too, though the repair worked
    if (fixed) {
      keptUnreadReply(input, first, 'unreadable reply (repaired)');
      return out(f, fixed, f.tokens ?? r.tokens);
    }
    keptUnreadReply(input, first, 'unreadable reply');
    const after = keptUnreadReply(input, String(f.text ?? ''), 'unreadable reply (after repair)');
    return out(f, null, f.tokens ?? r.tokens, after);
  }
  /**
   * A turn whose reply is not the JSON asked for is sent back once in its conversation, to be sent again as valid JSON.
   * What cannot be used after that is kept, as it came, and gives no reply.
   */
  async function sentBackOnce(input: Talk, keys: string[], shape: string, r: Conversed) {
    try {
      return await repairedTurn(input, keys, shape, r);
    } catch (e) {
      // the reply that needed repair is kept even when the repair call could not be made
      const original = keptUnreadReply(input, String(r.text ?? ''), 'unreadable reply');
      if (unreachable(e) || codeOf(e) === SOURCE_GONE) throw e;
      // a refusal of the repaired reply (ids it was not given) goes up with its reason, so the kept conversation is
      // asked again in full and told what it named (#2018); it was kept when it was refused
      if ((e as { reason?: unknown } | null)?.reason) throw e;
      keptFailure('json reply retry', input.kind, e);
      // what the repair call itself said is the cause, as the provider said it
      return out(r, null, r.tokens, e instanceof Error ? namedFailure(e, input.model) as Error : original);
    }
  }

  // ── what a document is: asked only of documents that are read ───────────────────────────────────────────────────────
  // 'licence' is the UK spelling on purpose: other parties name documents that way, and search must find them
  type DescriptionReply = { summary?: unknown; keywords?: unknown; version?: unknown; date?: unknown };

  /** a description as a reply gave it, or null when it has no summary */
  function reviewOf(reply: DescriptionReply | null | undefined): Review | null {
    if (!reply || typeof reply.summary !== 'string' || !reply.summary.trim()) return null;
    const keywords = typeof reply.keywords === 'string' ? reply.keywords.split(/[,;\n]/) : reply.keywords;
    const stated = statedOf(reply);
    return { summary: reply.summary, keywords: strings(keywords), ...(stated ? { stated } : {}) };
  }
  /**
   * What a document is, said by the fast model from the document itself. Null when its reply cannot be used. Throws
   * when the service fails.
   */
  async function review(dealId: string, doc: DocRecord, fileId: string): Promise<Review | null> {
    const prompt = `Describe the document ${doc.name}.\n${describeFields()}\n`
      + `Reply as JSON: {${DESCRIPTION_SHAPE}}`;
    const files = [fileId];
    const preparation = prepareSources([{ dealId, rec: doc, file: fileId }]);
    const input = { kind: 'describe', model: (await models()).fast, system: JSON_ONLY, files, preparation, prompt };
    return reviewOf(await askJson<DescriptionReply>(input, ['summary', 'keywords']));
  }
  const asked = new Set<string>();                                               // documents queued or being described now
  const failed = new Map<string, { tries: number; at: string }>();               // failures seen by this run of the app, for when there is nowhere shared to count them
  const waiting = new Map<string, { ids: string[]; run: Promise<void> | null }>();
  const descriptionKey = (dealId: string, docId: string) => `${dealId}/${docId}`;
  /** whether a document may be described now: no description, not queued, and not resting after failed tries */
  function canDescribe(dealId: string, r: DocRecord, now: number): boolean {
    if (r.summary !== undefined || asked.has(descriptionKey(dealId, r.docId))) return false;
    const mine = failed.get(descriptionKey(dealId, r.docId));
    const f = mine && (!r.undescribed || mine.tries > r.undescribed.tries) ? mine : r.undescribed;
    return !f || (f.tries < control.limits.describeTries
      && now - Date.parse(f.at) >= control.timings.describeRest * 5 ** (f.tries - 1));
  }
  /** one more failed try to describe a document, counted here and, where it can be, on every PC */
  function missedDescription(dealId: string, id: string, was?: DocRecord) {
    const k = descriptionKey(dealId, id);
    failed.set(k, { tries: Math.max(failed.get(k)?.tries ?? 0, was?.undescribed?.tries ?? 0) + 1, at: clock() });
    try {
      o.docs.undescribed?.(dealId, id);
    } catch (error) {
      noted(error, 'marking a document as not described');
      // counted here all the same
    }
  }
  /** what a description round's groups use of this backend (descriptionRound.ts) */
  const describing: DescriptionPort = {
    records: (dealId) => o.docs.records(dealId), shared: () => !!o.shared, claimedElsewhere, claim, release,
    send: async (dealId, id) => {
      const model = (await models()).fast;
      const record = o.docs.records(dealId).find(({ docId }) => docId === id);
      return record ? (await loadModelSources(dealId, [record], model))[id] : undefined;
    },
    review, describe: (dealId, id, r) => o.docs.describe!(dealId, id, r), missed: missedDescription, unreachable,
    keptFailure,
  };
  /**
   * Have these documents described, if they have not been: in the background, a few at a time, as a run of its own in
   * the usage log. Nothing waits for it unless it asks to (`described`).
   *
   * A document the model gives nothing usable for, or that cannot be sent, is tried again only when it is next read,
   * and only after a rest (`timings.describeRest` after the first failure, five times as long after each
   * further one). After `limits.describeTries` failures it is not asked
   * about again, on any PC: it is still found by its path and its words. A service that cannot be reached is not a
   * failure of the document: the round stops, and what was left is queued again the next time it is read.
   */
  function describeSoon(dealId: string, docIds: string[]) {
    if (!o.docs.describe) return;
    const recs = new Map(o.docs.records(dealId).map((r) => [r.docId, r]));
    const now = Date.parse(clock());
    const add = [...new Set(docIds)].filter((id) => {
      const r = recs.get(id);
      return !!r && canDescribe(dealId, r, now);
    });
    if (!add.length) return;
    const key = (id: string) => descriptionKey(dealId, id);
    for (const id of add) asked.add(key(id));
    const q = waiting.get(dealId) ?? { ids: [], run: null }; waiting.set(dealId, q); q.ids.push(...add);
    // #2009: a round outlives the read that queued it and ends with the host, never with that read's request
    const round = (run: () => Promise<void>) => withoutSignInRequest(
      () => withHostStop(o.stopping, () => costs.outsideRun(() => logged('describe', dealId, run))),
    );
    q.run ??= round(async () => {
      await null;                                                                // so that `q.run` is set before anything below can clear it
      try {
        await describeQueue(describing, dealId, q.ids, (id) => asked.delete(key(id)));
      } finally {
        // cleared in the same step as the queue is seen empty: a document queued after that starts a new round
        q.run = null;
      }
    }).catch((error) => noted(error, 'the description queue'));
  }
  // ── third-party reports: every issue an outside advisor raises is a finding (reports.ts) ──
  const writes = { repo: o.repo, clock, announce: o.announce };
  const reportSweeps = new ReportSweeps({
    later: (work) => later(work),
    sweep: (dealId) => logged('reports', dealId, () => reports(dealId)),
    unreachable,
    retryEvery: () => T.retryEvery,
  });
  /** sweep a deal's reports in the background, after a check gets to the end and after a first pass */
  const reportsSoon = (dealId: string) => reportSweeps.soon(dealId);
  /** this PC's claims on a deal's work by key (reports, descriptions): only another PC's claim keeps it out */
  async function claimFree(dealId: string, keys: string[]) {
    if (!o.shared) return keys;
    const elsewhere = await claimedElsewhere(dealId, keys);
    const free = keys.filter((k) => !elsewhere.has(k));
    await claim(dealId, free);
    return free;
  }
  async function reports(dealId: string) {
    const all = o.docs.records(dealId);
    if (!all.length) return;
    let shut = new Map<string, string>();
    try {
      shut = o.docs.shut?.(dealId, all.map((r) => r.docId)) ?? shut;
    } catch (error) {
      noted(error, 'reading the documents that are shut');
      // none known
    }
    const { docs, earlier, familyOf } = reportCandidates(
      all, { where: roomPath, shut, blacklines: cleanOf(dealId) }, linkReads(dealId) ?? [],
    );
    const records = new Map(all.map((record) => [record.docId, record]));
    const m = await models();
    await sweepReports({
      dealId, docs, earlier,
      family: (id) => {
        const family = familyOf.get(id);
        if (!family) return undefined;
        const room = o.docs.attachedRoom(dealId);
        const handle = (docId: string) => docId;
        return {
          text: familyBlock(family, records, handle, room),
          selected: family.chosen ? family.selectedDocId : null,
          handles: family.drafts.map((draft) => draft.docId),
          prepared: familyPresencePart(dealId, family, records, handle, room),
        };
      },
      where: whereIn(dealId), system: BASE_RULES, models: { fast: m.fast, standard: m.standard },
      workstreams: WORKSTREAMS, workstreamOf,
      lines: async () => (await lines(dealId)).flatMap((l) => (l.report ? [l.report] : [])),
      say: async (report) => { await say(dealId, { report }); },
      claim: (keys) => claimFree(dealId, keys),
      release: async (keys) => {
        if (!o.shared) return;
        await release(dealId, keys).catch((error) => noted(error, 'releasing report claims'));
      },
      again: () => reportsSoon(dealId),
      ask: (input, keys, back) => back
        ? askSentBack(input, keys, back.usable, back.wrong, undefined, back.citations, back.complete)
        : askJson(input, keys),
      unusable: (sent, keys, shown, listed) => docsUnusable(sent, false, keys, where, shown, [], listed),
      kept: (reply, said, model) => keptRejection('rejected reply (cut off)', 'report', model, reply, said),
      send: async (rec, share, model) => {
        const { files, preparation, listing, got, listedHandles } =
          await sendForDeals(sentOf(dealId, [rec]), false, share, model);
        return got.length ? { files, preparation, listing, sent: got, listedHandles } : null;
      },
      fit: (text, cited, sent) => fitConfirmed(text, cited, sent, false, true),
      findings: () => knownFindings(o.repo, dealId),
      raise: (id, issue) => raiseFinding(writes, dealId, id, issue),
      cite: async (id, add) => {
        const gone = await checkPlacedSources(o.docs.confirmPresent, dealId, add, missingSource);
        const { sources } = presentPlacedText(dealId, [], add, gone);
        return !sources.length || citeFinding(writes, id, sources);
      },
      mark: async (id, why) => { await mark(id, why); },
      newId: () => `f_${(o.newId ?? ulid)()}`,
    });
  }

  /** resolves when the documents of a deal that were waiting to be described have been */
  const described = (dealId: string): Promise<void> => waiting.get(dealId)?.run ?? Promise.resolve();

  /** how well a document's record answers to these words: its folder and name, the words it uses most, and what the fast model said of it if it has been described */
  function score(d: DocRecord, path: string, q: Set<string>, dealId: string): number {
    const terms = [path, d.name, ...(d.words ?? []), d.summary ?? '', ...(d.keywords ?? [])];
    const have = words(terms.join(' '), dealId);
    return distinctWordOverlap(q, have);
  }
  /**
   * How well each of a deal's documents answers to these words, by document id. With this PC's word index: name and folder
   * path 10, title 4, body by BM25, each word by how rare it is; what the fast model said of a document
   * (summary and search terms) counts as its title does. Without the index, the count of words its record answers to.
   */
  const scores = (dealId: string, recs: DocRecord[], q: Set<string>): Map<string, number> => {
    const path = whereIn(dealId);
    const ix = o.docs.wordIndex;
    if (!ix) return new Map(recs.map((r) => [r.docId, score(r, path(r), q, dealId)]));
    const by = ix.score(dealId, q, recs.map((r) => ({
      docId: r.docId, named: words(`${path(r)} ${r.name}`, dealId),
    })));
    const told = ix.score(dealId, q, recs.filter((r) => r.summary || r.keywords?.length || !ix.has(dealId, r.docId)).map((r) => ({ docId: r.docId, named: words(`${r.summary ?? ''} ${(r.keywords ?? []).join(' ')} ${ix.has(dealId, r.docId) ? '' : (r.words ?? []).join(' ')}`, dealId) })), true);
    // `told` is scored on those words alone (not the index's title and body again), as if they were the name (10); the summary and search terms count as the title (4). A document this PC has not read yet is found by its shared most-used words too.
    for (const [id, n] of told) by.set(id, (by.get(id) ?? 0) + (n * 4) / 10);
    return by;
  };
  const linkReads = (dealId: string): LinkRead[] | null => o.linksNow ? o.linksNow(dealId) : [];

  function draftsInOrder(dealId: string, all: DocRecord[], order: DocRecord[]): DocRecord[] {
    const found = families(all.map((rec) => ({ docId: rec.docId, path: roomPath(rec) })), linkReads(dealId) ?? []);
    return keepFamiliesTogether(found, order);
  }
  /** each blackline of a deal, by id, with its clean draft's id; null when that is unclear, false when it stands alone (blacklines.ts) */
  const cleanOf = (dealId: string) => kindsOf(dealId).pairs;
  /**
   * A deal's blacklines, what each was compared against (docs/blackline-provenance-design.md),
   * worked out again only when the deal's documents change: every ranking and every answer asks for them.
   */
  const SECONDARY_AHEAD = 2;
  interface Kinds {
    key: string;
    pairs: Map<string, string | null | false>;
    against: Map<string, Against>;
    secondary: Set<string>;
    candidates: Map<string, Family[]>;
  }
  let kinds = new Map<string, Kinds>();
  function kindsOf(dealId: string, recs = o.docs.records(dealId)) {
    const links = linkReads(dealId);
    const documents = recs.map((r) => {
      const copies = (r.copies ?? []).map((c) => [c.folder, c.rel]);
      return [r.docId, r.folder, r.rel, r.name, copies];
    });
    const key = JSON.stringify([documents, links?.map(({ link, inConflict }) => [link.id, link.rev, inConflict])]);
    const had = kinds.get(dealId);
    if (links !== null && had?.key === key) return had;
    const candidates = new Map<string, Family[]>();
    const pairs = cleanDrafts(recs, links ?? [], candidates);
    const against = againstOf(recs, pairs, links ?? []);
    const secondary = new Set([...against].filter(([, relation]) => relation !== 'own').map(([id]) => id));
    const k = { key, pairs, against, secondary, candidates };
    if (links !== null) kinds.set(dealId, k);
    if (kinds.size > 50) kinds = new Map([...kinds].slice(-25));
    return k;
  }
  /** whether a source cited from these documents is one of this deal's own, which may be a main source */
  const mainIn = (sent: Sent[], x: Source) => { const sec = new Map<string, Set<string>>(); const of = (d: string) => sec.get(d) ?? (sec.set(d, kindsOf(d).secondary), sec.get(d)!); return sent.some((s) => s.rec.docId === x.docId && (!x.dealId || x.dealId === s.dealId) && !of(s.dealId).has(x.docId)); };
  /**
   * each blackline of a deal, by id, with its clean draft's record, worked out once for a whole list: pairing each of
   * many documents on its own would look the deal's blacklines up again for every one of them
   */
  function cleanDraftsOf(dealId: string): Map<string, DocRecord> {
    const all = new Map(o.docs.records(dealId).map((r) => [r.docId, r]));
    const out = new Map<string, DocRecord>();
    for (const [id, c] of cleanOf(dealId)) {
      const clean = c ? all.get(c) : undefined;
      if (clean) out.set(id, clean);
    }
    return out;
  }
  /** these documents, each blackline's clean draft put just before it when it is not there already */
  function withClean(dealId: string, recs: DocRecord[]): DocRecord[] {
    const cleans = cleanDraftsOf(dealId);
    if (!cleans.size) return recs;
    const out: DocRecord[] = [];
    for (const r of recs) {
      const clean = cleans.get(r.docId);
      if (clean && !recs.includes(clean) && !out.includes(clean)) out.push(clean);
      out.push(r);
    }
    return out;
  }
  function byScoreAndPath(left: { n: number; at: string }, right: { n: number; at: string }): number {
    return right.n - left.n || (left.at < right.at ? -1 : left.at > right.at ? 1 : 0);
  }

  /**
   * A document whose local text read came back empty (a scan, most often) cannot be ruled out by any words, so a word
   * search keeps it. The model reads the original file (#1661).
   */
  const hasNoLocalText = (r: DocRecord) => r.words !== undefined && !r.words.length;
  /** With `hits`, rank only documents that answer to the words. */
  /** Use only this PC's standing sightings when ranking, without locating every candidate (#417). */
  const sightedRecords = (dealId: string) => {
    const records = o.docs.records(dealId);
    const sighted = o.docs.sightedForModel?.(dealId, records.map(({ docId }) => docId));
    return sighted ? records.filter(({ docId }) => sighted.has(docId)) : records;
  };

  function ranked(
    dealId: string,
    what: string,
    not: Set<string>,
    hits = false,
    pre?: { all: DocRecord[]; bl: ReturnType<typeof cleanOf> },
  ): DocRecord[] {
    const q = words(what, dealId);
    const all = pre?.all ?? sightedRecords(dealId);
    const bl = pre?.bl ?? cleanOf(dealId);
    const recs = eligibleForSearch(all, bl).filter((r) => !not.has(r.docId));
    const s = scores(dealId, recs, q);
    const path = whereIn(dealId);
    const order = recs.map((r) => ({ r, n: s.get(r.docId) ?? 0, at: path(r) }))
      .filter((x) => !hits || x.n > 0 || hasNoLocalText(x.r))
      .sort(byScoreAndPath).map((x) => x.r);
    return presentSearch(dealId, all, order);
  }
  /**
   * Sources that are never a main one take at most `SECONDARY_AHEAD` places among this deal's own documents: the rest
   * follow all of them, in their order, so a data room with a hundred blacklines never crowds the
   * deal's own documents out of a call, and nothing is left out of the ranking (docs/blackline-provenance-design.md).
   */
  function aside(dealId: string, order: DocRecord[], all?: DocRecord[]): DocRecord[] {
    const sec = kindsOf(dealId, all).secondary; if (!sec.size) return order;
    const ahead: DocRecord[] = []; const after: DocRecord[] = []; let n = 0;
    for (const r of order) (sec.has(r.docId) && n++ >= SECONDARY_AHEAD ? after : ahead).push(r);
    return [...ahead, ...after];
  }
  /** A blackline with an unclear clean draft is excluded. A standalone one can be read. */
  function eligibleForSearch(all: DocRecord[], pairs: ReturnType<typeof cleanOf>): DocRecord[] {
    return all.filter(({ docId }) => pairs.get(docId) !== null);
  }

  function presentSearch(dealId: string, all: DocRecord[], order: DocRecord[]): DocRecord[] {
    return draftsInOrder(dealId, all, aside(dealId, order, all));
  }

  async function rankForSearch(dealId: string, query: string): Promise<Result<DocumentRanking>> {
    if (!o.meaning) {
      shortNamesFor(dealId);
      return ok({ records: top(dealId, query, new Set(), Infinity), meaningIndex: null });
    }
    if (!query.trim()) return ok(emptyMeaningRanking());
    const all = o.docs.records(dealId);
    const eligible = eligibleForSearch(sightedRecords(dealId), kindsOf(dealId, all).pairs);
    return rankMeaning(o.meaning, dealId, query, eligible, {
      pathOf: whereIn(dealId),
      present: (scored) => presentSearch(dealId, all, scored),
    });
  }

  const searchRanking = (deals: string[], query: string) =>
    rankChatDocuments(deals, !!o.meaning, (dealId) => settled(() => rankForSearch(dealId, query)));

  /** The per-deal order before chat batching, with absolute positions and coverage. */
  async function rankedDocuments(dealId: string, query: string): Promise<Result<RankedDocuments>> {
    const ranked = await rankForSearch(dealId, query);
    if (!ranked.ok) return ranked;
    let attachedRoom: string | undefined;
    const items = ranked.value.records.map((rec, index) => ({
      docId: rec.docId,
      name: rec.name,
      folder: shownFolder(rec, rec.folder === ATTACHED ? (attachedRoom ??= o.docs.attachedRoom(dealId)) : ''),
      rank: index + 1,
    }));
    return ok({ items, meaningIndex: ranked.value.meaningIndex });
  }
  /** one page of the chat's document search, read by the helper under a search's budget of calls (`budgetOf`) */
  function readSearchPage(budgetOf: { left: number }, deals: string[], model: string, ask: string,
    docs: DealDoc[]): Promise<Looked> {
    const shape = '{"text": "what they say, with [n] or [absent]", "sources": [...]}';
    return budget.run(budgetOf, () => read('search', deals, model, ask, '', {}, shape, undefined, { page: docs }));
  }
  /**
   * The documents in a folder a person named, in the order to read them for something, across the deals asked
   * about, ranked by word score and then by path, with a family kept together at its strongest hit (#1802). A
   * blackline whose clean draft is unclear is left out, as everywhere else. `near` are the data room's folders a level
   * or two down, when the name matches none, so that the model can name one that is there.
   */
  async function folderList(deals: string[], said: string, what: string): Promise<FolderFound> {
    const q = words(what);
    const shownAs = new Set<string>();
    const folders: string[] = []; const per: { dealId: string; rec: DocRecord }[][] = []; const near = new Set<string>();
    for (const dealId of folderReadDeals(deals, said)) {
      const all = o.docs.records(dealId);
      const room = o.docs.attachedRoom(dealId);
      const { dirs, found, shown, includes } = foldersNamed(all, said, room, dealId);
      if (!found.length) { for (const d of dirs) if (d.split('/').length <= 2) near.add(d); continue; }
      shownAs.add(shown);
      folders.push(...found);
      const bl = cleanOf(dealId);
      const recs = sightedRecords(dealId).filter((r) => includes(r) && bl.get(r.docId) !== null);
      if (!recs.length) continue;
      shortNamesFor(dealId);
      const s = scores(dealId, recs, q);
      const path = whereIn(dealId);
      const scored = recs.map((r) => ({ r, n: s.get(r.docId) ?? 0, at: path(r) })).sort(byScoreAndPath);
      const order = draftsInOrder(dealId, all, scored.map((x) => x.r));
      per.push(order.map((rec) => ({ dealId, rec })));                                         // the ranking is the order (#286)
    }
    // across deals, in turn: each deal's first, then each deal's second, and so on
    const docs: { dealId: string; rec: DocRecord }[] = []; for (let i = 0; per.some((p) => i < p.length); i++) for (const p of per) if (i < p.length) docs.push(p[i]);
    const asked = [...shownAs].join('; ') || undefined;
    return { folders, docs, asked, near: folders.length ? [] : [...near].sort().slice(0, 40) };
  }
  /** The agent's search: the top of the ranking by the words the agent chose, only files that answer to them. */
  function top(dealId: string, what: string, not: Set<string>, room: number): DocRecord[] {
    const q = words(what, dealId);
    const list = ranked(dealId, what, not);
    const s = scores(dealId, list, q);
    return list.filter((r) => (s.get(r.docId) ?? 0) > 0 || hasNoLocalText(r)).slice(0, Math.max(0, room));
  }
  /** several lists as one, taking each list's first, then each one's second, and so on: no list crowds out the others */

  /** the searches made for an item and how many documents answered each: kept on its result, shown on a gap */
  type Trail = { q: string; n: number }[];
  /** the records of `ids` this deal has, each once, in the order given: the first `room` of them (nothing is picked) */
  function recordsFor(dealId: string, ids: string[], room: number): DocRecord[] {
    const recs = sightedRecords(dealId);
    const given = ids.map((id) => recs.find((r) => r.docId === id)).filter((r): r is DocRecord => !!r);
    return given.filter((r, i, all) => all.indexOf(r) === i).slice(0, Math.max(0, room));
  }
  /**
   * The documents the check agent chooses to read for a request; none is picked by words (the path of a finding's
   * recheck, #1442). Empty when the agent ran and read nothing; throws when the agent failed or the service cannot be
   * reached, so a failed search is never taken for a data room with nothing in it.
   */
  async function findFor(dealId: string, request: string): Promise<string[]> {
    if (!o.docs.records(dealId).length) return [];                     // nothing in the data room to look through
    const model = (await models()).fast;
    const run = { agent: checkAgent(agentKit, agentOpts), model, dealId, kept: keptCheck(dealId) };
    return findDocuments(run, { id: 'read', text: request }, FIND_FOR);
  }
  /** a second round's agent that failed adds nothing: the first answer stands; an unreachable service still throws */
  function sameUnlessUnreachable(e: unknown): string[] {
    if (unreachable(e)) throw e;
    return [];
  }
  /** the documents a read starts with: what it must have, then what the agent chose, `room` in all, each once */
  function startFrom(dealId: string, must: string[], found: string[], room: number): DocRecord[] {
    return withClean(dealId, recordsFor(dealId, [...must, ...found], room));
  }
  /**
   * What the model is told of a blackline: the clean draft is the truth for the deal's terms,
   * and a change it reports from the blackline is its reading of the markup, cited to the blackline's page. With
   * pipeline A the markup's strike-through and colors may not reach it, so deleted words can read as kept ones.
   */
  function blacklineLine(s: Sent, attached: Sent[], cleanId: string | null | false, against: Against,
    idOf: (x: Sent) => string, retryPath: (doc: DealDoc) => string, hasCandidates: boolean): string {
    const id = idOf(s);
    const clean = cleanId ? attached.find((x) => x.rec.docId === cleanId) : undefined;
    const rec = cleanId && !clean ? o.docs.records(s.dealId).find((r) => r.docId === cleanId) : undefined;
    // a standalone blackline: no clean draft is in the data room, so what it shows is never taken as the deal's terms
    const of = clean
      ? `its clean draft is ${idOf(clean)}. ${idOf(clean)} is what the deal's terms are`
      : rec
        ? `its clean draft is ${retryPath({ dealId: s.dealId, rec })}, which is not given here. `
          + 'The terms are what that clean draft says'
      : cleanId === false
        ? (hasCandidates ? 'its name fits several drafts, listed below with their clues. '
          : 'no clean draft of it was found by name. ')
          + 'What it shows is not confirmed as the deal\'s terms: say so wherever you rely on it'
        : 'which clean draft it goes with is not clear. The terms are what a clean draft says';
    const sees = (o.blackline ?? control.blackline.pipeline) === 'A' ? ' Its strike-through and colors may not come through to you, so deleted words can read as if they were kept: be careful which wording is the new one.' : ' Struck-through words are deleted and colored words are inserted.';
    // what it was compared against (docs/blackline-provenance-design.md): only this deal's own earlier draft
    // makes its changes the deal's
    const vs = against === 'own' ? ''
      : ` ${id} compares its clean draft with another document, which may or may not be an earlier draft of this deal. `
        + 'Do not report a difference as a change made in this deal unless a draft of this deal shows it.';
    const alone = against === 'own' ? '' : ` By itself it never shows that a finding is put right or that its problem is back.`;
    const compared = against === 'own' ? 'drafts' : 'documents';
    return `  ${id} is a blackline: a comparison of two ${compared} with the changes marked, made by a comparison `
      + `tool; ${of}. Read ${id} only for what changed, and give each change as what ${id} appears to show, citing `
      + `its page.${sees}${vs}${alone}`;
  }
  const send = modelDocumentListing({
    load: loadModelSources, describe: describeSoon, records: (dealId) => o.docs.records(dealId),
    path: whereIn, room: (dealId) => o.docs.attachedRoom(dealId), kinds: kindsOf, shut: shutOf,
    annotations: annotationLines, blackline: blacklineLine,
  });
  const sendForDeals = createListedSend({ records: (dealId) => o.docs.records(dealId), where, send, docHandle });

  /** Unavailable files do not hold up the other uploads in the same request (#417). */
  async function loadModelSources(
    dealId: string, docs: DocRecord[], model: string, mode: 'model' | 'plan' = 'model',
  ): Promise<Record<string, string>> {
    if (!docs.length) return {};
    try {
      const wanted = await o.docs.wanted(dealId, docs.map(({ docId }) => docId), mode);
      return await o.keeper.ensure(wanted);
    } catch (error) {
      const named = namedFailure(error, model);
      keptFailure('sending documents', dealId, named);
      throw named;
    }
  }

  /** The unfitted ids are kept so a check can name the files that were not sent. */
  async function sendable(
    dealId: string, docs: DocRecord[], model: string, unsent?: string[],
  ): Promise<DocRecord[]> {
    // This planning step splits items that depend on closed folders before forming the actual model calls.
    const ids = await loadModelSources(dealId, docs, model, 'plan');
    unsent?.push(...docs.filter(({ docId }) => !ids[docId]).map(({ docId }) => docId));
    return docs.filter(({ docId }) => !!ids[docId]);
  }
  /** whether, of the documents meant to be sent, one that was not is one whose folder cannot be reached just now */
  const lostSome = (sent: Sent[], got: Sent[]) => got.length < sent.length && [...new Set(sent.map((s) => s.dealId))].some((d) => awayAmong(d, sent.filter((s) => s.dealId === d && !got.includes(s)).map((s) => s.rec.docId)));
  const awayWhy = (dealId: string, docIds: string[]) => awayReason(o.docs, dealId, docIds);
  /** whether any of these documents, which could not be sent, is one whose folder cannot be reached just now */
  const awayAmong = (dealId: string, docIds: string[]) => docIds.length > 0 && (o.docs.away?.(dealId, docIds).length ?? 0) > 0;
  /** Keep the sources we can stand behind, in order, and renumber the markers in the text to match. */
  function fit(
    text: string, cited: Cited[] | undefined, sent: Sent[], withDeal: boolean, once = false,
  ): FittedAnswer {
    const seen = new Map<string, Map<string, string | null | false>>(); const blacklines = (dealId: string) => { let m = seen.get(dealId); if (!m) { m = cleanOf(dealId); seen.set(dealId, m); } return m; };
    const sources: Source[] = []; const renumber = new Map<number, number>(); const placed = new Map<string, number>();
    const citations = listOf(cited) as Cited[];
    citations.forEach((c, i) => {
      const s = sentAs(c?.doc ?? c?.document, sent, where); if (!s) return;
      let loc: string;
      if (SHEET.test(s.rec.name)) { const cell = typeof c.cell === 'string' ? (c.cell.includes('!') || typeof c.sheet !== 'string' ? c.cell : `${c.sheet}!${c.cell}`).trim() : ''; if (!/^[^!]+!\$?[A-Za-z]{1,3}\$?\d+$/.test(cell)) return; loc = cell; }
      // a Word or PowerPoint file has its pages counted only when it is first sent, so the record is read again for them
      else { const pages = s.rec.pages ?? o.docs.records(s.dealId).find((r) => r.docId === s.rec.docId)?.pages; const page = pageOf(c.page); if (page === null || page < 1 || (pages !== undefined && page > pages)) return; loc = `p. ${page}`; }
      // A finding keeps one source per place and takes the first non-blank quote for it.
      const quote = typeof c.quote === 'string' ? c.quote : '';
      const key = `${s.dealId}|${s.rec.docId}|${loc.replace(/\$/g, '').toLowerCase()}`;
      const at = once ? placed.get(key) : undefined;
      renumber.set(i + 1, at ?? sources.length + 1);
      if (at) {
        const first = sources[at - 1];
        if (!first.quote?.trim() && quote.trim()) first.quote = quote;
        return;
      }
      placed.set(key, sources.length + 1);
      sources.push({
        doc: s.rec.name, loc, docId: s.rec.docId, ...(quote ? { quote } : {}),
        ...(withDeal ? { dealId: s.dealId } : {}),
        // a blackline's page is the model's reading of it
        ...(blacklines(s.dealId).has(s.rec.docId) ? { reading: true } : {}) } as Source);
    });
    const out = String(text ?? '')
      .replace(/\s*\[(\d+)\]/g, (_m, n) => (renumber.has(+n) ? ` [${renumber.get(+n)}]` : ''))
      .replace(/\{([^{}|]+)\|[^{}]*\}/g, '$1')
      .replace(/ \[(\d+)\](?: ?\[\1\])+/g, once ? ' [$1]' : '$&');
    const unplaced = citations.flatMap((_citation, index) => renumber.has(index + 1) ? [] : [index + 1]);
    return { text: out, sources, unplaced };
  }
  const fitQuotes = confirming(fit, o.docs.pageText, (s, e) => keptFailure('quote check', s.docId, e));
  const missingSource = (doc: SourceRef, reason: string) => keptFailure('document presence', doc.rec.docId, reason);
  const fitConfirmed = presentCitations({
    fit, quotes: fitQuotes, resolve: (citation, sent) => sentAs(citation.doc ?? citation.document, sent, where),
    confirm: o.docs.confirmPresent, missing: missingSource,
  });
  const dealIds = async (): Promise<string[]> => resultValue(await o.repo.list('deal', '_')).map(({ id }) => id);
  /**
   * The other deals that hold some of this deal's documents: the same files, by content, in another deal's data room
   * (see `dealOverlap`; `limits.dealOverlap*` set when it is raised). Worked out again only when this deal's documents
   * change, or after `limits.dealOverlapMinutes`, since it reads every deal's documents.
   */
  const alsoMemo = new Map<string, { held: string; at: number; also: DealOverlap | null }>();
  async function alsoIn(dealId: string, mine: { docId: string }[]): Promise<DealOverlap | null> {
    const had = alsoMemo.get(dealId);
    const held = createHash('sha256').update(mine.map((r) => r.docId).sort().join('\n')).digest('hex');
    const fresh = had && had.held === held && Date.now() - had.at < control.limits.dealOverlapMinutes * 60_000;
    if (fresh) return had.also;
    const ids = new Set(mine.map((r) => r.docId));
    const others = new Map<string, Set<string>>();
    // fewer documents than the flag needs: nothing to read in the other deals
    for (const id of ids.size < control.limits.dealOverlapLeast ? [] : await dealIds()) {
      if (id !== dealId) others.set(id, new Set(o.docs.records(id).map((r) => r.docId).filter((d) => ids.has(d))));
    }
    const also = dealOverlap(mine.map((r) => r.docId), others, {
      percent: control.limits.dealOverlapPercent,
      commonIn: control.limits.dealOverlapCommonIn,
      least: control.limits.dealOverlapLeast,
    });
    alsoMemo.set(dealId, { held, at: Date.now(), also });
    return also;
  }
  const record = async <T>(kind: 'finding' | 'question', id: string): Promise<T | null> => {
    const row = resultValue(await o.repo.get(kind, id));
    return row ? row.envelope.data as T : null;
  };
  /** a deal's findings or questions; null when they cannot be read just now (a deal not read yet while the folder is out of reach) */
  // The chat search reports which deals it could not read and continues with those it could.
  const live = async <T>(kind: 'finding' | 'question', dealId: string): Promise<T[] | null> => {
    const result = await settled(() => o.repo.list(kind, dealId));
    return result.ok ? result.value.map((row) => row.envelope.data as T) : null;
  };
  /** the documents of a deal in a folder this person may not open, each with that folder; none when that cannot be known */
  function shutOf(dealId: string, gone: DocRecord[] = []): Map<string, string> {
    try {
      const ids = [...o.docs.records(dealId), ...gone].map(({ docId }) => docId);
      return o.docs.shut?.(dealId, ids) ?? new Map();
    } catch (error) { noted(error, 'reading the shut documents'); 
      return new Map();
    }
  }
  /** what the chat agent is made of: the main session's turns, with search (the helper below reads on the fast model) and read */
  const agentKit: AgentKit = {
    models, records: (d) => o.docs.records(d), send, fit: fitConfirmed, where,
    words: (text, dealId) => {
      if (dealId) shortNamesFor(dealId);
      return words(text, dealId);
    },
    cleanDrafts: cleanDraftsOf, rules: RULES,
    now: () => Date.now(),
    askJson: (input, keys, shape, citations, complete) => citations
      ? askSentBack(input, keys, () => true, '', shape, citations, complete)
      : askJson(input, keys, shape),
    folder: (deals, said, what) => folderList(deals, said, what),
    // a chat is one conversation on a service that keeps them (decisions: Long conversations); its transcript, at a compaction, is a file of its own, which the store's upkeep never touches (storeKeeper.ts)
    ...(o.service.converse ? {
      talk: talkJson,
      toolMode: (model: string) => stepped.get(model) ?? o.toolCalls ?? control.models.toolCalls,
      // a refusal that could also be a passing error (a 500 on a turn of tool results) holds for the run only when it comes twice with no tool results taken between
      steppedDown: (model: string, to: ToolMode, sure = true) => { const k = `${model}\n${to}`; if (sure || doubted.has(k)) stepped.set(model, to); else doubted.add(k); },
      retries: retried.retries,
      ...(o.service.upload ? { keepTranscript: (text: string) => o.service.upload!({
        name: `${TRANSCRIPT_PREFIX}${Date.now().toString(36)}.txt`,
        bytes: new TextEncoder().encode(text),
        transcript: true,
      }) } : {}),
      ...(o.service.remove ? { drop: (fileId: string) => o.service.remove!(fileId) } : {}),
    } : {}),
    ranking: searchRanking,
    tree: (dealId) => {
      const gone = o.docs.goneRecords?.(dealId) ?? [];
      return treeKit({
        dealId, records: sightedRecords(dealId), gone, shut: shutOf(dealId, gone),
        clean: cleanOf(dealId), where: whereIn(dealId),
        attachedRoom: o.docs.attachedRoom(dealId),
        describe: (ids) => describeSoon(dealId, ids), links: linkReads(dealId) ?? [],
        rank: (not, query) => {
          shortNamesFor(dealId);
          return ranked(dealId, query, not, true);
        },
      });
    },
    readPage: (deals, model, ask, docs) =>
      readSearchPage({ left: o.searchCalls ?? control.limits.searchCalls }, deals, model, ask, docs),
    recordMeaning: o.meaning && meaningRecords(o.meaning),
    findings: async (d) => (await live<Pick<Finding, 'id' | 'title' | 'body' | 'status'>>('finding', d))
      ?.map((f) => ({
        id: f.id, title: String(f.title ?? ''), body: strings(f.body), status: String(f.status ?? 'open'),
      })) ?? null,
    questions: (d) => live('question', d),
    dealName: async (dealId) => {
      const read = await settled(() => o.repo.get('deal', dealId));
      const name = read.ok && (read.value?.envelope.data as { name?: string } | undefined)?.name;
      return name || 'another deal';
    },
    // the chat's catch-up tool reuses the deal brief, its finding links put back to their words
    brief: async (d) => {
      const r = await service.dealBrief(d);
      return r.ok ? ok(r.value.paragraphs.map((p) => withoutMemoMarks(p))) : r;
    },
  };
  // a kept conversation is compacted by 80% of what one call to its model may send at most, leaving room for the turn's own question and documents
  const compactAt = (model: string) =>
    Math.min(o.compactAt ?? control.limits.compactAt, Math.floor((inLimit(model) * control.limits.compactShare) / 100));
  const agentOpts = {
    turns: o.turns ?? control.limits.chatTurns, width, compactAt,
    folderDocs: o.folderDocs ?? control.limits.folderDocs, searchPage: o.searchPage ?? control.limits.searchPage,
  };
  /** the chat agent */
  const agent = chatAgent(agentKit, agentOpts);
  const earlierSearch = earlierQuestionSearch(agentKit, agentOpts, retried,
    (what, id, refused) => keptFailure(what, id, refused));

  /** A memo correction that does not fit goes to Thorough with the original request (#659). */
  async function askCorrection(input: Ask, keys: string[], shape: string) {
    try {
      return await askJson(input, keys, shape, false);
    } catch (error) {
      if (input.kind === 'memoRisk' && isTooLong(error)) return null;
      throw error;
    }
  }

  /**
   * One JSON reply that `usable` accepts: one it rejects is sent back once with what is wrong, as `draft` does (#1058).
   * A citation send-back keeps the readable first reply when the correction loses its usable content.
   */
  async function askSentBack<T extends Record<string, unknown>>(
    ask: Ask, keys: string[], usable: (reply: T | null) => boolean | Promise<boolean>,
    wrong: ReadAgain['wrong'], shape?: string, citations?: CitationCheck, complete?: SendBack['complete'],
  ): Promise<T | null> {
    const why = ask.why ?? {};
    const reply = await askJson<T>({ ...ask, why }, keys, shape);
    if (codeOf(why.error) === SOURCE_GONE) return null;
    const checked = reply && await citations?.(reply);
    const readable = await usable(reply);
    if (readable && !checked?.problem) return reply;
    const prompt = await readCorrection(ask.prompt, reply, { wrong: checked?.problem || wrong });
    try {
      const corrected = await askJson<T>({ ...ask, prompt, why }, keys, shape, false);
      if (reply && corrected && checked?.problem && checked.usable && readable && citations
        && (
          ((ask.kind === 'search' || ask.kind === 'folder') && corrected.text === '')
          || (await complete?.(reply, corrected)) === false
          || !await usableCitationCorrection(corrected, usable, citations)
        )) {
        return reply;
      }
      return corrected ?? (checked?.problem ? reply : null);
    } catch (error) {
      if (checked?.problem && (isTooLong(error) || isCutOff(error) || codeOf(error) === 'spent')) return reply;
      throw error;
    }
  }

  async function usableCitationCorrection<T extends Record<string, unknown>>(
    corrected: T, usable: (reply: T | null) => boolean | Promise<boolean>, citations: CitationCheck,
  ): Promise<boolean> {
    return await usable(corrected) && (await citations(corrected)).usable;
  }

  function readCanRetry(model: string, again: { escalate: string; retrySharedModel?: boolean } | undefined): boolean {
    return !!again && (model !== again.escalate || again.retrySharedModel === true);
  }

  /**
   * What a read sends first: a page of the chat's document search as it is, with no pick and no second round
   * (#1102); or else, for a draft or a memo, one deal's documents: what it must have, then what the agent chose.
   */
  async function firstRead(deals: string[], lookFor: string, must: Record<string, string[]>,
    page?: DealDoc[]): Promise<{ dealId: string; recs: DocRecord[]; left: string[] }[]> {
    if (page) return page.map((x) => ({ dealId: x.dealId, recs: [x.rec], left: [] }));
    const dealId = deals[0];
    const given = must[dealId] ?? [];
    // a call the documents it must have already fill leaves nothing for the agent to choose
    const found = recordsFor(dealId, given, width).length >= width ? [] : await findFor(dealId, lookFor);
    const recs = startFrom(dealId, given, found, width);
    // what the agent chose and the call could not hold goes to the second round, never dropped
    const sentIds = new Set(recs.map((r) => r.docId));
    const left = recordsFor(dealId, found, Infinity).filter((r) => !sentIds.has(r.docId));
    return [{ dealId, recs, left: left.map((r) => r.docId) }];
  }
  /** what an answer's read asks with, and the model it is on */
  type ReadAsking = {
    kind: string; ask: string; shape: string; keys: string[]; deals: string[]; again?: ReadAgain; shared?: string;
    shown?: string[]; using: string; canRetry: boolean; why: Why;
  };
  function readRound(sent: Sent[], round: number, asking: ReadAsking) {
    const readOnce = () => readRoundOnce(sent, round, asking);
    return asking.kind === 'reassess'
      ? readReassessmentRound(sent, readOnce, cleanDraftsOf, failure)
      : readOnce();
  }

  /**
   * One round of an answer's read: `sent` is sent and the question asked. A request refused as too long lists fewer
   * tracked changes, while it lists any, before `read` leaves a document out (#1381). What cannot be opened on this PC
   * is taken out of `sent`, since it was not read and cannot be cited.
   */
  async function readRoundOnce(sent: Sent[], round: number, asking: ReadAsking):
    Promise<Result<Record<string, unknown> | null>> {
    const unopened = (docs: Sent[]) => ({
      kind: 'failed' as const, message: 'The documents for this could not be opened on this PC',
      cause: docs.map(({ rec }) => rec.name).join(', '),
    });
    const earlier = asking.again?.earlier ?? [];
    const gone = earlier.map(({ dealId, rec }) => ({ dealId, docId: rec.docId }));
    return withFewerChanges(async (share) => {
      const spansDeals = asking.deals.length > 1;
      const { files, preparation, listing, got, listedHandles } =
        await sendForDeals(sent, spansDeals, share, asking.using, asking.deals);
      // a finding is not reassessed on part of what was chosen while the rest is out of reach
      if (asking.kind === 'reassess' && lostSome(sent, got)) {
        return fail(unopened(sent.filter((x) => !got.includes(x))));
      }
      if (!got.length) return fail(unopened(sent));
      if (got.length < sent.length) sent.splice(0, sent.length, ...got);
      const unusable = readReplyCheck(asking.kind,
        docsUnusable(sent, spansDeals, asking.keys, where, asking.shown, gone, listedHandles));
      const prompt = readPrompt(listing, sent.length, round, asking);
      const reply = await askRead(asking, { files, preparation }, prompt, unusable, [...earlier, ...sent]);
      const missing = preparation.missing;
      if (missing.size && sent.every(({ dealId, rec }) => missing.has(sourceKey(dealId, rec.docId)))) {
        return fail({ ...unopened(sent), cause: [...missing.values()].join(' ') });
      }
      return ok(reply);
    });
  }
  /** the prompt of an answer's read: in the first round the model may say what else it needs */
  function readPrompt(listing: string, count: number, round: number, asking: ReadAsking): string {
    const inAll = asking.deals.reduce((sum, d) => sum + o.docs.records(d).length, 0);
    const room = asking.deals.length > 1 ? 'these data rooms' : 'the data room';
    const need = round === 1
      ? ' If a document you were not given is needed to answer, add "need": ["a few words describing it"].'
      : '';
    return `Documents:\n${listing}\n\nThese are ${count} of the ${inAll} documents in ${room}: the ones chosen as `
      + 'likeliest to bear on this. You have not seen the others, so do not say what the data room as a whole does or '
      + `does not contain; say what these documents show.\n\n${asking.ask}\n\nReply as JSON: ${asking.shape}${need}`;
  }
  /**
   * Ask an answer's read: a reply that cannot be used is sent back once to the same model, and only if that fails too
   * the question goes once to the `escalate` model.
   */
  async function askRead(
    asking: ReadAsking, source: Pick<Ask, 'files' | 'preparation'>, prompt: string, unusable: Unusable, sent: Sent[],
  ): Promise<Record<string, unknown> | null> {
    const { kind, again, keys, shape, shared } = asking;
    const input = { kind, model: asking.using, system: readSystem(kind, RULES, ADVISOR_RULE),
      ...source, prompt, unusable,
      why: asking.why, ...(shared ? { shared } : {}) };
    if (kind === 'search') {
      const fitted = (reply: Record<string, unknown>) =>
        fitConfirmed(prose(reply.text).join(PARAGRAPH_SEAM), reply.sources as Cited[], sent, asking.deals.length > 1);
      const citations: CitationCheck = async (reply) => checkPassageCitations(reply, await fitted(reply));
      return askSentBack(input, keys, () => true, '', shape, citations, completePassages(fitted));
    }
    const reply = await askJson(input, keys, shape);
    if (codeOf(asking.why?.error) === SOURCE_GONE || !again || !asking.canRetry) return reply;
    const problem = again.cited && readCitationProblem(again.cited, sent, false, kind !== 'draft');
    const usable = reply && await again.usable(reply);
    const quoteProblem = reply && usable && problem ? await problem(reply) : null;
    if (usable && !quoteProblem) return reply;
    const canEscalate = readCanRetry(asking.using, again);
    if (!canEscalate && !quoteProblem) return reply;
    const correction = await readCorrection(prompt, reply, { wrong: quoteProblem ?? again.wrong });
    const corrected = await askCorrection({ ...input, prompt: correction }, keys, shape)
      .catch((error) => readCorrectionLimit(error, quoteProblem));
    const keepsReadable = async (earlier: Record<string, unknown> | null, candidate: Record<string, unknown>) =>
      await again.usable(candidate)
      && (!earlier || (await again.complete?.(earlier, candidate, sent)) !== false)
      && supportsCitationCorrection(kind, candidate, sent, earlier);
    const usableCorrection = async (candidate: Record<string, unknown>) =>
      quoteProblem ? keepsReadable(reply, candidate) : await again.usable(candidate);
    const correctedUsable = corrected && await usableCorrection(corrected);
    if (corrected && correctedUsable && (!problem || !(await problem(corrected)))) return corrected;
    if (!canEscalate) return correctedUsable ? corrected : reply;
    asking.canRetry = false;
    asking.using = again.escalate;
    const final = await askJson({ ...input, model: asking.using }, keys, shape, false)
      .catch((error) => readCorrectionLimit(error, quoteProblem ?? (correctedUsable ? 'correction' : null)));
    const readable = quoteProblem ? reply : correctedUsable ? corrected : null;                 // the one to keep
    if (final && readable && !await keepsReadable(readable, final)) return readable;
    return final ?? (correctedUsable ? corrected : quoteProblem ? reply : null);
  }

  /** Keep the readable reply, its sources flagged, when the send-back or the escalation is cut off or too long. */
  function readCorrectionLimit(error: unknown, quoteProblem: string | null): null {
    if (quoteProblem && (isTooLong(error) || isCutOff(error))) return null;
    throw error;
  }

  /**
   * A citation correction must still meet the support required to write a draft or replace a finding's text. A draft
   * that only reuses earlier responses may stand on them alone unless the readable one it replaces had its own text
   * backed by a document: that text is not dropped.
   */
  function supportsCitationCorrection(
    kind: string, reply: Record<string, unknown>, sent: Sent[], original: Record<string, unknown> | null,
  ): boolean {
    if (kind !== 'draft' && kind !== 'reassess') return true;
    const hasDocument = (r: Record<string, unknown>) =>
      fit('', r.sources as Cited[], sent, false).sources.some((source) => mainIn(sent, source));
    if (kind === 'draft') {
      if (word(reply.status) !== 'found' || !prose(reply.text).length) return false;
      if (listOf(reply.reused).length && !(original && hasDocument(original))) return true;
    }
    return hasDocument(reply);
  }

  function readCitationProblem(
    paragraphs: (reply: Record<string, unknown>) => string[], sent: Sent[], withDeal: boolean, once = false,
  ) {
    return async (reply: Record<string, unknown>) => {
      const fitted = await fitConfirmed(paragraphs(reply).join(PARAGRAPH_SEAM),
        reply.sources as Cited[], sent, withDeal, once);
      return answerProblem(fitted.text, fitted.sources, fitted.unplaced);
    };
  }
  /**
   * One question, read from documents, in up to two rounds: the second only if the model says what is missing and
   * something answers to it. With `again`, a reply that cannot be used is sent back to the same model with what is
   * wrong with it (`wrong`), to be put right; and only if that fails too, the question goes once to the `escalate` model.
   * A reply its `unusable` names (one naming a question id it was not shown) is asked again as an empty one is, and
   * fails the read if it is still unusable when its tries run out (#1105).
   */
  async function read(
    kind: string, deals: string[], model: string, ask: string, lookFor: string, must: Record<string, string[]>,
    shape: string, again?: ReadAgain, { page, shared }: { page?: DealDoc[]; shared?: string } = {},
  ): Promise<Result<{ reply: Record<string, unknown>; sent: Sent[]; original?: MemoOriginal }>> {
    const keys = [...shape.matchAll(/"([a-z]+)":/g)].map((m) => m[1]).concat('need');                // the fields this question asks for
    const sent: Sent[] = [];
    const add = (dealId: string, recs: DocRecord[]) => {
      for (const rec of withClean(dealId, recs)) {
        if (!sent.some((s) => s.rec.docId === rec.docId && s.dealId === dealId)) sent.push({ dealId, rec });
      }
    };
    const leftOver = new Map<string, string[]>();
    try {
      for (const x of await firstRead(deals, lookFor, must, page)) {
        add(x.dealId, x.recs);
        leftOver.set(x.dealId, x.left);
      }
    }
    catch (e) { return failure(e, 'The documents could not be read'); }
    if (!sent.length) return ok({ reply: {}, sent });
    let pool: Sent[] | undefined;
    // checked on every reply, whether or not it can be sent back: it names only the ids it was shown, and cites only
    // the documents it was given (#1105, #1162)
    const shown = again?.shown ?? idsOfPage(page, ask);
    const asking: ReadAsking = {
      kind, ask, shape, keys, deals, again, shown, shared, using: model,
      canRetry: !!again?.cited || readCanRetry(model, again), why: {},
    };
    for (let round = 1; ; round++) {
      let reply: Record<string, unknown> | null;
      try {
        const asked = await readRound(sent, round, asking);
        if (!asked.ok) return fail(asked.error);
        reply = asked.value;
      } catch (e) {
        // a request the service refuses as too long is asked again with the likeliest half of the documents, down to one (limits.ts)
        // one too long even alone is left out, and the others are tried without it
        if (isTooLong(e) && sent.length > 1) { pool ??= [...sent]; sent.splice(Math.ceil(sent.length / 2)); round--; continue; }
        if (isTooLong(e) && sent.length === 1 && pool) { const bad = sent[0]; pool = pool.filter((x) => x !== bad); if (pool.length) { sent.splice(0, sent.length, ...pool); round--; continue; } }
        return failure(e, 'The documents could not be read');
      }
      if (!reply) return unusableFailure(asking.why.error);
      const need = prose(reply.need);
      if (round > 1 || !need.length || page) return documentReply(reply, sent);
      // The second round stays within `width` documents too, however many deals are asked about. Priority: what the
      // question must have (attachments, a finding's own documents) is kept; what the model still needs takes up to
      // half the call in all, shared between deals in turn, best first; the first round's other documents fill the
      // rest, strongest (earliest chosen) first.
      const have = new Set(sent.map((s) => s.rec.docId));
      const half = Math.ceil(width / 2);
      const room = Math.max(1, Math.ceil(half / deals.length));
      const extras: { d: string; recs: DocRecord[] }[] = [];
      try {
        for (const d of deals) {
          const still = remainingEvidencePrompt(lookFor, need);
          const asked = await findFor(d, still).catch(sameUnlessUnreachable);
          const found = recordsFor(d, [...asked, ...(leftOver.get(d) ?? [])], Infinity);
          const extra = found.filter((r) => !have.has(r.docId)).slice(0, room);
          if (extra.length) extras.push({ d, recs: extra });
        }
      }
      catch (e) { return failure(e, 'The documents could not be read'); }
      const required = new Set(deals.flatMap((d) => (must[d] ?? []).map((id) => `${d}|${id}`)));
      const first = sent.splice(0);
      const kept = first.filter((x) => required.has(`${x.dealId}|${x.rec.docId}`)); const rest = first.filter((x) => !required.has(`${x.dealId}|${x.rec.docId}`));
      const taken: { d: string; rec: DocRecord }[] = []; const budget = Math.min(half, width - kept.length);
      for (let i = 0; taken.length < budget && extras.some((x) => i < x.recs.length); i++) for (const x of extras) if (i < x.recs.length && taken.length < budget) taken.push({ d: x.d, rec: x.recs[i] });
      if (!taken.length) {
        // Nothing answers to what it asked for, or there is no room: its first answer stands.
        sent.push(...first);
        return documentReply(reply, sent);
      }
      for (const d of deals) { const docs = taken.filter((t) => t.d === d).map((t) => t.rec.docId); if (docs.length) o.trace?.({ dealId: d, reason: need.join('; '), docs }); }
      for (const x of [...kept, ...rest.slice(0, Math.max(0, width - kept.length - taken.length))]) add(x.dealId, [x.rec]);
      for (const t of taken) add(t.d, [t.rec]);
    }
  }

  /** Recheck staged write-ups after the summary. A risk group keeps no write-up without a source (#417, #810). */
  async function memoWithPresentSources<M extends { risks?: RiskGroup[] }>(dealId: string, memo: M): Promise<M> {
    const gone = await checkPlacedSources(
      o.docs.confirmPresent, dealId, (memo.risks ?? []).flatMap((risk) => risk.sources ?? []), missingSource,
    );
    const risks = memo.risks?.map((risk) => risk.body && risk.sources
      ? { ...risk, ...presentPlacedText(dealId, risk.body, risk.sources, gone) } : risk);
    return { ...memo, risks };
  }
  /** Read the memo summary from its documents, or from the deal facts when none are available. */
  async function readMemoSummary(
    dealId: string, tiers: { standard: string; thorough: string }, prompt: string, facts: string,
    parasOf: (reply: { paragraphs?: unknown } | null) => string[],
  ): Promise<Result<string[]>> {
    const wrong = (reply: Record<string, unknown>) => parasOf(reply).length
      ? `it is longer than ${control.memo.summaryWords} words: shorten it to fit without omitting unresolved risks`
      : 'it is empty: write it again with facts only';
    let kept: string[] = [];
    const logged = new Set<MemoOriginal>();
    const usable = (reply: DocumentReply | null, original = reply?.[memoOriginal]) => {
      const paragraphs = parasOf(reply);
      if (paragraphs.length) kept = paragraphs;
      const words = paragraphs.join(' ').match(/\S+/g)?.length ?? 0;
      const fits = words > 0 && words <= control.memo.summaryWords;
      if (reply && !fits && original && !logged.has(original)) {
        keptMemoReply('memo summary', dealId, original, wrong(reply));
        logged.add(original);
      }
      return fits;
    };

    const why: Why = {};
    async function withoutDocuments(): Promise<string[]> {
      const question = `${prompt}\nReply as JSON: {"paragraphs": ["…"]}`;
      const input = { kind: 'memoSummary', model: tiers.standard, system: JSON_ONLY, prompt: question, why };
      const corrected = await askSentBack(input, ['paragraphs'], usable, wrong);
      if (usable(corrected)) return kept;
      usable(await askJson({ ...input, model: tiers.thorough }, ['paragraphs']));
      return kept;
    }

    const options = { escalate: tiers.thorough, usable, wrong, retrySharedModel: true };
    try {
      const fromDocs = await read('memoSummary', [dealId], tiers.standard, prompt,
        `What the project is, its capacity, sponsor, offtake and financing structure. The deal: ${facts}`, {},
        '{"paragraphs": ["…", "…"], "sources": [...]}', options);
      if (!fromDocs.ok && fromDocs.error.kind === 'unreachable') {
        const stopped = resultError(fromDocs.error);
        return failure(stopped, `${SERVICE} did not answer`);
      }
      // a read that failed is shown as failed: the summary is never quietly written from facts alone
      if (!fromDocs.ok) return fail(fromDocs.error);
      if (fromDocs.value.sent.length) usable(fromDocs.value.reply, fromDocs.value.original);
      const summary = fromDocs.value.sent.length ? kept : await withoutDocuments();
      // the memo opens with its one-page summary: one that is empty fails the memo (#1065)
      if (!summary.length) {
        return why.error ? unusableFailure(why.error) : notRead('The summary reply had no paragraphs.');
      }
      return ok(summary);
    } catch (e) {
      return failure(e, 'The summary could not be written');
    }
  }

  // ── the checklist and what the first pass made of each item ──────────────────────────────────────────────────────────
  const held = new Map<string, string>();                                       // the results, when there is no shared folder to keep them in
  type CheckContext = { deal: DealContext; list: ChecklistItem[] };
  const runContext = new Map<string, CheckContext>();
  /** Keep the starting checklist and its parties together during a foreground check (#1739). */
  async function withCheckContext<R>(dealId: string, context: CheckContext, go: () => Promise<R>): Promise<R> {
    const previous = runContext.get(dealId);
    runContext.set(dealId, context);
    try {
      return await go();
    } finally {
      if (previous) runContext.set(dealId, previous);
      else runContext.delete(dealId);
    }
  }
  const checkLog = o.shared && punchlistJournal(o.shared);
  const checksName = (dealId: string) => `checks-${o.installId ?? 'local'}-${dealId}.jsonl`;
  /**
   * One cached reader per deal (docs/architecture.md, Checks, and how PCs share them): a file whose size has not changed is not read; one that has
   * grown is parsed only from where the last read stopped. A file that has shrunk, or whose last read did not stop at
   * the end of a line (as after the sync client put back an older copy and the lines were healed), is read whole again,
   * and with it the deal's whole log, so nothing is lost or counted twice.
   */
  const readers = new Map<string, ReturnType<typeof freshReader>>();
  /** what a reader keeps of each line it has read: a hash, not the line, which could hold the whole text of the file */
  const lineKey = (l: string) => createHash('sha256').update(l).digest('base64');
  const freshReader = () => ({
    files: new Map<string, { len: number; bytes: number }>(),
    rows: [] as { l: CheckLine; i: number }[],
    once: new Set<string>(),
    ended: new Set<string>(),                      // the rounds a `done` or `abandoned` line has ended
    next: 0,
  });
  /** every line written about a deal's checklist, by any PC, oldest first */
  async function lines(dealId: string): Promise<CheckLine[]> {
    const r = await readLog(dealId);
    seen.set(dealId, r.rows.reduce((top, x) => Math.max(top, x.l.n ?? 0), seen.get(dealId) ?? 0));
    return orderedLines(r);
  }
  function orderedLines(reader: ReturnType<typeof freshReader>): CheckLine[] {
    const byAt = (x: CheckLine, y: CheckLine) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0);
    return [...reader.rows]
      .sort((x, y) => (x.l.n ?? 0) - (y.l.n ?? 0) || byAt(x.l, y.l) || x.i - y.i)
      .map((x) => x.l);
  }
  /** reads what is new in the deal's log files into its reader: the lines in the order they were read */
  async function readLog(dealId: string) {
    if (checkLog?.size) healOwn(checkLog as Pick<Folder, 'append' | 'read' | 'size'>, o.local, checksName(dealId));
    let r = readers.get(dealId) ?? freshReader(); readers.set(dealId, r);
    // a line in a file and in a conflict copy of it counts once
    const take = (text: string, from = 0) => {
      for (const row of wholeLines(text, from, r.once, lineKey)) {
        if (!row.trim()) continue;
        const l = parseCheckLine(row) as CheckLine | undefined;
        if (!l) continue;
        r.rows.push({ l, i: r.next++ });
        for (const id of roundsEndedBy(l)) r.ended.add(id);
      }
    };
    if (!checkLog) {
      // the held log only grows: read what is new in it, not the whole of it again at every read (#2009)
      const name = checksName(dealId);
      const text = held.get(name) ?? '';
      take(text, r.files.get(name)?.len ?? 0);
      r.files.set(name, { len: text.length, bytes: -1 });
    }
    else {
      // each PC's own, and any conflict copy, whose lines are read like any other
      const names = dealFiles(await checkLog.list(), 'checks', dealId);
      for (let pass = 0; pass < 2; pass++) {
        let whole = [...r.files.keys()].some((n) => !names.includes(n));          // a file gone (a conflict copy cleared away): its lines must go too
        for (const name of whole ? [] : names) {
          const had = r.files.get(name); const size = checkLog.size?.(name) ?? -2;
          if (had && size >= 0 && size === had.bytes) continue;                    // unchanged: not read
          const text = checkLog.read(name) ?? '';
          if (had && (text.length < had.len || (had.len > 0 && text.charCodeAt(had.len - 1) !== 10))) { whole = true; break; }
          const upto = text.lastIndexOf('\n') + 1; take(text, had?.len ?? 0); r.files.set(name, { len: upto, bytes: upto === text.length ? size : -1 });   // with a line still being written, read again next time
        }
        if (!whole) break;
        r = freshReader(); readers.set(dealId, r);                                // read the deal's whole log again
      }
    }
    return r;
  }
  const seen = new Map<string, number>();                                       // the highest `n` read or written for each deal
  /** while a batch of a round runs: throws if this PC slept or rejoined since it took the batch, so nothing is written from it (see `guard`) */
  const guards = new Map<string, () => Promise<void>>();
  async function say(dealId: string, line: Omit<CheckLine, 'v' | 'at' | 'n'>, unguarded = false) {
    // only what a batch settles is held back when the PC has slept or rejoined: lines that say who is in a round, and what it is, are always written
    const settles = line.item || line.looked || line.verified || line.sample || line.skipped;
    if (!unguarded && settles) await guards.get(dealId)?.();
    if (!seen.has(dealId)) await lines(dealId);
    const n = (seen.get(dealId) ?? 0) + 1; seen.set(dealId, n);
    const at = clock(); const text = JSON.stringify({ v: 1, at, n, pc: o.installId ?? 'local', ...line }) + '\n'; const name = checksName(dealId);
    if (checkLog) appendOwn(checkLog, o.local, name, text);
    else held.set(name, (held.get(name) ?? '') + text);
    return at;
  }
  /**
   * Work another PC has claimed on a deal and not yet released, as of now: its name, by key. Claims are read from the
   * deal's shared check log; each PC's own lines are in its own order, so the latest claim or release of each PC counts.
   */
  async function claimedElsewhere(dealId: string, keys: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>(); if (!o.shared) return out;
    const me = o.installId ?? 'local'; const now = Date.parse(clock()); const state = new Map<string, { until: number; label: string } | null>();   // pc/key → live claim
    for (const l of await lines(dealId)) {
      if (l.claim && l.claim.pc !== me) for (const k of l.claim.keys) state.set(`${l.claim.pc}\u0000${k}`, { until: Date.parse(l.claim.until), label: l.claim.label ?? 'another PC' });
      if (l.release && l.release.pc !== me) for (const k of l.release.keys) state.set(`${l.release.pc}\u0000${k}`, null);
    }
    for (const [pk, c] of state) { const k = pk.slice(pk.indexOf('\u0000') + 1); if (c && c.until > now && keys.includes(k)) out.set(k, c.label); }
    return out;
  }
  async function claim(dealId: string, keys: string[]) { if (o.shared && keys.length) await say(dealId, { claim: { keys, pc: o.installId ?? 'local', ...(o.label ? { label: o.label } : {}), until: new Date(Date.parse(clock()) + CLAIM_MS).toISOString() } }); }
  async function release(dealId: string, keys: string[]) { if (o.shared && keys.length) await say(dealId, { release: { keys, pc: o.installId ?? 'local' } }); }
  /**
   * Run `go` as work claimed for this deal (`key`), so that two PCs never run it at once: when another PC holds a live
   * claim, `busy` says so instead. A long run renews its claim; a run that ends releases it; a PC that stops part-way
   * leaves a claim that lapses by itself.
   */
  const claimed = <A, R>(key: string, busy: (a: A, who: string) => Promise<R> | R, go: (a: A) => Promise<R>) => async (a: A): Promise<R> => {
    const d = dealOf(a); if (!d || !o.shared) return go(a);
    const other = (await claimedElsewhere(d, [key])).get(key); if (other) return busy(a, other);
    await claim(d, [key]);
    const renew = () => void claim(d, [key]).catch((error) => noted(error, 'renewing a claim'));
    const timer = setInterval(renew, RENEW_MS);
    (timer as { unref?: () => void }).unref?.();
    // signed out mid-run: fail after the cap and let go of the claim, so another PC's run is not held until someone signs in here
    try {
      return await withSignInCap(T.giveUp, () => go(a));
    } finally {
      clearInterval(timer);
      await release(d, [key]).catch((error) => noted(error, 'releasing a claim'));
    }
  };

  /**
   * The latest outcome of each item. A later line takes the place of an earlier one, except within one round: there,
   * of two lines on the same item, the one that counts is the same on every PC (see `counts`), so a late duplicate
   * changes nothing unless it carries an effect.
   */
  const keep = (latest: Map<string, CheckLine>, l: CheckLine) => {
    if (!l.item || !l.result) return;
    const cur = latest.get(l.item);
    const sameRound = cur && cur.round && cur.round === l.round;
    latest.set(l.item, sameRound ? counts(cur, l, (y) => y.result === 'finding') : l);
  };
  /** the latest outcome of each item, and the items of the last run that got to the end */
  async function outcomes(dealId: string, all?: CheckLine[]) {
    const latest = new Map<string, CheckLine>(); let done: string[] | undefined; let known: string[] | undefined; let full: (FullCheck & { at: string; round?: string }) | undefined;
    const rows = all ?? await lines(dealId);
    let fullPc: string | undefined;
    for (const l of rows) {
      if (l.full) {
        const kept = full && l.full.round && full.round === l.full.round && (fullPc ?? '') <= (l.pc ?? '');
        if (!kept) { full = { ...l.full, at: l.full.done ?? l.at }; fullPc = l.pc; }
      } else if (l.done) { done = l.done.items; known = l.done.docs ?? known; } else keep(latest, l);
    }
    return { latest, done, known, full };
  }
  const gapsOf = (latest: Map<string, CheckLine>, done: string[] | undefined) => (done ?? [...latest.keys()]).map((id) => latest.get(id)).filter((l): l is CheckLine => l?.result === 'gap').map((l) => ({ title: l.text ?? '' }));
  /**
   * The items a deal's Checklist shows and counts, in order: its own items that are on, when it has any, so a list swap or
   * an item turned off shows at once, and an item added that no check has reached yet is listed as not checked (linking
   * design, section 5: "Rows come from the item records; an item with no line is Not checked"). A deal with no items of
   * its own shows what its last check covered.
   */
  async function shownItems(dealId: string, latest: Map<string, CheckLine>, done: string[] | undefined): Promise<{ id: string; text?: string }[]> {
    const own = await readDealItems(o.repo, dealId);
    return own ?? (done ?? [...latest.keys()]).map((id) => ({ id }));
  }
  /** the four layers as one list, broad first; an item worded the same as an earlier one is checked once */
  function merge(c: Checklist): ChecklistItem[] {
    const seenText = new Set<string>(); const seenId = new Set<string>(); const out: ChecklistItem[] = [];
    for (const raw of [...(c?.broad ?? []), ...(c?.product ?? []), ...(c?.sector ?? []), ...(c?.technology ?? [])]) {
      const { id, text, heads } = givenItem(raw);
      const wording = key(text);
      if (!id || !text.trim() || seenId.has(id) || seenText.has(wording)) continue;
      seenId.add(id);
      seenText.add(wording);
      out.push({ id, text, ...(heads ? { heads } : {}) });
    }
    return out;
  }
  /** an item's id (a handle, its edge white space dropped) and its wording as given; anything not text is empty */
  function givenItem(it: ChecklistItem | undefined): { id: string; text: string; heads: string } {
    const id = typeof it?.id === 'string' ? it.id.trim() : '';
    const text = typeof it?.text === 'string' ? it.text : '';
    return { id, text, heads: headsOf(it ?? {}) };
  }
  /** the rows of a check reply: a list of items, or the same keyed by item id: {"i_…": {…}} */
  const checkRows = (items: unknown): Record<string, unknown>[] => (Array.isArray(items) ? items
    : Object.entries(items as Record<string, unknown>)
      .map(([id, v]) => (v && typeof v === 'object' ? { id, ...(v as object) } : { id, result: v })));
  /**
   * A check reply its caller cannot use (retry.ts): it cites a document it was not given, or names an item, in its
   * words or as a row's id, by an id it was not shown (#1162)
   */
  const checkUnusable = (sent: Sent[], items: ChecklistItem[], listedHandles: string[]) => {
    const ids = items.map((it) => it.id);
    const docs = docsUnusable(sent, false, ['items'], where, ids, [], listedHandles);
    return (text: string) => {
      const said = readJson(text, ['items'])?.items;
      const rows = isObject(said) || Array.isArray(said) ? checkRows(said) : [];
      return docs(text) || unknownValuesReason(rows.map((r) => r?.id), ids) || overlongText(text);
    };
  };
  /** the party label of each cited place that found its document (party scoping) */
  const labelsFor = (cited: unknown, sent: Sent[], unplaced?: number[]) => citedLabels(cited, sent, where, unplaced);
  /** `check`, listing fewer tracked changes while a refusal as too long can be met that way (#1381) */
  const checkHandful = (
    items: ChecklistItem[], sent: Sent[], options: Omit<CheckHow, 'share'>,
  ) => withFewerChanges((share) => check(items, sent, { ...options, share }));
  /**
   * Ask one model about some checklist items against some documents. If a folder becomes unavailable and documents
   * are missing, return weak results for all items. Otherwise return null if no documents reached the store.
   * Once the check proceeds to the model, the map carries the stored document IDs in `docs`. An unreadable reply
   * or a cut-off reply with an unusable complete row returns that map empty, with no `cut` list.
   * A cut-off reply with no parsed reply marks every item in `cut`.
   * When the cut-off rows pass validation, keep results from before the last row and list missing items in `cut`.
   * Throws when the service fails. With `redo`, send each item back with what was wrong with its first reply.
   * The caller says whether this is the fast model's quick look (#43).
   */
  /** whether the whole rows before a cut must be refused, as a whole response would be; kept with why (#1162) */
  function cutRowsRefused(
    unusable: (text: string) => boolean | string, rows: unknown[], cutText: string | undefined,
    kind: string, model: string,
  ): boolean {
    const prefix = JSON.stringify({ items: rows });
    const said = unusable(prefix);
    if (said) keptRejection('rejected reply (cut off)', kind, model, cutText ?? prefix, said);
    return !!said;
  }
  function noteUnavailableInCheck(
    out: NonNullable<Checked>, preparation: Preparation, got: Sent[], items: ChecklistItem[],
  ): boolean {
    const unavailable = preparation.missing;
    if (!unavailable.size) return false;
    const present = got.filter(({ dealId, rec }) => !unavailable.has(sourceKey(dealId, rec.docId)));
    out.docs = present.map(({ rec }) => rec.docId);
    const blocked = present.length > 0 && lostSome(got, present);
    if (out.docs.length && !blocked) return false;
    const missingIds = got.filter((doc) => !present.includes(doc)).map(({ rec }) => rec.docId);
    const reason = blocked ? awayWhy(got[0].dealId, missingIds) : [...unavailable.values()].join(' ');
    for (const item of items) out.set(item.id, { kind: 'weak', why: reason, reason });
    return true;
  }

  async function check(
    items: ChecklistItem[], sent: Sent[], { model, share, quick, redo, fix, shared, scope, cacheDocuments }: CheckHow,
  ): Promise<Checked> {
    const { files, preparation, listing, got, listedHandles } = await sendForDeals(sent, false, share, model);
    // the folder of one of them stopped answering since they were chosen: the items are not settled on the rest
    if (lostSome(sent, got)) {
      const missing = sent.filter((doc) => !got.includes(doc)).map((doc) => doc.rec.docId);
      return heldCheckGroup(items, sent[0].dealId, missing, o.docs);
    }
    if (!got.length) return null; sent = got;
    const out: NonNullable<Checked> = Object.assign(new Map<string, Seen>(), { docs: got.map((s) => s.rec.docId) });
    // a reply cut off at the length limit keeps the items that came back whole: the caller asks about the rest in smaller parts
    let reply: { items?: unknown } | null;
    let cut = false;
    let cutText: string | undefined;
    const unusable = checkUnusable(sent, items, listedHandles);
    try {
      // a reply naming a document it was not given, or an item it was not shown, is asked again (#1162)
      const asked: Ask = {
        kind: quick ? 'glance' : 'check', split: true, model, system: RULES, files, preparation,
        prompt: checkPrompt(listing, items, quick, redo, scope?.rule), unusable, ...(shared ? { shared } : {}),
        ...(cacheDocuments ? { cacheDocuments } : {}),
      };
      reply = await askJson<{ items?: unknown }>(asked, ['items'], undefined, fix && !redo);
    }
    catch (e) {
      if (!isCutOff(e)) throw e;
      cut = true;
      cutText = (e as { text?: string }).text;
      reply = (e as { partial?: { items?: unknown } | null }).partial ?? null;
    }
    if (noteUnavailableInCheck(out, preparation, got, items)) return out;
    if (cut && !reply) return Object.assign(out, { cut: items });
    if (!reply || !reply.items || typeof reply.items !== 'object') return out;
    const all = checkRows(reply.items);
    const rows = cut ? all.slice(0, -1) : all;                                     // the last item before a cut may itself be cut short
    if (cut && cutRowsRefused(unusable, rows, cutText, quick ? 'glance' : 'check', model)) return out;
    for (const r of rows) {
      const it = items.find((x) => x.id === r?.id);
      if (!it || out.has(it.id)) continue;
      const result = word(r.result);
      if (result === 'ok') {
        const { sources: where, unplaced } = await fitConfirmed('', r.where as Cited[], sent, false);
        const scoped = scope && scopeVerdict(
          itemWords(it), labelsFor(r.where, sent, quick ? undefined : unplaced), scope.parties, quick,
        );
        if (scoped) { out.set(it.id, scoped); continue; }
        // a blackline's pages are the model's reading of a change: alone they never settle an item
        if (!quick && where.length && where.every((x) => x.reading)) {
          const need = `a document of this deal that shows it, not only a blackline: ${it.text}`;
          out.set(it.id, { kind: 'none', need });
          continue;
        }
        const why = 'As "ok" it needs "where": at least one place that shows it, naming a document you were given, '
          + 'by its id, and a page that document has (or a sheet and cell for a spreadsheet).';
        const reason = 'It was found satisfied, but no page that shows it could be pointed to.';
        const settled: Seen = { kind: 'ok', where };
        const weak: Seen = { kind: 'weak', why, said: r, reason };
        out.set(it.id, quick ? settled : where.length
          ? await checkCitations('', { sources: where, unplaced }, fix, settled, weak)
          : weak);
      }
      else if (result === 'more') out.set(it.id, { kind: 'none', need: prose(r.need).join('; ') || it.text });
      else if (result === 'finding') {
        const title = typeof r.title === 'string' ? r.title : ''; const paras = prose(r.body);
        const fitted = await fitConfirmed(paras.join(PARAGRAPH_SEAM), r.sources as Cited[], sent, false, true);
        const scoped = !quick && scope
          && scopeVerdict(itemWords(it), labelsFor(r.sources, sent, fitted.unplaced), scope.parties);
        if (scoped) { out.set(it.id, scoped); continue; }
        // a blackline not shown to be against this deal's own draft never raises a
        // finding by itself
        if (fitted.sources.length && !fitted.sources.some((x) => mainIn(sent, x))) {
          const need = 'a document of this deal that shows it, not only a blackline not shown to be against one of '
            + `this deal's drafts: ${it.text}`;
          out.set(it.id, { kind: 'none', need });
          continue;
        }
        // a finding stands on one source we can open: what matters most is often said in a single place
        const needsCitation = 'it needs at least one citation naming a document you were given, by its id, '
          + 'and a page that document has (or a sheet and cell for a spreadsheet), and none of yours do';
        const short = [
          !title.trim() && 'it has no title',
          !paras.length && 'it has no body',
          !fitted.sources.length && needsCitation,
        ].filter(Boolean);
        const body = fitted.text.split(PARAGRAPH_SEAM).filter((p) => p.trim());
        const workstream = workstreamOf(r.workstream);
        const raised: Seen = { kind: 'finding', title, workstream, body, sources: fitted.sources };
        const unsupported = 'A finding was raised on it that could not be supported from a place in the documents.';
        const weak: Seen = { kind: 'weak', why: `As a finding ${short.join(', ')}.`, said: r, reason: unsupported };
        out.set(it.id, short.length ? weak : await checkCitations(fitted.text, fitted, fix, raised, weak));
      } else out.set(it.id, { kind: 'weak', why: 'Its "result" has to be "ok", "finding" or "more".', said: r });
    }
    if (cut) { out.cut = items.filter((it) => !out.has(it.id)); return out; }
    for (const it of items) if (!out.has(it.id)) out.set(it.id, { kind: 'weak', why: 'It was missing from your reply.' });
    return out;
  }

  /** Keep a readable checklist item and its read documents when a retry loses its placed evidence. */
  function keepChecklistPlaces(
    id: string, reply: Seen, earlier: Seen[], correctionDocs: Map<Seen, Set<string>>, readFor: Map<string, Set<string>>,
  ): Seen {
    const places = (item: Seen) => item.kind === 'ok' ? item.where : item.kind === 'finding' ? item.sources : [];
    let fallback: { item: Extract<Seen, { kind: 'ok' | 'finding' }>; attempt: Seen } | undefined;
    for (const attempt of earlier) {
      const item = attempt.kind === 'weak' && attempt.beforeCorrection;
      if (item && (!fallback || keepsSourcePlaces(places(fallback.item), places(item)))) {
        fallback = { item, attempt };
      }
    }
    if (!fallback) return reply;
    const keeps = reply.kind !== 'weak' && keepsSourcePlaces(places(fallback.item), places(reply));
    if (keeps) return reply;
    const sent = correctionDocs.get(fallback.attempt);
    if (sent) readFor.set(id, sent);
    return fallback.item;
  }

  async function acceptChecklistSources(dealId: string, item: Seen): Promise<Seen> {
    if (item.kind !== 'ok' && item.kind !== 'finding') return item;
    const removed: string[] = [];
    const sources = item.kind === 'ok' ? item.where : item.sources;
    const gone = await checkPlacedSources(o.docs.confirmPresent, dealId, sources, (doc, reason) => {
      missingSource(doc, reason);
      removed.push(reason);
    });
    if (!gone.size) return item;
    const reason = removed.join(' ');
    return checklistWithPresentSources(dealId, item, gone) ?? { kind: 'weak', why: reason, reason };
  }

  function checklistWithPresentSources(
    dealId: string, item: Extract<Seen, { kind: 'ok' | 'finding' }>, gone: ReadonlySet<string>,
  ): Seen | undefined {
    if (item.kind === 'ok') {
      const where = item.where.filter(({ dealId: scope, docId }) => !gone.has(sourceKey(scope ?? dealId, docId)));
      return where.length ? { ...item, where } : undefined;
    }
    const kept = presentPlacedText(dealId, item.body, item.sources, gone);
    return kept.sources.length ? { ...item, ...kept } : undefined;
  }

  /** Send back citation errors through the checklist retry, keeping the readable item if no correction comes back. */
  async function checkCitations(
    text: string,
    fitted: Pick<FittedAnswer, 'sources' | 'unplaced'>,
    fix: boolean,
    item: Extract<Seen, { kind: 'ok' | 'finding' }>,
    weak: Extract<Seen, { kind: 'weak' }>,
  ): Promise<Seen> {
    const problem = fix && await answerProblem(text, fitted.sources, fitted.unplaced);
    return problem ? { ...weak, why: problem, beforeCorrection: item } : item;
  }

  /** a response already given on the deal, to a question that reads like the one being drafted for */
  type AlikeQuestion = Pick<Question, 'id'> & Partial<Pick<Question,
    'n' | 'text' | 'response' | 'askedBy' | 'status' | 'provenance'>>;
  /** Only an accepted draft keeps markers for that question's sources (#287). */
  function priorResponse(response: string, provenance?: Provenance): string {
    if (provenance?.origin !== 'ai') return response;
    const sources = provenance.sources ?? [];
    if (!sources.length) return response;
    const start = draftCitationStart(response, sources[0]?.draftCitationPrefixLength);
    const quoted = response.slice(0, start);
    return quoted + withoutMarkers(response.slice(start), sources.length);
  }
  /** A draft's own markers can share numbers with literal brackets in the earlier responses (#287). */
  function draftSources(sources: Source[], quotation: string): Source[] {
    if (withoutMarkers(quotation, sources.length) === quotation) return sources;
    const draftCitationPrefixLength = quotation.replace(/\s/g, '').length;
    return sources.map((source) => ({ ...source, draftCitationPrefixLength }));
  }
  type Reusable = AlikeQuestion & Required<Pick<Question, 'n' | 'text' | 'response'>>;
  /** the questions a draft may reuse: others a person marked Answered or Closed, each with its response */
  async function answeredBeforeDraft(dealId: string, questionId: string): Promise<Reusable[]> {
    const rows = resultValue(await o.repo.list('question', dealId));
    const questions = rows.map((row) => row.envelope.data as AlikeQuestion);
    return questions.filter((q): q is Reusable =>
      q.id !== questionId && !!q.text?.trim() && !!q.response?.trim() && typeof q.n === 'number'
      && (q.status === 'answered' || q.status === 'closed'));
  }
  /**
   * The responses on a deal to questions that ask what this one asks, in the order the model named them (#1571): the
   * chat agent's loop (agent.ts) searches the Q&A log with its own queries, among only the questions in `pool`. No
   * question to search means no call; a search that cannot be completed fails, never reads as "none". An answer
   * that is not ids and "None." on lines of their own, or that came before any search, is a failed search.
   */
  async function earlierOn(dealId: string, text: string, pool: Reusable[], model: string): Promise<Result<Alike[]>> {
    if (!pool.length) return ok([]);
    const found = await earlierSearch.responses(dealId, text, pool, model);
    if (!found.ok) {
      // Decision: a failure keeps its reason: the search's own error text rides along as the cause
      return found.error.kind === 'unreachable' ? found : fail({
        kind: 'failed', message: 'Earlier responses could not be searched',
        cause: ('cause' in found.error && found.error.cause) || found.error.message,
      });
    }
    return ok(found.value.flatMap((id) => pool.filter((q) => q.id === id)).map((q) => ({
      id: q.id,
      n: q.n,
      text: q.text,
      response: priorResponse(q.response, q.provenance),
      by: (q.askedBy ?? '').trim(),
      ai: q.provenance?.origin === 'ai',
    })));
  }
  /** A draft's own text comes from documents, with credits to earlier responses removed (#286). */
  function draftOwnReply(out: FittedAnswer, sent: Sent[], credited: string[]): { text: string; sources: Source[] } {
    if (!out.sources.some((source) => mainIn(sent, source))) return { text: '', sources: [] };
    return withoutDraftCredits(out, credited);
  }

  /** A draft correction keeps its own paragraphs' places and the earlier responses it reused. */
  function completeDraft(earlier: Alike[]): NonNullable<ReadAgain['complete']> {
    const ids = earlier.map((response) => response.id);
    const fitted = (reply: Record<string, unknown>, sent: Sent[]) => {
      const out = fit(prose(reply.text).join('\n\n'), reply.sources as Cited[], sent, false);
      const { text, sources } = draftOwnReply(out, sent, ids);
      return { paragraphs: prose(text.split(/\n\s*\n/)), sources };
    };
    return (original, corrected, sent) => {
      const reused = reusedResponses(corrected, earlier);
      return reusedResponses(original, earlier).every((was) => reused.includes(was))
        && keepsPlaces(fitted(original, sent), fitted(corrected, sent));
    };
  }

  /**
   * A draft's reply that can be used: its text fits one Excel cell, and it names only earlier responses it was shown,
   * in "reused" and in "text"; one that names another question id is a failed reply, asked again (#1105)
   */
  function draftCheck(earlier: Alike[], escalate: string) {
    const ids = earlier.map((q) => q.id);
    // as written, so the retry quotes what the reply said; one with only edge spaces around a shown id is that id
    const unshownReused = (reply: Record<string, unknown>) =>
      listOf(reply.reused).filter((x) => !ids.includes(String(x).trim()));
    const reusedShown = (reply: Record<string, unknown>) => unshownReused(reply).length === 0;
    const usable = (reply: Record<string, unknown>) =>
      prose(reply.text).join('\n\n').length <= MODEL_TEXT_MAX && reusedShown(reply);
    const wrong = (reply: Record<string, unknown>) => `"text" must be under ${modelTextCells()} characters, `
      + 'and "reused" may name only the earlier responses above, by the ids on the lines that open and close each'
      + `${notGivenNote(unshownReused(reply))}: put it right`;
    const unusable = (text: string) => unshownIdsReason(text, ids);
    return {
      escalate, usable, wrong, shown: ids, unusable, complete: completeDraft(earlier),
      cited: (reply: Record<string, unknown>) => word(reply.status) === 'found' ? prose(reply.text) : [],
    };
  }
  /** When no document bears on the question, earlier responses can still support a draft. */
  async function draftFromEarlier(
    model: string, ask: string, shape: string, again: ReturnType<typeof draftCheck>, shared?: string,
  ) {
    const prompt = `No document in the data room was found to bear on this.\n\n${ask}\n\nReply as JSON: ${shape}`;
    try {
      const keys = ['status', 'text', 'reused'];
      const why: Why = {};
      const input = { kind: 'draft', model, system: PRIOR_RULES, prompt, unusable: again.unusable, why,
        ...(shared ? { shared } : {}) };
      let reply = await askJson(input, keys, shape);
      if (reply && !(await again.usable(reply))) {
        const correction = await readCorrection(prompt, reply, again);
        reply = await askJson({ ...input, prompt: correction }, keys, shape, false);
      }
      return reply ? ok({ reply, sent: [] }) : unusableFailure(why.error);
    } catch (error) {
      return failure(error, `${SERVICE} did not answer`);
    }
  }

  async function readDraft(
    dealId: string, question: string, earlier: Alike[], models: { standard: string; thorough: string }, parties: string,
  ) {
    const ask = draftPrompt(question, priorResponses(earlier), earlier.length > 0);
    const reused = earlier.length ? ', "reused": ["the id of an earlier response it uses"]' : '';
    const fields = '"status": "found" | "none", "text": "the response, with [n] or [absent]", "sources": [...]';
    const shape = `{${fields}${reused}}`;
    const again = draftCheck(earlier, models.thorough);
    const shared = sharedParties(parties);
    const result = await read('draft', [dealId], models.standard, ask, question, {}, shape, again, { shared });
    return result.ok && !result.value.sent.length && earlier.length
      ? draftFromEarlier(models.standard, ask, shape, again, shared)
      : result;
  }

  async function readLayout(prompt: string) {
    try {
      const reply = await askJson<LayoutReply>({
        kind: 'layout', model: (await models()).fast, system: JSON_ONLY, prompt,
      }, ['sheet', 'headerRow', 'fields']);
      return ok(reply);
    } catch (error) {
      return failure(error, 'The file could not be read');
    }
  }

  /** A finding's cited documents accompany its chat context. */
  async function findingChatAbout(findingId: string, must: string[]): Promise<string> {
    const finding = await record<{ title: string; body: string[]; sources: Source[] }>('finding', findingId);
    if (!finding) return '';
    const about = findingAbout(finding.title, finding.body);
    must.push(...finding.sources.map((source) => source.docId).filter((id): id is string => !!id));
    return about;
  }
  let briefs = new Map<string, { key: string; paragraphs: string[] }>();
  const service: Omit<AiService, 'usageLog'> = {
    rankDocuments: (dealId, query) => settled(
      () => rankedDocuments(dealId, query),
      (error) => failedWith('The ranked documents could not be read', error),
    ),
    async answer(i) {
      const deals = i.dealId ? [i.dealId] : [...(i.dealIds ?? await dealIds())]; const must: Record<string, string[]> = {}; let about = '';
      // on Home, the person's own attached files are searched beside their deals, and what goes with this message is read from the first turn
      if (!i.dealId && i.files) { deals.push(i.files); must[i.files] = (i.attachments ?? []).map((a) => a.docId).filter((x): x is string => !!x); }
      if (i.dealId) {
        must[i.dealId] = (i.attachments ?? []).map((a) => a.docId).filter((x): x is string => !!x);
        if (i.findingId) about = await findingChatAbout(i.findingId, must[i.dealId]);
        if (i.questionId) {
          const question = await record<{ text: string }>('question', i.questionId);
          if (question) about = questionAbout(question.text);
        }
      }
      const adding = pastedQuestionsSetup(i, about, !deals.some((d) => o.docs.records(d).length));
      if (adding.reply) return ok({ text: adding.reply, sources: [] });
      about = adding.about;
      const history = answerHistory(i.history.slice(-control.limits.historyTurns));
      // the chat agent works it out in turns, with search and read (agent.ts); how much was read goes back with the answer, so that "none" is never taken to mean none in the whole data room
      return agent.answer({
        deals, withDeal: !i.dealId, model: i.model, message: i.message, about, history, must,
        ...(i.runId ? { runId: i.runId } : {}),
        ...(i.conversation ? { conversation: i.conversation } : {}),
        ...(i.thread ? { thread: i.thread } : {}),
        ...(adding.pasted ? { pasted: adding.pasted } : {}),
        ...(o.service.converse && i.history.length ? { transcript: answerHistory(i.history) } : {}),
      });
    },
    async research(runId) { return ok(agent.progress(runId)); },
    async stop(runId) { return ok(agent.stop(runId)); },
    // A draft goes to the standard model: only the main conversation uses the model the person chose.
    async draft(i) {
      const ready = await draftReady(i);
      if (!ready.ok) return ready;
      if (!ready.value) return ok({ status: 'none', text: '', sources: [] });
      const { earlier, tiers, parties } = ready.value;
      const r = await readDraft(i.dealId, i.questionText, earlier, tiers, parties);
      if (!r.ok) return r;
      // sent back once and then to the thorough model; a response still over the target is never kept, cut or whole
      if (overTarget(prose(r.value.reply.text))) {
        return notRead('The drafted response was over its length target, even after being asked again.');
      }
      return ok(await draftedResponse(r.value, earlier));
    },
    async reassess(i) {
      const f = await record<{ title: string; body: string[]; sources: Source[] }>('finding', i.findingId);
      if (!f) return fail({ kind: 'notFound', message: 'No such finding' });
      let m: Awaited<ReturnType<typeof models>>;
      try {
        m = await models();
      } catch (e) {
        return failure(e, `${SERVICE} did not answer`);
      }
      const said = await respondedOn(i.dealId, i.findingId);
      let page: DealDoc[];
      try {
        page = await reassessPage(i.dealId, { ...f, id: i.findingId }, m.fast);
      } catch (e) {
        return failure(e, `${SERVICE} did not answer`);
      }
      if (!page.length) {
        const message = 'None of this finding’s documents are indexed, and the agent found no others to read';
        return fail({ kind: 'failed', message });
      }
      const r = await readReassessment({
        page, title: f.title, original: f.body.join(' '),
        responses: responseLines(said), escalate: m.thorough, shown: said.map((q) => q.id),
      }, {
        clean: cleanDraftsOf(i.dealId), width, fit,
        read: (prompt, shape, again, batch) =>
          read('reassess', [i.dealId], m.standard, prompt, '', {}, shape, again, { page: batch }),
        fitConfirmed: (text, cited, sent) => fitConfirmed(text, cited, sent, false, true),
      });
      if (!r.ok) return r;
      const { text, sources, sent } = r.value;
      // a finding stays as written unless one of this deal's own documents bears it out
      if (!sources.some((x) => mainIn(sent, x))) {
        const message = sources.length
          ? 'Only a blackline not shown to be against one of the deal’s drafts bears on it, so it stays as written'
          : 'No page of the deal’s documents bears it out, so it stays as written';
        return fail({ kind: 'failed', message });
      }
      // the responses it was shown by id are named by their questions' numbers before the finding is kept (#1105)
      const numbers = new Map(said.flatMap((q) => (q.n === undefined ? [] : [[q.id, q.n] as const])));
      const body = text.split(PARAGRAPH_SEAM).filter((p) => p.trim()).map((p) => questionsForIds(p, numbers));
      return ok({ body, sources });
    },
    async dealBrief(dealId) {
      const all = await o.repo.list('finding', dealId);
      // findings that cannot be read are not an outage of the model service: the chat's catch-up goes on (#1017)
      // kept as "failed", whatever its kind: unreadable findings are not an outage (#1017)
      if (!all.ok) return fail({ kind: 'failed', message: all.error.message });
      const open = all.value.map((l) => ({ rev: l.rev, ...(l.envelope.data as { id: string; title: string; workstream: string; status: string; body: string[] }) })).filter((f) => f.status === 'open');
      if (!open.length) return ok({ paragraphs: [] });
      const key = open.map((f) => `${f.id}:${f.rev}`).join('|'); const had = briefs.get(dealId); if (had?.key === key) return ok({ paragraphs: had.paragraphs });       // nothing changed: not asked again
      let paragraphs: string[];
      try {
        paragraphs = await briefParagraphs(open);
      } catch (e) { return failure(e, 'The summary could not be written'); }
      if (!paragraphs.length) return notRead('The summary reply had no paragraphs, even after being asked again.');
      briefs.set(dealId, { key, paragraphs }); if (briefs.size > 100) briefs = new Map([...briefs].slice(-50));
      return ok({ paragraphs });
    },
    /**
     * Rate open findings and group them into risks. Write key risks from their findings' documents and summarize
     * the project from its evidence. Reuse completed stages from the shared check log while their inputs match
     * (#660). A summary that cannot be written after retry and escalation fails the memo (#1065).
     */
    async memo(dealId) {
      const got = await o.repo.get('deal', dealId);
      if (!got.ok) return got;
      const deal = got.value?.envelope.data as {
        name: string; counterparty?: string; product?: string; sector?: string; technology?: string;
      } | undefined;
      const all = await o.repo.list('finding', dealId);
      if (!all.ok) return all;
      const open = all.value.map((row) => row.envelope.data as MemoFinding)
        .filter((finding) => finding.status === 'open');
      let tiers: Awaited<ReturnType<typeof models>>;
      try {
        tiers = await models();
      } catch (error) {
        return failure(error, `${SERVICE} did not answer`);
      }
      const staged = await memoStages(open, deal, tiers, {
        lines: () => lines(dealId),
        say: (line, unguarded) => say(dealId, line, unguarded),
        askJson, outLimit, inLimit, tokensEach, jsonOnly: JSON_ONLY, gate: o.gate,
        keptFailure: (what, error) => keptFailure(what, dealId, error),
        withoutMemoMarks,
        summaryEvidence: () => o.docs.records(dealId).map(({ docId, hash }) => [docId, hash]).sort(),
        readSummary: (prompt, facts, parasOf) => readMemoSummary(dealId, tiers, prompt, facts, parasOf),
        writeUp: async (group, findings, ids) => {
          const prompt = riskWriteUpPrompt(group.rating, control.memo, findings, control.memo.riskWords);
          const options = memoRiskReadOptions(tiers.thorough, ids, fit);
          const sourceIds = findings.flatMap((finding) => (finding.sources ?? []).map((source) => source.docId))
            .filter((id): id is string => !!id);
          const result = await read('memoRisk', [dealId], tiers.standard, prompt, findings.map(plain).join(' '),
            { [dealId]: sourceIds }, MEMO_RISK_SHAPE, options);
          if (!result.ok) {
            if (result.error.kind === 'unreachable') throw resultError(result.error);
            keptFailure('memo write-up', dealId, resultError(result.error));
            return group;
          }
          return fitMemoRisk(group, result.value, ids, fitConfirmed,
            (why) => keptMemoReply('memo write-up', dealId, result.value.original, why));
        },
      });
      return staged.ok ? ok(await memoWithPresentSources(dealId, staged.value)) : staged;
    },
    /** Checklist items with no document behind them, as the first pass left them. No model is asked. */
    gaps: unreadChecks(async (dealId: string): Promise<Result<{ title: string }[]>> => {
      const { latest, done } = await outcomes(dealId);
      return ok(gapsOf(latest, done));
    }),
    /**
     * Whether an answer addresses a question: the standard model judges from the two texts, with no documents.
     * A verdict that is not one of the three is sent back once with what is wrong (decisions: AI and models; #1058).
     */
    async addresses(i) {
      const prompt = addressesPrompt(i.question, i.answer, control.limits.whyWords);
      const keys = ['verdict', 'why'];
      const wrong = '"verdict" is not "yes", "partly" or "no"';
      let reply: { verdict?: unknown; why?: unknown } | null;
      const refusal: Why = {};
      let model: string;
      try {
        model = (await models()).standard;
        const ask = { kind: 'addresses', model, system: JSON_ONLY, prompt, why: refusal } as const;
        reply = await askSentBack(ask, keys, (r) => !!verdictOf(r), wrong);
      } catch (e) { return failure(e, UNREACHED); }
      const verdict = verdictOf(reply);
      if (!verdict) {
        const notAVerdict = '"verdict" was not "yes", "partly" or "no".';
        return unusableFailure(refusal.error ?? unusedReply('addresses', model, reply, notAVerdict));
      }
      // the card shows the line as the model wrote it
      return ok({ verdict, why: prose(reply!.why)[0] ?? '' });
    },
    async askedAlready({ dealId, point, questions }) {
      if (!questions.length) return ok(null);
      try {
        const { standard } = await models();
        return await earlierSearch.asked(dealId, point, questions, standard);
      } catch (error) {
        return failure(error, UNREACHED);
      }
    },
    /**
     * Which open questions an answer addresses (#1120): the standard model reads the answer and the questions, each by
     * its permanent id, in one call where they fit, else in parts (`inParts`). Every question any part names is kept,
     * as its id. A reply naming an id it was not shown is a failed reply and is asked again (#1105).
     */
    async suggestQuestion(i) {
      try {
        const model = (await models()).standard;
        // each as `suggestPrompt` sends it, so a part's size counts the markers and the id on both of them
        const lines = i.questions.map((q) => asRecord(q.id, foldWhitespace(q.text)));
        // the reply is one id however many questions are shown, so only the input limit sizes a part
        const size = partSize({
          cap: i.questions.length, out: 1, outLimit: Infinity, in: tokensEach(lines), inLimit: inLimit(model),
        });
        const done = await inParts(i.questions, size, async (part) => {
          const ids = part.map((q) => q.id);
          const prompt = suggestPrompt(i.answer, part);
          const unusable = (text: string) => unshownIdsReason(text, ids)
            || (namesOneShown(text, ids) ? false : NAMES_NONE);
          const reply = await askJson<{ question?: unknown }>(
            { kind: 'suggestQuestion', model, system: JSON_ONLY, prompt, unusable, strict: true }, ['question'],
          ) as { question?: unknown };
          const named = namedId(String(reply.question ?? ''), ids);
          return { got: new Map(named === null ? [] : [[0, named]]) };
        });
        // what the parts that were asked named is kept even when a later part could not be asked; parts are in order
        const named = [...done.got].sort(([a], [b]) => a - b).map(([, id]) => id);
        if (named.length || done.stopped === undefined) return ok(named);
        return failure(done.stopped, UNREACHED);
      } catch (e) { return failure(e, UNREACHED); }
    },
    async reword(i) {
      // in parts of up to `limits.checklistBatch`, fewer when the output is small, halved after a cut-off (parts.ts); a
      // reply lists only the items it rewords, so those up to the last whole one it named are done, and the rest are asked again
      let fast: string; try { fast = (await models()).fast; } catch (e) { return failure(e, UNREACHED); }
      const size = partSize({
        cap: control.limits.checklistBatch, out: control.limits.rewordReplyTokens, outLimit: outLimit(fast),
        in: tokensEach(i.items), inLimit: inLimit(fast),
      });
      const done = await inParts(i.items, size, async (part) => {
        let reply: { items?: unknown } | null;
        let cut = false;
        const why: Why = {};
        // the items come as texts with no record ids, so they are numbered per prompt (#1162)
        try {
          reply = await askJson({ ...rewordAsk(fast, part), why }, ['items']);
        }
        catch (e) { if (!isCutOff(e)) throw e; cut = true; reply = (e as { partial?: { items?: unknown } | null }).partial ?? null; }
        if (!cut && (!reply || !Array.isArray(reply.items))) {
          // why the read gave nothing (a refusal, a repair that failed) before blaming a missing list
          throw why.error ? unreadError(fast, why.error) : unreadBecause('The reply had no "items" list.');
        }
        const rows = listOf(reply?.items) as { n?: unknown; text?: unknown }[];
        const kept = cut ? rows.slice(0, -1) : rows;
        const got = new Map<number, { text: string }>();
        let last = 0;
        let inOrder = true;
        for (const x of kept) {
          const n = int(x?.n);
          const text = typeof x?.text === 'string' ? x.text : '';
          // a whole entry of a cut-off reply is checked as any reply is (`unusable` does not see a cut-off one)
          if (overTarget(text)) throw unreadBecause('A reworded item was over its length target.');
          if (n === null || n < 1 || n > part.length) continue;
          if (n <= last) inOrder = false;
          last = Math.max(last, n);
          if (!text.trim() || text.trim() === part[n - 1].trim() || got.has(n - 1)) continue;
          got.set(n - 1, { text });
        }
        // a cut reply listed in order has dealt with every item up to its last whole one; out of order, every item it did not reword is asked again
        return { got, ...(cut ? { cut: inOrder ? range(last, part.length) : range(0, part.length).filter((k) => !got.has(k)) } : {}) };
      });
      // a reply that cannot be read, or an item whose reply is cut off even alone, fails the whole review, so nothing half-asked is shown
      if (done.stopped !== undefined) return stoppedOn(done.stopped);
      return ok([...done.got].sort((a, b) => a[0] - b[0]).map(([at, r]) => ({ at, ...r })));
    },
    async matchWorkstreams(i) {
      // The items go to the fast model under their headings, in parts sized like `reword`'s (parts.ts), each asked
      // again by the shared quiet retry; a cut-off reply keeps its whole entries (workstreamMatchAi.ts). A reply that
      // cannot be read fails the whole call, so nothing half-asked is shown.
      let fast: string; try { fast = (await models()).fast; } catch (e) { return failure(e, UNREACHED); }
      const size = (items: { text: string }[]) => partSize({
        cap: control.limits.checklistBatch, out: WORKSTREAM_REPLY_TOKENS, outLimit: outLimit(fast),
        in: tokensEach(items.map((item) => item.text)), inLimit: inLimit(fast),
      });
      // a reply with no list of items is asked again through the shared retry policy
      const unusable = (text: string) => !Array.isArray(readJson(text, ['items'])?.items);
      const ask = (prompt: string) => askJson<{ items?: unknown }>(
        { kind: 'matchWorkstreams', split: true, model: fast, system: JSON_ONLY, prompt, unusable, strict: true },
        ['items']);
      const { found, missed, answered, stopped } = await matchItems(i.items, i.workstreams, { size, ask });
      if (stopped === undefined) return ok({ matches: found });
      // what the parts that answered gave is kept, with the items of the rest listed as missed
      if (!answered) return stoppedOn(stopped);
      const kind = unreachable(stopped) ? 'unreachable' : 'failed';
      return ok({ matches: found, missed: { kind, at: missed, cause: causeOf(stopped) } });
    },
    async readList(i) {
      // What each line of a list is, read whole in one call (#1227): the standard model, or the thorough one when
      // asked, names each line's kind by number and a table's columns (listReadAi.ts). A request the service refuses as
      // too long, or a reply cut off at the length limit (`split`: not asked for shorter), is asked again in halves
      // (parts.ts `inParts`); a read that still fails fails whole, so half a list is never shown as all of it.
      let model: string;
      try {
        const m = await models();
        model = i.thorough ? m.thorough : m.standard;
      } catch (e) { return failure(e, UNREACHED); }
      if (!i.lines.some((l) => l.trim())) return ok({ lines: [] });
      try {
        const done = await readListInParts(i.lines, async (span) => {
          const prompt = listReadPrompt(i.lines, span);
          const ask: Ask = { kind: 'readList', split: true, model, system: JSON_ONLY, prompt, strict: true };
          const reply = await askJson(ask, ['lines']);
          return listReply(reply!, i.lines, span);   // strict: no reply throws above, with why
        });
        return done.read ? ok(done.read) : stoppedOn(done.stopped);
      } catch (e) { return failure(e, UNREAD_REPLY); }
    },
    async phrase(i) {
      // One question for the counterparty per point, in parts sized to the fast model's limits (parts.ts; decisions:
      // docs/decisions.md line 167; #1109), each call asked again only by the shared
      // quiet retry (`complete`). A reply cut off is dealt with as everywhere else (parts.ts): the points that came
      // back whole are kept, and a point cut off even alone is offered for Retry (null). What a whole reply leaves is
      // asked again (askPhrasePart), down to single points; a single point that brings nothing is offered for Retry.
      // Points that failed alone in an earlier run of the deal are asked last. Any other error from the service fails
      // the run; questions that came back are kept through it (phraseKept), so asking again pays only for the rest.
      let fast: string;
      try { fast = (await models()).fast; } catch (e) { return failure(e, UNREACHED); }
      const run = phraseRunFor(i.dealId, i.items);
      const size = partSize({
        cap: control.limits.checklistBatch, out: control.limits.phraseReplyTokens, outLimit: outLimit(fast),
        in: tokensEach(i.items.map((x) => asRecord(x.id, phraseLine(x)))), inLimit: inLimit(fast),
      });
      for (let list = run.queue.shift(); list; list = run.queue.shift()) {
        const done = await inParts(list, size, (part) => askPhrasePart(run, fast, part));
        keepPhrased(run, list, done);
        if (done.stopped !== undefined && !isCutOff(done.stopped)) return failure(done.stopped, UNREACHED);
      }
      for (const x of i.items) run.had.delete(phraseKey(x));      // the caller holds these now; another run's are left
      // not one question came back
      if (run.out.length && run.out.every((t) => t === null)) return fail({ kind: 'failed', message: run.why });
      return ok(run.out as (string | null)[]);
    },
    async sameMeaning(i) {
      // The whole list and the general list go to the model in one call, which says which items ask for the same thing as
      // another. A list longer than `limits.sameBatch` is asked in parts, each shown the items after it and the general
      // list (a pair with an earlier item was asked about in that item's part). A reply that cannot be read, as one too
      // long to arrive whole, is asked for again for half the items at a time; a request refused as too long is cut
      // into calls that compare each pair once, down to one item and one other (sameSplit.ts, #452); what answered is
      // kept. Items whose call was not answered are listed as missed. With `only`, just those items are asked about
      // again, shown every item after the first of them and the general list: an earlier item that answered was shown
      // them already.
      const n = i.items.length; const total = n + i.against.length;
      const asked = i.only ? [...new Set(i.only)].filter((a) => Number.isInteger(a) && a >= 0 && a < n).sort((a, b) => a - b) : range(0, n);
      const parts = inBatches(asked, control.limits.sameBatch).map((mine) => ({ mine, rest: unasked(mine, total) }));
      const text = (g: number) => foldWhitespace(g < n ? i.items[g] : i.against[g - n]);
      const out: { a: number; b: number; inAgainst: boolean; why: string }[] = []; const seen = new Set<string>();
      let answered = false, stop: 'unreachable' | 'failed' | null = null;
      const lost = new LostItems();
      const refusals = new Refusals((places) => tokensOf(places.map(text).join('\n')));
      const ask = async (part: Compare, halves: number): Promise<void> => {
        if (stop) return lost.lose(part.mine, stop);     // a half begun after another part's service error
        const { mine } = part; const shown = [...mine, ...part.rest];
        const cutIt = () => askCut(part, (each) => ask(each, halves), lost);
        // the weight is an estimate: a call that cannot be cut is sent, since only the service says it is too long
        if (refusals.tooHeavy(shown) && splitCompare(part).length) return cutIt();
        let reply: { pairs?: unknown } | null = null; let cut = false;
        // the items come as texts with no record ids, so they are numbered per prompt (#1162)
        const prompt = samePrompt(mine.length, shown.map(text), !!part.cross);
        try {
          const input = { kind: 'sameMeaning', split: true, model: (await models()).fast, system: JSON_ONLY, prompt };
          reply = await askJson(input, ['pairs']);
        }
        // An error from the service would most likely come again, and a service that does not answer may take the
        // connector's whole wait each time: no more parts are begun, and those not begun are counted as missed with it
        catch (e) {
          // a request refused as too long is cut into smaller calls that compare each pair once (#452)
          if (isTooLong(e)) {
            refusals.learn(shown);
            return cutIt();
          }
          // a reply cut off at the service's length limit is asked for again for fewer items, below, keeping the pairs that
          // came whole before the cut.
          if (!isCutOff(e)) {
            const why = unreachable(e) ? 'unreachable' : 'failed';
            stop ??= why;
            lost.lose(mine, why, causeOf(e), quotaFailure(e));
            return;
          }
          cut = true; const partial = listOf((e as { partial?: { pairs?: unknown } | null }).partial?.pairs).slice(0, -1); if (partial.length) answered = true; take(partial);
        }
        if (cut || !reply || !Array.isArray(reply.pairs)) {
          // a reply too long to arrive whole is the likeliest cause, and half as many items give a shorter one; the first
          // half is shown the second (a call that only crosses is not), so a pair between them is still asked about
          // (and if the first half fails, its items are listed as missed, to be asked about again against everything)
          if (halves > 0 && mine.length > 1) return askAll(halveForCutOff(part), (each) => ask(each, halves - 1));
          return lost.lose(mine, 'failed');
        }
        answered = true; take(reply.pairs as unknown[]);
        /** the pairs a reply names, each mapped back to its places in the whole list, once */
        function take(pairs: unknown[]) {
          for (const p of pairs as { a?: unknown; b?: unknown; why?: unknown }[]) {
            let a = int(p?.a), b = int(p?.b); if (a === null || b === null || a === b || a < 1 || b < 1 || a > shown.length || b > shown.length) continue;
            if (a > mine.length) [a, b] = [b, a]; if (a > mine.length) continue;          // at least one must be an item brought in
            const x = shown[a - 1], y = shown[b - 1]; const pair = { a: x, b: y < n ? y : y - n, inAgainst: y >= n };
            if (!pair.inAgainst && pair.b < pair.a) [pair.a, pair.b] = [pair.b, pair.a];
            const k = `${pair.a}:${pair.b}:${pair.inAgainst}`; if (seen.has(k)) continue; seen.add(k);
            out.push({ ...pair, why: prose(p.why)[0] ?? '' });
          }
        }
      };
      let next = 0;
      await inWorkers(control.limits.sameAtOnce, parts.length, async () => {
        while (next < parts.length && !stop) await ask(parts[next++], 3);
      });
      const stopped = stop as 'unreachable' | 'failed' | null;    // set by the parts as they ran
      if (stopped) for (const p of parts.slice(next)) lost.lose(p.mine, stopped);
      // items not compared are said to be so for the likelier of the two reasons, and listed, so they can be asked about again
      const items = lost.size;
      const kind = lost.kind();
      if (items && !answered) {
        if (lost.quota) return fail({ ...lost.quota, cause: lost.cause });
        const message = kind === 'unreachable' ? `${SERVICE} could not be reached.` : UNREAD_REPLY;
        return fail({ kind, message, ...(lost.cause ? { cause: lost.cause } : {}) });
      }
      // parts answer in any order: the pairs come back in the order of the list, whatever it was
      out.sort((p, q) => p.a - q.a || Number(p.inAgainst) - Number(q.inAgainst) || p.b - q.b);
      const cause = lost.cause ? { cause: lost.cause } : {};
      return ok({ pairs: out, ...(items ? { missed: { kind, at: lost.places(), ...cause } } : {}) });
    },
    async issuesList(i) {
      // Two steps. The list is read from its file in one call, each point in the list's own words. Then the points
      // are sorted into workstreams and compared with the deal's findings and each other, with no file: the whole
      // list in one call when it fits, otherwise in parts. A point that cannot be read or sorted fails the import.
      const fast = (await models()).fast;
      const file = await issuesListFile(i, fast);
      if (!file.ok) return file;
      const got = await readIssuePoints(i.doc.doc, file.value, fast);
      if (!got.ok) return got;
      const read = got.value;
      if (!read.length) return fail({ kind: 'failed', message: 'No points were found in it' });
      // a point the list numbers nothing is known by its place
      const points = read.map(numberedByPlace);
      const fs = i.findings.map(findingWithText);
      const sorted = new Map<number, { title: string; workstream: string; same?: { finding: string } | { point: number } }>();
      // A part's call holds its own points, every point before them (an earlier point it may repeat) and the findings, so
      // it grows with the list and the deal. It is sized to the input limit, in steps taken only when the fuller
      // form does not fit: the earlier points by their opening words (level 1), the findings by their titles (2), then
      // the findings a share at a time, one call for each share (3), with the part's own points halved when even that
      // leaves too little room. The part's own points are always given whole, so a part fits whatever the list's length
      // and the deal's, and the calls grow only with the words sent.
      const budget = Math.floor((inLimit(fast) * control.limits.partShare) / 100);
      const titles = i.findings.map((f) => foldWhitespace(f.title));
      type Share = [number, number];                                                       // findings from, to (level 3)
      const promptOf = (mine: number[], level: number, share?: Share) => issuesListSortPrompt(
        { findings: i.findings, titles, fs, points, workstreams: i.workstreams }, mine, level, share,
      );
      // a finding's line in a share, counted with the id it is shown by (#1162)
      const lineTokens = (f: number) => tokensOf(`${asRecord(i.findings[f].id, titles[f])}\n`);
      // the points whose "same" came from a call that showed either side shorter than it is: each is confirmed below
      const loose = new Set<number>();
      // `from`: the fullest form still to try, raised when the service refused a fuller one as too long though it was
      // counted to fit. A part that fits in no form is halved; one point that fits in none ends the import.
      const ask = async (mine: number[], halves: number, from = 0, share?: Share): Promise<boolean> => {
        const halved = async () => { const h = Math.ceil(mine.length / 2); return (await ask(mine.slice(0, h), halves, from, share)) && ask(mine.slice(h), halves, from, share); };
        const level = share ? 3 : [0, 1, 2].find((l) => l >= from && tokensOf(promptOf(mine, l)) <= budget);
        if (level === undefined) {
          // the findings a share at a time, each share as many titles as the room left beside the points allows
          const room = budget - tokensOf(promptOf(mine, 3, [0, 0]));
          if (room < budget / 4) { if (mine.length > 1) return halved(); throw tooLong(TOO_LONG_ASK); }
          let at = 0;
          while (at < titles.length) {
            let to = at, used = 0;
            while (to < titles.length && (to === at || used + lineTokens(to) <= room)) used += lineTokens(to++);
            if (!(await ask(mine, halves, 3, [at, to]))) return false;
            at = to;
          }
          return true;
        }
        let rows: SortedIssuePoint[];
        const own = new Set(mine);
        const prompt = promptOf(mine, level, share);
        const input = { model: fast, prompt };
        try {
          rows = await askIssueSort(input, sameUnusable(i.findings, share));
        } catch (error) {
          if (!isTooLong(error)) throw error;
          if (level < 2) return ask(mine, halves, level + 1);
          if (mine.length > 1) return halved();
          throw error;
        }
        const missing = new Set(mine);
        for (const row of rows) {
          const k = (int(row?.p) ?? 0) - 1;
          // none of the firm's: left blank for a person, as a new finding's is (decisions)
          const workstream = workstreamOf(row?.workstream, i.workstreams);
          if (!own.has(k)) continue;
          // the finding's title is the point's own text, never a model's wording (#1026)
          const title = points[k].text;
          const same = sameOf(i.findings, row?.same, k, share);
          // a point asked about with several shares keeps its first title, and the first thing any share says it repeats
          const had = sorted.get(k);
          if (!had) sorted.set(k, { title, workstream, ...(same ? { same } : {}) }); else if (!had.same && same) had.same = same;
          // confirmed below whenever either side was shown shorter than it is: a point or finding by opening words or title
          if (same && level >= 1 && sorted.get(k)!.same === same) loose.add(k);
          missing.delete(k);
        }
        if (!missing.size) return true;
        // a reply cut off, or one that left points out: those points are asked about again, half as many at a time
        if (halves <= 0) return false;
        const left = [...missing]; const h = Math.ceil(left.length / 2);
        return (await ask(left.slice(0, h), halves - 1, from, share)) && (left.length > h ? ask(left.slice(h), halves - 1, from, share) : true);
      };
      const parts = inBatches(range(0, points.length), control.limits.issuesBatch);
      try {
        if (!await allAsked(control.limits.sameAtOnce, parts, (part) => ask(part, 3))) {
          const left = 'Points of the list were left out of the replies, even when asked about a few at a time.';
          return fail({ kind: 'failed', message: UNREAD_REPLY, cause: left });
        }
      } catch (e) { return failure(e, UNREAD_REPLY); }
      // A "same" named from opening words or titles may be the wrong one: two points can open
      // alike and ask opposite things, as can a revised point and the finding its first version made. Each is confirmed in a call that shows both in full, a part at a time (parts.ts); one not confirmed, or
      // cut off even alone, is not joined, and its point becomes a finding of its own. A call that fails fails the import.
      const unconfirmed = await confirmLoose(i.findings, points, sorted, loose, fast);
      if (unconfirmed) return unconfirmed;
      return ok({ points: points.map((p, k) => ({ ...p, ...sorted.get(k)! })) });
    },
    async layout(i) {
      const read = await readLayout(spreadsheetLayoutPrompt(i.fileName, i.sheets, i.fields));
      if (!read.ok) return read;
      return validatedLayout(read.value, i.sheets, i.fields);
    },
  };

  type Asked = { id: string; n?: number; text?: string; response?: string; respondedBy?: string; responded?: string; linkedFinding?: string; provenance?: { origin?: string } };
  const saidOf = (q: Asked) =>
    createHash('sha256').update(oneLine(String(q.response ?? ''))).digest('hex').slice(0, 16);
  /** the questions with their responses, each labeled by its id, never its number (#1105) */
  const responseLines = (qs: Asked[]) => asRecords(qs.map((q) => ({
    id: q.id, text: `${oneLine(String(q.text ?? ''))}\n${responseHeader(q)}: ${oneLine(q.response!)}`,
  })));
  /** A deal's answered questions, by number, for a deal whose findings were already read. */
  async function answered(dealId: string): Promise<Asked[]> {
    const rows = resultValue(await o.repo.list('question', dealId));
    return rows.map((row) => ({ ...(row.envelope.data as Omit<Asked, 'id'>), id: row.id }))
      .filter((question) => !!question.response?.trim()).sort((a, b) => (a.n ?? 0) - (b.n ?? 0));
  }
  /**
   * What has been said in answer to the questions that bear on a finding, for the prompt: the questions linked to it,
   * and the questions linked to no finding whose response was judged able to change it (see `responses`). A response is
   * new information about a finding just as a document is, but it is not a document and cannot be cited as one.
   * `also` are responses to include whatever is recorded.
   */
  async function respondedOn(dealId: string, findingId: string, also: Asked[] = []): Promise<Asked[]> {
    const all = await answered(dealId); let heard = new Set<string>();
    try {
      const heardLines = (await lines(dealId)).filter((l) => l.heard?.findings?.includes(findingId));
      heard = new Set(heardLines.map((l) => l.heard!.question));
    } catch (error) {
      noted(error, 'reading who heard a finding');
      // the linked ones still count
    }
    const said = all.filter((q) => q.linkedFinding === findingId || (!q.linkedFinding && heard.has(q.id)) || also.some((a) => a.id === q.id));
    return said;
  }
  async function responsesOn(dealId: string, finding: Raised, also?: Asked[]): Promise<string> {
    if (finding.closed) return '';
    try {
      return responsesText(await respondedOn(dealId, finding.id, also));
    } catch (error) {
      if (unreachable(error)) throw error;
      throw new UnreadCheckRecords({ kind: 'failed', message: errorText(error) }, { cause: error });
    }
  }
  /** responses for the prompt, each named by its question's id, which code puts back as its number (questionsForIds) */
  function responsesText(said: Asked[]): string {
    if (!said.length) return '';
    return findingResponsesPrompt(responseLines(said));
  }
  const sentOf = (dealId: string, docs: DocRecord[]): Sent[] => docs.map((rec) => ({ dealId, rec }));
  /** a finding as the checks see it; `closed`: a person closed it, and documents may bring that into question */
  type Raised = { id: string; rev: number; title: string; body: string[]; sources: Source[]; closed?: true };
  /** the stored fields of a finding that a sweep reads (#1739) */
  type FindingData = { id: string; title: string; body?: string[]; sources?: Source[]; status?: string };
  /**
   * A re-check's reply on `sent`, listing fewer tracked changes while a refusal as too long can be met that way
   * (#1381). Undefined when a folder stopped answering since they were chosen: it is not judged on the rest.
   */
  async function verifyAsk(sent: Sent[], model: string, ask: string, why?: Why) {
    return withFewerChanges(async (share) => {
      const { files, preparation, listing, got } = await sendForDeals(sent, false, share, model);
      if (!got.length || lostSome(sent, got)) {
        return undefined;
      }
      const prompt = `Documents:\n${listing}\n\n${ask}`;
      const asked = {
        kind: 'verify', model, system: `${JSON_ONLY}\n${ADVISOR_RULE}`, files, preparation, prompt, why,
      };
      const reply = await askJson<{ stands?: unknown }>(asked, ['stands']);
      const present = got.filter(({ dealId, rec }) => !preparation.missing.has(sourceKey(dealId, rec.docId)));
      return lostSome(got, present) ? undefined : reply;
    });
  }
  // by round and finding: read once for both stages
  const foundFor = new Map<string, Promise<string[]>>();
  /** the documents the check agent chooses to read to find out whether a finding stands; none is picked for it */
  async function readsFor(
    dealId: string, f: { id: string; title: string; body: string[] }, model: string,
  ): Promise<string[]> {
    const text = `${f.title}. ${withoutMarks(f.body.join(' '))}`;
    const run = { agent: checkAgent(agentKit, agentOpts), model, dealId, kept: keptCheck(dealId) };
    return findDocuments(run, { id: f.id, text });
  }
  /**
   * `readsFor` for a finding no arrival was named for, once for the fast and the standard look. Empty when the agent
   * could not be run; throws when the service cannot be reached.
   */
  function findingDocs(dealId: string, round: string, f: Raised, model: string): Promise<string[]> {
    const key = `${round}/${f.id}`;
    const had = foundFor.get(key);
    if (had) return had;
    const found = readsFor(dealId, f, model).catch((e: unknown) => {
      if (unreachable(e)) {
        foundFor.delete(key);                                                      // a resumed round asks again
        throw e;
      }
      return [] as string[];
    });
    foundFor.set(key, found);
    return found;
  }
  /**
   * Whether a finding still stands as written, going by the documents now (the arrivals named, its own, then any the
   * agent read) and by the responses that bear on it. Null when there is nothing to read
   * it against, none of it can be opened on this PC, or the reply cannot be used. Throws when the service fails.
   */
  async function verify(
    dealId: string, f: Raised, model: string, responses: string, named: string[], read: string[], why?: Why,
  ): Promise<{ stands: boolean } | null> {
    const own = f.sources.map((x) => x.docId).filter((x): x is string => !!x);
    const all = withClean(dealId, recordsFor(dealId, [...named, ...own, ...read], Infinity));
    const looks: ({ stands: boolean } | null)[] = [];
    for (let at = 0; at < all.length; at += width) {
      const unsent: string[] = [];
      const docs = await sendable(dealId, all.slice(at, at + width), model, unsent);
      // A finding is not judged from a partial set when a folder is out of reach.
      if (awayAmong(dealId, unsent)) return null;
      looks.push(docs.length ? await verifyLook(dealId, f, model, docs, responses, why) : null);
    }
    if (!looks.length) return null;
    // it stands only if every call says so; one that says it does not decides it; else no usable answer
    return looks.find((l) => l && !l.stands) ?? (looks.every((l) => l) ? { stands: true } : null);
  }
  /** one call over `docs`: does the finding stand (or, closed, stay closed). Null when the reply cannot be used */
  async function verifyLook(
    dealId: string, f: Raised, model: string, docs: DocRecord[], responses: string, why?: Why,
  ): Promise<{ stands: boolean } | null> {
    const ask = verifyFindingPrompt(f.title, withoutMarks(f.body.join(' ')), responses, f.closed);
    const reply = await verifyAsk(sentOf(dealId, docs), model, ask, why);
    if (reply === undefined) {
      return null;
    }
    const said = typeof reply?.stands === 'boolean' ? reply.stands : ['true', 'yes'].includes(word(reply?.stands)) ? true : ['false', 'no'].includes(word(reply?.stands)) ? false : null;
    return said === null ? null : { stands: said };
  }
  /**
   * The documents a reassessment reads: what the finding cites, then what the check agent chose to read for it.
   * Nothing is picked by shared words (#1442). An agent that fails adds nothing; an unreachable service throws.
   */
  async function reassessPage(
    dealId: string, f: { id: string; title: string; body: string[]; sources: Source[] }, model: string,
  ): Promise<DealDoc[]> {
    const found = await readsFor(dealId, f, model).catch((e: unknown) => {
      if (unreachable(e)) throw e;
      return [] as string[];
    });
    const own = f.sources.map((s) => s.docId).filter((x): x is string => !!x);
    return recordsFor(dealId, [...own, ...found], Infinity).map((rec) => ({ dealId, rec }));
  }
  /** a verify whose unusable or failed reply is null; an unreachable service still throws */
  async function verifyOrNull(dealId: string, f: Raised, model: string, read: string[], responses: string) {
    try {
      return await verify(dealId, f, model, responses, [], read);
    } catch (e) {
      if (unreachable(e)) throw e;
      return null;
    }
  }
  /**
   * A finding looked at again with the responses that bear on it: the fast model first, then the standard model when
   * the fast one does not say it stands. The check agent chooses what to read, once for both looks (#1442).
   */
  async function verifyHeard(dealId: string, f: Raised, heard: Asked[], m: { fast: string; standard: string }) {
    const key = `heard/${f.id}`;
    const responses = await responsesOn(dealId, f, heard);
    try {
      const found = await findingDocs(dealId, 'heard', f, m.fast);
      const fast = await verifyOrNull(dealId, f, m.fast, found, responses);
      return fast?.stands ? fast : await verifyOrNull(dealId, f, m.standard, found, responses);
    } finally {
      foundFor.delete(key);
    }
  }
  /**
   * Mark an open finding as one to reassess, with the reason in a few plain words. This is the one thing the backend
   * writes on a finding a person may have touched: it changes no word of the finding and nothing a person set.
   */
  /** A checklist item has been reworded since its finding was raised: the finding, if it is open, is marked for a person to look at; nothing is checked and nothing new is raised. */
  const REWORDED = 'The checklist item it was raised on has been reworded';
  async function markReworded(x: { reworded: () => ChecklistItem[]; latest: Map<string, CheckLine>; renote: (it: ChecklistItem) => Promise<void> }, marked: string[]) {
    for (const it of x.reworded()) { const id = x.latest.get(it.id)!.finding!; if (await mark(id, REWORDED) && !marked.includes(id)) marked.push(id); await x.renote(it); }
  }
  async function mark(id: string, why: string, evidence: MarkEvidence = {}, closedToo = false): Promise<boolean> {
    const r = await tryMark(id, why, evidence, true, closedToo);
    if (r.kind === 'waits') {
      await owe(r.dealId, { finding: id, why, ...evidence });
      return false;
    }
    return r.kind === 'marked';
  }
  const markKey = (mark: Pick<Owed, 'finding' | 'why' | 'round'>) =>
    JSON.stringify([mark.finding, mark.why, mark.round]);
  /** what is owed on a deal: each mark not yet paid, once (a mark owed again after it was paid is owed again) */
  function owedOf(all: CheckLine[]): Owed[] {
    const out = new Map<string, Owed>();
    for (const { owed, paid } of all) {
      if (paid) out.delete(markKey(paid));
      if (!owed) continue;
      const key = markKey(owed);
      const had = out.get(key);
      const questions = had?.questions || owed.questions
        ? [...new Set([...(had?.questions ?? []), ...(owed.questions ?? [])])]
        : undefined;
      out.set(key, questions ? { ...owed, questions } : owed);
    }
    return [...out.values()];
  }
  async function owe(dealId: string, owed: Owed) {
    const key = markKey(owed);
    const pending = owedOf(await lines(dealId)).find((mark) => markKey(mark) === key);
    if (pending && (owed.questions ?? []).every((id) => pending.questions?.includes(id))) return;
    await say(dealId, { owed });
  }
  /** Write the marks owed on a deal whose findings now have one version; a finding still in two versions keeps waiting. Throws as `mark` does. */
  async function payOwed(dealId: string, marked: string[]) {
    for (const owed of owedOf(await lines(dealId))) {
      const { finding, why, round } = owed;
      const result = await tryMark(finding, why, owed);
      if (result.kind === 'waits') continue;
      if (result.kind === 'marked' && !marked.includes(finding)) marked.push(finding);
      await say(dealId, { paid: { finding, why, ...(round ? { round } : {}) } });
    }
  }
  type MarkResult = { kind: 'marked' | 'nothing' } | { kind: 'waits'; dealId: string };
  type MarkableFinding = Record<string, unknown> & { updatedOn?: { questions?: string[] } };

  function previousMark(
    finding: MarkableFinding, why: string, evidence: MarkEvidence, sameQuestions: boolean,
  ): 'marked' | 'nothing' | undefined {
    const current = finding.updated === true ? 'marked' : 'nothing';
    // A different check round is new evidence even when it gives the same display reason (#326).
    if (evidence.round) return finding.markedRound === evidence.round ? current : undefined;
    if (current === 'nothing') return undefined;
    // A response leaves a mark for another reason as it is.
    if (evidence.questions && !finding.updatedOn) return 'marked';
    return finding.updatedWhy === why && sameQuestions ? 'marked' : undefined;
  }

  function nextMark(finding: MarkableFinding, why: string, evidence: MarkEvidence) {
    const { updatedOn, ...data } = finding;
    const existing = updatedOn?.questions ?? [];
    const questions = evidence.questions ? [...new Set([...existing, ...evidence.questions])] : undefined;
    const kind = previousMark(finding, why, evidence, !questions || questions.length === existing.length);
    if (kind) return { kind };
    // Keep the fields of a record from a newer build too.
    return {
      data: {
        ...data,
        updated: true,
        updatedWhy: why,
        updatedAt: clock(),
        ...(questions ? { updatedOn: { questions } } : {}),
        ...(evidence.round ? { markedRound: evidence.round } : {}),
      },
    };
  }
  async function markFailure(error: Failure, id: string, dealId: string): Promise<MarkResult> {
    if (error.kind === 'rejected') {
      const current = await o.repo.get('finding', id);
      if (current.ok && current.value?.conflict?.length) return { kind: 'waits', dealId };
    }
    // A failed write must leave the check unfinished so it can retry.
    throw Object.assign(new Error(`The finding could not be marked: ${error.message}`), { kind: error.kind });
  }
  /** A closed finding is marked only by a check of it, as one that may need reopening. */
  const canMark = (status: unknown, closedToo: boolean) => (status ?? 'open') === 'open'
    || (closedToo && status === 'closed');
  /** `waits`: the finding has versions nobody has chosen between, so no mark can go on it yet. */
  async function tryMark(
    id: string, why: string, evidence: MarkEvidence, again = true, closedToo = false,
  ): Promise<MarkResult> {
    const stored = checkedRecords(await settled(() => o.repo.get('finding', id)));
    if (!stored) return { kind: 'nothing' };
    const { conflict, rev, envelope } = stored;
    const finding = envelope.data as MarkableFinding;
    const dealId = String(finding.dealId);
    if (conflict?.length) return { kind: 'waits', dealId };
    if (!canMark(finding.status, closedToo)) return { kind: 'nothing' };
    const next = nextMark(finding, why, evidence);
    if (next.kind) return { kind: next.kind };
    const result = await o.repo.transaction({
      writes: [{ kind: 'finding', id, data: next.data, expectedRev: rev, keepsSchema: true }],
    });
    if (result.ok) {
      o.announce?.('finding', id);
      return { kind: 'marked' };
    }
    if (result.error.kind === 'conflict' && again) return tryMark(id, why, evidence, false, closedToo);
    return markFailure(result.error, id, dealId);
  }

  const itemsOf = async (dealId: string, about: DealAbout) =>
    (await readDealItems(o.repo, dealId)) ?? builtItems(o.checklist, merge, dealId, about);

  async function loadCheckContext(dealId: string, foreground: boolean): Promise<Result<CheckContext>> {
    const current = foreground ? runContext.get(dealId) : undefined;
    if (current) return ok(current);
    const context = await loadDealContext(dealId);
    if (!context.ok) return context;
    const deal = context.value;
    if (!deal) return fail({ kind: 'notFound', message: 'No such deal' });
    const listed = await attempt('The checklist could not be read', () => itemsOf(dealId, deal.about));
    return listed.ok ? ok({ deal, list: listed.value }) : listed;
  }

  /**
   * Everything a run over one deal's checklist and findings works with, read once at its start. With `round`, what it
   * writes belongs to that round: result lines carry its id and its documents, a finding it raises takes the round's
   * fixed id, and `prior` is how each item stood before the round began.
   */
  async function open(dealId: string, round?: RoundState, foreground = true) {
    const context = await loadCheckContext(dealId, foreground);
    if (!context.ok) return context;
    const { deal, list } = context.value;
    const { about } = deal;
    const shared = sharedParties(deal.parties);
    /** the scope rule for the check agent, with the parties list and the label it adds to each place (#1739) */
    const agentScope = (rule: string) => `${rule}\n\n${shared?.trim() ?? ''}\n\nEach entry of an answer's "where" `
      + 'also carries "about": the names from the Deal parties list that its document is about, or [] when it is '
      + 'about none of them.';
    const rule = scopeRule(deal.parties);
    const scope = rule ? { rule, parties: deal.parties } : undefined;
    const recs = o.docs.records(dealId);
    const [have, tombs] = [await o.repo.list('finding', dealId), await o.repo.list('tombstone', dealId)]; if (!have.ok) return have; if (!tombs.ok) return tombs;
    let m: Awaited<ReturnType<typeof models>>; let latest: Map<string, CheckLine>; let done: string[] | undefined; let known: string[] | undefined;
    let everChecked = false;
    let prior = new Map<string, CheckLine>();
    try {
      m = await models();
      const all = await lines(dealId);
      const was = await outcomes(dealId, all);
      ({ latest, done, known } = was);
      everChecked = !!was.full;
      prior = round ? (await outcomes(dealId, all.filter((l) => l.round !== round.def.id))).latest : latest;
    } catch (e) { return failure(e, 'The check could not start'); }
    // An item whose id has changed but whose wording has not (the checklist was brought in again) is the same item. What was
    // recorded under the old id is carried to the new one, without asking anything, so that it is not checked again and
    // cannot raise its finding a second time. Only an old id that is no longer on the list is carried from.
    {
      const ids = new Set(list.map((it) => it.id));
      const same = (t: string) => foldWhitespace(t.trim().toLowerCase());
      const left = new Map<string, CheckLine>(); for (const [id, l] of latest) if (!ids.has(id) && l.text && l.result) left.set(same(l.text), l);
      for (const it of list) { if (latest.has(it.id)) continue; const l = left.get(same(it.text)); if (!l) continue; left.delete(same(it.text));
        const { v: _v, at: _at, n: _n, ...rest } = l; const line = { ...rest, item: it.id, text: it.text };
        try { await say(dealId, line); } catch (e) { return failure(e, 'The checklist results could not be saved'); }
        latest.set(it.id, { ...l, ...line }); } }
    const here = recs.map((r) => r.docId).sort(); const run = round?.def.docs ?? docsHash(here); const current = new Set(here);
    const fresh = known ? recs.filter((r) => !known!.includes(r.docId)) : recs;       // what has arrived since a run last got to the end
    const knownFindingIds = new Set([...have.value, ...tombs.value].map((l) => l.id));
    const findings: Raised[] = have.value.map((l) => ({ rev: l.rev, ...(l.envelope.data as { id: string; title: string; body?: string[]; sources?: Source[]; status?: string }) })).filter((f) => (f.status ?? 'open') === 'open').map((f) => ({ id: f.id, rev: f.rev, title: f.title, body: f.body ?? [], sources: f.sources ?? [] }));
    const closed: Raised[] = have.value.map((l) => ({ rev: l.rev, ...(l.envelope.data as { id: string; title: string; body?: string[]; sources?: Source[]; status?: string }) })).filter((f) => f.status === 'closed').map((f) => ({ id: f.id, rev: f.rev, title: f.title, body: f.body ?? [], sources: f.sources ?? [], closed: true as const }));
    /** an item whose check raised a finding, which may not have reached this PC yet: no second one is raised for it */
    const hasFinding = (it: ChecklistItem) => {
      const l = latest.get(it.id);
      return l?.result === 'finding' && !!l.finding;
    };
    /** an item whose finding a person now owns, live or deleted: the first pass does not look at it again */
    const owned = (it: ChecklistItem) => hasFinding(it) && knownFindingIds.has(latest.get(it.id)!.finding!);
    /**
     * Why an item would be looked at in a run of the first pass, if at all.
     *   'new'   it has never been settled: it is new, reworded, or was left unsettled. It gets the full check.
     *   'gone'  it was satisfied against a document that is no longer in the data room.
     * Null for everything else: what is settled and untouched is not asked about again, and an item with a finding,
     * live or deleted, is a person's to reassess.
     */
    const why = (it: ChecklistItem): 'new' | 'gone' | null => {
      const l = latest.get(it.id); if (!l) return 'new';
      if (owned(it)) return null;                                                      // a person's, however the item is worded now: a reworded item is not checked into a second finding (see `reworded`)
      if (hasFinding(it)) return null;                                                 // see `hasFinding`
      if (l.text !== it.text || l.result === 'unsettled') return 'new';
      if (l.run === run) return null;                                                  // already checked against the documents as they are now                                     // a person's, or already checked against the documents as they are now
      if (l.result !== 'gap' && (l.docs ?? []).some((id) => !current.has(id))) return 'gone';   // a document going cannot fill a gap, but it can undo what was satisfied
      return null;
    };
    /**
     * The findings each checklist item has raised, and what a new problem from that item does. A finding is matched
     * by the item it was raised on (`itemId`), never by its title: the model words a title differently from run to run, and
     * two different problems can be worded alike.
     *   open (or in two versions): it is the same finding, and the item's line names it;
     *   closed only: a person settled that one; a new problem is a new finding, which names the earlier one;
     *   deleted: a person said it is not a finding, so that item does not raise one again.
     * Another item's problem is always its own finding, however it is worded.
     */
    const taken = new Map<string, { id: string; state: 'open' | 'closed' }>(); const deleted = new Set<string>();
    const rank = { open: 2, closed: 1 } as const;
    const know = (item: unknown, id: string, state: 'open' | 'closed') => { if (typeof item !== 'string' || !item) return; const had = taken.get(item); if (!had || rank[state] > rank[had.state]) taken.set(item, { id, state }); };
    const learn = (fs: typeof have.value, ts: typeof tombs.value) => {
      for (const l of fs) { const d = l.envelope.data as { id: string; itemId?: string; status?: string }; know(d.itemId, d.id, (d.status ?? 'open') === 'open' || l.conflict?.length ? 'open' : 'closed'); }
      for (const l of ts) { const d = l.envelope.data as { kind?: string; snapshot?: { itemId?: unknown } }; const item = d.snapshot?.itemId; if ((d.kind ?? 'finding') === 'finding' && typeof item === 'string') deleted.add(item); }
    };
    learn(have.value, tombs.value);
    const written: string[] = [];
    const readFor = new Map<string, Set<string>>(); const needOf = new Map<string, string>();
    /** each item's search trail in this check */
    const trailOf = new Map<string, Trail>();
    const note = async (
      it: ChecklistItem,
      result: Outcome,
      finding?: string,
      more: { where?: Source[] | CheckLine['where']; why?: string; pass?: true } = {},
    ) => {
      const places = result === 'ok' ? more.where ?? [] : [];
      const where = places.flatMap((x) => (x.docId ? [{ docId: x.docId, loc: x.loc, ...quoteFields(x) }] : []));
      // the documents a satisfied item was settled on count among those it was read against, so that one of them going is noticed
      const trail = trailOf.get(it.id)?.length ? { trail: trailOf.get(it.id)! } : {};
      const line = {
        item: it.id,
        text: it.text,
        result,
        run,
        ...(round ? { round: round.def.id } : {}),
        docs: [...new Set([...(readFor.get(it.id) ?? []), ...where.map((x) => x.docId)])],
        ...(result === 'gap' && needOf.get(it.id) ? { need: needOf.get(it.id) } : {}),
        ...(finding ? { finding } : {}),
        ...(where.length ? { where } : {}),
        ...(result === 'unsettled' && more.why ? { why: more.why } : {}),
        ...(more.pass ? { pass: true as const } : {}),
        ...trail,
      };
      await say(dealId, line); latest.set(it.id, { v: 1, at: '', ...line });
    };
    const raise = async (it: ChecklistItem, f: Extract<Seen, { kind: 'finding' }>) => {
      // Another PC may have deleted or raised this finding while the model was checking it.
      const findings = checkedRecords(await settled(() => o.repo.list('finding', dealId)));
      const tombstones = checkedRecords(await settled(() => o.repo.list('tombstone', dealId)));
      learn(findings, tombstones);
      if (deleted.has(it.id)) return note(it, 'finding');                          // this item's finding was deleted by a person: not written again
      const same = taken.get(it.id);
      if (same?.state === 'open') return note(it, 'finding', same.id);              // the same finding: this item's line names it, so the row is flagged with it
      // In a round the finding's id is fixed by the round, so two PCs that raise it write one record. One
      // already there (raised by another PC, or by this one before a restart) is named, not written again.
      const fixed = round ? findingIdFor(dealId, round.def.docs, it.id) : undefined;
      if (fixed) {
        const mine = latest.get(it.id);
        if (mine?.result === 'finding' && mine.finding && mine.round && round!.def.id === mine.round) {
          return note(it, 'finding', mine.finding);
        }
        const had = checkedRecords(await settled(() => o.repo.get('finding', fixed)));
        if (had) return note(it, 'finding', fixed);
      }
      await guards.get(dealId)?.();
      const id = fixed ?? `f_${(o.newId ?? ulid)()}`; const now = clock();
      // a closed finding never takes a new problem; the new one names it
      const data = {
        id, dealId, rev: 0, createdAt: now, updatedAt: now, title: f.title, status: 'open',
        workstream: f.workstream || checklistWorkstream(it), aiWorkstream: true,
        raisedAt: now, body: f.body, sources: f.sources, origin: 'ai', note: '', reviewed: null, updated: false,
        itemId: it.id, ...(same?.state === 'closed' ? { earlier: same.id } : {}),
      };
      const w = await o.repo.transaction({ writes: [{ kind: 'finding', id, data, expectedRev: null }], index: { dealId, add: [{ kind: 'finding', id }] } });
      if (!w.ok) { if (fixed) { const had = await o.repo.get('finding', fixed); if (had.ok && had.value) return note(it, 'finding', fixed); } return note(it, 'unsettled', undefined, { why: UNSAVED }); }
      know(it.id, id, 'open'); written.push(id); await note(it, 'finding', id); o.announce?.('finding', id);
    };
    /** by model, carried through the run: the most items a call's reply has fitted, and the most documents a call's request has, once a cut-off or a refusal has shown them smaller; and how many items in a row were cut off even alone (parts.ts), so a model whose every reply is cut is not asked on and on */
    const room = new Map<string, { items: number; docs: number; stuck: number; whole?: boolean }>();
    /** by model, the documents the service refused as too long even alone, in this run: not sent to that model again (another model may take a longer request) */
    const tooLong = new Map<string, Set<string>>();
    const missingArrival = (it: ChecklistItem, sent: ReadonlySet<string> | undefined) =>
      named.get(it.id)?.some((id) => !sent?.has(id));
    const leaveForArrival = (it: ChecklistItem) =>
      note(it, 'unsettled', undefined, { why: 'A named arrival was not read.' });
    /** Record actual files for named arrivals (#1162) and items read across batches. */
    const rememberSentDocs = (items: ChecklistItem[], docs: string[], track: boolean) => {
      for (const it of items) {
        if (!track && !named.get(it.id)?.length) continue;
        readFor.set(it.id, new Set([...(readFor.get(it.id) ?? []), ...docs]));
      }
    };
    // Use only the item's recorded candidates within this read, never a new ranking or the pooled evidence (#464).
    const isolateAwayItems = async (
      part: ChecklistItem[], docs: DocRecord[], model: string, options: HandfulOptions,
      awayByItem: Map<string, ReadonlySet<string>>,
    ) => {
      const isolated = new Map<string, Seen | undefined>();
      if (!awayByItem.size) return isolated;
      const available = new Set(docs.map((doc) => doc.docId));
      for (const item of part) {
        const away = awayByItem.get(item.id);
        if (!away) continue;
        const own = options.own?.get(item.id)?.filter((doc) => available.has(doc.docId));
        if (!own?.length) continue;
        options.isolated?.add(item.id);
        readFor.delete(item.id);
        const missing = own.filter((doc) => away.has(doc.docId)).map((doc) => doc.docId);
        if (missing.length) {
          const why = awayWhy(dealId, missing);
          isolated.set(item.id, { kind: 'weak', why, reason: why });
          continue;
        }
        const reply = await askHandfuls([item], own, model, { ...options, track: true });
        isolated.set(item.id, reply.get(item.id));
      }
      return isolated;
    };
    /**
     * What the model says of some items: an item left out had a reply that could not be read, or a call that failed. Only
     * a service that cannot be reached stops the run. The items go in parts that fit the service's limits (parts.ts): a
     * reply cut off keeps what came back whole, and the rest are asked again in smaller parts; an item cut off even
     * alone comes back weak, not to be asked again in this look.
     *
     * A request refused as too long is asked again with half the documents, the likeliest first. What that settles
     * stands; an item it leaves open ("more") is then asked against the documents left out, a handful of that size at a
     * time, so no item is called a gap on documents it was not shown. A document too long even alone is left out for
     * the rest of the run, and an item still open that was given one is left weak, saying so, rather than called a gap.
     */
    const askHandfuls = async (
      items: ChecklistItem[], docs: DocRecord[], model: string,
      options: HandfulOptions,
    ): Promise<Map<string, Seen>> => {
      const { redo, fix = true, quick = false, track = false } = options;
      const out = new Map<string, Seen>(); const r = room.get(model) ?? { items: Infinity, docs: Infinity, stuck: 0 }; room.set(model, r);
      const tooLongAlone = tooLong.get(model) ?? new Set<string>(); tooLong.set(model, tooLongAlone);
      const open = new Map<string, Extract<Seen, { kind: 'none' }>>();           // items no handful has settled yet, with what the first said they need
      let pending = items; let rest = docs.filter((d) => !tooLongAlone.has(d.docId));
      while (pending.length && rest.length) {
        let using = rest.slice(0, r.docs); const todo = pending;
        const replyEach = quick ? control.limits.glanceReplyTokens : control.limits.checkReplyTokens;
        const inEach = tokensEach(todo.map((it) => asRecord(it.id, checkText(it))));
        const replyRoom = { out: replyEach, outLimit: outLimit(model) };
        const size = Math.min(r.items,
          partSize({ cap: todo.length, ...replyRoom, in: inEach, inLimit: inLimit(model) }));
        const awayByItem = new Map<string, ReadonlySet<string>>();
        const done = await inParts(todo, size, async (part) => {
          for (;;) {
            try {
              const seen = await checkHandful(part, sentOf(dealId, using), {
                model, quick, redo, fix, shared, scope, cacheDocuments: part.length < todo.length,
              });
              if (seen?.away?.length && options.own) {
                const away = new Set(seen.away);
                for (const item of part) awayByItem.set(item.id, away);
              }
              if (seen?.docs) rememberSentDocs(part, seen.docs, track);
              return {
                got: new Map(part.flatMap((item, index) =>
                  seen?.has(item.id) ? [[index, seen.get(item.id)!] as const] : [],
                )),
                ...(seen?.cut ? { cut: seen.cut.map((item) => part.indexOf(item)) } : {}),
              };
            } catch (e) {
              if (!isTooLong(e)) throw e;
              // Reuse document halving, including when an isolated item needs a smaller request (#464).
              if (using.length <= 1) throw Object.assign(e as Error, { code: 'doctoolong' });
              using = using.slice(0, Math.ceil(using.length / 2));
              r.docs = using.length;
            }
          }
        }, r);
        if (unreachable(done.stopped)) throw done.stopped;
        const alone = (done.stopped as { code?: string } | undefined)?.code === 'doctoolong';
        if (done.size < size && !alone) r.items = done.size;                       // only a size a cut-off shrank is carried on
        const isolated = await isolateAwayItems(todo, docs, model, options, awayByItem);
        const next = collectHandfulReplies(todo, done, isolated, out, open);
        if (alone) {
          // the halving may all have been that document's doing: it is left out, and the items still open are asked against the others afresh, from full size
          tooLongAlone.add(using[0].docId); rest = docs.filter((d) => !tooLongAlone.has(d.docId)); r.docs = Infinity; pending = [...next, ...done.left.map((k) => todo[k])]; continue;
        }
        if (isCutOff(done.stopped)) {
          markCutItems(todo, done, out, open);
        } else if (done.stopped !== undefined) {
          for (const it of todo) if (!out.has(it.id)) open.delete(it.id);
          break;
        }
        const used = new Set(using.map((d) => d.docId)); rest = rest.filter((d) => !used.has(d.docId)); pending = next;
      }
      const unsent = docs.filter((doc) => tooLongAlone.has(doc.docId)).length;
      return finishHandfuls(items, out, open, unsent, docs.length);
    };
    const ask = (items: ChecklistItem[], docs: DocRecord[], model: string, options: HandfulOptions = {}) => {
      // A reply asked again must stand on the files sent in its own attempt (#1162).
      for (const it of items) {
        if (options.track || named.get(it.id)?.length) readFor.delete(it.id);
      }
      return askHandfuls(items, docs, model, options);
    };
    /** Retry unusable replies on Standard, then Thorough, for this handful. */
    const settleReplies = async (
      items: ChecklistItem[], docs: DocRecord[], track = false, own?: HandfulOptions['own'],
    ) => {
      const correctionDocs = new Map<Seen, Set<string>>();
      const rememberCorrectionDocs = (replies: Map<string, Seen>) => {
        for (const [id, reply] of replies) {
          if (reply.kind !== 'weak' || !reply.beforeCorrection) continue;
          const sent = readFor.get(id);
          if (sent) correctionDocs.set(reply, sent);
        }
      };
      const seen = await ask(items, docs, m.standard, { track, own });
      rememberCorrectionDocs(seen);
      // A disconnected folder or a reply that was cut off even alone ends the look.
      const lost = (x: Seen) => x.kind === 'weak' && isAway(x.reason);
      const again = (x: Seen) => x.kind === 'weak' && !x.last && !lost(x);
      const weak = items.filter((it) => again(seen?.get(it.id) ?? weakOne));
      // an item never asked is asked as a first look, with repair on; one whose reply could not be used is told what was wrong
      const unasked = weak.filter((it) => (seen.get(it.id) as { unasked?: boolean } | undefined)?.unasked);
      const worn = weak.filter((it) => !unasked.includes(it));
      // asked afresh: when the model's replies were coming back whole before it stopped, a run of long items stopped it, and
      // that must not stop this look before it reaches the items after them; when a probe has since found nothing whole,
      // every reply is being cut, and the count stands, so this look costs one probe
      const std = room.get(m.standard);
      if (unasked.length && std?.whole) std.stuck = 0;
      const redo: NonNullable<CheckHow['redo']> = new Map(worn.map((it) => {
        const reply = (seen.get(it.id) ?? weakOne) as Extract<Seen, { kind: 'weak' }>;
        return [it.id, { why: reply.why, said: reply.said }];
      }));
      const second = new Map([
        ...(unasked.length ? await ask(unasked, docs, m.standard, { track, own }) : []),
        ...(worn.length ? await ask(worn, docs, m.standard, { redo, track, own }) : []),
      ]);
      rememberCorrectionDocs(second);
      const weaker = weak.filter((it) => again(second.get(it.id) ?? weakOne));
      const third = weaker.length ? await ask(weaker, docs, m.thorough, { fix: false, track, own }) : null;
      return new Map(items.map((it) => {
        const first = seen.get(it.id) ?? weakOne;
        const secondLook = again(first) ? second.get(it.id) ?? weakOne : first;
        const reply = again(secondLook) ? third?.get(it.id) ?? weakOne : secondLook;
        if (lost(reply)) return [it.id, reply];
        return [it.id, keepChecklistPlaces(it.id, reply, [first, secondLook], correctionDocs, readFor)];
      }));
    };
    const settleReply = async (it: ChecklistItem, reply: Seen, last: boolean): Promise<boolean> => {
      reply = await acceptChecklistSources(dealId, reply);
      if (reply.kind !== 'weak' && missingArrival(it, readFor.get(it.id))) {
        await leaveForArrival(it);
      } else if (reply.kind === 'ok') {
        await note(it, 'ok', undefined, { where: reply.where });
      } else if (reply.kind === 'finding') {
        await raise(it, reply);
      } else if (reply.kind === 'none') {
        needOf.set(it.id, reply.need);
        if (!last) return true;
        await note(it, 'gap');
      } else {
        await note(it, 'unsettled', undefined, { why: reply.reason ?? UNUSABLE_ON_IT });
      }
      return false;
    };
    const settle = async (
      items: ChecklistItem[], docs: DocRecord[], last: boolean, own: HandfulOptions['own'],
    ): Promise<ChecklistItem[]> => {
      const docIds = docs.map((doc) => doc.docId);
      for (const it of items) {
        if (!named.get(it.id)?.length) readFor.set(it.id, new Set([...(readFor.get(it.id) ?? []), ...docIds]));
      }
      const seen = await settleReplies(items, docs, false, own);
      const wanting: ChecklistItem[] = [];
      for (const it of items) {
        if (await settleReply(it, seen.get(it.id) ?? weakOne, last)) wanting.push(it);
      }
      return wanting;
    };
    const wideOwn = (it: ChecklistItem, own: Map<string, DocRecord[]>) => isWideOwn(it, own, width);
    const pack = (items: ChecklistItem[], own: Map<string, DocRecord[]>) => packOwn(items, own, width);
    /**
     * These items in rounds on their own documents, put in the store. A document that cannot be reached now for another
     * reason (a drive that dropped) holds back only the items whose own include it (`lost`, with them); the rest of its
     * round go in rounds of their own, and if one of those cannot be sent either, its items wait too.
     */
    const sendOwn = async (items: ChecklistItem[], own: Map<string, DocRecord[]>) => {
      const rounds: { items: ChecklistItem[]; chosen: DocRecord[]; docs: DocRecord[]; unsent: string[] }[] = []; const lost: [ChecklistItem, string[]][] = [];
      for (const r of pack(items, own)) {
        const unsent: string[] = [];
        const docs = await sendable(dealId, r.docs, m.standard, unsent);
        const gone = new Set(o.docs.away?.(dealId, unsent) ?? []);
        const rest: ChecklistItem[] = [];
        // A closed folder holds back only the items that depended on it.
        if (!gone.size) {
          rounds.push({ items: r.items, chosen: r.docs, docs, unsent });
          continue;
        }
        for (const it of r.items) { const ids = (own.get(it.id) ?? []).map((x) => x.docId).filter((id) => gone.has(id)); if (ids.length) lost.push([it, ids]); else rest.push(it); }
        for (const smaller of pack(rest, own)) {
          const unsent: string[] = [];
          const docs = await sendable(dealId, smaller.docs, m.standard, unsent);
          if (smaller.docs.length && !docs.length) {
            for (const item of smaller.items) lost.push([item, unsent]);
          } else {
            rounds.push({ items: smaller.items, chosen: smaller.docs, docs, unsent });
          }
        }
      }
      return { rounds, lost };
    };
    /** A service refusal can shrink this handful. Read any remainder even after it gives an answer. */
    const readOwnParts = async (
      pending: OwnGroup[], read: OwnReader, seen: Map<string, Seen>, sent: Map<string, Set<string>>,
    ) => {
      while (pending.length) {
        const next = new Map<string, OwnGroup>();
        for (const part of pending) {
          const replies = await read(part.items, part.docs);
          collectOwnBatch(part, replies, readFor, seen, sent, next);
        }
        pending = [...next.values()];
      }
    };
    const markMissingOwnDocs = (docs: DocRecord[], sent: Set<string>, seen: Map<string, Seen>, id: string) => {
      const absent = unreadOwnIds(docs, sent);
      if (!absent.length) return;
      const reason = awayAmong(dealId, absent) ? awayWhy(dealId, absent)
        : 'A document it was to be checked against could not be read.';
      markMissingOwnReply(seen, id, reason);
    };
    const readOwnBatch = async (
      group: OwnGroup, read: OwnReader, seen: Map<string, Seen>, sent: Map<string, Set<string>>,
    ) => {
      const docs = await sendable(dealId, group.docs, m.standard);
      for (const it of group.items) readFor.delete(it.id);
      if (docs.length) await readOwnParts([{ items: group.items, docs }], read, seen, sent);
      for (const it of group.items) {
        markMissingOwnDocs(group.docs, sent.get(it.id)!, seen, it.id);
      }
    };
    /** Share identical chunks and collect each item's replies before deciding its result. */
    const readWideOwn = async (items: ChecklistItem[], own: Map<string, DocRecord[]>, read: OwnReader) => {
      const sent = new Map(items.map((it) => [it.id, new Set<string>()]));
      const seen = new Map<string, Seen>();
      for (const group of groupOwnChunks(items, own, width)) await readOwnBatch(group, read, seen, sent);
      for (const [id, docs] of sent) readFor.set(id, docs);
      return seen;
    };
    const byId = new Map(recs.map((r) => [r.docId, r]));
    const indexed = (ids: Iterable<string>) => indexedOwnDocs(ids, byId);
    /** the documents a satisfied item, worded as it was, was settled on and that are here, the places it was settled on first */
    const settledOn = (it: ChecklistItem): DocRecord[] => {
      const line = prior.get(it.id);
      if (line?.result !== 'ok' || line.text !== it.text) return [];
      return indexed(new Set((line.where ?? []).map((source) => source.docId)));
    };
    const named = new Map(round?.pieces.filter(isItem).map((piece) => [itemOf(piece), piece.also ?? []]));
    const ownWithArrivals = (it: ChecklistItem, docs: DocRecord[]) => {
      const arrivals = named.get(it.id) ?? [];
      return withClean(dealId, [...new Set([...docs, ...indexed(arrivals)])]);
    };
    /**
     * The check agent (agentCheck.ts) finds the documents for items that have none recorded: it opens folders, searches
     * and reads, and answers each item. What it cites goes to the standard model (`settle`) as the check always did; a
     * gap is written with the searches that came up empty, and a weak look keeps what an earlier check recorded.
     */
    const agentRun = {
      agent: checkAgent(agentKit, agentOpts), model: m.fast, dealId, kept: keptCheck(dealId),
      ...(rule ? { scope: agentScope(rule) } : {}),
    };
    /** items in the batches the agent takes, `control.limits.checkBatch` at a time */
    const batches = (items: ChecklistItem[]) => {
      const size = control.limits.checkBatch;
      return Array.from({ length: Math.ceil(items.length / size) }, (_x, k) => items.slice(k * size, (k + 1) * size));
    };
    /** the documents an answer cites, each with its clean draft */
    const citedBy = (where: Source[]) => {
      return withClean(dealId, indexed(new Set(where.map((source) => source.docId))));
    };
    /**
     * Items settled by the standard model on their own documents, in rounds that fit a handful. Given back: the items
     * that say other documents would settle them and, unless `last`, those whose documents have left this PC (not
     * those out of reach just now, which wait as "could not be checked").
     */
    const settleOwn = async (
      items: ChecklistItem[], own: Map<string, DocRecord[]>, last: boolean,
    ): Promise<ChecklistItem[]> => {
      const back: ChecklistItem[] = [];
      const wide = items.filter((it) => wideOwn(it, own));
      const wideReplies = await readWideOwn(wide, own, (part, docs) => settleReplies(part, docs, true, own));
      for (const it of wide) {
        if (await settleReply(it, wideReplies.get(it.id) ?? weakOne, last)) back.push(it);
      }
      const { rounds, lost } = await sendOwn(items, own);
      for (const [it, ids] of lost) await note(it, 'unsettled', undefined, { why: awayWhy(dealId, ids) });
      for (const r of rounds) {
        if (r.chosen.length && !r.docs.length) {
          if (!last && !awayAmong(dealId, r.unsent)) {
            for (const it of r.items) {
              if (missingArrival(it, undefined)) await leaveForArrival(it);
              else back.push(it);
            }
            continue;
          }
          for (const it of r.items) await note(it, 'unsettled', undefined, { why: awayWhy(dealId, r.unsent) });
          continue;
        }
        back.push(...await settle(r.items, r.docs, last, own));
      }
      return back;
    };
    /** an item written again as an earlier check recorded it, with the documents it was read against */
    const restore = async (it: ChecklistItem, l: CheckLine) => {
      readFor.set(it.id, new Set(l.docs ?? []));
      if (l.need) needOf.set(it.id, l.need);
      const where = l.result === 'ok' ? { where: l.where } : {};
      // a gap whose search could not be repeated keeps the searches that found nothing, unless this check has its own
      if (l.result === 'gap' && l.trail?.length && !trailOf.get(it.id)?.length) trailOf.set(it.id, l.trail);
      await note(it, l.result as Outcome, l.finding, where);
    };
    /** items the standard model said other documents would settle: a failed look at them keeps nothing recorded */
    const rejected = new Set<string>();
    /**
     * A look that could not be used. The item keeps the result an earlier check gave it, as worded now, so that nothing
     * recorded is lost; with none, or after the standard model turned the recorded result down, it is not settled.
     */
    const keep = async (it: ChecklistItem, why: string) => {
      const l = prior.get(it.id);
      if (!l || l.result === 'unsettled' || l.text !== it.text || rejected.has(it.id)) {
        await note(it, 'unsettled', undefined, { why });
        return;
      }
      await restore(it, l);
    };
    /** a gap held back: a search could not look in a closed folder, or a document could not be read just now */
    const heldWhy = (r: { closed?: string[]; unread?: string[] }) =>
      r.closed ? closedWhy(r.closed) : r.unread ? awayWhy(dealId, r.unread) : '';
    /** what the agent made of a batch, written */
    const place = async (part: ChecklistItem[], out: Map<string, BatchResult>) => {
      const own = new Map<string, DocRecord[]>();
      const cited: ChecklistItem[] = [];
      for (const it of part) {
        const r = out.get(it.id)!;
        if (r.kind === 'weak') {
          await keep(it, r.why);
          continue;
        }
        trailOf.set(it.id, r.trail);
        if (r.kind !== 'gap') {
          const docs = citedBy(r.where);
          own.set(it.id, named.get(it.id)?.length ? ownWithArrivals(it, docs) : docs);
          cited.push(it);
          continue;
        }
        readFor.set(it.id, new Set(r.read));
        if (r.need) needOf.set(it.id, r.need);
        const why = heldWhy(r);
        await (why ? note(it, 'unsettled', undefined, { why }) : note(it, 'gap'));
      }
      if (cited.length) await settleOwn(cited, own, true);
    };
    /**
     * items with no documents to start from, put to the agent a few at a time: runs go together, up to
     * `limits.modelAtOnce`, and what each found is placed in order (askInOrder.ts, #1996)
     */
    const search = async (items: ChecklistItem[]) => {
      // every open gap is searched for again on every check, even on documents it was searched on before (decisions.md)
      await askInOrder(batches(items), (part) => checkBatch(agentRun, part), place, o.gate, true);
    };
    /**
     * The full check of some items: those with documents they were settled on start from those; the rest, and those
     * the settled-on documents leave open, are searched for by the agent. An item with nothing left to read it against
     * is left unsettled: it is not satisfied and it is not a gap.
     */
    const work = async (todo: ChecklistItem[], recorded = false, from = new Map<string, LookDocuments>()) => {
      // a flagged or sampled item starts from the documents its look cited, all of them or none (#1553)
      const cited = (ids: string[]) => {
        return ids.length && ids.every((id) => byId.has(id)) ? ids.map((id) => byId.get(id)!) : [];
      };
      const own = new Map(todo.map((it) => {
        const baseline = settledOn(it);
        // A wide weak look can flag the item without supplying a full list of evidence.
        const look = from.get(it.id);
        const keepBaseline = named.get(it.id)?.length || look?.held
          || (look && withClean(dealId, baseline).length > width);
        const first = look?.docs ? cited(look.docs) : recorded ? baseline : [];
        const docs = keepBaseline ? [...first, ...baseline] : first;
        return [it.id, ownWithArrivals(it, docs)] as const;
      }));
      const start = todo.filter((it) => own.get(it.id)!.length || named.get(it.id)?.length);
      const back = start.length ? await settleOwn(start, own, false) : [];
      for (const it of back) rejected.add(it.id);
      await search([...todo.filter((it) => !own.get(it.id)!.length && !named.get(it.id)?.length), ...back]);
    };
    /** the result a look is compared with: an ok or a gap, worded as it was, every document it rests on still here */
    const baselineOf = (it: ChecklistItem) => {
      const l = prior.get(it.id);
      if (!l || l.text !== it.text) return undefined;
      if (l.result === 'gap') return l;
      return l.result === 'ok' && !!l.where?.length && l.where.every((w) => byId.has(w.docId)) ? l : undefined;
    };
    /** a pass the look found is written as a result: an ok on the places it rests on, or a gap with its trail */
    const passWritten = async (it: ChecklistItem, result: 'ok' | 'gap', docs: string[], where?: Source[]) => {
      const l = prior.get(it.id); const base = baselineOf(it);
      readFor.set(it.id, new Set(docs));
      if (base && l?.need) needOf.set(it.id, l.need);
      if (result === 'gap') { await note(it, 'gap', undefined, { pass: true }); return; }
      await note(it, 'ok', undefined, { where: base ? l?.where : where, pass: true });
    };
    const glanceOwn = async (items: ChecklistItem[], docs: DocRecord[], options: HandfulOptions) => {
      // Clear a pause from whole replies followed by cutoffs before starting the next handful.
      const fast = room.get(m.fast);
      if (fast?.whole) fast.stuck = 0;
      return docs.length ? ask(items, docs, m.fast, { ...options, quick: true }) : null;
    };
    // A split look logs the successful item's actual read, not the group's document list (#464).
    const glancePacked = async (
      items: ChecklistItem[], own: Map<string, DocRecord[]>, open: ChecklistItem[],
      report: (item: ChecklistItem, result: string | undefined, docs: string[], reply?: Seen) => void,
    ) => {
      const { rounds, lost } = await sendOwn(items.filter((it) => own.get(it.id)!.length), own);
      for (const [it] of lost) report(it, named.get(it.id)?.length ? 'held' : undefined, []);
      for (const r of rounds) {
        if (r.chosen.length && !r.docs.length && !awayAmong(dealId, r.unsent)) {
          open.push(...r.items);
          continue;
        }
        const isolated = new Set<string>();
        const seen = await glanceOwn(r.items, r.docs, { own, isolated });
        for (const it of r.items) {
          const hasArrivals = !!named.get(it.id)?.length;
          const docs = hasArrivals || isolated.has(it.id)
            ? [...(readFor.get(it.id) ?? [])]
            : r.docs.map((doc) => doc.docId);
          const reply = seen?.get(it.id);
          const held = (hasArrivals || isolated.has(it.id)) && reply?.kind === 'weak' && isAway(reply.reason);
          report(it, held ? 'held' : reply?.kind, docs, reply);
        }
      }
    };
    /** Read the baseline and named arrivals together before searching for other documents. */
    const glanceDocuments = (items: ChecklistItem[]) => new Map(items.map((it) => {
      const baseline = named.get(it.id)?.length || baselineOf(it) ? settledOn(it) : [];
      return [it.id, ownWithArrivals(it, baseline)] as const;
    }));
    /**
     * The quick look at settled items by the fast model: does each still come out as recorded? Those that do are
     * `passed`; the rest are `flagged` for the standard model. With `record`, a pass is written down with the
     * documents it was read against, so the same look is not taken again while nothing changes.
     */
    const glance = async (items: ChecklistItem[], record = false) => {
      const passed: ChecklistItem[] = []; const flagged: ChecklistItem[] = []; const looks: LookedItem[] = [];
      const writes: (() => Promise<void>)[] = [];
      const own = glanceDocuments(items);
      const open = items.filter((it) => !own.get(it.id)!.length);
      const wideItems = items.filter((it) => wideOwn(it, own));
      const wide = new Set(wideItems.map((it) => it.id));
      /** one item looked at: `now` is what the look said ('none' for a gap, undefined when it could not be had) */
      // party scoping: a look whose documents carry no party label is flagged for the standard model, never kept as it was
      const unlabeled = new Set<string>();
      const markUnlabeled = (it: ChecklistItem, reply?: Seen) => {
        if (reply?.kind === 'weak' && UNLABELED_REASONS.includes(reply.reason ?? '')) unlabeled.add(it.id);
      };
      const judge = (it: ChecklistItem, now: string | undefined, docs: string[], where?: Source[]) => {
        const l = prior.get(it.id);
        const base = baselineOf(it);
        const result = lookResult(missingArrival(it, new Set(docs)) ? 'held' : now);
        const same = (!wide.has(it.id) || result !== 'weak') && !unlabeled.has(it.id)
          && lookSame(base?.result, !l?.result, result);
        (same ? passed : flagged).push(it);
        const was = base ? { was: base.result } : {};
        looks.push({ item: it.id, result, same, docs, ...(where ? { where } : {}), ...was });
        const pass = result === 'ok' || result === 'gap';
        if (same && (record || !base) && pass) writes.push(() => passWritten(it, result, docs, where));
      };
      const wideReplies = await readWideOwn(wideItems, own, (part, docs) =>
        glanceOwn(part, docs, { track: true, own }),
      );
      for (const it of wideItems) {
        const reply = wideReplies.get(it.id) ?? weakOne;
        const docs = [...(readFor.get(it.id) ?? [])];
        const now = reply.kind === 'weak' && isAway(reply.reason) ? 'held' : reply.kind;
        markUnlabeled(it, reply);
        judge(it, now, docs, reply.kind === 'ok' ? reply.where : undefined);
      }
      await glancePacked(items, own, open, (item, result, docs, reply) => {
        markUnlabeled(item, reply);
        judge(item, result, docs);
      });
      const searchable = open.filter((it) => !named.get(it.id)?.length);
      for (const it of open.filter((it) => named.get(it.id)?.length)) judge(it, 'held', []);
      // agent runs go together, up to `limits.modelAtOnce`; each is judged in order (askInOrder.ts, #1996)
      await askInOrder(batches(searchable), (part) => checkBatch(agentRun, part), async (part, out) => {
        for (const it of part) {
          const r = out.get(it.id)!;
          if (r.kind !== 'weak') trailOf.set(it.id, r.trail);
          if (r.kind === 'gap' && r.need) needOf.set(it.id, r.need);
          // party scoping: an "ok" resting on another party's documents is a gap, an unlabeled one is flagged
          const scoped = scope && r.kind === 'ok'
            ? scopeVerdict(itemWords(it), r.labels ?? [], scope.parties, true)
            : undefined;
          markUnlabeled(it, scoped);
          if (scoped?.kind === 'none') needOf.set(it.id, scoped.need);
          const now = scoped ? scoped.kind : r.kind === 'gap' ? (r.closed || r.unread ? 'held' : 'none') : r.kind;
          const cited = r.kind === 'ok' || r.kind === 'finding' ? r.where : undefined;
          judge(it, now, r.kind === 'gap' ? r.read : cited ? cited.map((x) => x.docId) : [], cited);
        }
      }, o.gate, true);
      /** what a pass writes once its look is on the log (#1553): its result, with the places it rests on */
      return { passed, flagged, looks, write: async () => { for (const w of writes) await w(); } };
    };
    /** write that the run got to the end, and with `full` that it was a check of everything */
    const finish = async (full?: FullCheck) => {
      const ids = list.map((it) => it.id);
      if (!done || done.join('\n') !== ids.join('\n') || (known ?? []).join(',') !== here.join(',') || written.length || full) await say(dealId, { done: { items: ids, docs: here } });
      done = ids;
      return full ? say(dealId, { full }) : undefined;
    };
    /** settled by an earlier run that never got to the end, against documents that are not the ones there now: to be looked at again, since nothing says what has arrived since */
    const stale = (it: ChecklistItem) => {
      const l = latest.get(it.id);
      return !!l && l.text === it.text && l.result !== 'unsettled' && !hasFinding(it) && l.run !== run;
    };
    /** items worded differently from when their finding was raised: the finding is a person's, so the item is not checked again; `renote` records the new wording */
    const reworded = () => list.filter((it) => owned(it) && latest.get(it.id)!.text !== it.text);
    const renote = async (it: ChecklistItem) => { const l = latest.get(it.id)!; readFor.set(it.id, new Set(l.docs ?? [])); await note(it, 'finding', l.finding); };
    return ok({
      deal, about, recs, list, m, latest, prior, known, fresh, current, findings, closed, owned, hasFinding, why,
      stale, written, work, glance, finish, reworded, renote, here, have: have.value, tombs: tombs.value,
      gaps: () => gapsOf(latest, done),
      unsettled: () => list.filter((it) => latest.get(it.id)?.result === 'unsettled').map((it) => it.id),
      first: !known, everChecked,
    });
  }
  /** what `affects` found: what the arrivals touch, and the targets (by id) the model gave no answer on */
  type Affected = { findings: Map<string, DocRecord[]>; items: Map<string, DocRecord[]>; unsaid: Set<string> };
  /** a finding or a settled item an affects call may name: its id, the line that lists it, and what it is */
  type Target = { id: string; text: string; finding?: Raised; item?: ChecklistItem };
  /**
   * Which of a deal's open findings and settled items some new documents could affect, and for each finding which of
   * the new documents it is: the fast model's view, knock-on effects included. `limits.arrivals` documents
   * a question, so a large folder arriving is several questions and not one too long to answer, and the findings and
   * items in parts sized to the limits (`affectsSize`, parts.ts). What the parts that answered named is kept when
   * another part cannot be read: the targets that part held are `unsaid`, for the caller to hand to the agent.
   */
  async function affects(
    dealId: string, arrived: DocRecord[], findings: Raised[], items: ChecklistItem[],
  ): Promise<Affected> {
    const out: Affected = { findings: new Map(), items: new Map(), unsaid: new Set() };
    if (!arrived.length || (!findings.length && !items.length)) return out;
    const fast = (await models()).fast;
    const targets: Target[] = [
      ...findings.map((f) => ({ id: f.id, text: findingLine(f).text, finding: f })),
      ...items.map((it) => ({ id: it.id, text: itemLine(it).text, item: it })),
    ];
    let failed = false;
    for (let at = 0; at < arrived.length; at += control.limits.arrivals) {
      if (failed) {
        for (const t of targets) out.unsaid.add(t.id);
        continue;
      }
      const part = arrived.slice(at, at + control.limits.arrivals);
      const done = await askArrivals(dealId, part, targets, fast);
      failed = takeBatch(done, targets, out);
    }
    return out;
  }
  /** what a batch of arrivals said, taken into `out`; whether the run stops (an error other than a cut or too long) */
  function takeBatch(done: Awaited<ReturnType<typeof askArrivals>>, targets: Target[], out: Affected): boolean {
    if (done.stopped !== undefined && unreachable(done.stopped)) throw done.stopped;
    for (const k of [...done.left, ...done.unasked]) out.unsaid.add(targets[k].id);
    for (const [k, named] of done.got) takeAffected(named, targets[k], out);
    return done.stopped !== undefined && !isCutOff(done.stopped) && !isTooLong(done.stopped);
  }
  /** one batch of arrivals put to the fast model in parts of targets; the files go with the first part only (#1442) */
  function askArrivals(dealId: string, part: DocRecord[], targets: Target[], model: string) {
    return withDescribed(dealId, part, model, (attached) => {
      let files = attached;
      return inParts(targets, affectsSize(dealId, part, targets, model, attached), (these) => {
        const sent = files;
        files = undefined;
        return askAffected(dealId, currentOf(dealId, part), these, model, sent);
      });
    });
  }
  /** the new documents an affects prompt lists, one line each, by docId */
  function arrivalLines(dealId: string, part: DocRecord[]): { id: string; text: string }[] {
    const path = whereIn(dealId);
    return part.map((rec) => {
      const detail = rec.summary ? ` — ${foldWhitespace(rec.summary)}`
        : rec.words?.length ? ` — words: ${rec.words.join(', ')}` : '';
      return { id: rec.docId, text: `${path(rec)}${detail}` };
    });
  }
  /**
   * How many targets one affects call takes: as many as fit the input limit beside the arrivals it lists, and as
   * have a reply that fits the output limit when each is named with one arrival, as the ids are written (#1162). A
   * target named with more is a longer reply: cut off, it is asked again in smaller parts, keeping what came whole.
   */
  function affectsSize(
    dealId: string, part: DocRecord[], targets: Target[], model: string, attached?: Attached,
  ): number {
    const share = control.limits.partShare / 100;
    // the prompt as it is sent with no targets in it: the arrivals, the question and the attached listing, if any
    const fixed = documentImpactPrompt(
      fencedArrivals(arrivalLines(dealId, part)), [], false, [],
      attached && { listing: attached.listing, descriptionFields: describeFields() },
    );
    const room = Math.max(1, inLimit(model) - Math.ceil(tokensOf(`${fixed.shared}${fixed.prompt}`) / share));
    return partSize({
      cap: targets.length, out: tokensEach(targets.map((t) => `"${t.id} ${part[0].docId}", `)),
      outLimit: outLimit(model), in: tokensEach(targets.map((t) => asRecord(t.id, t.text))), inLimit: room,
    });
  }
  /** the values an affects reply gives under "affected" */
  const affectedIn = (text: string) => listOf(json<{ affected?: unknown }>(text, 'affected')?.affected);
  /** a finding as the affects prompt lists it: by its id, with its title */
  const findingLine = (f: Raised) => ({ id: f.id, text: `${f.title}${f.closed ? ' (closed)' : ''}` });
  /** a settled checklist item as the affects prompt lists it: by its id, with its headings and words */
  const itemLine = (it: ChecklistItem) => ({ id: it.id, text: checkText(it) });
  /** the affects prompt for some arrivals, findings and items, each listed by its permanent id (#1162) */
  function affectsPrompt(
    dealId: string, part: DocRecord[], findings: Raised[], items: ChecklistItem[], attached?: Attached,
  ) {
    const files = attached?.files ?? [];
    const lines = arrivalLines(dealId, part);
    const parts = lines.map((line) => documentListingPart(dealId, line.id, fencedArrivals([line])));
    const base = attached?.preparation;
    const preparation = prepareSources(
      [...(base?.sources ?? []), ...part.map((rec) => ({ dealId, rec }))],
      base?.listing, [...(base?.parts ?? []), ...parts],
    );
    return {
      files, preparation,
      ...documentImpactPrompt(
        parts.map(({ text }) => text).join('\n'), findings.map(findingLine), findings.some((f) => f.closed),
        items.map(itemLine), attached && { listing: attached.listing, descriptionFields: describeFields() },
      ),
    };
  }
  /**
   * The fast model's answer on some arrivals and targets, by place in `these`: for each target the answer covers, the
   * arrivals named beside it, or null when it was not named. A reply naming any id it was not shown, on either side of
   * a pair, is a failed reply, asked again (#1162), and fails the part when its tries run out. A reply cut off keeps
   * the targets named in its whole entries, as the last entry may be cut short, and the rest are asked again; a
   * target a cut reply does not name is not known to be unaffected.
   */
  async function askAffected(
    dealId: string, part: DocRecord[], these: Target[], model: string, attached?: Attached,
  ): Promise<PartReply<DocRecord[] | null>> {
    // with the documents attached the reply carries their descriptions too; what it cannot give is asked as before
    const combined = attached && await askWithDescriptions(part, these, model, attached);
    if (combined) return combined;
    const why: Why = {};
    const input = affectsAsk(dealId, part, these, model, why, attached?.refused);
    const unusable = input.unusable!;
    const { reply, cut, cutText } = await readAffected(input);
    if (!reply || !('affected' in reply)) {
      throw unreadBecause(why.error ? causeOf(why.error) : 'The reply had no "affected" list.');
    }
    const pairs = strings(reply.affected);
    const whole = cut ? pairs.slice(0, -1) : pairs;
    const prefix = JSON.stringify({ affected: whole });
    const said = cut && await unusable(prefix);
    if (said) {
      keptRejection('rejected reply (cut off)', 'affects', model, cutText ?? prefix, said);
      throw unreadBecause('The part of the reply that came back before it was cut off could not be used.');
    }
    const missing = input.preparation?.missing ?? new Map<string, string>();
    return affectedPart(part.filter(({ docId }) => !missing.has(sourceKey(dealId, docId))), these, whole, cut);
  }
  /** the affects call for some arrivals and targets: a reply naming what was not shown is refused; `first` is why */
  function affectsAsk(
    dealId: string, part: DocRecord[], these: Target[], model: string, why: Why, first?: string,
  ): Ask {
    const ids = these.map((t) => t.id);
    const docIds = part.map((r) => r.docId);
    const unusable = (text: string) =>
      unshownPairsReason(text, [...ids, ...docIds], affectedIn(text), ids, docIds);
    const findings = these.flatMap((t) => (t.finding ? [t.finding] : []));
    const items = these.flatMap((t) => (t.item ? [t.item] : []));
    return {
      kind: 'affects', split: true, model, system: JSON_ONLY, ...affectsPrompt(dealId, part, findings, items),
      unusable, strict: true, why, ...(first ? { first } : {}),
    };
  }
  /** an affects call's reply as far as it was written, and whether it was cut off, with the text it was cut at */
  async function readAffected(
    input: Ask,
  ): Promise<{ reply: { affected?: unknown } | null; cut: boolean; cutText?: string }> {
    try {
      return { reply: await askJson<{ affected?: unknown }>(input, ['affected']), cut: false };
    } catch (e) {
      if (!isCutOff(e)) throw e;
      const { text, partial } = e as { text?: string; partial?: { affected?: unknown } | null };
      return { reply: partial ?? null, cut: true, cutText: text };
    }
  }
  /** what a draft is read from (earlier responses, tiers, parties), or null when there is nothing to draft */
  async function draftReady(i: { dealId: string; questionId: string; questionText: string }) {
    // Responses already given to this question, from any party: a model searches the deal's Q&A log for them (#1571)
    const pool = await answeredBeforeDraft(i.dealId, i.questionId);
    const hasDocs = o.docs.records(i.dealId).length > 0;
    if (!hasDocs && !pool.length) return ok(null);
    const context = await loadDealContext(i.dealId);
    if (!context.ok) return context;
    const tiers = await modelsOrFail();
    if (!tiers.ok) return tiers;
    const searched = await earlierOn(i.dealId, i.questionText, pool, tiers.value.fast);
    if (!searched.ok) return searched;
    if (!o.docs.records(i.dealId).length && !searched.value.length) return ok(null);
    return ok({ earlier: searched.value, tiers: tiers.value, parties: context.value?.parties ?? '' });
  }
  /** the model tiers, or the failure that says the service did not answer */
  async function modelsOrFail() {
    try {
      return ok(await models());
    } catch (e) {
      return failure(e, `${SERVICE} did not answer`);
    }
  }
  type SortedPoint = { title: string; workstream: string; same?: { finding: string } | { point: number } };
  /**
   * The "same" of each loose point (named from opening words or titles, so it may be the wrong one: two points can open
   * alike and ask opposite things, as can a revised point and the finding its first version made) is confirmed in a
   * call that shows both in full, a part at a time (parts.ts). One not confirmed, or cut off even alone, is not
   * joined, and its point becomes a finding of its own. A call that fails fails the import: that failure is returned.
   */
  async function confirmLoose(
    findings: { id: string; title: string; text?: string }[], points: { text: string }[],
    sorted: Map<number, SortedPoint>, loose: Set<number>, fast: string,
  ) {
    const byId = new Map(findings.map((f) => [f.id, f]));
    const shownIn = (same: NonNullable<SortedPoint['same']>) => ('finding' in same
      ? `the finding ${findingWithText(byId.get(same.finding)!)}` : `the earlier point ${points[same.point].text}`);
    const pairs = [...loose].sort((a, b) => a - b)
      .map((k) => ({ k, a: points[k].text, b: shownIn(sorted.get(k)!.same!) }));
    if (!pairs.length) return undefined;
    const size = pairSize(pairs, tokensEach, outLimit(fast), inLimit(fast));
    const done = await inParts(pairs, size, (part) => askIssuePairs(part, fast));
    if (done.stopped && !isCutOff(done.stopped)) return failure(done.stopped, UNREAD_REPLY);
    pairs.forEach((p, n) => { if (done.got.get(n) !== true) delete sorted.get(p.k)!.same; });
    return undefined;
  }
  /** an issues-list point that the list numbers nothing is known by its place */
  const numberedByPlace = <P extends { n: string }>(p: P, k: number): P => (
    { ...p, n: p.n.trim() ? p.n : String(k + 1) }
  );
  /** how an earlier response is credited when a draft reuses it */
  const asAnswered = (q: Alike) => `As answered ${q.by ? `to ${q.by} ` : ''}(Q${q.n})`;
  /**
   * A draft from what the model read: the earlier responses it chose go in word for word, each credited (nothing is
   * added to another party's answer, or turned round), then what the documents add as the model wrote it, with any
   * credit of its own taken out, so a difference between the two stays in sight.
   */
  async function draftedResponse(
    read: { reply: Record<string, unknown>; sent: Sent[] }, earlier: Alike[],
  ): Promise<{ status: 'found' | 'none'; text: string; sources: Source[] }> {
    const { reply, sent } = read;
    const none = { status: 'none' as const, text: '', sources: [] };
    const out = await fitConfirmed(prose(reply.text).join('\n\n'), reply.sources as Cited[], sent, false);
    // in the order the model named them; a reply escalated past its retry may still name one never shown: not reused
    const reused = reusedResponses(reply, earlier);
    if (word(reply.status) !== 'found') return none;
    const quoted = reused.map((q) => `${asAnswered(q)}: ${q.response}`);
    const ownReply = draftOwnReply(out, sent, earlier.map((response) => response.id));
    const own = ownReply.text.charAt(0).toUpperCase() + ownReply.text.slice(1);
    if (!quoted.length && !own) return none;
    const quotation = quoted.join('\n\n');
    return {
      status: 'found',
      text: [quotation, own].filter(Boolean).join('\n\n'),
      sources: own ? draftSources(ownReply.sources, quotation) : [],
    };
  }
  /** the paragraphs of the deal's brief, asked again when a reply has none; throws what the service throws */
  async function briefParagraphs(open: Parameters<typeof highlightsPrompt>[0]): Promise<string[]> {
    const ids = new Set(open.map((f) => f.id));
    const parasOf = (reply: { paragraphs?: unknown } | null) => prose(reply?.paragraphs)
      .flatMap((p) => p.split(/\n\s*\n/)).filter((p) => p.trim())
      // a link to a finding that is not there becomes plain words
      .map((p) =>
        withoutMarks(replaceFindingLinks(p, (phrase, id) =>
          ids.has(id.trim()) ? `{${phrase}|${id.trim()}}` : phrase,
        )),
      )
      // an id written outside a link is never shown
      .map((p) => unid(p, ids));
    const m = await models();
    return briefInParts(open, inLimit(m.standard), (prompt, shown) => askBriefPart(prompt, shown, m, parasOf));
  }

  async function askBriefPart(
    prompt: string, shown: string[], m: { standard: string; thorough: string },
    parasOf: (reply: { paragraphs?: unknown } | null) => string[],
  ): Promise<string[]> {
    // a link naming a finding by an id it was not shown is a failed reply, asked again (#1162)
    const unusable = memoUnusable(shown, linkedIds);
    const brief = (model: string, text: string, fix = false) => askJson<{ paragraphs?: unknown }>(
      { kind: 'brief', model, system: JSON_ONLY, prompt: text, unusable }, ['paragraphs'], undefined, fix);
    const firstTry = await brief(m.standard, prompt, true);
    let paragraphs = parasOf(firstTry);
    const putRight = replyCorrection(prompt, JSON.stringify(firstTry), '"paragraphs" has no paragraphs in it');
    if (!paragraphs.length) paragraphs = parasOf(await brief(m.standard, firstTry ? putRight : prompt));
    if (!paragraphs.length) paragraphs = parasOf(await brief(m.thorough, prompt));
    return paragraphs;
  }

  /** what the pairs of an affects reply say, by place in `these`; with `cut`, only the targets they name */
  function affectedPart(
    part: DocRecord[], these: Target[], pairs: string[], cut: boolean,
  ): PartReply<DocRecord[] | null> {
    const ids = these.map((t) => t.id);
    const got = new Map<number, DocRecord[] | null>(cut ? [] : these.map((_, k) => [k, null]));
    for (const pair of pairs) {
      const [target, ...named] = pair.split(' ');
      const k = ids.indexOf(target);
      if (k < 0) continue;
      const had = got.get(k) ?? [];
      for (const r of part.filter((x) => named.includes(x.docId))) if (!had.includes(r)) had.push(r);
      got.delete(k);   // so the named come in the order the reply gave them
      got.set(k, had);
    }
    return { got, ...(cut ? { cut: these.map((_, k) => k).filter((k) => !got.has(k)) } : {}) };
  }
  /** documents attached to an affects question so the same reply describes them (#1442) */
  type Attached = {
    dealId: string; listing: string; files: string[]; preparation: Preparation; docs: DocRecord[]; replied: boolean;
    /** what the impact named without being shown, for the call that asks for it again without the files */
    refused?: string;
  };
  /**
   * The affects answer from a call that carries the arrivals' files, the impact first so that a reply cut off inside
   * the descriptions still has all of it (the reader keeps what is written before the cut, `lenient.ts`). Each usable
   * description is kept as it is read, whatever the impact says; the last entry of a cut reply may be short and is
   * dropped, as for impact alone. Undefined when the impact cannot be used (missing, naming an id not shown, or no
   * reply): the caller asks for it again without the files.
   */
  async function askWithDescriptions(
    part: DocRecord[], these: Target[], model: string, attached: Attached,
  ): Promise<PartReply<DocRecord[] | null> | undefined> {
    const findings = these.flatMap((t) => (t.finding ? [t.finding] : []));
    const items = these.flatMap((t) => (t.item ? [t.item] : []));
    const text = affectsPrompt(attached.dealId, part, findings, items, attached);
    // each try's reply as it came, to be kept if its impact names what was not shown
    let lastReply: string | undefined;
    const unusable = (reply: string) => {
      lastReply = reply;
      return false;
    };
    const why: Why = {};
    const input = { kind: 'affects', split: true, model, system: JSON_ONLY, ...text, unusable, why };
    const asked = await askCombined(input, attached);
    if (!asked?.reply) {
      const gone = text.preparation.missing;
      if (codeOf(why.error) === SOURCE_GONE && part.every(({ docId }) => gone.has(sourceKey(attached.dealId, docId)))) {
        throw why.error;
      }
      return undefined;
    }
    const { reply, cut } = asked;
    // a reply cut off is kept as it was cut, not as the reader rebuilt it
    const arrived = asked.text ?? lastReply;
    const described = listOf(reply.descriptions);
    await saveDescriptions(attached, text.preparation, cut ? described.slice(0, -1) : described);
    if (!('affected' in reply)) return undefined;
    // the impact came whole when the cut fell in the descriptions after it
    const impactCut = cut && !('descriptions' in reply);
    const pairs = strings(reply.affected);
    const whole = impactCut ? pairs.slice(0, -1) : pairs;
    const missing = text.preparation.missing;
    const present = part.filter(({ docId }) => !missing.has(sourceKey(attached.dealId, docId)));
    if (shownOnly(whole, these, part)) return affectedPart(present, these, whole, impactCut);
    // the impact named what was not shown: kept with the reply and why, before it is asked again without the files
    const named = idsNotGiven(unknownInPairs(whole, these.map((t) => t.id), part.map((r) => r.docId)));
    keptRejection('rejected reply', 'affects', model, arrived ?? JSON.stringify(reply), named || true);
    attached.refused = named || undefined;
    return undefined;
  }
  type Combined = { descriptions?: unknown; affected?: unknown };
  /** the reply to a question that carries files, as far as it was written; undefined if it failed, the service apart */
  async function askCombined(
    input: Ask, attached: Attached,
  ): Promise<{ reply: Combined | null; cut: boolean; text?: string } | undefined> {
    try {
      const reply = await askJson<Combined>(input, ['descriptions', 'affected']);
      if (codeOf(input.why?.error) !== SOURCE_GONE) attached.replied = true;
      return { reply, cut: false };
    } catch (e) {
      if (unreachable(e)) throw e;
      if (!isCutOff(e)) {
        keptFailure('reading arrival descriptions', attached.dealId, e);
        return undefined;
      }
      const { partial, text } = e as { partial?: Combined | null; text?: string };
      return { reply: partial ?? null, cut: true, text };
    }
  }
  /** whether impact pairs name only the targets and arrivals the question showed */
  function shownOnly(pairs: string[], these: Target[], part: DocRecord[]): boolean {
    const ids = these.map((t) => t.id);
    const docIds = part.map((r) => r.docId);
    const named = namesOnlyShown(JSON.stringify({ affected: pairs }), [...ids, ...docIds]);
    return named && !unknownInPairs(pairs, ids, docIds).length;
  }
  /** keep each usable description of an attached document, once; a row for any other document is not looked at */
  async function saveDescriptions(attached: Attached, preparation: Preparation, rows: unknown[]) {
    const refs = attached.docs.map((rec) => ({ docId: rec.docId }));
    const gone = await checkPlacedSources(o.docs.confirmPresent, attached.dealId, refs, missingSource);
    const missing = preparation.missing;
    const open = new Set(refs.map(({ docId }) => docId).filter((id) => {
      const key = sourceKey(attached.dealId, id);
      return !gone.has(key) && !missing.has(key);
    }));
    for (const row of rows) {
      if (!isObject(row) || typeof row.docId !== 'string' || !open.has(row.docId)) continue;
      const review = reviewOf(row);
      if (!review) continue;
      try {
        o.docs.describe?.(attached.dealId, row.docId, review);
        open.delete(row.docId);
      } catch (error) { noted(error, 'describing a document'); /* counted as a failed try */ }
    }
  }
  /** arrivals as the record has them now, so a description just kept shows in the next question */
  function currentOf(dealId: string, part: DocRecord[]): DocRecord[] {
    const now = new Map(o.docs.records(dealId).map((r) => [r.docId, r]));
    return part.map((r) => now.get(r.docId) ?? r);
  }
  /**
   * The arrivals whose description this question may ask for: readable, undescribed, and neither resting nor
   * held by another PC. Blacklines are described when read. Each arrival's claim is taken.
   */
  async function describable(dealId: string, part: DocRecord[]): Promise<DocRecord[]> {
    if (!o.docs.describe) return [];
    const now = Date.parse(clock());
    const due = part.filter((r) => canDescribe(dealId, r, now));
    if (!due.length) return [];
    let shut = new Map<string, string>();
    try {
      shut = o.docs.shut?.(dealId, due.map((r) => r.docId)) ?? shut;
    } catch (error) {
      noted(error, 'reading the shut documents');
      // none known
    }
    const candidates = reportCandidates(
      o.docs.records(dealId), { where: roomPath, shut, blacklines: cleanOf(dealId) }, linkReads(dealId) ?? [],
    );
    const readable = new Set(candidates.docs.map((r) => r.docId));
    const wanted = due.filter((r) => readable.has(r.docId)).slice(0, width);
    // held before the claim is awaited, so that a read of the same document meanwhile does not describe it too
    for (const r of wanted) asked.add(descriptionKey(dealId, r.docId));
    const unhold = (docs: DocRecord[]) => { for (const r of docs) asked.delete(descriptionKey(dealId, r.docId)); };
    try {
      const free = new Set(await claimFree(dealId, wanted.map((r) => descriptionClaim(r.docId))));
      const mine = wanted.filter((r) => !o.shared || free.has(descriptionClaim(r.docId)));
      unhold(wanted.filter((r) => !mine.includes(r)));
      return mine;
    } catch (e) {
      unhold(wanted);
      throw e;
    }
  }
  /**
   * Run `run` with the files of the arrivals that can be described, sent once. They are held while it runs, so no
   * other describe call is made for them; one the reply gave no usable description for is a failed try.
   */
  async function withDescribed<T>(
    dealId: string, part: DocRecord[], model: string, run: (attached?: Attached) => Promise<T>,
  ): Promise<T> {
    const docs = await describable(dealId, part);
    if (!docs.length) return run();
    try {
      const done = await withFewerChanges(async (share) => {
        const attached = await attach(dealId, docs, share, model);
        return { result: await run(attached), attached };
      });
      // a reply that never came (service down, cut off) says nothing about the document
      if (done.attached?.replied) for (const r of done.attached.docs) noteIfUndescribed(dealId, r.docId);
      return done.result;
    } finally {
      for (const r of docs) asked.delete(descriptionKey(dealId, r.docId));
      await release(dealId, docs.map((r) => descriptionClaim(r.docId)))
        .catch((error) => noted(error, 'releasing description claims'));
    }
  }
  /** the files of `docs` put in the store, or undefined when none could be (their descriptions wait for a read) */
  async function attach(
    dealId: string, docs: DocRecord[], share: ChangeShare, model: string,
  ): Promise<Attached | undefined> {
    const sent = await sendForDeals(sentOf(dealId, docs), false, share, model);
    if (!sent.got.length) return undefined;
    return {
      dealId, listing: sent.listing, files: sent.files, preparation: sent.preparation,
      docs: sent.got.map((s) => s.rec), replied: false,
    };
  }
  /** a failed try for an attached document the reply gave no usable description of */
  function noteIfUndescribed(dealId: string, docId: string) {
    const now = o.docs.records(dealId).find((r) => r.docId === docId);
    if (now?.summary === undefined) missedDescription(dealId, docId, now);
  }
  /** what an answer on one target puts in the result: the arrivals named for it */
  function takeAffected(named: DocRecord[] | null, target: Target, out: Affected) {
    if (!named) return;
    const byTarget = target.item ? out.items : out.findings;
    const had = byTarget.get(target.id) ?? [];
    const seen = new Set(had.map((record) => record.docId));
    for (const record of named) {
      if (seen.has(record.docId)) continue;
      seen.add(record.docId);
      had.push(record);
    }
    byTarget.set(target.id, had);
  }

  const extras = {
    /**
     * Check everything on a deal again, on a person's asking: every checklist item and every open finding against the
     * documents as they are now.
     *
     * The quick check: the fast model goes over everything. Whatever it does not confirm is put to the standard model
     * before anything changes: an item gets its full check, and a finding is marked for a person to reassess if the
     * standard model agrees it no longer stands. Then a sample of what the fast model passed, the share set by
     * `control.limits.samplePercent` (at least `sampleLeast`), is checked by the standard model too. Where they
     * disagree the standard model's answer stands; and if it overturns more than `limits.deepOfferPercent` of the
     * sample, `offerDeep` says so. Every open gap is searched for again on every check, outside the sample.
     *
     * The deep check (`deep`): the standard model on everything, no sample.
     *
     * Either way no word of a finding is changed: a finding is only marked.
     *
     * It says what it could not check: the items left unsettled and the findings no model gave a usable answer on
     * (`unchecked`). Only when there are none is "everything checked" written, and `at` given; otherwise `at` is null
     * and the date of the last complete check stands. With no checklist item and no open finding there is nothing to
     * check, and it is refused.
     *
     * The check is a round (see `request`): other PCs on the deal share it, and it ends when the round ends.
     */
    async checkAll(
      input: { dealId: string; deep?: boolean; only?: 'left'; items?: string[] },
    ): Promise<Result<CheckSummary>> {
      if (input.items) return request(input.dealId, 'items', input.items);
      return request(input.dealId, input.only === 'left' ? 'rest' : input.deep ? 'deep' : 'quick');
    },
    /**
     * How far the review of a deal has got, from what is recorded: no model is asked.
     *
     * A document counts as read when it was given to the model in a check of a checklist item that came to a result
     * (satisfied, a finding or a gap). Being indexed is not being read, and neither is being described by the fast
     * model. For each folder, report distinct documents, how many were read, and copies counted elsewhere.
     * For the checklist, report how its items stand.
     */
    progress: unreadChecks(async (dealId: string): Promise<Result<DealProgress>> => {
        const all = await lines(dealId);
        const read = new Set<string>();
        const latest = new Map<string, CheckLine>();
        let done: string[] | undefined;
        for (const line of all) {
          if (line.item) {
            keep(latest, line);
            if (line.result && line.result !== 'unsettled') {
              for (const id of line.docs ?? []) read.add(id);
            }
          } else if (line.done) {
            done = line.done.items;
          }
        }
        const folders = new Map<string, DealProgress['folders'][number]>();
        const entry = (folder: string) => {
          const counts = folders.get(folder) ?? { folder, files: 0, read: 0 };
          folders.set(folder, counts);
          return counts;
        };
        for (const record of o.docs.records(dealId)) {
          const counts = entry(record.folder);
          counts.files++;
          if (read.has(record.docId)) counts.read++;
          // Count each copy where it sits, and the document itself at its first place.
          for (const copy of record.copies ?? []) {
            const copyCounts = entry(copy.folder);
            copyCounts.copies = (copyCounts.copies ?? 0) + 1;
          }
        }
        const has = new Set(o.docs.records(dealId).map((r) => r.docId)); const items = (await shownItems(dealId, latest, done)).map(({ id }) => { const l = latest.get(id); return unmoored(l, (d) => has.has(d)) ? 'unsettled' : l?.result; }); const count = (r: Outcome) => items.filter((x) => x === r).length;
        const also = await alsoIn(dealId, o.docs.records(dealId));
        const unsettled = items.length - count('ok') - count('finding') - count('gap');
        return ok({
          folders: [...folders.values()],
          ...(also ? { alsoIn: also } : {}),
          checklist: {
            items: items.length, satisfied: count('ok'), findings: count('finding'), gaps: count('gap'), unsettled,
          },
        });
    }),
    /**
     * Every checklist item of a deal and how it stands, from what is recorded: no model is asked. The items are the ones
     * `progress` counts, in the same order, so the two always agree. An item no check has reached is `unchecked`. The
     * documents named are the ones read for the item when it came to its result; a check that came to none names none,
     * and a document the deal no longer has is left out. On a gap, one marked unreadable is named apart, as not read.
     */
    checklist: unreadChecks(async (dealId: string): Promise<Result<ChecklistRow[]>> => {
        const latest = new Map<string, CheckLine>(); let done: string[] | undefined;
        const all = await lines(dealId);
        for (const l of all) { if (l.item) keep(latest, l); else if (l.done) done = l.done.items; }
        const recs = o.docs.records(dealId); const name = new Map(recs.map((r) => [r.docId, r.name]));
        // a document the service rejected on every try, or whose file would not open, was given but not read (#1661)
        const unreadable = new Set(recs.filter((r) => unreadableMark(r)).map((r) => r.docId));
        return ok((await shownItems(dealId, latest, done)).map(({ id, text }) => {
          const l0 = latest.get(id); const l = l0 && unmoored(l0, (d) => name.has(d)) ? { ...l0, result: 'unsettled' as const, why: UNMOORED } : l0; const settled = !!l?.result && l.result !== 'unsettled';
          const given = settled ? (l!.docs ?? []).filter((d) => name.has(d)) : [];
          const gap = l?.result === 'gap';
          const unread = gap ? given.filter((d) => unreadable.has(d)) : [];
          return { id, text: l?.text ?? text ?? '', result: !l?.result ? 'unchecked' as const : l.result === 'ok' ? 'satisfied' as const : l.result,
            ...(l?.result === 'finding' && l.finding ? { findingId: l.finding } : {}), ...(l?.result === 'gap' && l.need ? { need: l.need } : {}),
            docs: given.filter((d) => !unread.includes(d)).map((d) => ({ docId: d, name: name.get(d)! })),
            ...(unread.length ? { unread: unread.map((d) => ({ docId: d, name: name.get(d)! })) } : {}),
            ...(l?.result === 'ok' && l.where?.some((x) => name.has(x.docId))
              ? { sources: placesNamed(l.where, name) }
              : {}),
            ...(l?.result === 'unsettled' && l.why ? { why: l.why } : {}), ...(l?.result && l.at ? { at: l.at } : {}), ...(gap && l?.trail?.length ? { searched: l.trail } : {}) };
        }));
    }),
    /** When everything on the deal was last checked, and whether that check's sample suggests a deeper one. No model is asked. */
    checked: unreadChecks(readCheckStatus),
    /**
     * Follow through the responses received on questions that are linked to no finding. (A response on a question
     * linked to a finding marks that finding in the app, with no model.) Such a response is treated as a new document
     * is: one call of the fast model, for the responses and the open findings that have not been set against each
     * other, says which findings they could change, knock-on effects included. Each finding it names is looked at with
     * the response beside it, by the fast model first; only what that doubts goes to the standard model, and a finding
     * the standard model agrees no longer stands is marked for a person to reassess, with the question's number as the
     * reason. No word of a finding is changed.
     *
     * A response is set against each open finding once: a response reworded is a new one, and a finding raised later is
     * a new finding to set it against. A look that gave no usable answer is not counted as a look: that response and
     * that finding are tried again the next time. Called whenever a deal's questions may have new responses, and after
     * a run that raised findings; with nothing new it costs nothing.
     */
    responses(dealId: string): Promise<Result<{ heard: string[]; marked: string[] }>> { return hear(dealId); },
    /** responses set against only these findings (#1739) */
    responsesAbout(input: { dealId: string; findings: string[] }) { return hear(input.dealId, input.findings); },
  };
  /**
   * The fast model's question on responses tied to no finding: which of the open findings `listed` each could change.
   * Each question is named by its id, never by its number (#1105), and each finding by its id (#1162).
   */
  async function askAffects(group: Asked[], listed: Raised[]): Promise<{ affected?: unknown } | null> {
    const open = asRecords(listed.map((f) => ({ id: f.id, text: f.title })));
    const prompt = responseImpactPrompt(responseLines(group), open);
    const model = (await models()).fast;
    // a reply naming a question or finding id it was not shown is a failed reply, asked again (#1105, #1162)
    const questions = group.map((q) => q.id);
    const findings = listed.map((f) => f.id);
    const unusable = (text: string) =>
      unshownPairsReason(text, [...questions, ...findings], affectedIn(text), findings, questions);
    const input: Ask = { kind: 'affects', split: true, model, system: JSON_ONLY, prompt, unusable, strict: true };
    return askJson<{ affected?: unknown }>(input, ['affected']);
  }
  /**
   * Responses set against the deal's open findings. `only` names the findings to set them against, as after a recheck
   * of chosen items, which marks nothing else and pays nothing owed (#1739); without it every open finding is.
   */
  async function hear(dealId: string, only?: string[]): Promise<Result<{ heard: string[]; marked: string[] }>> {
    const marked: string[] = [];
    try {
      if (!only) await payOwed(dealId, marked);
      const past = new Map<string, { findings: Set<string>; against: Set<string> }>(); const keyOf = (q: Asked) => `${q.id}|${saidOf(q)}`;
      for (const l of await lines(dealId)) if (l.heard) { const k = `${l.heard.question}|${l.heard.said}`; const p = past.get(k) ?? { findings: new Set<string>(), against: new Set<string>() }; for (const id of l.heard.findings ?? []) p.findings.add(id); for (const id of l.heard.against ?? []) p.against.add(id); past.set(k, p); }
      const have = await o.repo.list('finding', dealId); if (!have.ok) return have;
      const wanted = (id: string) => !only || only.includes(id);
      const findings: Raised[] = have.value
        .map((l) => ({ rev: l.rev, ...(l.envelope.data as FindingData) }))
        .filter((f) => (f.status ?? 'open') === 'open' && wanted(f.id))
        .map((f) => ({ id: f.id, rev: f.rev, title: f.title, body: f.body ?? [], sources: f.sources ?? [] }));
      const todo = (q: Asked) => findings.filter((f) => !past.get(keyOf(q))?.against.has(f.id));          // the open findings this response has not been set against
      const fresh = (await answered(dealId)).filter((q) => !q.linkedFinding && typeof q.n === 'number' && todo(q).length > 0); if (!fresh.length) return ok({ heard: [], marked });
      const bearsOn = new Map<string, Asked[]>();                                // finding → the responses said to bear on it
      for (let at = 0; at < fresh.length; at += control.limits.heardBatch) {
        const group = fresh.slice(at, at + control.limits.heardBatch);
        const listed = findings.filter((f) => group.some((q) => todo(q).includes(f)));
        const reply = await askAffects(group, listed);
        if (!reply || !('affected' in reply)) return fail({ kind: 'failed', message: 'The responses could not be looked at' });      // nothing is recorded, so they are looked at the next time
        for (const t of strings(reply.affected)) {
          const [id, ...asked] = t.split(' ');
          const f = listed.find((x) => x.id === id);
          if (!f) continue;
          const named = group.filter((q) => asked.includes(q.id));
          const qs = bearsOn.get(f.id) ?? []; for (const q of (named.length ? named : group).filter((y) => todo(y).includes(f))) if (!qs.includes(q)) qs.push(q); if (qs.length) bearsOn.set(f.id, qs);       // a finding named with no question we know: every response in the call is put beside it
        }
      }
      const unsure = new Set<string>();                                          // findings no model gave a usable answer on: not counted as looked at
      if (bearsOn.size) {
        const m = await models();
        for (const [id, qs] of bearsOn) {
          const f = findings.find((x) => x.id === id)!;
          const looked = await verifyHeard(dealId, f, qs, m);
          if (!looked) { unsure.add(id); continue; }
          if (looked.stands) continue;
          const ns = qs.map((q) => `Q${q.n}`);
          const more = ns.length > 3 ? ` and ${ns.length - 3} more` : '';
          const why = `Response received on ${ns.slice(0, 3).join(', ')}${more}`;
          if (await mark(id, why, { questions: qs.map((q) => q.id) })) marked.push(id);
        }
      }
      for (const q of fresh) {
        const was = past.get(keyOf(q)); const named = [...bearsOn].filter(([, qs]) => qs.includes(q)).map(([id]) => id);
        await say(dealId, { heard: { question: q.id, said: saidOf(q), findings: [...new Set([...(was?.findings ?? []), ...named])], against: [...new Set([...(was?.against ?? []), ...todo(q).map((f) => f.id).filter((id) => !(named.includes(id) && unsure.has(id)))])] } });
      }
      return ok({ heard: fresh.map((q) => q.id), marked });
    } catch (e) {
      return failure(e, 'The responses could not be looked at');
    }
  }


  // ── two or more PCs sharing a deal's checks: rounds (docs/architecture.md, Checks, and how PCs share them) ──────────────────────────────────────────
  //
  // A first pass or a check of everything is a round. The PC that starts it writes `opening`, prepares (the marks that
  // need no model and the `affects` call), and writes the round's pieces once (`plan`). Every PC on the deal that
  // has the work to do joins it (`member`) and works the pieces it owns: blocks of items and single findings, shared out
  // by rendezvous over the live members, worked out afresh before every batch. A PC's run returns when it owns nothing
  // undone; a watcher keeps it a member, takes over the pieces of a member that has gone, and retries its own. Whoever
  // sees every piece done writes `done` (and `full`). Liveness is judged by each PC's own clock (`Observer`).
  const T: Timing = { ...TIMING, ...(o.timing ?? {}) };
  // the runs that write a deal's checklist results and findings take turns on a deal, on this PC: two at once would each raise the same findings
  const lanes = new Map<string, Promise<void>>();
  const inLane = <R>(dealId: string, go: () => Promise<R>): Promise<R> => {
    const run = (lanes.get(dealId) ?? Promise.resolve()).then(go);
    lanes.set(dealId, whenSettled(run));
    return run;
  };
  const me = o.installId ?? 'local';
  /** this PC as the others name it: the person at it, and the PC's own name */
  const whoAmI = () => {
    let who = '';
    try {
      who = o.person?.() ?? '';
    } catch (error) {
      noted(error, 'reading who this PC is');
      // unnamed
    }
    return { ...(o.label ? { label: o.label } : {}), ...(who ? { who } : {}) };
  };
  const nowMs = o.now ?? (() => Date.parse(clock()));
  /** how often a PC waiting on the log looks again */
  const poll = Math.min(T.watch, 500);
  // A round waiting on other PCs must not hold this process open.
  const sleep = (ms: number) => wait(ms, false);
  const STALE = Object.assign(new Error('This PC slept or rejoined since it took this work'), { kind: 'stale' });
  const NOT_SYNCING = 'This PC is not syncing with the Punchlist folder, so it has stopped its part of the check. You will be told how the check ended once syncing resumes.';
  const NOT_STARTED = 'This PC is not syncing with the Punchlist folder, so the check has not started yet. It starts once syncing resumes.';
  const COULD_NOT = 'The check could not finish';
  const STOPPED_SHARE_FAILED = 'a check share that failed as its command was stopped';
  const refusedClosing = () => fail({ kind: 'failed', message: COULD_NOT });
  const SERVICE_AWAY = `${SERVICE} can’t be reached. The check resumes once ${SERVICE} is back.`;
  /** what this PC is doing in a deal's round */
  interface Mine {
    round: string;
    epoch: number;
    lastRenew: number;
    rejoin: boolean;
    timer: ReturnType<typeof setInterval> | null;
    running: Promise<unknown> | null;
    ticking: boolean;
    tries: number;
    failingSince?: number;
    nextTry?: number;
    /** the last batch failed because nobody is signed in to the model service, not because it is out of reach */
    signedOut?: boolean;
    noOwnerSince?: number;
    /** what the last failed share said, kept for the check's refusal when this PC leaves */
    lastCause?: string;
    lastQuota?: ReturnType<typeof quotaFailure>;
    lastFault?: ShareFault;
    left: boolean;
  }
  const mine = new Map<string, Mine>();
  /** who owns this PC's work on each round: the commands waiting on it, or the app (#2009) */
  const ownership = checkOwnership(o.stopping);
  /** set once this backend closes */
  let closing = false;
  /** the backend closes, or the host is stopping it: no round work starts and no wait goes on (#2009) */
  const halted = () => closing || !!o.stopping?.aborted;
  /** how a check ends now: its request stopped, or the backend is closing or stopping; nothing to go on (#2009) */
  const endedNow = () => stoppedNow() ?? (halted() ? refusedClosing() : undefined);
  const preparing = new Set<string>();                                           // openings this PC is preparing now
  const background = new Set<Promise<unknown>>();
  // #2009: background work ends with the host
  const later = (go: () => Promise<unknown>) => trackBackground(background, () => withHostStop(o.stopping, go));
  const observers = new Map<string, Observer>();
  const observerOf = (dealId: string) => {
    let ob = observers.get(dealId);
    if (!ob) { const name = `quiet-${dealId}.json`; ob = new Observer(nowMs, o.local ? { read: () => o.local!.read(name), write: (t) => o.local!.write(name, t) } : undefined); observers.set(dealId, ob); }
    return ob;
  };
  // ── in touch with the shared folder ──
  let outSince: number | undefined;
  async function inTouch(): Promise<boolean> {
    let t = true;
    try {
      t = (await o.inTouch?.()) ?? true;
    } catch (error) {
      noted(error, 'asking whether this PC is in touch');
      // taken as in touch
    }
    if (!t) outSince ??= nowMs();
    else if (outSince !== undefined) { outSince = undefined; for (const st of mine.values()) { st.epoch++; st.rejoin = true; } }   // back in touch: a new epoch, and the log is read again
    return t;
  }
  const outTooLong = () => outSince !== undefined && nowMs() - outSince >= T.lapse;
  async function look(dealId: string) { const all = await lines(dealId); const touch = await inTouch(); const ob = observerOf(dealId); ob.observe(all, !touch); return { all, v: view(all), ob, touch }; }
  // ── who is there ──
  /** the members of a round this PC sees as live: this PC only while it is working the round */
  const liveIn = (dealId: string, R: RoundState, ob: Observer) => [...R.members.keys()].filter((pc) => !R.left.has(pc) && (pc === me ? mine.get(dealId)?.round === R.def.id && !mine.get(dealId)!.left : ob.live(pc, T.lapse)));
  /** the live members that may own pieces: those that hold the round's documents */
  const ownersIn = (dealId: string, R: RoundState, ob: Observer) => liveIn(dealId, R, ob).filter((pc) => R.members.get(pc)?.ok);
  const othersIn = (dealId: string, R: RoundState, ob: Observer) => liveIn(dealId, R, ob).some((pc) => pc !== me);
  /** the units of a round held under a claim by each PC; a claim counts while its writer is live, whatever its `until` says */
  function heldIn(v: View, R: RoundState): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>(); const pre = `${R.def.id}:`;
    for (const l of v.lines as CheckLine[]) {
      if (l.claim) for (const k of l.claim.keys) if (k.startsWith(pre)) { const s = out.get(k.slice(pre.length)) ?? new Set<string>(); s.add(l.claim.pc); out.set(k.slice(pre.length), s); }
      if (l.release) for (const k of l.release.keys) if (k.startsWith(pre)) out.get(k.slice(pre.length))?.delete(l.release.pc);
    }
    return out;
  }
  /** whether every document a round was set up on is still on the deal (none deleted or taken off), so it can be finished; the wait while indexing is `ready` in `looseEnds` */
  const holds = (dealId: string, R: RoundState) => { const here = new Set(o.docs.records(dealId).map((r) => r.docId)); return here.size > 0 && R.def.docList.every((id) => here.has(id)); };
  /** a round, or an opening, that nobody is working any more: written off as abandoned, unless `spare` says this PC is to take the round over */
  async function buryDead(dealId: string, v: View, ob: Observer, spare?: (R: RoundState) => boolean) {
    for (const R of openRounds(v)) if (!liveIn(dealId, R, ob).length && !spare?.(R)) { await say(dealId, { abandoned: { round: R.def.id } }); R.end = { kind: 'abandoned' }; }
    for (const [id, op] of v.openings) if (!op.ended && !v.rounds.has(id) && (op.by === me ? !preparing.has(id) : !ob.live(op.by, T.lapse))) { await say(dealId, { abandoned: { round: id } }); op.ended = true; }
  }
  const liveOpening = (v: View) => [...v.openings.entries()].find(([id, op]) => !op.ended && !v.rounds.has(id));
  // ── the work ──
  type Todo = { p: Piece; nd: NonNullable<ReturnType<typeof need>>; u: string; i: number; block: number };
  /** what this PC owns and has still to do in a round, now */
  function myWork(dealId: string, v: View, R: RoundState, ob: Observer) {
    const facts = factsOf(v, R); const blocks = blockOf(R); const owners = ownersIn(dealId, R, ob); const held = heldIn(v, R); const todo: Todo[] = [];
    if (!owners.includes(me)) return { facts, todo, owners };
    R.pieces.forEach((p, i) => {
      const nd = need(R, facts, p); if (!nd || nd === 'wait') return;
      const u = unitOf(blocks, p); let who = owner(u, owners);
      // a member that owns undone pieces, holds no claim on them and has written no piece line in the round for a lapse has gone, for these pieces
      if (who && who !== me && nowMs() - ob.lastWork(R.def.id, who) >= T.lapse && !held.get(u)?.has(who)) who = owner(u, owners.filter((x) => x !== who));
      if (who !== me || [...(held.get(u) ?? [])].some((pc) => pc !== me && liveIn(dealId, R, ob).includes(pc))) return;
      todo.push({ p, nd, u, i, block: blocks.get(p.key) ?? 0 });
    });
    return { facts, todo, owners };
  }
  /**
   * The next batch: the stages run in today's order across everything this PC holds (the full checks, the looks, the
   * full checks of what the looks flagged, the findings by the fast model then the standard, the sample), so a stage is
   * never split into one call per block. Blocks are taken from a starting point of this PC's own when it shares the round,
   * so two PCs that briefly both think they own everything start far apart; alone, it starts at the first.
   */
  function pickBatch(R: RoundState, todo: Todo[], facts: Map<string, PieceFacts>, owners: number): Todo[] {
    // a finding's two looks come one after the other, as today: the fast model, and the standard where it doubts
    const rank = (t: Todo) => t.nd === 'check' ? (t.p.stage === 'check' || R.def.kind === 'deep' ? 1 : 3) : t.nd === 'glance' ? 2 : t.nd === 'fast' ? 4 : t.nd === 'standard' ? (R.def.kind === 'quick' && facts.get(t.p.key)?.fast?.stands === true ? 7 : 4) : t.nd === 'sample' ? 6 : 9;
    const n = Math.max(1, ...todo.map((t) => t.block + 1)); const from = owners > 1 ? createHash('sha256').update(`${me}\u0000${R.def.id}`).digest().readUInt32BE(0) % n : 0;
    const sorted = [...todo].sort((a, b) => rank(a) - rank(b) || (isItem(a.p) ? (a.block - from + n) % n - (b.block - from + n) % n : 0) || a.i - b.i);
    const first = sorted[0]; const r = rank(first);
    if (first.nd === 'glance') return sorted.filter((t) => t.nd === 'glance' && t.u === first.u);
    if (first.nd === 'check' || first.nd === 'sample') return sorted.filter((t) => rank(t) === r).slice(0, batch);
    return [first];
  }
  /** the fast look at some items: its line first, then the passes it found as results (#1553) */
  async function lookAt(dealId: string, R: RoundState, on: ChecklistItem[], x: Ctx) {
    const g = await x.glance(on, R.def.kind === 'first');
    await say(dealId, { looked: { round: R.def.id, items: g.looks } });
    await g.write();
  }
  /** the standard model settles sampled passes again; each sample line says what the item came to */
  async function sampleOf(dealId: string, R: RoundState, on: ChecklistItem[], x: Ctx, facts: Map<string, PieceFacts>) {
    await x.work(on, true, citedByLooks(on, facts, R));
    for (const it of on) {
      const before = lookBefore(facts.get(`item:${it.id}`));
      const after = x.latest.get(it.id)?.result;
      const outcome = { ...(before ? { before } : {}), ...(after ? { after } : {}) };
      await say(dealId, { sample: { round: R.def.id, key: `item:${it.id}`, ...outcome } });
    }
  }
  type Ctx = Extract<Awaited<ReturnType<typeof open>>, { ok: true }>['value'];
  /** One batch: what it writes belongs to the round; effects (a finding, a mark) are written before the line that says the piece is done. */
  async function runBatch(dealId: string, R: RoundState, ts: Todo[], x: Ctx, facts: Map<string, PieceFacts>) {
    const nd = ts[0].nd;
    if (isItem(ts[0].p)) {
      const on: ChecklistItem[] = [];
      const gone: string[] = [];
      for (const t of ts) { const it = x.list.find((y) => y.id === itemOf(t.p)); if (it) on.push(it); else gone.push(t.p.key); }
      const fullCheck = R.def.kind !== 'first' && ts[0].p.stage !== 'glance';
      if (!on.length) { /* nothing to ask */ }
      else if (nd === 'check') await x.work(on, fullCheck, citedByLooks(on, facts, R));
      else if (nd === 'glance') await lookAt(dealId, R, on, x);
      else if (nd === 'sample') await sampleOf(dealId, R, on, x, facts);
      // #2009: written after the model call, so the batch's one read of the round log is not spent before it answers
      for (const key of gone) await say(dealId, { skipped: { round: R.def.id, key, why: 'It is no longer on the checklist' } });
      return;
    }
    const p = ts[0].p; const f = x.findings.find((y) => y.id === findingOf(p)) ?? x.closed.find((y) => y.id === findingOf(p));
    if (!f) { await say(dealId, { skipped: { round: R.def.id, key: p.key, why: 'It is no longer on the deal' } }); return; }
    const named = p.also ?? []; let v: Awaited<ReturnType<typeof verify>> = null;
    const found = named.length ? [] : await findingDocs(dealId, R.def.id, f, x.m.fast);
    const looker = nd === 'fast' ? x.m.fast : x.m.standard;
    const why: Why = {};
    try {
      const responses = await responsesOn(dealId, f);
      v = await verify(dealId, f, looker, responses, named, found, why);
    } catch (e) {
      why.error = e instanceof Error ? e : new Error(causeOf(e), { cause: e });
      if (R.def.kind === 'first' && e instanceof UnreadCheckRecords) throw e;
      if (unreachable(e)) {
        foundFor.delete(`${R.def.id}/${f.id}`);                                    // a resumed round asks again
        throw e;
      }
    }
    if (nd === 'standard' || v?.stands === true) foundFor.delete(`${R.def.id}/${f.id}`);
    let marked = false;
    if (nd === 'standard' && v && !v.stands) {
      const arrivedName = x.recs.find((r) => r.docId === named[0])?.name ?? 'A document';
      const arrived = named.length && R.def.kind === 'first' ? `${arrivedName} arrived` : CHECK_REASON;
      await guards.get(dealId)?.();
      // a closed one is marked as one that may need reopening
      marked = await mark(f.id, arrived, { round: R.def.id }, !!f.closed);
    }
    await recordVerdict(dealId, R.def.id, { finding: f.id, stage: nd === 'fast' ? 'fast' : 'standard',
      stands: v?.stands ?? null, marked, why });
  }

  async function recordVerdict(
    dealId: string, round: string, verdict: {
      finding: string; stage: 'fast' | 'standard'; stands: boolean | null; marked: boolean; why: Why;
    },
  ) {
    const { stage, why, ...answer } = verdict;
    const reason = answer.stands === null && why.error ? { reason: causeOf(why.error) } : {};
    await say(dealId, { verified: { round, stage, findings: [{ ...answer, ...reason }] } });
  }
  /** Before anything from a batch is written: has this PC slept, or rejoined, since it took the batch? */
  function guard(dealId: string, took: Mine, epoch: number) {
    if (closing || took.left) throw STALE;                 // this PC has left the round (it closed, or gave up)
    if (mine.get(dealId) !== took) throw STALE;            // the round has ended, or this PC has moved on from it
    if (nowMs() - took.lastRenew > T.lapse) { took.epoch++; took.rejoin = true; }
    if (took.epoch !== epoch) throw STALE;
  }
  /** a round another PC ended since the batch began writes nothing more, even before this PC's watcher saw it */
  async function roundStillOpen(dealId: string, roundId: string) {
    if ((await readLog(dealId)).ended.has(roundId)) throw STALE;
  }
  /** say this PC is still in the round; after a gap longer than a lapse (it slept) that is a new epoch */
  async function renew(dealId: string, R: RoundState) {
    const st = mine.get(dealId);
    if (!st || st.left) return;                      // a PC that has left the round says nothing in it
    if (nowMs() - st.lastRenew > T.lapse) st.epoch++;
    const have = new Set(o.docs.records(dealId).map((r) => r.docId));
    const needs = R.pieces.flatMap((p) => p.also ?? []);
    st.lastRenew = nowMs(); st.rejoin = false;
    await say(dealId, { member: { round: R.def.id, pc: me, ...whoAmI(), epoch: st.epoch, ok: needs.every((id) => have.has(id)) } });
  }
  /**
   * #2009: `owner`, the stop of the command that joins, owns this PC's work on R; a join with none (the watchers)
   * adopts it. The host stopping is no command's stop: `close` leaves the round, which stays open to be taken up again.
   */
  function ownRound(dealId: string, R: RoundState, owner?: AbortSignal) {
    ownership.join(R.def.id, leaveOnStop(dealId, R.def.id), owner);
  }
  // the leave is cleanup the backend's drain waits for, so a close never comes before its last write (#2009)
  const leaveOnStop = (dealId: string, roundId: string) => () => {
    if (!halted()) trackBackground(background, () => leaveRound(dealId, roundId));
  };
  /** The model service's state is the PC's, not the round's: a PC that yields to another round keeps it (#2009). */
  /** the round a PC left for an older one: its service state, as late as its last batch reports it, goes with the PC */
  const yieldedFrom = new Map<string, Mine>();
  const serviceHealthOf = (from?: Mine) => from ? {
    tries: from.tries,
    failingSince: from.failingSince,
    nextTry: from.nextTry,
    signedOut: from.signedOut,
    lastCause: from.lastCause,
    lastQuota: from.lastQuota,
    lastFault: from.lastFault,
  } : {};
  /** this PC in round R */
  async function join(dealId: string, R: RoundState, owner?: AbortSignal) {
    if (halted()) return;
    const st = mine.get(dealId);
    ownRound(dealId, R, owner);
    if (owner) leftHere.delete(R.def.id);
    if (st && st.round === R.def.id && !st.left) { if (st.rejoin) await renew(dealId, R); return; }
    if (st?.timer) clearInterval(st.timer);
    // until its member line is written, the next look writes it
    const next: Mine = {
      round: R.def.id, epoch: (st?.epoch ?? 0) + 1, lastRenew: nowMs(), rejoin: true,
      timer: null, running: null, ticking: false, tries: 0, left: false,
      ...serviceHealthOf(st && st.round !== R.def.id ? st : yieldedFrom.get(dealId)),
    };
    yieldedFrom.delete(dealId);
    mine.set(dealId, next);
    if (st && st.round !== R.def.id) ownership.drop(st.round);          // #2009: that round's work here is over
    await renew(dealId, R);
    if (mine.get(dealId) !== next) return;
    // a stop that came while this PC was joining left nothing to leave then (`leaveRound`): leave now
    if (ownership.stopped(R.def.id)) { await leaveRound(dealId, R.def.id); return; }
    const timer = withoutSignInRequest(() => setInterval(() => void tick(dealId), T.watch));
    (timer as { unref?: () => void }).unref?.();
    next.timer = timer;
  }
  /** this PC stops watching `roundId`: nothing happens when it has moved on to another round meanwhile */
  function stopWatch(dealId: string, roundId: string) {
    const st = mine.get(dealId);
    if (st?.round !== roundId) return;
    if (st?.timer) clearInterval(st.timer);
    if (st) ownership.drop(st.round);
    mine.delete(dealId);
  }
  /**
   * The last command waiting on this PC's work on a round was stopped (#2009): its model calls have ended, and this PC
   * leaves the round. The batch it had out ends first, so no `member` line follows `left`; `left` is written while the
   * round is still in `mine` (a look then does not take it up again here), and the round is written off when no other
   * PC is in it. A PC that is still in it takes this PC's pieces, as it does for any PC that has left.
   */
  async function leaveRound(dealId: string, roundId: string) {
    const st = mine.get(dealId);
    if (!st || st.round !== roundId || st.left) return;
    st.left = true;
    leftHere.add(roundId);
    try {
      // `left` first: from here no batch writes for this round (`guard`) and no member line follows (`renew`)
      await say(dealId, { left: { round: roundId, pc: me } });
      await st.running;
      const { v, ob } = await look(dealId); const R = v.rounds.get(roundId);
      // a command that joined the round meanwhile keeps it: only a round this PC still has left is written off
      const rejoined = mine.get(dealId) !== st;
      if (R && !R.end && !rejoined && !othersIn(dealId, R, ob)) await say(dealId, { abandoned: { round: roundId } });
    } catch (e) { keptFailure('leaving a check round', roundId, e); }
    if (mine.get(dealId) === st) stopWatch(dealId, st.round);       // not an entry a command made by rejoining
  }
  /** This PC's share of a round: batch after batch of what it owns, until it owns nothing undone. Runs in the deal's lane. */
  async function share(dealId: string, roundId: string, foreground = true): Promise<'done' | 'ended' | 'out'> {
    // Signed out mid-check: fail and let go of the pieces, not hold them. #2009: the share is the round's work, so it
    // ends with the round's owners, not with the stop of the one command that happens to run it.
    return ownership.run(roundId, () => withSignInCap(T.giveUp, () => shareRun(dealId, roundId, foreground)));
  }
  async function shareRun(dealId: string, roundId: string, foreground: boolean): Promise<'done' | 'ended' | 'out'> {
    let x: Ctx | undefined;
    while (!halted()) {
      const { v, ob, touch } = await look(dealId); const R = v.rounds.get(roundId); if (!R || R.end) return 'ended';
      const st = mine.get(dealId); if (!st || st.round !== roundId || st.left) return 'ended';
      if (st.rejoin) await renew(dealId, R);
      if (!touch && outTooLong() && othersIn(dealId, R, ob)) return 'out';
      const { facts, todo, owners } = myWork(dealId, v, R, ob);
      if (await yieldToOlder(dealId, v, ob, R)) return 'ended';       // the work goes on in the older round
      if (!todo.length) {
        await finishIfDone(dealId, v, R, foreground);
        return 'done';
      }
      const ts = pickBatch(R, todo, facts, owners.length); const units = [...new Set(ts.map((t) => `${R.def.id}:${t.u}`))];
      await claim(dealId, units);
      const epoch = st.epoch;
      try {
        if (!x) {
          x = checkedRecords(await settled(() => open(dealId, R, foreground)));
        }
        // the log is read after each model answer, when the batch next writes (the call is the wait)
        const stillOpen = readAfterEachAnswer(() => roundStillOpen(dealId, roundId), () => modelAnswers);
        guards.set(dealId, async () => {
          guard(dealId, st, epoch);
          await stillOpen();
        });
        await runBatch(dealId, R, ts, x, facts);
        serviceAnswered(st);
      } catch (e) { if (e !== STALE) throw e; }
      finally {
        guards.delete(dealId);
        await release(dealId, units).catch((error) => noted(error, `releasing a check claim (round ${roundId})`));
      }
    }
    return 'ended';
  }
  /** The PC's share of a round; what it returns when the share failed because nobody is signed in or out of reach. */
  async function shareOrRefuse(dealId: string, roundId: string) {
    if (halted()) return refusedClosing();
    const st = mine.get(dealId)!;
    try {
      await inLane(dealId, () => share(dealId, roundId));
    } catch (e) {
      // #2009: the caller follows the older round when it cut this share short.
      if (isStopCut(e) && yielded.has(roundId)) {
        return fail({ kind: 'failed', reason: 'stopped', message: COULD_NOT, cause: causeOf(e) });
      }
      await failedShare(dealId, st, e);
      if (signedOutErr(e)) return fail(Object.assign(signedOut(SIGNED_OUT), { cause: causeOf(e) }));
      const kind = st.lastFault ?? shareFault(e);
      if (e instanceof UnreadCheckRecords && kind !== 'storage') {
        const hasCause = 'cause' in e.refusal && e.refusal.cause !== undefined;
        if (hasCause || e.cause === undefined) return fail(e.refusal);
        return fail(Object.assign({}, e.refusal, { cause: causeOf(e) }));
      }
      if (kind === 'service') return failure(e, '');
      return localShareFailure(kind, causeOf(e));
    }
    return halted() ? refusedClosing() : undefined;
  }
  /** #2009: a share cut by yielding follows the older round; a real fault is still returned. */
  function followedShare(roundId: string, refused: Result<never> | undefined) {
    if (!yielded.has(roundId)) return false;
    return !refused || (!refused.ok && refused.error.kind === 'failed' && refused.error.reason === 'stopped');
  }

  /**
   * A share that failed (most often, the model service cannot be reached). For the first two minutes it is tried again
   * soon: five seconds after the first failure, twice as long after each. Then the person's request ends, saying the
   * check will carry on by itself, and it is tried again every five minutes for as long as the app is open. The PC
   * stays in the round: if others are in it, they take its pieces once it has shown no work for a lapse. A batch that
   * failed for want of a sign-in has already kept the person waiting the whole two minutes (`withSignInCap`), so that
   * wait counts: the request ends now rather than after two minutes more.
   */
  async function failedShare(dealId: string, st: Mine, e: unknown) {
    // #2009: a share that failed as its command was stopped is kept in the failure log; this PC has left the round
    if (st.left) {
      keptFailure(STOPPED_SHARE_FAILED, st.round, e);
      return;
    }
    // #457: keep the actual cause without logging the same fault on every retry.
    const cause = causeOf(e);
    if (st.failingSince === undefined || st.lastCause !== cause) {
      keptFailure('checking a share of a round', st.round, e);
    }
    st.lastCause = cause;
    st.lastQuota = quotaFailure(e);
    st.lastFault = shareFault(e);
    const now = nowMs();
    st.tries++;
    st.signedOut = signedOutErr(e);
    st.failingSince ??= st.signedOut ? now - T.giveUp : now;
    const soon = Math.min(T.retryFirst * 2 ** (st.tries - 1), T.retryMax);
    const until = st.failingSince + T.giveUp;
    st.nextTry = now < until ? Math.min(now + soon, until) : now + T.retryEvery;
    // signed out with no other PC working the round: try again soon rather than after the long wait, backing off from five seconds to
    // a minute, so the check carries on soon after someone signs in, as the line says. A try mostly waits on the sign-in, up to
    // the cap; once single sign-on has given up it fails at once, and the backoff keeps its claim lines in the shared log to one pair a
    // minute. With others in the round it keeps the long wait, so its pieces stay unclaimed long enough for them to take over.
    if (st.signedOut) {
      try {
        const { v, ob } = await look(dealId);
        const R = v.rounds.get(st.round);
        if (R && !R.end && !othersIn(dealId, R, ob)) {
          st.nextTry = now + soon;
        }
      } catch (error) {
        noted(error, 'working out the next try');
        // the long wait stands
      }
    }
  }
  /** while the person is still kept waiting: until when; after that, nothing (the check carries on by itself) */
  const retryUntil = (st: Mine) => (st.failingSince !== undefined && nowMs() - st.failingSince < T.giveUp ? new Date(st.failingSince + T.giveUp).toISOString() : undefined);
  const awayLong = (st: Mine | undefined) => !!st && st.failingSince !== undefined && nowMs() - st.failingSince >= T.giveUp;
  /**
   * The model service answered: the outage, if there was one, is over. Said after each batch, not only once the whole
   * share is done, so a long share that resumed after a short outage is not later reported as out of reach (#131).
   */
  function serviceAnswered(st: Mine) {
    st.tries = 0;
    st.failingSince = undefined;
    st.nextTry = undefined;
    st.signedOut = false;
    st.lastQuota = undefined;
    st.lastFault = undefined;
  }
  function runShare(dealId: string, st: Mine, kind: RoundKind) {
    if (st.running) return st.running;
    // A queued watcher may run while a foreground request is waiting. Read its own context (#1739).
    const operation = kind === 'first' ? 'firstPass' : 'checkAll';
    // #2009: the shared round serves every caller and the watcher, so it never takes a caller's stop, only the host's
    const round = () => inLane(dealId, () => logged(operation, dealId, () => share(dealId, st.round, false)));
    const go = withoutStopSignal(() => withHostStop(o.stopping, round))
      .then(() => serviceAnswered(st), (e) => (isStopCut(e) ? undefined : failedShare(dealId, st, e)));
    st.running = go.finally(() => { st.running = null; });
    return st.running;
  }
  /** The watcher: every few seconds, outside the lane. */
  async function tick(dealId: string) {
    const st = mine.get(dealId);
    if (!st || st.ticking || halted()) return;
    st.ticking = true;
    try {
      const { v, ob, touch } = await look(dealId); const R = v.rounds.get(st.round); if (!R) return;
      if (R.end) { stopWatch(dealId, R.def.id); afterEnd(dealId, v, R, ob); return; }
      if (st.left) return;                                                      // `leaveRound` is ending it (#2009)
      if (st.rejoin || nowMs() - st.lastRenew >= T.renew) await renew(dealId, R);
      if (await yieldToOlder(dealId, v, ob, R)) return;
      // a round no member that holds its documents can work, for a lapse, is abandoned
      if (!ownersIn(dealId, R, ob).length) {
        st.noOwnerSince ??= nowMs();
        if (nowMs() - st.noOwnerSince >= T.lapse) {
          await say(dealId, { abandoned: { round: R.def.id } });
          stopWatch(dealId, R.def.id);
        }
        return;
      }
      st.noOwnerSince = undefined;
      if (await finishIfDone(dealId, v, R, false)) return;
      if (st.running || (st.nextTry && nowMs() < st.nextTry) || (!touch && outTooLong())) return;
      if (myWork(dealId, v, R, ob).todo.length) void runShare(dealId, st, R.def.kind);
    } catch (error) { noted(error, 'a round check'); /* the next tick tries again */ }
    finally { st.ticking = false; }
  }
  /**
   * The round is finished when every piece is done. Whoever sees that first reads the log again and writes `done`
   * (and `full` when everything was checked), and hears the responses if the round raised findings. Two PCs may both
   * write it; both say the same. True when the round has ended.
   */
  async function finishIfDone(dealId: string, v: View, R: RoundState, foreground: boolean): Promise<boolean> {
    if (R.end) return true; if (undone(R, factsOf(v, R)).length) return false;
    const v2 = view(await lines(dealId)); const R2 = v2.rounds.get(R.def.id); if (!R2 || R2.end) return true;
    const facts = factsOf(v2, R2); if (undone(R2, facts).length) return false;
    const x = checkedRecords(await settled(() => open(dealId, R2, foreground)));
    const t = tally(dealId, R2, facts);
    // a recheck of chosen items covers no documents: its `done` line leaves them out (#1739)
    const covered = R2.def.kind === 'items' ? {} : { docs: R2.def.docList };
    await say(dealId, {
      done: { items: x.list.map((it) => it.id), ...covered, round: R2.def.id, unchecked: t.unchecked },
    });
    // a folder in the data room that no PC could open has never been read: a check is not of everything while there is one
    const firstFull: FullCheck | undefined = !x.everChecked && x.list.length && !x.unsettled().length
      ? { mode: 'first', items: x.list.length, findings: x.findings.length } : undefined;
    const full: FullCheck | undefined = o.docs.unread?.(dealId).length ? undefined
      : R2.def.kind === 'items' ? undefined
      : R2.def.kind === 'first' ? firstFull
      : t.unchecked.items || t.unchecked.findings ? undefined
      : R2.def.kind === 'rest' ? completes(dealId, v2, R2)
      : { mode: R2.def.kind, items: t.items, findings: t.findings, ...(t.sample ? { sample: t.sample } : {}) };
    const at = finishedAt(v2, R2); if (full) await say(dealId, { full: { ...full, round: R2.def.id, ...(at ? { done: at } : {}) } });
    // a finding raised now may already be answered by a response given earlier; a recheck of chosen items hears
    // about the findings it raised only (#1739)
    const raisedIds = t.raised.map((p) => findingIdFor(dealId, R2.def.docs, itemOf(p)));
    if (t.raised.length && R2.def.kind === 'items') {
      later(() => entries.responsesAbout({ dealId, findings: raisedIds }));
    } else if (t.raised.length) later(() => entries.responses(dealId));
    // a recheck of chosen items reads no outside advisor's report: only a finding it raised is answered above
    // every issue an outside advisor raises is a finding
    if (R2.def.kind !== 'items') reportsSoon(dealId);
    return true;
  }
  /**
   * A check of what was left out that left nothing out completes the check it followed: together they checked
   * everything, as long as the documents are the same, so the date moves as it would have then, with that check's
   * counts and spot check.
   */
  function completes(dealId: string, v: View, R: RoundState): FullCheck | undefined {
    let S: RoundState | undefined = R; for (let i = 0; S?.def.kind === 'rest' && i < 50; i++) S = S.def.of ? v.rounds.get(S.def.of) : undefined;
    if (!S || !coversEverything(S.def.kind) || S.def.docs !== R.def.docs) return undefined;
    const t = tally(dealId, S, factsOf(v, S)); return { mode: S.def.kind, items: t.items, findings: t.findings, ...(t.sample ? { sample: t.sample } : {}) };
  }
  /** what a round came to, from its lines */
  function tally(dealId: string, R: RoundState, facts: Map<string, PieceFacts>) {
    const items = R.pieces.filter(isItem); const fs = R.pieces.filter((p) => !isItem(p)); let size = 0, overturned = 0, unread = 0;
    for (const p of items) {
      const s = facts.get(p.key)?.sample?.sample;
      // an open gap is rechecked outside the spot check, so it is not counted in it
      if (!s || s.before === 'gap') continue;
      size++;
      if (!s.after || s.after === 'unsettled') unread++; else if (s.after !== s.before) overturned++;
    }
    if (R.def.kind === 'quick') for (const p of fs) { const x = facts.get(p.key); if (x?.fast?.stands !== true || !x.standard) continue; size++; if (x.standard.stands === null) unread++; else if (x.standard.marked) overturned++; }
    const raised = items.filter((p) => { const l = facts.get(p.key)?.result; return l?.result === 'finding' && l.finding === findingIdFor(dealId, R.def.docs, itemOf(p)); });
    return {
      items: items.length, findings: fs.length, raised,
      unchecked: { items: items.filter((p) => facts.get(p.key)?.result?.result === 'unsettled').length, findings: fs.filter((p) => facts.get(p.key)?.standard?.stands === null).length },
      marks: (R.def.marked ?? []).length + fs.filter((p) => facts.get(p.key)?.standard?.marked).length,
      sample: R.def.kind === 'quick' ? { size: size - unread, overturned } : null,
    };
  }
  /**
   * The latest check (quick, deep, or of what was left out) that got to the end, and what it left out that is still
   * not settled: its items whose latest outcome is unsettled, and its findings no model gave a usable answer on. Read
   * from the lines alone, so it costs no model call.
   */
  function leftOf(v: View, latest: Map<string, CheckLine>) {
    // a recheck of chosen items is never the latest check of the deal (#1739)
    const checks = (r: RoundState) => r.def.kind !== 'first' && r.def.kind !== 'items' && r.end?.kind === 'done';
    const L = [...v.rounds.values()].filter(checks).sort((a, b) => b.n - a.n)[0]; if (!L) return null;
    const facts = factsOf(v, L);
    return { round: L, items: L.pieces.filter((p) => isItem(p) && latest.get(itemOf(p))?.result === 'unsettled'), findings: L.pieces.filter((p) => !isItem(p) && facts.get(p.key)?.standard?.stands === null) };
  }
  /** every item the checklist holds, as `progress` counts them: the whole list, whatever the round went over */
  async function checklistSize(dealId: string, all: CheckLine[]): Promise<number> {
    const { latest, done } = await outcomes(dealId, all);
    return (await shownItems(dealId, latest, done)).length;
  }
  /** What a person who asked is told when the round has ended. */
  async function summaryOf(dealId: string, v: View, R: RoundState): Promise<CheckSummary> {
    // two PCs may both write `full` for a round: the one that counts is the same on every PC, as for any line written twice
    const t = tally(dealId, R, factsOf(v, R));
    const full = (v.lines as CheckLine[]).filter((l) => l.full && l.full.round === R.def.id)
      .reduce<CheckLine | undefined>((a, l) => (!a || (l.pc ?? '') < (a.pc ?? '') ? l : a), undefined);
    const kind = R.def.kind === 'deep' ? 'deep' : 'quick';
    const unread = full ? [] : o.docs.unread?.(dealId) ?? [];                      // what kept it from being complete, when that was a closed folder
    const sampleArg = t.sample ? { sample: t.sample } : {};
    return {
      at: full ? full.full?.done ?? full.at : null,
      checklistItems: await checklistSize(dealId, v.lines as CheckLine[]),
      itemsInRound: t.items,
      findingsInRound: t.findings,
      toReassess: t.marks,
      newFindings: t.raised.length,
      sample: t.sample,
      offerDeep: !!deeper({ mode: kind, items: t.items, findings: t.findings, ...sampleArg }),
      unchecked: t.unchecked,
      ...(unread.length ? { unread } : {}),
    };
  }
  /** after a round ends: documents this PC has that the round did not cover get a first pass of their own; a check someone wanted whose PC has gone is started */
  function afterEnd(dealId: string, v: View, R: RoundState, ob: Observer) {
    // a round another PC ended for an older one: a first pass here goes on in the older round, as after its own yield
    if (R.end?.kind === 'abandoned' && R.end.to) noteYielded(dealId, R);
    if (R.end?.kind === 'done' && o.docs.records(dealId).some((r) => !R.def.docList.includes(r.docId))) later(() => entries.firstPass(dealId));
    for (const w of v.wanted) if (w.by !== me && !ob.live(w.by, T.lapse) && !met(v, w)) { later(() => request(dealId, w.kind === 'deep' || w.kind === 'rest' ? w.kind : 'quick')); break; }
  }
  function noteYielded(dealId: string, R: RoundState) {
    if (yielded.has(R.def.id)) return;                     // this PC's own yield has done this
    yielded.add(R.def.id);
    if (R.def.kind === 'first' && !passing.has(dealId)) later(() => entries.firstPass(dealId));
  }
  /** a `wanted` is met by a round of a kind that serves it, started after it was written */
  const met = (v: View, w: View['wanted'][number]) => [...v.rounds.values()].some((r) => r.n > w.n && serves(r.def.kind, w.kind));
  /**
   * An open round of the same kind, or a lower-id opening of it, that appeared while a check was preparing: the one it
   * joins instead of planning its own. Nothing is combined: this check has written no round yet.
   */
  const rivalOf = (dealId: string, v: View, ob: Observer, kind: RoundKind, id: string, known: Set<string>) => {
    // a recheck of chosen items is never the same work as another: the items differ (#1739)
    if (kind === 'items') return undefined;
    for (const R of openRounds(v)) if (R.def.kind === kind && liveIn(dealId, R, ob).length) return R.def.id;
    for (const [oid, op] of v.openings) if (!op.ended && !v.rounds.has(oid) && op.kind === kind && oid < id && op.by !== me && ob.live(op.by, T.lapse)) return oid;
    // one opened by another PC at the same time as this one that has already ended, by its round line or its `done`:
    // it did what this one is preparing to do
    for (const [oid, op] of v.openings) {
      const ended = v.rounds.has(oid) || v.lines.some((l) => l.done?.opening === oid);
      if (!known.has(oid) && op.kind === kind && oid < id && op.by !== me && ended) return oid;
    }
    return undefined;
  };
  const { yielded, passing, yieldToOlder } = roundYield({
    me, lapse: T.lapse, liveIn, say,
    stopWatch: (dealId, roundId) => {
      const st = mine.get(dealId);
      if (st?.round === roundId) yieldedFrom.set(dealId, st);
      stopWatch(dealId, roundId);
    },
    stillIn: (dealId, roundId) => mine.get(dealId)?.round === roundId,
    firstPassLater: (dealId) => later(() => entries.firstPass(dealId)),
  });
  /** the deal's open round: the one this PC is in, else the oldest, so a PC never moves between open rounds (#2009) */
  function ownOpenRound(dealId: string, v: View) {
    const open = openRounds(v).filter((r) => !r.end);
    return open.find((r) => r.def.id === mine.get(dealId)?.round) ?? open[0];
  }
  /** Arrivals named during screening, and targets the agent must look at when screening could not answer. */
  async function affectedPieces(dealId: string, x: Ctx, marked: string[]) {
    const settledItems = x.list.filter((it) => !x.hasFinding(it) && x.why(it) !== 'new' && !!x.latest.get(it.id));
    const open = x.findings.filter((f) => !marked.includes(f.id));
    const everyFinding = [...open, ...x.closed];
    const hit = await affects(dealId, x.fresh, everyFinding, settledItems);
    const unsaidItems = settledItems.filter((it) => hit.unsaid.has(it.id));
    const seenItems = [...hit.items.keys()].map((id) => settledItems.find((it) => it.id === id)!);
    const named = [...hit.findings].map(([id, also]) => ({ f: everyFinding.find((f) => f.id === id)!, also }));
    const unsaid = open.filter((f) => hit.unsaid.has(f.id) && !hit.findings.has(f.id))
      .map((f) => ({ f, also: [] }));
    return { items: hit.items, revisit: [...seenItems, ...unsaidItems], look: [...named, ...unsaid] };
  }
  /** the refusal when a check has no piece to run; a recheck names the chosen items instead (#1739) */
  const nothingToCheckMessage = (kind: string): string => kind === 'items'
    ? 'The chosen items have nothing left to check again'
    : 'There is nothing to check yet: this deal has no checklist items and no open findings';
  /** why chosen items cannot be rechecked, or undefined when each is on the checklist (#1739) */
  const unchosen = (x: Ctx, chosen: string[]): string | undefined => {
    if (!chosen.length) return 'Name at least one checklist item to check again';
    const missing = chosen.filter((id) => !x.list.some((it) => it.id === id));
    if (missing.length) return `Not on this deal's checklist, or turned off: ${missing.join(', ')}`;
    // an item whose finding a person deleted has nothing to read: no round is opened for it
    const pieces = chosenPieces(x, chosen, (it) => ({ key: `item:${it.id}`, text: it.text }));
    return pieces.length ? undefined : 'The chosen items have nothing left to check again';
  };
  /**
   * The pieces of a recheck of chosen items, the deep check's own: the item at the full check, and, for an item whose
   * finding a person now owns, that finding checked by the standard model, as the deep check does (#1739).
   */
  function chosenPieces(x: Ctx, chosen: string[], item: (it: ChecklistItem) => Piece): Piece[] {
    const named = chosen.flatMap((id) => x.list.filter((it) => it.id === id));
    const owned = (it: ChecklistItem) => x.owned(it);
    const findingOf = (it: ChecklistItem) => `finding:${x.latest.get(it.id)!.finding}`;
    const raised = new Set([...x.findings, ...x.closed].map((f) => `finding:${f.id}`));
    const pieceOf = (it: ChecklistItem): Piece[] => {
      if (!owned(it)) return [item(it)];
      return raised.has(findingOf(it)) ? [{ key: findingOf(it) }] : [];
    };
    return [...new Set(named)].flatMap(pieceOf);
  }
  /** what a round of `kind` would work, from how things stand now; the marks that need no model are made here */
  async function prepare(
    dealId: string, kind: RoundKind, x: Ctx, marked: string[], chosen?: string[],
  ): Promise<Piece[]> {
    const item = (it: ChecklistItem, stage: Piece['stage'], reason: string): Piece => ({ key: `item:${it.id}`, text: it.text, reason, stage });
    // a recheck of chosen items touches nothing else: no fee owed, no finding marked for a reworded item (#1739)
    if (kind === 'items') return chosenPieces(x, chosen ?? [], (it) => item(it, 'check', 'recheck'));
    await payOwed(dealId, marked); await markReworded(x, marked);
    if (kind === 'first') {
      if (!x.recs.length || (!x.list.length && !x.findings.length)) return [];
      const must = x.list.filter((it) => x.why(it) === 'new'); let revisit: ChecklistItem[] = []; let look: { f: Raised; also: DocRecord[] }[] = [];
      let namedItems = new Map<string, DocRecord[]>();
      if (x.first) revisit = x.list.filter(x.stale);                                                      // an earlier run stopped part-way, and the documents have changed since
      else {
        // a finding whose document has gone: no model is needed to see that
        for (const f of x.findings) if (f.sources.some((src) => src.docId && !x.current.has(src.docId)) && await mark(f.id, 'A document it cites is no longer in the data room')) marked.push(f.id);
        revisit = x.list.filter((it) => x.why(it) === 'gone');
        if (x.fresh.length) {
          const affected = await affectedPieces(dealId, x, marked);
          namedItems = affected.items;
          revisit = [...new Set([...revisit, ...affected.revisit])];
          look = affected.look;
        }
      }
      const touched = revisit.filter((it) => !must.includes(it));
      return [
        ...must.map((it) => item(it, 'glance', x.why(it) ?? 'new')),
        ...touched.map((it) => {
          const piece = item(it, 'glance', x.why(it) ?? 'touched');
          const also = namedItems.get(it.id)?.map((record) => record.docId);
          return also?.length ? { ...piece, also } : piece;
        }),
        ...look.map(({ f, also }) => ({ key: `finding:${f.id}`, also: also.map((r) => r.docId) })),
      ];
    }
    if (kind === 'rest') {
      // only what the latest check left out, and only while the documents are the ones it checked
      const lo = leftOf(view(await lines(dealId)), x.latest); if (!lo || lo.round.def.docs !== docsHash(x.here)) return [];
      const open = new Set([...x.findings, ...x.closed].map((f) => f.id));
      return [
        ...lo.items.flatMap((piece) => {
          const it = x.list.find((candidate) => candidate.id === itemOf(piece));
          if (!it || x.owned(it)) return [];
          const next = item(it, 'glance', 'left out');
          return [piece.also ? { ...next, also: piece.also } : next];
        }),
        ...lo.findings.filter((p) => open.has(findingOf(p))).map((p) => ({ key: p.key })),
      ];
    }
    const items = x.list.filter((it) => !x.owned(it)); const findings = [...x.findings, ...x.closed].map((f) => ({ key: `finding:${f.id}` }));   // closed findings are checked too
    if (kind === 'deep') return [...items.map((it) => item(it, 'check', 'deep')), ...findings];
    // every item starts at the fast look; what it has no usable record for is looked for by the agent (#1553)
    return [...items.map((it) => item(it, 'glance', x.latest.get(it.id) ? 'settled' : 'unsettled')), ...findings];
  }
  /** the size of the sample a round starts with, written into its plan so every PC draws the same (#1553) */
  const sampleSetting = () => ({
    percent: o.samplePercent ?? control.limits.samplePercent,
    least: o.sampleLeast ?? control.limits.sampleLeast,
  });
  /**
   * Start a round: `opening`, the preparation, then the round line. A round of the same kind that another PC opened
   * meanwhile with a lower id is joined instead (`yielded`); with nothing to work and no mark made, the opening ends
   * with today's `done` line, so the arrivals are recorded and a PC waiting on it goes on at once (`empty`).
   */
  async function begin(
    dealId: string, kind: RoundKind, given?: { x: Ctx; n: number }, chosen?: string[],
  ): Promise<{ round?: string; yielded?: string; empty?: true; mine?: boolean; busy?: true }> {
    // taking its turn in the lane, it looks once more: a round or an opening that appeared meanwhile is for the caller to join or wait on
    // the openings this PC had seen when it began: any other was opened at the same time as its own
    let known: Set<string>;
    {
      const { v, ob } = await look(dealId);
      await buryDead(dealId, v, ob);
      if (openRounds(v).some((r) => !r.end) || liveOpening(v)) return { busy: true };
      known = new Set(v.openings.keys());
    }
    if (given && (seen.get(dealId) ?? 0) !== given.n) given = undefined;          // the state read earlier is used only if nothing has been written since
    // a first pass with nothing to do (no document has arrived, no item is new or touched, nothing is owed) writes nothing at all
    if (kind === 'first') {
      const c0 = given ? ok(given.x) : await open(dealId); if (c0.ok) { const x = c0.value; given = { x, n: seen.get(dealId) ?? 0 };
        const quiet = !x.fresh.length && !x.list.some((it) => { const w = x.why(it); return w === 'new' || w === 'gone'; }) && !(x.first && x.list.some(x.stale)) && !x.reworded().length && !x.findings.some((f) => f.sources.some((src) => src.docId && !x.current.has(src.docId))) && !owedOf(await lines(dealId)).length;
        if (quiet) return { empty: true }; } }
    if (halted()) throw STALE;
    const id = `r_${ulid()}_${me}`; preparing.add(id);                 // with this PC's id, so two PCs never open rounds of the same id
    await say(dealId, { opening: { id, kind, by: me, ...whoAmI() } });
    const renewOpening = () => void say(dealId, { opening: { id, kind, by: me, ...whoAmI() } })
      .catch((error) => noted(error, 'renewing an opening'));
    const timer = setInterval(renewOpening, T.renew);
    (timer as { unref?: () => void }).unref?.();
    try {
      const c = given ? ok(given.x) : await open(dealId);
      if (!c.ok) {
        const code = c.error.kind === 'unreachable' ? 'unreachable' : undefined;
        throw Object.assign(resultError(c.error), { code, kind: c.error.kind });
      }
      const x = c.value; const marked: string[] = [];
      const pieces = await prepare(dealId, kind, x, marked, chosen);
      const { v, ob } = await look(dealId);
      // An opening can outlive close while its model call is in flight (#1609).
      if (halted()) throw STALE;
      const rival = rivalOf(dealId, v, ob, kind, id, known);
      if (rival) {
        await say(dealId, { abandoned: { round: id } });
        return { yielded: rival, mine: pieces.length > 0 };
      }
      if (!pieces.length && !marked.length) {
        // a recheck of chosen items covers no documents: it leaves them out of its `done` line (#1739)
        const covered = kind === 'items' ? {} : { docs: x.here };
        await say(dealId, { done: { items: x.list.map((it) => it.id), ...covered, opening: id } });
        return { empty: true };
      }
      const of = kind === 'rest' ? leftOf(v, x.latest)?.round.def.id : undefined;
      const def: RoundDef = {
        id,
        kind,
        by: me,
        ...whoAmI(),
        docs: docsHash(x.here),
        docList: x.here,
        block: batch,
        pieces,
        sample: sampleSetting(),
        ...(marked.length ? { marked } : {}),
        ...(of ? { of } : {}),
      };
      await say(dealId, { plan: def });
      // #2009: stopped meanwhile, nobody is in this round yet: write it off (the catch below) rather than leave it open
      if (stoppedNow()) throw stopCut(undefined, currentStopSignal()?.reason);
      // a member at once, so no PC (this one included) takes the round for one nobody is in
      const made = (await look(dealId)).v.rounds.get(id);
      if (made) await join(dealId, made, ownership.ownerStop());
      return { round: id };
    } catch (e) {
      await say(dealId, { abandoned: { round: id } })
        .catch((error) => noted(error, `writing off a round that could not begin (round ${id})`));
      throw e;
    }
    finally { clearInterval(timer); preparing.delete(id); }
  }
  /** the result of a first pass, from the log as it stands: what this call wrote (lines after `since`), and the gaps and unsettled items as they are */
  async function passResult(dealId: string, R: RoundState | undefined, elsewhere?: string, since = 0) {
    const all = await lines(dealId);
    const { latest, done } = await outcomes(dealId, all);
    const ids = new Set(R ? [R.def.id] : []);
    const ours = all.filter((l) => (l.n ?? 0) > since && l.pc === me);
    const written = [...new Set(ours.flatMap((l) => (l.item && l.result === 'finding' && l.finding && l.round && ids.has(l.round) && l.finding === findingIdFor(dealId, R!.def.docs, l.item) ? [l.finding] : [])))];
    const marked = [...new Set([...ours.flatMap((l) => (l.plan && ids.has(l.plan.id) ? l.plan.marked ?? [] : [])), ...ours.flatMap((l) => (l.verified && ids.has(l.verified.round) ? l.verified.findings.filter((x) => x.marked).map((x) => x.finding) : []))])];
    const list = done ?? [...latest.keys()];
    return ok({ written, gaps: gapsOf(latest, done), unsettled: list.filter((id) => latest.get(id)?.result === 'unsettled'), marked, ...(elsewhere ? { elsewhere } : {}) });
  }
  /** what an earlier round of the same first-pass call wrote */
  type Earlier = { written: string[]; marked: string[]; elsewhere?: string };
  type PassResult = Awaited<ReturnType<typeof passResult>>;
  /** keeps what a round joined and finished in a first-pass call wrote, for the pass that follows */
  function keepEarlier(earlier: Earlier, outcome: PassResult, elsewhere: string | undefined) {
    if (!outcome.ok) return;
    earlier.written.push(...outcome.value.written);
    earlier.marked.push(...outcome.value.marked);
    earlier.elsewhere ??= elsewhere;
  }
  /** a first pass's result with what an earlier round of the same call wrote added to it */
  function withEarlier(outcome: PassResult, earlier: Earlier): PassResult {
    if (!outcome.ok) return outcome;
    const written = [...new Set([...earlier.written, ...outcome.value.written])];
    const marked = [...new Set([...earlier.marked, ...outcome.value.marked])];
    return ok({ ...outcome.value, written, marked });
  }
  /** whether a round this PC joined is done while this PC holds documents it did not cover */
  async function doneShort(dealId: string, R: RoundState) {
    const more = o.docs.records(dealId).some((r) => !R.def.docList.includes(r.docId));
    if (!more) return false;
    const { v } = await look(dealId);
    return v.rounds.get(R.def.id)?.end?.kind === 'done';
  }
  /**
   * Check new checklist items and follow document changes through to settled items and findings.
   * A document that cannot be read leaves its item unsettled. A finding is only marked for reassessment.
   * A failed round can resume without repeating the checklist items it already settled.
   */
  async function pass(dealId: string) {
    indexed.add(dealId);
    passing.add(dealId);
    return logged('firstPass', dealId, async () => {
      const c0 = await open(dealId); if (!c0.ok) return c0; const n0 = seen.get(dealId) ?? 0; if (!c0.value.recs.length || (!c0.value.list.length && !c0.value.findings.length)) return ok({ written: [] as string[], gaps: [] as { title: string }[], unsettled: [] as string[], marked: [] as string[] });
      let first = true;                                                          // the state read at the start is used to prepare, unless the pass has had to wait
      await lines(dealId); const since = seen.get(dealId) ?? 0;                    // this call's lines come after this
      // what a round joined and finished in this call wrote, added to the result of the pass that follows it
      const before: Earlier = { written: [], marked: [] };
      const result = async (R: RoundState | undefined, elsewhere?: string) => {
        const outcome = await passResult(dealId, R, elsewhere ?? before.elsewhere, since);
        return withEarlier(outcome, before);
      };
      return withCheckContext(dealId, c0.value, async () => { for (;;) {
        if (halted()) return refusedClosing();
        // A round nobody else is working is taken over, whoever started it, when this PC holds its documents: the same
        // rule as the look over deals (`holds`), so a round this PC took over in the background, or is running
        // itself, is not written off here
        const resume = (R: RoundState) => holds(dealId, R);
        const { v, ob } = await look(dealId); await buryDead(dealId, v, ob, resume);
        let R: RoundState | undefined = ownOpenRound(dealId, v);
        if (R && !liveIn(dealId, R, ob).some((pc) => pc !== me) && !resume(R)) {
          await say(dealId, { abandoned: { round: R.def.id } });
          stopWatch(dealId, R.def.id);
          R = undefined;
        }
        // a recheck of chosen items is no first pass: the first pass goes on once it ends (#1739)
        if (R?.def.kind === 'items') { await sleep(poll); continue; }
        if (R) {
          await join(dealId, R);
          const mineNow = o.docs.records(dealId).map((r) => r.docId); if (mineNow.some((id) => !R.def.docList.includes(id))) await say(dealId, { due: { round: R.def.id, by: me, docs: docsHash(mineNow) } });
          const refused = await shareOrRefuse(dealId, R.def.id);
          if (followedShare(R.def.id, refused)) continue;
          if (refused) return refused;
          const elsewhere = R.def.by !== me ? R.def.label ?? 'another PC' : undefined;
          if (await doneShort(dealId, R)) {
            keepEarlier(before, await passResult(dealId, R, elsewhere, since), elsewhere);
            continue;                                    // and a first pass over the documents it did not cover
          }
          return result(R, elsewhere);
        }
        if (liveOpening(v)) { await sleep(poll); continue; }
        let b: Awaited<ReturnType<typeof begin>>;
        try {
          // `first` is spent when the lane runs this, not before: the lane may wait its turn
          const firstGiven = () => (first ? (first = false, { x: c0.value, n: n0 }) : undefined);
          b = await inLane(dealId, async () => begin(dealId, 'first', firstGiven()));
        } catch (e) {
          return failure(e, 'The first pass could not finish: the checklist results could not be saved');
        }
        if (b.empty) return result(undefined);
        if (b.yielded || b.busy) continue;
        const R2 = (await look(dealId)).v.rounds.get(b.round!)!;
        const refused = await shareOrRefuse(dealId, R2.def.id);
        if (followedShare(R2.def.id, refused)) continue;
        if (refused) return refused;
        return result(R2);
      } });
    }).finally(() => passing.delete(dealId));
  }
  /**
   * Loose ends on the deals this PC has, while the app is open: a checklist round that every PC in it has left or
   * gone quiet on (for a lapse, by this PC's clock), and an opening whose PC has gone quiet. This PC takes such a round
   * over and finishes it, whoever started it, when it holds every document the round was set up on (it may hold more),
   * once it has indexed the deal; when it does not hold them (`holds`), the round is written off, and a first pass is
   * started afresh, which skips whatever is already settled. A check of everything nobody is waiting for any more is
   * not started again. Reading the log costs no model call; a PC with nothing to pick up does nothing else.
   */
  let looking = false;
  /** deals this PC has indexed: a first pass runs once a deal's folders are indexed, so these are the deals it has run for */
  const indexed = new Set<string>();
  /** the rounds this PC left when their commands were stopped: the watcher never takes them up again (#2009) */
  const leftHere = new Set<string>();
  async function looseEnds() {
    if (looking || outTooLong() || halted()) return;
    looking = true;
    try {
      for (const dealId of await dealIds()) {
        // once a run of the app, each deal's reports are swept
        if (!o.docs.indexing?.(dealId) && o.docs.records(dealId).length) reportSweeps.once(dealId);
        if (mine.has(dealId)) continue;                                            // in a round already: its own watcher looks after it
        const { v, ob } = await look(dealId);
        const ready = indexed.has(dealId) && !o.docs.indexing?.(dealId);              // not while indexing: the documents may be known, but not yet searchable here
        for (const R of openRounds(v)) {
          if (liveIn(dealId, R, ob).length) continue;                              // someone is on it
          if (leftHere.has(R.def.id)) continue;            // this PC left it: only a command joins it again (#2009)
          if (holds(dealId, R) && !ready) continue;      // taken over once this PC has indexed the deal
          // any PC with the deal finishes it, when it holds every document the round was set up on: what it has besides
          // is noted as `due`, as for a PC that joins part-way, and a first pass follows it once the round is done (`afterEnd`)
          if (holds(dealId, R)) {
            const here = o.docs.records(dealId).map((r) => r.docId); await join(dealId, R); const more = here.some((id) => !R.def.docList.includes(id));
            if (more) await say(dealId, { due: { round: R.def.id, by: me, docs: docsHash(here) } });
            const st = mine.get(dealId); if (st) void runShare(dealId, st, R.def.kind);
            break;
          }
          await say(dealId, { abandoned: { round: R.def.id } }); if (R.def.kind === 'first') later(() => entries.firstPass(dealId));
        }
        for (const [id, op] of v.openings) if (!op.ended && !v.rounds.has(id) && op.by !== me && !ob.live(op.by, T.lapse)) { await say(dealId, { abandoned: { round: id } }); if (op.kind === 'first') later(() => entries.firstPass(dealId)); }
      }
    } catch (error) { noted(error, 'looking at the rounds'); /* looked at again next time */ }
    finally { looking = false; }
  }
  let watchAll: ReturnType<typeof setInterval> | null = null;
  /** a note, kept on this PC, of a request that ended while it was out of touch: how it ended is told once back in touch */
  const noteName = (dealId: string) => `ended-${dealId}.json`;
  const waitingOn = new Map<string, Someone>();                                  // deals where this PC's check waits behind another PC's round: who is running it
  const notes = new Map<string, string>();                                       // where the notes are kept when this PC has no local folder (tests)
  // a recheck of chosen items is not told afterwards: its rows are read with `items` (#1739)
  const keepNote = (dealId: string, n: { round?: string; wanted?: string; kind: RoundKind }) => {
    if (n.kind === 'items') return;
    try {
      if (o.local) o.local.write(noteName(dealId), JSON.stringify(n));
      else notes.set(dealId, JSON.stringify(n));
    } catch (error) { noted(error, 'keeping the note of an ended request'); /* best effort */ }
  };
  /** why a check cannot start (checkRefusal.ts) */
  const refusals: CheckRefusalPort<Ctx> = {
    leftOut: async (dealId, x) => leftOf(view(await lines(dealId)), x.latest),
    unchosen, nothingToCheck: nothingToCheckMessage,
  };
  /** how a check finds its round and works its share (checkRoundJoin.ts) */
  const rounds: CheckRoundPort<Ctx, Mine> = {
    look, buryDead, holds, ownOpenRound, liveOpening, begin,
    join: (dealId, R) => join(dealId, R, ownership.ownerStop()),
    inLane, share, failedShare, say, me, whoAmI, poll, outTooLong,
    track: (work) => { trackBackground(background, () => work); },
    keepNote, endedNow, mineOf: (dealId) => mine.get(dealId)!, waitDone: (dealId) => waitingOn.delete(dealId),
    waitFor: (dealId, by) => waitingOn.set(dealId, someone(by, [whoAmI().who, by.who])),
    messages: { notStarted: NOT_STARTED, couldNot: COULD_NOT, nothingToCheck: nothingToCheckMessage },
  };
  /**
   * A person's check of everything. It joins an open round that serves it; behind a round of another kind it writes
   * `wanted` and waits; otherwise it starts one. Then this PC works its share, and the request waits, outside the lane,
   * for the round to end: `done` gives the summary, `abandoned` says the check could not finish.
   */
  /** how a request's round ended: written off (`stalled`) */
  type CheckMark = { stalled: boolean };
  async function request(
    dealId: string, kind: 'quick' | 'deep' | 'rest' | 'items', items?: string[], restarts = 0,
  ): Promise<Result<CheckSummary>> {
    // #2009: this command owns the rounds it waits on; once it ends, a round left with no owner carries on by itself
    const owner = ownership.ownerStop();
    try {
      return await requestRun(dealId, kind, items, restarts);
    } finally {
      if (owner) ownership.finish(owner);
    }
  }
  async function requestRun(
    dealId: string, kind: 'quick' | 'deep' | 'rest' | 'items', items?: string[], restarts = 0,
  ): Promise<Result<CheckSummary>> {
    const mark = { stalled: false }; const r = await checkOnce(dealId, kind, mark, items);
    // #2009: a stopped request ends with its stop's reason, and is not asked again. A failure the stop did not cause
    // (`stopNotOutage`), even one that lands as it fires, is kept with what was said.
    if (!r.ok && currentStopSignal()?.aborted) return stopNotOutage(r);
    // a round that stalled under a check the person is still waiting on carries on by itself, as the first pass does, rather than
    // ending "could not finish" for the person to press again, by the same rule as the first pass; twice at most, so a check that cannot finish ends
    // it is asked again as it was asked: "the rest" stays the rest, and is refused as usual if the documents have changed since
    if (!r.ok && mark.stalled && restarts < 2) return request(dealId, kind, items, restarts + 1);
    return r;
  }
  /** `mark.stalled` is set when the request ends because its round was written off */
  async function checkOnce(
    dealId: string, kind: 'quick' | 'deep' | 'rest' | 'items', mark: CheckMark, chosen?: string[],
  ): Promise<Result<CheckSummary>> {
    return logged('checkAll', dealId, async () => {
      const c = await open(dealId);
      if (!c.ok) return c;
      const x = c.value;
      const n0 = seen.get(dealId) ?? 0;
      const refused = await refusedCheck(refusals, dealId, kind, x, chosen);
      if (refused) return fail({ kind: 'rejected', message: refused });
      return withCheckContext(dealId, x, async () => {
        const round = await roundFor(rounds, dealId, kind, { x, n: n0 }, chosen);
        if (!round.ok) return round;
        const ended = endedNow();
        if (ended) return ended;
        await workShare(rounds, dealId, round.value);
        return waitEnd(dealId, round.value, kind, mark);
      });
    });
  }
  /** A failed log read uses the rest of the retry window rather than ending the foreground wait (#457). */
  async function waitForRoundRead(dealId: string, id: string, kind: RoundKind) {
    let since: number | undefined;
    let lastCause: string | undefined;
    for (;;) {
      const ended = endedNow();
      if (ended) return ended;
      try {
        return ok(await look(dealId));
      } catch (error) {
        expected(error, PunchlistFolderFault);
        const state = mine.get(dealId);
        const share = state?.round === id ? state : undefined;
        since ??= share?.failingSince ?? nowMs();
        const cause = causeOf(error);
        if (cause !== lastCause && cause !== share?.lastCause) {
          keptFailure('reading a check round while waiting', dealId, error);
        }
        lastCause = cause;
        if (nowMs() - since >= T.giveUp) {
          keepNote(dealId, { round: id, kind });
          return localShareFailure('storage', cause);
        }
      }
      await sleepUnlessStopped(poll, false);
    }
  }

  /** #457: the foreground retry window ended; report the recorded fault, not a generic model outage. */
  function waitingFailure(st: Mine): Result<never> {
    if (st.lastQuota) return fail({ ...st.lastQuota, kind: 'rejected', cause: st.lastCause });
    if (st.lastFault === 'storage' || st.lastFault === 'other') {
      return localShareFailure(st.lastFault, st.lastCause!);
    }
    const refusal = st.signedOut ? signedOut(SIGNED_OUT) : rejected(SERVICE_AWAY);
    return fail(Object.assign(refusal, { cause: st.lastCause }));
  }

  async function waitEnd(
    dealId: string, roundId: string, kind: RoundKind, mark?: CheckMark,
  ): Promise<Result<CheckSummary>> {
    let id = roundId;
    let joined = true;                                       // this command joined its first round before it waited
    for (;;) {
      const read = await waitForRoundRead(dealId, id, kind);
      if (!read.ok) return read;
      const { v, ob } = read.value;
      const R = v.rounds.get(id);
      if (R?.end?.kind === 'done') return ok(await summaryOf(dealId, v, R));
      // a round that ended for an older one: this command follows it there, as its owner, and waits on that round's end
      // (its ids only fall, so following ends; the same as a workflow that continues as a new run)
      if (R?.end?.kind === 'abandoned' && R.end.to) { id = R.end.to; joined = false; continue; }
      if (!R || R.end?.kind === 'abandoned') {
        if (mark) mark.stalled = true;
        return fail({ kind: 'failed', message: COULD_NOT });
      }
      const st = mine.get(dealId);
      if (st?.left && st.round === id) {
        if (!othersIn(dealId, R, ob)) await say(dealId, { abandoned: { round: id } });
        return fail({ kind: 'failed', message: COULD_NOT, ...(st.lastCause ? { cause: st.lastCause } : {}) });
      }
      // The foreground retry window is over. The share carries on by itself and its outcome is told later.
      if (st && st.round === id && awayLong(st)) {
        keepNote(dealId, { round: id, kind });
        return waitingFailure(st);
      }
      if (outTooLong() && othersIn(dealId, R, ob)) { keepNote(dealId, { round: id, kind }); return fail({ kind: 'rejected', message: NOT_SYNCING }); }
      // every command that waits owns the round it waits on, also when another command of this PC joined it first
      if (!joined || !st || st.round !== id) { await join(dealId, R, ownership.ownerStop()); joined = true; }
      await sleepUnlessStopped(poll, false);
    }
  }
  /** How a request that ended out of touch came out, once this PC is back in touch; told once. */
  async function endedNote(dealId: string, all: CheckLine[]): Promise<CheckState['ended']> {
    let n: { round?: string; wanted?: string; kind: RoundKind } | null = null;
    try {
      const t = o.local ? o.local.read(noteName(dealId)) : notes.get(dealId);
      n = t ? JSON.parse(t) : null;
    } catch (error) {
      notedUnless(error, 'reading the note of an ended request', SyntaxError);
    }
    if (!n || !(await inTouch())) return undefined;
    const v = view(all); let id = n.round;
    if (n.wanted) { const w = v.wanted.find((y) => y.id === n!.wanted); const R = w ? [...v.rounds.values()].filter((r) => r.n > w.n && serves(r.def.kind, w.kind)).sort((a, b) => a.n - b.n)[0] : undefined; id = R?.def.id; }
    const forget = () => {
      try {
        if (o.local) o.local.write(noteName(dealId), '');
        else notes.delete(dealId);
      } catch (error) {
        noted(error, 'clearing the note of an ended request');
        // told again next time
      }
    };
    // a check wanted while out of touch that no round has met, with none under way that could still meet it: once back in
    // touch it is started (in place of an older "told it did not start")
    if (n.wanted && !id) {
      if (openRounds(v).some((r) => !r.end) || liveOpening(v)) return undefined;
      forget();
      return n.kind === 'first' || n.kind === 'items' ? undefined : { restart: n.kind };
    }
    let R = id === undefined ? undefined : v.rounds.get(id);
    // ended for an older round: told of that one
    while (R?.end?.kind === 'abandoned' && R.end.to) R = v.rounds.get(R.end.to);
    if (!R?.end) return undefined;
    // the summary is built before the note is cleared: a read that fails leaves the notice to be told on the next poll
    const told = R.end.kind === 'done' ? { summary: await summaryOf(dealId, v, R) } : { failed: COULD_NOT };
    forget();
    return told;
  }
  /** another PC in a round, as the person is told of it: the person at it, that PC's device id, and whether a second PC in the check (this one included) has the same person name */
  type Someone = { who?: string; pc: string; same: boolean };
  const someone = (m: { label?: string; who?: string }, names: (string | undefined)[]): Someone => ({ ...(m.who ? { who: m.who } : {}), pc: m.label ?? 'another PC', same: !!m.who && names.filter((x) => x === m.who).length > 1 });
  async function readCheckStatus(dealId: string): Promise<Result<CheckState>> {
    const read = await checkStatusLog(dealId);
    const { all, checking, cached } = read;
    const status = await checkStatus(dealId, all, cached);
    // An outage defers the end notice. Consume it only after the rest of the status can be returned.
    const ended = cached ? undefined : await endedNote(dealId, all);
    return ok({ ...status, ...whatIsOn(ended, checking) });
  }

  /** The retry status is still useful when the Punchlist folder cannot be read (#457). */
  async function checkStatusLog(dealId: string) {
    try {
      const all = await lines(dealId);
      return { all, checking: await checkingNow(dealId), cached: false };
    } catch (error) {
      const st = mine.get(dealId);
      const cached = readers.get(dealId);
      if (st?.lastFault !== 'storage' || !cached) throw error;
      expected(error, PunchlistFolderFault);
      const all = orderedLines(cached);
      if (!view(all).rounds.has(st.round)) throw error;
      noted(error, 'reading check status from the Punchlist folder');
      return { all, checking: { with: [], quiet: [], ...shareRetryState(st) }, cached: true };
    }
  }

  function currentCheckDocs(dealId: string, cached: boolean): string | undefined {
    try {
      return docsHash(o.docs.records(dealId).map((record) => record.docId));
    } catch (error) {
      if (!cached) throw error;
      expected(error, PunchlistFolderFault);
      noted(error, 'reading current documents for check status');
      // A round's starting inventory is not evidence of what is here now.
      return undefined;
    }
  }

  async function checkStatus(dealId: string, all: CheckLine[], cached: boolean): Promise<CheckState> {
    const { full, latest } = await outcomes(dealId, all);
    const base = { at: full?.at ?? null, offerDeep: deeper(full) };
    const lo = leftOf(view(all), latest);
    if (!lo || (!lo.items.length && !lo.findings.length)) return { ...base, left: null };
    const docs = currentCheckDocs(dealId, cached);
    if (docs === undefined) return base;
    const end = lo.round.end?.kind === 'done' ? lo.round.end.at : '';
    const left = { items: lo.items.length, findings: lo.findings.length, at: end, changed: lo.round.def.docs !== docs };
    return { ...base, left };
  }

  /** #457: a non-service fault must not take on the service's wording while the share retries. */
  function shareWaitingWhy(st: Mine): NonNullable<CheckState['checking']>['why'] {
    const everyMs = T.retryEvery;
    if (st.lastQuota) return { reason: st.lastQuota.reason, message: st.lastQuota.message, everyMs };
    if (st.lastFault === 'storage') return { reason: 'storage', message: STORAGE_AWAY, everyMs };
    if (st.lastFault === 'other') return { reason: 'other', message: st.lastCause!, everyMs };
    return undefined;
  }
  /** what the person is shown while a round runs: who else is in it, who went quiet and since when, and whether this PC is retrying */
  async function checkingNow(dealId: string): Promise<CheckState['checking']> {
    const st = mine.get(dealId); if (!st) return waitingOn.has(dealId) ? { with: [], quiet: [], waitingFor: waitingOn.get(dealId)! } : undefined;
    const { v, ob } = await look(dealId); const R = v.rounds.get(st.round); if (!R || R.end) return undefined;
    const others = [...R.members.entries()].filter(([pc]) => pc !== me && !R.left.has(pc)); const names = [whoAmI().who, ...others.map(([, m]) => m.who)];
    const quiet = others.filter(([pc]) => !ob.live(pc, T.lapse)).map(([pc, m]) => ({ ...someone(m, names), since: new Date(ob.quietSince(pc) ?? nowMs()).toISOString() }));
    return {
      with: others.filter(([pc]) => ob.live(pc, T.lapse)).map(([, m]) => someone(m, names)), quiet,
      ...shareRetryState(st),
    };
  }

  function shareRetryState(st: Mine) {
    const waitingUntil = retryUntil(st);
    const why = shareWaitingWhy(st);
    return {
      ...(st.failingSince !== undefined && st.signedOut ? { signIn: true } : {}),
      ...(waitingUntil ? { retryUntil: waitingUntil } : {}),
      ...(awayLong(st) ? { away: true } : {}),
      ...(why ? { why } : {}),
    };
  }

  // every entry that can ask a model is one run in the usage log
  const dealOf = (a: unknown) => (typeof a === 'string' ? a : (a as { dealId?: string } | null | undefined)?.dealId);
  const asRun = <A, R>(run: string, go: (a: A) => Promise<Result<R>>) => (a: A): Promise<Result<R>> =>
    settled(() => logged(run, dealOf(a), () => go(a)));
  const inTurn = <A, R>(go: (a: A) => Promise<R>) => (a: A): Promise<R> => inLane(dealOf(a) ?? '', () => go(a));
  /** the entries other parts of this file call as the app does: hearing responses is claimed across PCs and takes its turn in the lane */
  const entries = {
    // a first pass is also when a deal's reports are swept, so a deal already checked, or a sweep that never
    // finished, is taken up
    firstPass: async (dealId: string) => {
      const result = await settled(() => withHostStop(o.stopping, () => pass(dealId)));
      if (result.ok) reportsSoon(dealId);
      return result;
    },
    responses: inTurn(claimed('hear', (_d: string) => ok({ heard: [], marked: [] }), asRun('responses', extras.responses))),
    responsesAbout: inTurn(claimed(
      'hear', (_a: { dealId: string; findings: string[] }) => ok({ heard: [], marked: [] }),
      asRun('responses', extras.responsesAbout),
    )),
  };
  return {
    ...service, ...extras,
    // These commands ask models too, but do not use the separate run totals in the usage log.
    addresses: fencedCommand(service.addresses!),
    askedAlready: fencedCommand(service.askedAlready!),
    suggestQuestion: fencedCommand(service.suggestQuestion!),
    reword: fencedCommand(service.reword!),
    matchWorkstreams: fencedCommand(service.matchWorkstreams!),
    readList: fencedCommand(service.readList!),
    phrase: fencedCommand(service.phrase!),
    sameMeaning: fencedCommand(service.sameMeaning!),
    keyInformation: asRun(KEY_INFORMATION, keyInformationReader({
      hasDocuments: (id) => o.docs.records(id).length > 0, models, read, fit: fitConfirmed,
    })),
    answer: asRun('answer', service.answer), draft: asRun('draft', service.draft), reassess: asRun('reassess', service.reassess), dealBrief: asRun('dealBrief', service.dealBrief), memo: asRun('memo', service.memo!), layout: asRun('layout', service.layout!), issuesList: asRun('issuesList', service.issuesList!),
    // the first pass and the check are rounds, shared by the PCs on the deal (see `pass` and `request`); hearing responses is claimed, so no two PCs hear the same responses
    firstPass: entries.firstPass,
    checkAll: (input: Parameters<typeof extras.checkAll>[0]) =>
      settled(() => withHostStop(o.stopping, () => extras.checkAll(input))),
    responses: entries.responses,
    /** wait until nothing this PC started in the background is still running (for tests and an orderly close) */
    async settled() { for (;;) { const run = [...background, ...[...mine.values()].map((m) => m.running).filter(Boolean)]; if (!run.length) return; await Promise.allSettled(run); } },
    /** Start looking out for loose ends on this PC's deals (see `looseEnds`): the shell, and the backend put together for tests, call this once the app is open. */
    watchDeals() { if (!watchAll) { watchAll = setInterval(() => void looseEnds(), T.watch); (watchAll as { unref?: () => void }).unref?.(); } },
    /** stop watching every round, and say so: the others take this PC's pieces at once. Resolves when those lines are written. */
    close(): Promise<void> {
      if (watchAll) { clearInterval(watchAll); watchAll = null; }
      reportSweeps.close();
      closing = true;                          // nothing more from a batch still out, whichever round it counts for
      const said: Promise<unknown>[] = [];
      for (const [dealId, st] of [...mine]) {
        if (st.timer) clearInterval(st.timer);
        mine.delete(dealId);
        said.push(
          say(dealId, { left: { round: st.round, pc: me } }, true)
            .catch((error) => noted(error, 'saying this PC left a round')),
        );
      }
      return Promise.allSettled(said).then(() => undefined);
    },
    /** the runs logged on this PC, and any that could not be written there */
    usageLog: costs.read,
    /** every call made since the app started, by what it was for and which model took it */
    usage: costs.totals,
    /** resolves when the documents of a deal that were waiting to be described have been */
    described, describeSoon,
  };
}
