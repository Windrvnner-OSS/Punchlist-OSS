/**
 * The chat agent's folder tool (agent.ts): a whole folder read for something, a batch of `width` documents at a
 * time on the fast model, a few batches at once, the most important first. The whole folder is read, never part of it
 *, and a large one only once the person has agreed.
 */

import { control } from '../control';
import { oneLine } from '../domain/whitespace';
import { batchesOf, type Batch } from './agentBatches';
import { FolderPass, readCoverage } from './agentFolderPass';
import { asData } from './documentData';
import type { DealDoc, Run } from './agentKit';
import { noun, quoted } from './agentPrompts';
import { dealDocKey, type AgentRun } from './agentRun';
import { ATTACHED_FOLDER_ASKED, folderReadKey } from './roomPath';

/**
 * what a conversation has had read of a folder for something, by document, and whether the person agreed to it being
 * read whole
 */
type Place = { read: Set<string>; agreed: boolean };
/** a folder as listed for this run, by the folder's own name (or names, `; `-separated) */
type FolderList = { label: string; key: string; docs: DealDoc[] };
/** keep the last `limits.folderChatsKept` of a map, the most recent last */
function keepRecent<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > control.limits.folderChatsKept) map.delete(map.keys().next().value!);
}

/** what the agent keeps of folder reads from one answer to the next, for the app's run */
export class FolderMemory {
  /**
   * What each conversation has had read of each folder, for each thing (by document), and whether the person agreed to
   * a large one being read whole: so that "read on" in the same conversation carries on, and a new conversation reads
   * afresh. The last `limits.folderChatsKept`, for the app's run.
   */
  readonly places = new Map<string, Place>();
  /**
   * the large folders each conversation has asked the person about, by folder alone, with what it was to be read for
   * and the answer that asked
   */
  readonly asks = new Map<string, { lookFor: string; run: Run }>();
}

/** the folder tool for one answer */
export class FolderReader {
  /** the folder lists made in this run, by the folder as asked for and as found, each with what it was read for */
  private readonly lists = new Map<string, FolderList>();

  constructor(
    private readonly run: AgentRun,
    private readonly memory: FolderMemory,
    private readonly limits: { width: number; folderDocs: number },
  ) {}

  /**
   * Read a whole folder for something, a batch of `width` documents at a time, the most important first; what was
   * found, for the prompt. A folder read for the same thing before in this conversation reads only what was not read
   * then (documents added since included); for something else, or in another conversation, it is read again. More
   * than `folderDocs` documents still to read are read only when the person has `agreed`. What goes back is bounded
   * (the run's `room`, #480): batches that found nothing are counted, not listed, and past the bound a batch
   * that found something gives its places only. Throws only when the service cannot be reached.
   */
  async read(said: string, lookFor: string, agreed: boolean): Promise<string> {
    const look = oneLine(lookFor).toLowerCase();
    const mark = this.run.steps.length;
    const folder = await this.list(said, lookFor);
    if (typeof folder === 'string') return folder;
    // the person agreeing to what they were asked: "all" holds for the folder they were asked about, read for what it
    // was asked for, however the model words it now
    const where = this.whereKey(folder.key);
    const ask = this.memory.asks.get(where);
    const yes = agreed && !!ask && ask.run !== this.run.progress;
    if (yes && oneLine(ask!.lookFor).toLowerCase() !== look) {
      this.run.steps.splice(mark);
      return this.read(said, ask!.lookFor, true);
    }
    // what this conversation has had read of this folder for this, by document: the list is made afresh each time, so
    // documents added since join it
    const key = `${where}|${look}`;
    const place = this.memory.places.get(key) ?? { read: new Set<string>(), agreed: false };
    keepRecent(this.memory.places, key, place);
    const total = folder.docs.length;
    const todo = folder.docs.filter((x) => !place.read.has(dealDocKey(x)));
    const toRead = todo.length;
    const readBefore = total - toRead;
    if (!toRead) {
      return `You have had all ${total} documents in ${folder.label} read for ${quoted(lookFor)} in this conversation `
        + 'already: what they say is above or in an earlier answer.';
    }
    const earlier = readBefore
      ? ` ${readBefore} of its documents were read for this earlier in this conversation; these are the other `
        + `${toRead}.`
      : '';
    // a large folder is read whole only once the person has said to: the app asks once, and takes "all" only in a later
    // answer than the one that asked; agreed, reading on does not ask again
    if (toRead > this.limits.folderDocs && !place.agreed) {
      if (!yes) {
        keepRecent(this.memory.asks, where, { lookFor, run: this.run.progress });
        return this.askFirst(folder.label, total, readBefore, toRead, earlier);
      }
      place.agreed = true;
      this.memory.asks.delete(where);
    }
    const reading = { label: folder.label, lookFor, toRead };
    const pass = new FolderPass(this.run, reading, this.batches(todo), this.limits.width);
    // when it throws, nothing of it reached an answer: nothing is kept as read
    await pass.readAll();
    // a batch that failed is not kept as read, so reading on takes it again
    for (const id of pass.readNow) place.read.add(id);
    this.run.rerunResult = () => {
      for (const id of pass.readNow) place.read.delete(id);
    };
    const readCount = todo.filter((doc) => pass.readNow.has(dealDocKey(doc))).length;
    if (pass.stoppedEarly()) {
      return pass.result(`The person stopped the reading of ${folder.label} for ${quoted(lookFor)} after `
        + `${readCount} of ${toRead} documents, the most important first.${earlier} The rest were not read: if `
        + 'asked to read on, use the folder tool with the same folder and lookFor, and it reads the ones not read '
        + 'yet.');
    }
    const which = readBefore ? `the other ${toRead}` : `all ${toRead}`;
    const documents = `${which} documents in ${folder.label}`;
    const request = readCount < toRead ? `You asked to read ${documents}` : `You had ${documents} read`;
    const coverage = readCoverage(readCount, toRead);
    return pass.result(`${request} for ${quoted(lookFor)}, the most important first; ${coverage}.${earlier}`);
  }

  /**
   * The folder's documents in the order to read them, listed once a run for the folder as asked for and for what it is
   * read for; or what to tell the main session when the folder is not there or has no documents.
   */
  private async list(said: string, lookFor: string): Promise<FolderList | string> {
    const look = oneLine(lookFor).toLowerCase();
    // A path can select a narrower folder than its display name (#1678, #1694).
    const asked = `${said}|${look}`;
    const listed = this.lists.get(asked);
    if (listed) return listed;
    // the folder of an attached file is named once the deals are read, as each deal shows it, never by its marker
    const named = ATTACHED_FOLDER_ASKED.test(said) ? undefined : said;
    const listing = (folder?: string) => `Listed the documents ${folder ? `in ${quoted(folder)} ` : ''}by priority`;
    const listingAt = this.run.steps.length;
    const step = this.run.step({ kind: 'search', text: listing(named) });
    const got = await this.run.kit.folder(this.run.question.deals, said, lookFor);
    step.text = listing(got.asked ?? named);
    if (!got.docs.length) {
      Object.assign(step, { result: got.folders.length ? 'no documents' : 'no such folder', done: true });
      if (got.folders.length) {
        return this.run.refuse(`The folder ${got.folders.join('; ')} has no documents that can be read.`);
      }
      const near = got.near.length ? ` The data room's folders include: ${got.near.join('; ')}.` : '';
      return this.run.refuse(
        `No folder answers to:\n${asData(said)}\n${near} Name a folder that is there, or search instead.`);
    }
    const label = got.folders.join('; ');
    const key = folderReadKey(label, got.docs);
    const alias = `${key}|${look}`;
    const previous = this.lists.get(alias);
    const folder = previous ?? { label, key, docs: got.docs };
    this.lists.set(asked, folder);
    this.lists.set(alias, folder);
    // Keep one listing step when two names resolve to the same folder.
    if (previous) {
      this.run.steps.splice(listingAt, 1);
    } else {
      Object.assign(step, { result: `${got.docs.length} ${noun(got.docs.length, 'document')}`, done: true });
    }
    return folder;
  }

  /** the conversation (or, outside one, this run), the deals and the folder: what an ask and a place are kept by */
  private whereKey(key: string): string {
    const { question, progress } = this.run;
    const conversation = question.conversation ?? `run ${question.runId ?? progress.t0}`;
    return `${conversation}|${[...question.deals].sort().join(',')}|${key}`;
  }

  /** what the main session is told when a large folder waits for the person to agree */
  private askFirst(label: string, total: number, readBefore: number, toRead: number, earlier: string): string {
    const notYet = readBefore ? `, ${toRead} of them not read yet` : '';
    const which = readBefore ? `the other ${toRead}` : `all ${toRead} of them`;
    return `${label} has ${total} documents${notYet}, more than the ${this.limits.folderDocs} that are read without `
      + `asking.${earlier} Nothing more has been read. Answer now, with no tool, by asking the person whether to read `
      + `${which}, saying how many there are. If they agree, use the folder tool with the same folder and lookFor and `
      + '"all": true.';
  }

  /** the batches: `width` documents each, a blackline with its clean draft (`batchesOf`) */
  private batches(todo: DealDoc[]): Batch[] {
    return batchesOf(todo, this.run.kit.cleanDrafts, this.limits.width);
  }
}
