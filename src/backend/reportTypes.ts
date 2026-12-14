/**
 * The shapes the third-party reports sweep works with (reports.ts): the lines it writes to a deal's check log, the
 * findings it compares a report with, and the kit of services the backend gives it.
 */
import type { familyPresencePart, Preparation } from './presentSources';
import type { ComparisonBacking, FamilyVersion } from './families';
import type { DocRecord } from './documents';
import type { AgentKit, Sent, Cited, FittedAnswer, Unusable } from './agentKit';
import type { Source } from '../domain/model';
import type { ChangeShare } from './limits';
import { word } from './lenient';
import type { CitationCheck } from './quoteCheck';

/** a report read through, as written to the check log */
export interface ReadLine {
  doc: string;
  /** who wrote the report, in a few words */
  advisor: string;
  /** each issue it raised, with the finding written for it or the one that covers it */
  issues: ReadIssue[];
  /** Other drafts whose read results were shown for comparison (#1802). */
  compared?: string[];
  /** The current draft used for this comparison, when one was identified. */
  current?: string;
  /** Findings of issues that the model says this family's current draft no longer raises. */
  dropped?: string[];
  /** issues the last try gave with no page that opens, so not raised: counted, so none is lost without a trace */
  unplaced?: number;
  /** #49: how many sections of the report were read, when the service refused it whole as too long */
  sections?: number;
  /**
   * the report's pages not yet added to findings that cover its issues (one in two versions waits for a person's
   * choice): added by a later sweep
   */
  owe?: Owed[];
}

/** pages of a report owed to a finding's sources */
interface Owed { finding: string; sources: Source[] }

/** what the sweep writes to the deal's check log, one kind per line */
export interface ReportLine {
  /** documents whose paths the fast model was shown, and which of them it said are reports, or could not tell */
  sorted?: { docs: string[]; reports: string[]; unsure: string[] };
  /** a document the fast model looked at, as it could not tell from its path */
  looked?: { doc: string; report: boolean };
  read?: ReadLine;
  /** an owed page added to its finding, or no longer needed (the finding is gone) */
  cited?: { doc: string; finding: string };
  /** a look or a read that could not finish for want of a usable reply: after `limits.describeTries` it is not asked
   * again */
  tried?: { doc: string; step: 'look' | 'read' };
}

export interface ReadIssue { title: string; finding?: string; covered?: string }

/** a reply the sweep does not accept is sent back once, with what is wrong */
export interface SendBack {
  usable: (reply: Record<string, unknown> | null) => boolean | Promise<boolean>;
  wrong: string;
  citations?: CitationCheck;
  complete?: (original: Record<string, unknown>, corrected: Record<string, unknown>) => boolean | Promise<boolean>;
}

/** a finding on the deal, as a report's issues are compared with it */
export interface Known {
  id: string;
  title: string;
  /** the document id of the report whose read raised it, when one did */
  report?: string;
  evidence?: { body: string[]; sources: Source[] };
  /** an open finding's words, shown beside its title so an issue it covers is recognised whatever its title says */
  text?: string;
  closed?: boolean;
  /** a person deleted it: an issue it covers is not raised again */
  deleted?: boolean;
}

/** a finding to write, as the sweep has it from the model */
export interface Issue {
  title: string;
  workstream: string;
  body: string[];
  sources: Source[];
  /** the document id of the report whose read raises it */
  report: string;
  /** a closed finding on the same issue: a person settled that one, and the advisor raises it again */
  earlier?: string;
}

/** one call to the model */
interface AskInput {
  kind: string;
  model: string;
  prompt: string;
  files?: string[];
  preparation?: Preparation;
  system?: string;
  split?: boolean;
  unusable?: Unusable;
}

/** a document put in the service's store: its file id, listing line and what was sent */
export interface SentDoc {
  files: string[];
  preparation?: Preparation;
  listing: string;
  sent: Sent[];
  listedHandles: string[];
}

export interface ReportKit {
  dealId: string;
  /** The documents that may be reports, excluding blacklines and closed folders. */
  docs: DocRecord[];
  /** every document in the data room by its path as the model is shown it, so a read can tell what the room lacks */
  room: readonly string[];
  /** The other drafts of a document, by id. */
  earlier: Map<string, string[]>;
  /** The shared family clues for the report read. */
  family?: (docId: string) => {
    text: string;
    selected: string | null;
    handles: string[];
    currentRenditions?: readonly string[];
    latestBacking?: ComparisonBacking;
    lastCompleteVersionId?: string;
    versions?: readonly FamilyVersion[];
    prepared?: ReturnType<typeof familyPresencePart>;
  } | undefined;
  /** the deal's check log, as written so far */
  lines: () => Promise<ReportLine[]>;
  say: (line: ReportLine) => Promise<void>;
  /** of these keys, the ones this PC now holds: none another PC is working on */
  claim: (keys: string[]) => Promise<string[]>;
  release: (keys: string[]) => Promise<void>;
  /** a document's path from the data room's own folder, as the model is shown it */
  where: (rec: DocRecord) => string;
  models: { fast: string; standard: string };
  /**
   * one call, its reply read as JSON; null when it cannot be read. Throws when the service fails, or with
   * `code: 'cutoff'` and `partial` when the reply was cut off. With `back`, a reply it does not accept is sent back
   * once with what is wrong, as the app's other thin replies are
   */
  ask: (input: AskInput, keys: string[], back?: SendBack, shape?: string) =>
    Promise<Record<string, unknown> | null>;
  /** asks for another sweep, for a report whose read did not finish and has tries left */
  again?: () => void;
  /**
   * A reply naming an id it was not shown or citing a document it was not given, as `ask` refuses it (#1162).
   * `shown` are finding ids. `listed` are document handles a reply may mention without citing.
   */
  unusable: (sent: Sent[], keys: string[], shown: readonly string[], listed: readonly string[]) => Unusable;
  /** keeps a reply refused after it was cut off, which no retry saw: the reply, why, and the model that wrote it */
  kept: (reply: string, said: boolean | string, model: string) => void;
  prepareWorkbook?: AgentKit['prepareWorkbook'];
  /**
   * put a document in the service's store, listed for a prompt with its tracked changes as `share` leaves them
   * (#1381); null when it cannot be sent from this PC
   */
  send: (rec: DocRecord, share: ChangeShare, tier: 'fast' | 'standard', page?: Sent) => Promise<SentDoc | null>;
  /** keep the citations that name the document sent and a page it has, and renumber the markers to match */
  fit: (text: string, cited: Cited[] | undefined, sent: Sent[]) => Promise<FittedAnswer>;
  workstreams: readonly string[];
  workstreamOf: (w: unknown) => string;
  /** the deal's findings, open, closed and deleted */
  findings: () => Promise<Known[]>;
  /**
   * write a new finding under this id; false when it could not be written. An id already there is not written again
   */
  raise: (id: string, issue: Issue) => Promise<boolean>;
  /**
   * add these places in the report to a finding's sources, past any it has: an advisor's report is always a source of
   * the issue it raises. False when it could not be written now
   */
  cite: (id: string, sources: Source[]) => Promise<boolean>;
  /** mark an open finding "May be out of date" with this reason */
  mark: (id: string, why: string) => Promise<void>;
  /** a new finding's id, unique to it */
  newId: () => string;
  system: string;
}


export const yes = (x: unknown) => x === true || ['true', 'yes'].includes(word(x));
