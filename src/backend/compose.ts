import { FamilyLink } from '../domain/familyLink';
import type { LinkRead } from './familyLinks';
/**
 * The real backend, put together in one place. The Windows shell uses this, and so do the end-to-end tests
 * (tests/e2e), so what the tests run is what ships: the change files on the shared folder, the documents on real folders,
 * the checks, and the model service given here (the provider the control file picks in the product, a stand-in or
 * Claude in tests).
 *
 * One install id is used throughout: the repository's, kept in the PC's local folder (install.json).
 */
import fs from 'node:fs';
import { resultValue } from '../domain/result';
import path from 'node:path';
import { LogRepository } from './logRepository';
import { nodeDocuments } from './documents';
import { wordIndex } from './wordIndex';
import { nodeAi, type AiOptions } from './ai';
import { IndexedFirstPass } from './indexedFirstPass';
import { nodeSession } from './session';
import { usageLog } from './usageLog';
import { failureLog } from './failureLog';
import { nodeFolder } from './nodeFolder';
import { sweepAtStart } from './startSweep';
import { StoreKeeper } from './storeKeeper';
import { conversationLog } from './conversationLog';
import type { ModelService } from './service';
import { assertControl, control } from '../control';
import type { Converter } from './convert';
import type { MeaningSearch } from './meaningSearch';
import { libreOfficeSheets } from './spreadsheets';
import type {
  Repository, AiService, DocumentService, Session, ConversationStore, SpreadsheetCodec, QaLogFiles, FailureLog,
} from '../ports';
import { installErrorNotes, noted } from '../ports/errorNotes';
import { errorNotesTo } from './errorNotesToLog';
import { reportWorkingFilesTo } from './temporaryFile.mjs';
import { nodeQaLogs } from './qaLogs';

export interface BackendOptions {
  /** Whether there is no current credential for the model service. */
  signedOut?: () => boolean;
  /** whether someone is signed in to the model service right now: start-up does not wait for a sign-in (the app opens read-only) */
  signedInNow?: () => boolean;
  /** the shared folder every PC on the team syncs (OneDrive), holding the app's own record files and nothing of the data room */
  sharedPath: string;
  /** this PC's own folder for the app (AppData): install id, journal, local copies, store bookkeeping */
  localPath: string;
  /** a folder on this PC for conversions and files being indexed */
  workPath: string;
  /** this PC's name as the others will see it beside its changes */
  label: string;
  /** who the model service last said is signed in, from a backend this one replaces on the same PC: conversations go on under that person until the session has loaded again */
  person?: string | null;
  /** the person at this PC, when the model service cannot say */
  user: () => string;
  /** the machine and Windows user this install belongs to (the shell gives MachineGuid and the user's SID): a copied folder is then a new install */
  machine?: () => string;
  /** the model service: the provider the control file picks (models.service) */
  service: ModelService;
  /** turns a page-shaped file into a PDF; without one only PDFs and spreadsheets are indexed */
  convert?: Converter;
  meaning?: MeaningSearch;
  /** the deal's checklist in its layers, as the firm keeps it */
  checklist?: AiOptions['checklist'];
  clock?: () => string;
  /** passed through to the checks, for tests that want small batches */
  tuning?: Pick<AiOptions, 'width' | 'batch' | 'gate'>;
  /** the times PCs share a deal's checks by (short ones in tests) */
  timing?: AiOptions['timing'];
  /** whether this PC's own files are in sync with the shared folder: the shell asks Windows; tests stand in */
  inTouch?: AiOptions['inTouch'];
  /** this PC's clock in milliseconds, for judging who is live (tests move it to stand in for a PC that slept) */
  now?: () => number;
  /** how failed AI calls are asked again (src/backend/retry.ts): the control file's values unless set; tests give no waits */
  retry?: AiOptions['retry'];
  /** how long a changed data room folder must stay the same before it is read (default 2 s); tests give a short one */
  settleMs?: number;
}

export interface Backend {
  repo: Repository;
  ai: AiService & Pick<ReturnType<typeof nodeAi>, 'usage'>;
  docs: DocumentService;
  /** spreadsheets in and out, through LibreOffice (the converter) */
  sheets?: SpreadsheetCodec;
  /** the counterparties' Q&A logs as files */
  qaLogs: QaLogFiles;
  /** this PC's failure log, in the local folder */
  failures: FailureLog;
  session: Session;
  /** each person's conversations, in the synced folder */
  conversations: ConversationStore;
  installId: string;
  /** who the model service said is signed in, once the session has loaded (null before): a backend that replaces this one is given it */
  person(): string | null;
  /** The host can hand off indexed documents to the Store before the first pass. */
  beforeIndexedFirstPass?: (dealId: string) => Promise<unknown> | undefined;
  /** A lookup already running for the deal, which a foreground check with no first pass owed waits for (#1739). */
  runningKeyInformation?: (dealId: string) => Promise<unknown> | undefined;
  /** Remove gone or over-limit provider copies during periodic upkeep. Returns the number removed. */
  trim(): Promise<number>;
  /** Wait until every first pass started by indexing has ended (for tests and an orderly close). */
  idle(): Promise<void>;
  /** Wait for accepted document jobs and their first passes before a hosted backend retires (#1739). */
  drain(): Promise<void>;
  /** aborted by `stop`: the work that outlives a request (rounds, index runs, effects) ends with it (#2009) */
  stopping: AbortSignal;
  /**
   * The host is stopping (#2009): index runs end at the next file and no run starts, rounds start nothing more, and
   * the model calls and waits of background work end. Finished work is kept. Called before the host waits for work.
   */
  stop(): void;
  /** stop, and resolve once the writes already started (changes, and this PC leaving its checks) have landed, so another backend can open the same files */
  close(): Promise<void>;
}

/** Why the work the host stops ends: the reason a stopped request and a stopped call keep (#2009). */
export const HOST_STOPPING = 'The host is closing this Punchlist folder';

/** Where a deal's folders are, as its record lists them. */
async function dealFolders(repo: Repository, dealId: string): Promise<string[]> {
  const row = resultValue(await repo.get('deal', dealId));
  const deal = row?.envelope.data as { folders?: { path: string }[] } | undefined;
  return (deal?.folders ?? []).map((folder) => folder.path);
}

function dealFoldersNow(repo: LogRepository, dealId: string): string[] | null {
  const data = repo.peek('deal', dealId)?.envelope.data as { folders?: { path: string }[] } | undefined;
  return data ? (data.folders ?? []).map((folder) => folder.path) : null;
}

/** The repository supplies one current snapshot of the deal's link records and their clashes (#1802). */
function familyLinksNow(repo: LogRepository, dealId: string): LinkRead[] | null {
  const rows = repo.peekAll('familyLink', dealId);
  if (rows === null) return null;
  return rows.flatMap((row) => {
    const data = row.envelope.data as object | undefined;
    const parsed = FamilyLink.safeParse({ ...data, rev: row.rev });
    return parsed.success ? [{ link: parsed.data, inConflict: !!row.conflict }] : [];
  });
}

export function composeBackend(o: BackendOptions): Backend {
  assertControl();                                                                 // a value out of range in the control file stops the backend before it starts
  const clock = o.clock ?? (() => new Date().toISOString());
  const shared = nodeFolder(o.sharedPath, undefined, 'shared'), local = nodeFolder(o.localPath);
  // the shared folder as one name, however it was reached (a mapped drive, a link; Windows paths ignore case): another one has an install id of its own
  let real = path.resolve(o.sharedPath); try { real = fs.realpathSync.native(o.sharedPath); }
  catch (error) { noted(error, 'resolving the Punchlist folder'); /* not there yet: as given */ }
  const place = process.platform === 'win32' ? real.toLowerCase() : real;
  const repo = new LogRepository({ shared, local, label: o.label, user: o.user, clock, machine: o.machine, place, inTouch: o.inTouch });
  const installId = repo.id;
  const keeper = new StoreKeeper(o.service, local, { clock });
  const folders = (dealId: string) => dealFolders(repo, dealId);
  const foldersNow = (dealId: string) => dealFoldersNow(repo, dealId);
  const linksNow = (dealId: string) => familyLinksNow(repo, dealId);
  // eslint-disable-next-line prefer-const
  let ai: ReturnType<typeof nodeAi>;
  const stopping = new AbortController();
  const meaning = control.search.meaningSearch ? o.meaning : undefined;
  const index = wordIndex(local);                 // each PC's own, in its local folder
  const indexedPass = new IndexedFirstPass(
    local, () => ai, (dealId) => backend.beforeIndexedFirstPass?.(dealId),
    (dealId) => backend.runningKeyInformation?.(dealId),
  );
  const failures = failureLog(local);
  // an error ignored on purpose is kept in this PC's failure log
  installErrorNotes(errorNotesTo(failures));
  reportWorkingFilesTo((error) => noted(error, 'removing a working file'));
  const docs = nodeDocuments({
    index, shared, local, sharedPath: o.sharedPath, installId, keeper, clock, workPath: path.join(o.workPath, 'work'), convert: o.convert, folders, foldersNow,
    meaning, settleMs: o.settleMs, linksNow, describeSoon: (dealId, docIds) => ai.describeSoon(dealId, docIds),
    // a deal whose folders have all been indexed has its first pass, as the product does; one a check is about to read waits for it (below)
    onIndexed: (dealId, how) => indexedPass.indexed(dealId, how),
    stopping: stopping.signal,
  });
  ai = nodeAi({
    failures, service: o.service, linksNow, meaning,
    docs: {
      records: docs.records, goneRecords: docs.goneRecords, attachedRoom: docs.attachedRoom,
      sightedForModel: docs.sightedForModel, confirmPresent: docs.confirmPresent,
      wanted: docs.wanted, wantedPreview: docs.wantedPreview, away: docs.away, shut: docs.shut,
      unread: docs.unread, describe: docs.describe, undescribed: docs.undescribed, wordIndex: index,
      pageText: docs.pageText,
      changes: docs.changes, notes: docs.notes, deckComments: docs.deckComments, indexing: docs.indexing,
    },
    keeper, repo, shared, local, installId, clock, usage: usageLog(local).append,
    // Announce records written here like peer changes so the Store reads them again.
    checklist: o.checklist, label: o.label, person: o.user, announce: (kind, id) => repo.announce(kind, id),
    ...(o.tuning ?? {}), timing: o.timing, inTouch: o.inTouch, now: o.now, retry: o.retry,
    stopping: stopping.signal,
  });
  // Conversations follow the person the model service says is signed in (whoami), so the same person on an office and a
  // home PC with different Windows logins sees the same conversations. Until the session has loaded, the PC's user.
  const signed = nodeSession({
    service: o.service, local, signedIn: o.user, clock, signedOut: o.signedOut, signedInNow: o.signedInNow,
  });
  let person: string | null = o.person ?? null;
  function rememberPerson(result: ReturnType<typeof signed.offline>) {
    if (result.ok && result.value.user.name) person = result.value.user.name;
    return result;
  }
  const session: typeof signed = {
    offline: () => rememberPerson(signed.offline()),
    load: async (options) => rememberPerson(await signed.load(options)),
  };
  const conversations = conversationLog({ shared, local, installId, user: () => person ?? o.user(), clock });
  indexedPass.start();
  // what a process that is gone left behind is removed in the background; the sweep never throws
  const sweepEnds = new AbortController();   // also ends when this backend is closed
  void sweepAtStart({ ...o, installId, failures, clock, stop: AbortSignal.any([stopping.signal, sweepEnds.signal]) });
  ai.watchDeals(); // a checklist round a PC left unfinished is picked up by another that has the deal open

  const backend: Backend = {
    repo, ai, docs, session, conversations, installId, person: () => person, trim: docs.trimModelStore,
    ...(o.convert ? { sheets: libreOfficeSheets(o.convert) } : {}),
    qaLogs: nodeQaLogs({ convert: o.convert }), failures,
    idle: () => indexedPass.idle(),
    stopping: stopping.signal,
    stop: () => stopping.abort(new Error(HOST_STOPPING)),
    async drain() {
      await docs.drainIndexing();
      await indexedPass.idle();
    },
    async close() {
      sweepEnds.abort();
      indexedPass.close();
      conversations.close();
      await Promise.all([ai.close(), repo.close(), meaning?.close()]);
    },
  };
  return backend;
}
