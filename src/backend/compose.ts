/**
 * The real backend, put together in one place. The Windows shell uses this, and so do the end-to-end tests
 * (tests/e2e), so what the tests run is what ships: the change files on the shared folder, the documents on real folders,
 * the checks, and the model service given here (the provider the control file picks in the product, a stand-in or
 * Claude in tests).
 *
 * One install id is used throughout: the repository's, kept in the PC's local folder (install.json).
 */
import fs from 'node:fs';
import path from 'node:path';
import { resultValue } from '../domain/result';
import { editLockIdentity, editLocks } from './qaLogEditLock';
import { LogRepository } from './logRepository';
import { nodeDocuments } from './documents';
import { familyLinksReader } from './searchMemo';
import { documentJournal } from './documentJournal';
import { wordIndex } from './wordIndex';
import { nodeAi, type AiOptions } from './ai';
import { nodeSession } from './session';
import { usageLog } from './usageLog';
import { failureLog } from './failureLog';
import { nodeFolder } from './nodeFolder';
import { sweepAtStart } from './startSweep';
import { hostPathCaseKey } from './hostPath';
import { StoreKeeper } from './storeKeeper';
import { withFileRecovery } from './fileRecovery';
import { rereadSource, sourcePresent } from './sourceReread';
import { conversationLog } from './conversationLog';
import type { ModelService } from './service';
import { assertControl, control } from '../control';
import type { Converter } from './convert';
import type { MeaningSearch } from './meaningSearch';
import { sweepPurgedSearch } from './meaningShare';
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
  privateRoots?: readonly string[];
  /** this PC's name as the others will see it beside its changes */
  label: string;
  /** who the model service last said is signed in, from a backend this one replaces on the same PC: conversations go on under that person until the session has loaded again */
  person?: string | null;
  /** the person at this PC, when the model service cannot say */
  user: () => string;
  /** the machine and Windows user this install belongs to (the shell gives MachineGuid and the user's SID): a copied folder is then a new install */
  machine?: () => string;
  /** the OS machine ID: a PC's install ID derives from it, so a clone of the same PC is the same PC */
  machineId?: string;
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
  /** Remove gone or over-limit provider copies during periodic upkeep. Returns the number removed. */
  trim(): Promise<number>;
  /** Wait until the model work this backend started has ended (for tests and an orderly close). */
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

function openRepository(
  o: BackendOptions, shared: ReturnType<typeof nodeFolder>, local: ReturnType<typeof nodeFolder>, clock: () => string,
) {
  // Resolve mapped drives and links to the same place before choosing the install ID.
  let real = path.resolve(o.sharedPath);
  try {
    real = fs.realpathSync.native(o.sharedPath);
  } catch (error) {
    noted(error, 'resolving the Punchlist folder');
  }
  const place = hostPathCaseKey(real, process.platform);
  const failures = failureLog(local);
  // Install the sink before the repository replays purges at startup.
  installErrorNotes(errorNotesTo(failures));
  const sweep = (dealId: string) => sweepPurgedSearch(shared, local, dealId);
  const repo = new LogRepository({
    shared, local, journal: local, label: o.label, user: o.user, clock,
    machine: o.machine, machineId: o.machineId, place, inTouch: o.inTouch, onPurge: sweep,
  });
  return { repo, place, failures, sweep };
}

export function composeBackend(o: BackendOptions): Backend {
  assertControl();
  const clock = o.clock ?? (() => new Date().toISOString());
  const shared = nodeFolder(o.sharedPath, undefined, 'shared');
  const local = nodeFolder(o.localPath);
  const { repo, place, failures, sweep } = openRepository(o, shared, local, clock);
  const installId = repo.id;
  const keeper = new StoreKeeper(o.service, local, { clock });
  const folders = (dealId: string) => dealFolders(repo, dealId);
  const foldersNow = (dealId: string) => dealFoldersNow(repo, dealId);
  const linksNow = familyLinksReader((dealId) => repo.peekAll('familyLink', dealId));
  // eslint-disable-next-line prefer-const
  let ai: ReturnType<typeof nodeAi>;
  const stopping = new AbortController();
  const meaning = control.search.meaningSearch ? o.meaning : undefined;
  const isPurgedDeal = (dealId: string) => repo.isPurgedDeal(dealId);
  const index = wordIndex(documentJournal({ shared, local, installId, clock, isPurgedDeal }));
  reportWorkingFilesTo((error) => noted(error, 'removing a working file'));
  const docs = nodeDocuments({
    index, shared, local, sharedPath: o.sharedPath, installId, keeper, clock, workPath: path.join(o.workPath, 'work'), convert: o.convert, folders, foldersNow,
    meaning, settleMs: o.settleMs, linksNow, describeSoon: (dealId, docIds) => ai.describeSoon(dealId, docIds),
    // a PC that has indexed a deal can take over a round another PC left on it; indexing starts no check
    onIndexed: (dealId) => ai.indexedHere(dealId),
    beforeIndex: () => repo.purgedDeals().forEach(sweep),
    isPurgedDeal, sweepPurgedSearch: sweep,
    stopping: stopping.signal,
  });
  keeper.reread = rereadSource(docs, o.service.prepareWorkbook);
  keeper.present = sourcePresent(docs);
  ai = nodeAi({
    failures, service: withFileRecovery(o.service, keeper), linksNow, meaning,
    docs: { ...docs, wordIndex: index },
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
  const conversations = conversationLog({
    shared, local, binding: place, user: () => person ?? o.user(), clock,
    install: { id: installId, owns: () => repo.ownsSavedEffects() },
  });
  // what a process that is gone left behind is removed in the background; the sweep never throws
  const sweepEnds = new AbortController();   // also ends when this backend is closed
  void sweepAtStart({ ...o, failures, clock, stop: AbortSignal.any([stopping.signal, sweepEnds.signal]) });
  ai.watchDeals(); // a checklist round a PC left unfinished is picked up by another that has the deal open

  const locks = editLocks(editLockIdentity(o.localPath));
  const backend: Backend = {
    repo, ai, docs, session, conversations, installId, person: () => person, trim: docs.trimModelStore,
    ...(o.convert ? { sheets: libreOfficeSheets(o.convert) } : {}),
    qaLogs: nodeQaLogs({
      convert: o.convert, storageRoots: [o.localPath, o.workPath, o.sharedPath, ...(o.privateRoots ?? [])], locks,
    }),
    failures,
    idle: () => ai.settled(),
    stopping: stopping.signal,
    stop: () => {
      void locks.stop(); // no new save may take the lock; the ones that hold it finish
      stopping.abort(new Error(HOST_STOPPING));
    },
    async drain() {
      await docs.drainIndexing();
      await ai.settled();
    },
    async close() {
      sweepEnds.abort();
      conversations.close();
      await locks.stop(); // waits for a save in flight to give its lock up
      await Promise.all([ai.close(), repo.close(), meaning?.close()]);
    },
  };
  return backend;
}
