/**
 * Domain shapes. zod schemas are the single source of truth; the TypeScript
 * types are derived from them. Everything that enters from outside (storage,
 * services, import files) is parsed through these before it touches state.
 *
 * Ids are opaque ULIDs with a kind prefix: d_ q_ f_ doc_ op_. An imported
 * question's id is made from what it is instead (derivedId.ts), in the same
 * shape. A display number (Question.n) is data, never identity.
 */
import { z } from 'zod';
import { control } from '../control';
import { partyIdPart } from './names';
import { foldWhitespace } from './whitespace';
import { CitationAtom } from './citedValue';

const ISO = z.string().min(20); // full ISO 8601 timestamp
const YMD = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealDate, 'not a calendar date');
const YMDorBlank = z.union([z.literal(''), YMD]);

export function isRealDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/** a ULID as an id carries it after its kind prefix: 26 characters of Crockford base32 */
export const ULID = '[0-9A-HJKMNP-TV-Z]{26}';
const id = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_${ULID}$`));
export const DealId = id('d').describe('The id of a deal');
export const QuestionId = id('q').describe('The id of a question');
export const FindingId = id('f').describe('The id of a finding');
export const OpId = id('op').describe('The id of an operation in the history');
export type DealId = z.infer<typeof DealId>;
export type QuestionId = z.infer<typeof QuestionId>;
export type FindingId = z.infer<typeof FindingId>;
export type OpId = z.infer<typeof OpId>;

/** Common envelope fields carried by every stored record. */
const Record = z.object({
  rev: z.number().int().nonnegative().describe('How many times the record has been written'),
  createdAt: ISO.describe('When the record was made, as an ISO 8601 time'),
  updatedAt: ISO.describe('When the record was last written, as an ISO 8601 time'),
});

/**
 * A citation. `loc` is as precise as the backend can honestly be: for PDF and Word documents that is a
 * page ("p. 41") of the PDF rendering the app displays, never a clause or passage; for a spreadsheet it
 * is a sheet and cell ("Revenue!D14"). `quote` is the short passage the backend used to confirm the page;
 * the app stores it untouched and returns it with the citation. `quoteConfirmed` marks an exact match in the
 * checked text.
 * `quoteUnconfirmed` marks a missing quote or a failed match. `quoteUnchecked` marks a quote whose page could not be
 * read, so it was neither matched nor missed. `dealId` is needed only on answers that
 * range across deals, so the page can be fetched from the right one. `reading` marks a page of a blackline: what it
 * shows of a change is the model's reading, to be checked on the page.
 * `draftCitationPrefixLength` counts the non-whitespace characters of a Q&A draft's quoted responses.
 * The draft's own source markers follow that prefix.
 */
export const Source = z.object({
  doc: z.string().min(1).describe('The name of the cited document'),
  loc: z.string().describe('Where in the document: a page such as "p. 41", or a sheet and cell such as "Revenue!D14"'),
  docId: z.string().min(1).describe('The id of the cited document'),
  version: z.string().optional().describe('Which version of the document was cited'),
  quote: z.string().max(32_767).optional().describe('The short passage that confirmed the page'),
  quoteConfirmed: z.literal(true).optional().describe('True when the quote exactly matches the checked text'),
  quoteUnconfirmed: z.literal(true).optional().describe('True when the quote is missing or fails a match'),
  quoteUnchecked: z.literal(true).optional().describe('True when the cited page could not be read to check the quote'),
  dealId: z.string().optional().describe('The deal the document is in, when the answer ranges across deals'),
  reading: z.literal(true).optional().describe('True when the page is a blackline and the text is a reading of it'),
  draftCitationPrefixLength: z.number().int().nonnegative().optional()
    .describe('For a Q&A draft: how many non-space characters of quoted responses come before its own source markers'),
}); // A source's other keys are dropped, including on a record from a newer build.
export type Source = z.infer<typeof Source>;
/** What identifies a cited document: its id. */
export const docKey = (s: { docId: string }): string => s.docId;

export const Folder = z.object({
  path: z.string().min(1).describe('The folder\'s path on the PC'),
  label: z.string().describe('The name shown for the folder'),
  files: z.number().int().nonnegative().describe('How many files the folder holds'),
  size: z.string().describe('The folder\'s size as shown, such as "1.2 GB"'),
  indexed: z.number().int().nonnegative().default(0).describe('How many of its files are indexed'),
  reviewed: z.number().int().nonnegative().default(0).describe('How many of its files have been reviewed'),
});
export type Folder = z.infer<typeof Folder>;

export const UnreadLogRow = z.object({
  row: z.number().int().positive().describe('The row number in the worksheet, counted from one'),
  text: z.string().describe('The question text as written in the worksheet row'),
  cells: z.array(z.object({
    field: z.enum(['status', 'priority', 'response']).describe('The question field the cell belongs to'),
    value: z.string().describe('The value read from the worksheet cell'),
  })).describe('The cells in the row whose values the app could not take in'),
});
export type UnreadLogRow = z.infer<typeof UnreadLogRow>;

/**
 * The deal's Q&A log: one per deal, the consolidated log of every party's questions, and the team's own
 * file, `file` in `folder` on their NAS or drive; the app keeps no copy. `sheet`, `headerRow` and `mapping` say where its
 * table is, and `last` what the last update wrote: its archive copy of the version replaced, and, by question id, each
 * field's value as the app wrote it (`sent`), and the cells taken in from the log (`changed`).
 */
export const QaLog = z.object({
  name: z.string().min(1).describe('The name of the log, as the deal knows it'),
  file: z.string().min(1).describe('The log\'s file name'),
  folder: z.string().min(1).describe('The folder the log\'s file is in'),
  sheet: z.string().describe('The sheet that holds the table'),
  headerRow: z.number().int().positive().describe('The row of the sheet that holds the column headings'),
  headers: z.array(z.object({
    label: z.string().describe('The heading as written in the sheet'),
    column: z.number().int().nonnegative().describe('The column the heading is in, counted from zero'),
  })).describe('The column headings of the table'),
  mapping: z.record(z.string(), z.number().int().nonnegative().nullable())
    .describe('For each field of a question, the column that holds it, or null when no column does'),
  last: z.object({
    version: z.string().describe('The operation ID of the recorded update, which a seen mark is keyed by'),
    stamp: z.string().optional().describe('The hash of the file bytes the last update read or wrote'),
    archive: z.string().describe('The archive copy of the version of the file that the last update replaced'),
    at: z.string().describe('When the last update was written'),
    by: z.string().describe('Who wrote the last update'),
    unread: z.array(UnreadLogRow).optional().describe('Rows with values the last update could not take into the app'),
    wrote: z.object({
      added: z.number().int().nonnegative().describe('Questions added to the workbook'),
      answered: z.number().int().nonnegative().describe('Responses written to the workbook'),
      updated: z.number().int().nonnegative().describe('Existing workbook rows updated'),
      changed: z.number().int().nonnegative().describe('Questions changed in the app'),
    }).optional().describe('Counts of questions changed by the last update'),
    displaced: z.number().int().nonnegative().optional()
      .describe('Questions whose app values were kept aside when the log won'),

    sent: z.record(z.string(), z.record(z.string(), z.string()))
      .describe('By question id and field, the value as the app wrote it'),
    /** cells changed in the log that the app took in, by question id and field: what the app held before (the "was" a person is shown) */
    changed: z.record(z.string(), z.record(z.string(), z.string())).default({})
      .describe('By question id and field, what the app held before a cell it took in from the log'),
  }).optional().describe('What the last update to the log\'s file wrote'),
});
export type QaLog = z.infer<typeof QaLog>;

/** The firm's workstreams, from the control file (firm.workstreams). A record may carry another (an imported log keeps
 * the other side's own categories, and a name the firm takes off its list stays on the records that have it). Lists show
 * them A to Z through the ordering helpers in src/domain/order.ts. */
export const WORKSTREAMS: readonly string[] = control.firm.workstreams;

export const DealGroup = z.enum(['live', 'monitor', 'pitch', 'closed']);
const DealStage = z.enum(['indexing', 'ready']);

export const DealMemory = z.array(z.object({
  topic: z.string().min(1).describe('The memory topic name'),
  text: z.string().describe('The full topic text'),
}));

/**
 * Deal, Question, Finding and Tombstone keep fields this build does not know (`loose`): a newer build on another PC may
 * have added some, and this build writes them back as they were whenever it changes the record.
 */
export const Deal = Record.extend({
  id: DealId,
  name: z.string().min(1),
  counterparty: z.string().default(''),
  target: z.string().default(''),
  memory: DealMemory.default([]),
  keyInfoAt: z.union([ISO, z.literal('')]).default(''),
  keyInfoError: z.string().default(''),
  /** the kind of financing, in the firm's own words; with the sector it says which checklists apply */
  product: z.string().default(''),
  sector: z.string().default(''),
  /** what is built or operated (the technology); with the structure (`product`) and the sector it says which checklists apply */
  technology: z.string().default(''),
  milestone: z.string().default(''), // e.g. "FC Dec 12"
  group: DealGroup.default('live'),
  stage: DealStage.default('indexing'),
  folders: z.array(Folder).default([]),
  /**
   * folders a person took off the deal: kept with their counts, so removed folders can be listed and
   * Restore brings it back without indexing it again. `at` is where it stood among the deal's folders, removed ones counted.
   */
  removed: z.array(Folder.extend({ at: z.number().int().nonnegative() })).default([]),
  log: z.array(z.string()).default([]),
  /** the counterparties' Q&A logs, by name */
  qaLogs: z.array(QaLog).default([]),
}).loose();
export type Deal = z.infer<typeof Deal>;

/**
 * One person's place on one deal: a deal shows for the people who created it or added it (decisions: Storage). Each
 * person has a record of their own per deal, so two people adding the same deal never make two versions of one record.
 * `person` is the name the app knows the person by; `on` is false once it is taken back with Undo.
 */
export const Member = Record.extend({
  id: z.string().regex(/^m_d_[0-9A-HJKMNP-TV-Z]{26}_.+$/),
  dealId: DealId,
  person: z.string().min(1),
  on: z.boolean(),
}).loose();
export type Member = z.infer<typeof Member>;
/** the id of a person's record on a deal: the deal and the person's name, so every PC names it the same way */
export const memberId = (dealId: string, person: string): string =>
  `m_${dealId}_${encodeURIComponent(partyIdPart(person))}`;
/** The person's own record on a new deal, written with the deal itself (CreateDeal, and a deal's recovered copy). */
export const firstMember = (dealId: string, person: string, at: string): Member => ({ id: memberId(dealId, person), rev: 0, createdAt: at, updatedAt: at, dealId, person, on: true });
/**
 * Where a person's files attached on Home are kept: with their own conversations, in no deal. The documents
 * service keeps them as it keeps a deal's attachments, under this id in place of a deal's; every PC names it the same way.
 * Letters, digits and _ only, since it is part of file names.
 */
export function ownFilesId(person: string): string {
  const name = partyIdPart(person);
  // Two 32-bit FNV-1a runs with different seeds give a 64-bit ID.
  let firstHash = 0x811c9dc5;
  let secondHash = 0x01000193;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    firstHash = Math.imul(firstHash ^ code, 0x01000193);
    secondHash = Math.imul(secondHash ^ code, 0x01000193) ^ (secondHash >>> 15);
  }
  const firstHex = (firstHash >>> 0).toString(16).padStart(8, '0');
  const secondHex = (secondHash >>> 0).toString(16).padStart(8, '0');
  return `me_${firstHex}${secondHex}`;
}

export const QuestionStatus = z.enum(['open', 'answered', 'closed']);
export type QuestionStatus = z.infer<typeof QuestionStatus>;
export const Priority = z.enum(['', 'High', 'Medium', 'Low']);

const DraftStatus = z.enum(['pending', 'found', 'none', 'failed']);
export const Draft = z.object({
  status: DraftStatus.describe('Whether the draft is being written, found, found nothing, or failed'),
  text: z.string().default('').describe('The drafted response'),
  sources: z.array(Source).default([]).describe('The documents the draft cites'),
  /** hash of the question text the draft was produced for; a mismatch makes it stale */
  forWording: z.string().describe('A hash of the question\'s text when the draft was made, to tell a stale draft'),
  opId: OpId.optional().describe('The operation that asked for the draft'),
  /** why a failed draft failed: kept so a failure is never blind */
  error: z.string().optional().describe('Why the draft failed'),
  /** when the draft was asked for: a pending draft from another PC is given up only once it is long past */
  at: ISO.optional().describe('When the draft was asked for'),
}).loose();
export type Draft = z.infer<typeof Draft>;

export const Provenance = z.object({
  origin: z.enum(['ai', 'chat', 'human']).describe('Who wrote the response: a draft, a chat answer, or a person'),
  sources: z.array(Source).default([]).describe('The documents the response cites'),
  quotesEarlierResponses: z.literal(true).optional()
    .describe('True when a source-free draft contains only quotations of earlier responses'),
  actor: z.string().describe('The person who put the response in'),
  at: ISO.describe('When the response was put in'),
}).loose();
export type Provenance = z.infer<typeof Provenance>;

export const ImportedColumn = z.object({
  heading: z.string().describe('The column heading as written, or blank when the column has no heading'),
  value: z.string().describe('The cell value as written'),
});

export const Question = Record.extend({
  id: QuestionId,
  dealId: DealId,
  n: z.number().int().positive().describe('The question\'s number in the deal\'s list'),
  text: z.string().describe('The question as asked'),
  askedBy: z.string().default('').describe('Who asked it'),
  received: YMDorBlank.default('').describe('The date it was received, as YYYY-MM-DD, or blank'),
  workstream: z.string().default('').describe('The workstream it belongs to'),
  priority: Priority.default('').describe('Its priority: High, Medium, Low, or blank'),
  status: QuestionStatus.default('open').describe('Whether it is open, answered or closed'),
  response: z.string().default('').describe('The response to it'),
  respondedBy: z.string().default('').describe('Who responded'),
  responded: YMDorBlank.default('').describe('The date of the response, as YYYY-MM-DD, or blank'),
  provenance: Provenance.optional().describe('Where the response came from'),
  linkedFinding: FindingId.optional().describe('The finding the question was asked about'),
  answerOrigin: z.string().min(1).optional().describe('The chat answer this question was logged from'),
  /** the checklist item it was asked for (Ask the counterparty on a gap or a flagged item, Add all unresolved); linking design, section 6 */
  linkedItem: z.object({ id: z.string().min(1).describe('The id of the checklist item') }).loose().optional()
    .describe('The checklist item the question was asked for'),
  draft: Draft.optional().describe('The draft response that is waiting for a person to use or discard it'),
  importedColumns: z.array(ImportedColumn).optional().describe('Unmapped Q&A log cells in file order'),
  importedCells: z.record(z.string(), z.string()).optional()
    .describe('The file number and other retained mapped Q&A log cells as written'),
}).loose();
export type Question = z.infer<typeof Question>;

export const FindingStatus = z.enum(['open', 'closed']);
export type FindingStatus = z.infer<typeof FindingStatus>;

/**
 * a point of an issues list a finding is on: the list (`doc`, the id of the file it came in, made from the file's bytes, so
 * every PC gives the same file the same id and a revised list saved under the same name another), the file's name
 * as shown (`list`), the point's number there as the list writes it, its words, and when the list was brought in (`at`,
 * bookkeeping between PCs: two PCs that import the same list mark a finding alike, whenever they did it)
 */
export const ListPoint = z.object({
  doc: z.string().min(1).describe('The id of the issues list\'s file'),
  list: z.string().describe('The issues list\'s file name'),
  n: z.string().describe('The point\'s number in the list, as the list writes it'),
  text: z.string().describe('The point\'s words'),
  at: ISO.optional().describe('When the list was brought in'),
}).loose();
export type ListPoint = z.infer<typeof ListPoint>;

export const Finding = Record.extend({
  id: FindingId,
  dealId: DealId,
  title: z.string().min(1).describe('The finding\'s title'),
  workstream: z.string().describe('The workstream it belongs to'),
  status: FindingStatus.default('open').describe('Whether it is open or closed'),
  raisedAt: ISO.describe('When it was raised'),
  /** when a person last closed it; absent while open, and on a record closed before the date was kept */
  closedAt: ISO.optional().describe('When a person last closed it'),
  body: z.array(z.string()).default([]).describe('The paragraphs of its detail'),
  sources: z.array(Source).default([]).describe('The documents it cites'),
  origin: z.enum(['ai', 'chat', 'human']).describe('Who raised it: an AI check, a chat answer, or a person'),
  raisedBy: z.string().optional().describe('The person who raised it'),
  note: z.string().default('').describe('Notes a person added with a change of status'),
  reviewed: z.object({
    by: z.string().describe('The person who reviewed it'),
    at: ISO.describe('When it was reviewed'),
  }).loose().nullable().default(null).describe('Who reviewed it and when, or null when it has not been reviewed'),
  /** something has happened since the last assessment that a person should look at: the finding is one to reassess */
  updated: z.boolean().default(false).describe('True when something has changed that a person should look at'),
  /** what that was, in a few plain words; empty when not marked, or on a record marked before the reason was kept */
  updatedWhy: z.string().default('').describe('What changed, in a few plain words'),
  /**
   * When the mark came from responses to questions: which questions, by id. The reason is then worded from their numbers as
   * they are now, so that a question that is renumbered is still the one named. `updatedWhy` keeps the words as first written.
   */
  updatedOn: z.object({ questions: z.array(z.string()).describe('The ids of the questions') }).loose().optional()
    .describe('The questions whose responses marked the finding'),
  /** The last check round that marked this finding, including after its warning has been read. */
  markedRound: z.string().optional().describe('The last check round that marked the finding'),
  /** the checklist item whose check raised it, when one did */
  itemId: z.string().optional().describe('The checklist item whose check raised it'),
  /**
   * A person has rewritten the detail: words with no marker after them are theirs and cite nothing. Without it, a detail
   * with no markers at all (an answer saved as a finding) is shown as supported by all its sources.
   */
  ownWords: z.boolean().optional().describe('True when a person has rewritten the detail in their own words'),
  /** a reassessment wrote the detail, so its `[^n]` markers are citations whatever raised the finding (#288) */
  aiDetail: z.boolean().optional().describe('True once a reassessment has written the detail'),
  /** the title is the point's own words (a finding made from an issues list's point), until a person rewrites it */
  aiTitle: z.boolean().optional().describe('True while the title is the issues list point\'s own words'),
  /** the model chose the workstream (the same import): bookkeeping between two PCs' imports until a person changes it */
  aiWorkstream: z.boolean().optional().describe('True while the workstream was chosen by the model'),
  /** the document id of the advisor report whose read raised it (an issue of that report) */
  report: z.string().optional().describe('The id of the advisor report whose read raised it'),
  /** a closed finding of the same title that this one was raised after: a person settled that one, and this is a new problem */
  earlier: z.string().optional().describe('The id of an earlier closed finding of the same title'),
  /** the points of issues lists it is on: the list (its file's id and name), the point's number there, and its words */
  onLists: z.array(ListPoint).optional().describe('The points of issues lists that it is on'),
}).loose();
export type Finding = z.infer<typeof Finding>;
/** The reason written on a finding that a check on request marked. The backend writes exactly this; the app says it with the date. */
export const CHECK_REASON = 'Check of everything';

export const Tombstone = z.object({
  /** question, finding or deal today; a newer build may note others, which this build keeps and does not list */
  kind: z.string().describe('What was deleted: a question, a finding or a deal'),
  dealId: DealId,
  id: z.string().describe('The id of the deleted record'),
  title: z.string().default('').describe('The title the deleted record had'),
  at: ISO.describe('When it was deleted'),
  actor: z.string().describe('The person who deleted it'),
  /** the record as it was, so Undo can put it back */
  snapshot: z.unknown().describe('The record as it was when it was deleted'),
  /** the issues list (its file's id) whose removal deleted it: that removal's Undo puts it back, whichever PC's removal stands */
  removedWith: z.string().optional().describe('The id of the issues list whose removal deleted it'),
}).loose();
export type Tombstone = z.infer<typeof Tombstone>;

export const AuditKind = z.enum([
  'created', 'edited', 'status', 'response', 'responseWithdrawn', 'note', 'document',
  'reviewed', 'unreviewed', 'reassessed', 'deleted', 'restored', 'undone',
  'resolved', // a person chose between versions written on different PCs
]);
export type AuditKind = z.infer<typeof AuditKind>;
const CitationScope = z.object({
  origin: z.string().optional(),
  sourceCount: z.number().int().nonnegative(),
  draftPrefix: z.number().int().nonnegative().optional(),
  quotesEarlierResponses: z.literal(true).optional(),
});
export type CitationScope = z.infer<typeof CitationScope>;

export const AuditEntry = z.object({
  at: ISO,
  actor: z.string(),
  kind: AuditKind,
  opId: OpId,
  recordId: z.string(),
  dealId: DealId,
  field: z.string().optional(),
  from: z.unknown().optional(),
  to: z.unknown().optional(),
  fromCitation: CitationScope.optional(),
  toCitation: CitationScope.optional(),
  ref: z.object({ questionId: QuestionId.optional(), findingId: FindingId.optional(), doc: z.string().optional() }).optional(),
  text: z.string().optional(),
  /** set on entries written by Undo: the operation they reverse */
  undoes: OpId.optional(),
});
export type AuditEntry = z.infer<typeof AuditEntry>;

const OperationState = z.enum(['pending', 'succeeded', 'failed', 'interrupted', 'discarded']);
export const Operation = z.object({
  id: OpId,
  command: z.string(),
  input: z.unknown(),
  /** record ids this operation writes; used for sequencing and for Undo's rev check */
  targets: z.array(z.string()),
  dealId: DealId.optional(),
  state: OperationState,
  /** the Store that started it: its pending work is interrupted only once that Store is gone */
  window: z.string().optional(),
  startedAt: ISO,
  settledAt: ISO.optional(),
  error: z.string().optional(),
  /** inverse command, as data, stored only on success */
  inverse: z.object({ command: z.string(), input: z.unknown() }).optional(),
  /** revs of each existing target when this operation started: a retry is refused if any has changed since */
  baseRevs: z.record(z.string(), z.number()).optional(),
  /** revs of each target after this operation committed */
  resultRevs: z.record(z.string(), z.number()).optional(),
  /** when each target was last changed by this operation (its `updatedAt`): a revision number starts again when a record is deleted and restored, so the number alone cannot tell that it has changed since */
  resultAt: z.record(z.string(), z.string()).optional(),
  /**
   * What each record this operation wrote or removed was right after it, keyed by kind and id ("tombstone/q_…"): its rev and
   * time stamp (`updatedAt`, or a tombstone's `at`, with a fingerprint of the tombstone: two PCs can delete at the same moment), or null when the operation removed it. A tombstone shares its record's id,
   * so a key of id alone cannot tell the two apart. Undo refuses when any of them is not as it was.
   */
  results: z.record(z.string(), z.object({ rev: z.number().optional(), at: z.string().optional(), sig: z.string().optional() }).nullable()).optional(),
  undoneBy: OpId.optional(),
  /** a key derived from the UI gesture; a duplicate while pending is dropped */
  idempotencyKey: z.string().optional(),
});
export type Operation = z.infer<typeof Operation>;

/** Stored envelope: what the repository reads and writes. */
export const Envelope = z.object({ schema: z.number().int(), kind: z.string(), rev: z.number().int().nonnegative(), updatedAt: z.string(), data: z.unknown() });
export type Envelope = z.infer<typeof Envelope>;
export const QUESTION_RESTORE_SCHEMA = 3;
/** A deal whose Q&A log updates carry an operation ID (#1739): a build without it would write them without one. */
export const QA_LOG_VERSION_SCHEMA = 4;
export const QUESTION_ANSWER_ORIGIN_SCHEMA = 5;
export const CITED_PIECES_SCHEMA = 6;
export const CURRENT_SCHEMA = CITED_PIECES_SCHEMA;

/** Drafts, accepted responses, and journal or deletion snapshots can carry the boundary for their citations (#287). */
function containsDraftCitationBoundary(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  if ('docId' in data && 'draftCitationPrefixLength' in data && typeof data.draftCitationPrefixLength === 'number') {
    return true;
  }
  return Object.values(data).some(containsDraftCitationBoundary);
}

/** A deal, or a journal or deletion snapshot of one, with a Q&A log update that carries its operation ID (#1739). */
function containsQaLogVersion(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  if ('qaLogs' in data && Array.isArray(data.qaLogs) && data.qaLogs.some(hasUpdateVersion)) return true;
  return Object.values(data).some(containsQaLogVersion);
}

function hasUpdateVersion(log: unknown): boolean {
  const last = log && typeof log === 'object' && 'last' in log ? log.last : null;
  return !!last && typeof last === 'object' && 'version' in last && typeof last.version === 'string';
}

/** A question or a saved snapshot of one carrying chat provenance (#476). */
function containsAnswerOrigin(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  if ('answerOrigin' in data && typeof data.answerOrigin === 'string') return true;
  return Object.values(data).some(containsAnswerOrigin);
}

const pieceBearingKinds = new Set(['finding', 'question', 'tombstone', 'op', 'audit']);

function containsCitationPieces(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  if (Array.isArray(data) && data.some((part) => part && typeof part === 'object')
    && data.every((part) => typeof part === 'string' || CitationAtom.safeParse(part).success)) return true;
  return Object.values(data).some(containsCitationPieces);
}

/**
 * The schema a record's content needs: the lowest that can carry it. A record is marked with this, not with the schema of
 * the build that wrote it, so that an older build is kept off only the records it would get wrong.
 */
export function schemaOf(kind: string, data: unknown): number {
  if (pieceBearingKinds.has(kind) && containsCitationPieces(data)) return CITED_PIECES_SCHEMA;
  if ((kind === 'question' || kind === 'tombstone' || kind === 'op') && containsAnswerOrigin(data)) {
    return QUESTION_ANSWER_ORIGIN_SCHEMA;
  }
  if (kind === 'deal' || kind === 'tombstone' || kind === 'op') {
    if (containsQaLogVersion(data)) return QA_LOG_VERSION_SCHEMA;
  }
  if (kind !== 'question' && kind !== 'tombstone' && kind !== 'op') return 1;
  return containsDraftCitationBoundary(data) ? 2 : 1;
}

/** `item`: one checklist item of a deal; `firmList`: the firm's checklist, one record (src/domain/checklist.ts); `member`: a person's place on a deal */
export type RecordKind = 'deal' | 'question' | 'finding' | 'tombstone' | 'op' | 'audit' | 'item' | 'firmList' | 'member'
  | 'familyLink';
/** the kinds a person can have two versions of, and choose between */
export const CLASH_KINDS = ['deal', 'question', 'finding', 'item', 'firmList', 'familyLink'] as const;
export type ClashKind = typeof CLASH_KINDS[number];

/** Stable hash of a question's wording so a draft knows what it answered. */
export function wordingHash(text: string): string {
  let h = 2166136261;
  for (const ch of foldWhitespace(text.trim())) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16);
}

/**
 * The calendar date of a moment, as the person at this machine sees it (YYYY-MM-DD). Timestamps are
 * stored in UTC; cutting the first ten characters off one gives tomorrow's date on a North American evening.
 */
export function localYmd(iso: string): string {
  const d = new Date(iso); if (isNaN(+d)) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
