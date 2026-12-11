import { conversationVersion } from '../domain/conversationEvent';
import { samePerson } from '../domain/names';
import { noticeEffect, noticeIntentsFor } from './noticeIntents';
import { fail, ok, signedOut, type Result } from '../domain/result';
import type { SuggestedEntry } from '../domain/suggested';
import { missingCopiedFact, sameSuggestionPair, suggestionPair } from '../domain/suggestionPair';
import type { ConversationStore } from '../ports';
import type { ConversationDamage, ConversationDelivery, ConversationFollowUpInput } from '../ports/conversations';
import { type FollowUpResume, runConversationFollowUps, showHeldFollowUps } from './conversationFollowUps';
import { scopeOfKey } from './conversationScope';
import { settled } from './settled';
import type { Message, State } from './state';
import type { Store } from './store';
import { localConversations, merged, readConversationParts, sameMessageContent, versionedMessages } from './threads';
import { noted } from '../ports/errorNotes';
import { whenSettled } from '../domain/errors';

export const CHECKING_DELIVERY = 'Checking delivery. Conversation saved on this PC.';
export const HISTORY_ARRIVING = 'Conversation history still arriving.';

type ReplyOrigin = { person: string | undefined; followUp?: ConversationFollowUpInput };
type ThreadWrite = {
  key: string;
  messages: Message[];
  person: string | undefined;
  origin?: ReplyOrigin;
  refusal?: Result<void>;
};

type SuggestionWrite = { key: string; entry: SuggestedEntry; mode?: 'copy' };

function sameSuggestionFact(saved: SuggestedEntry | undefined, entry: SuggestedEntry) {
  if (!saved) return false;
  if (entry.proposed) {
    return saved.proposed === true && saved.text === entry.text && saved.order === entry.order;
  }
  if (entry.verdict) {
    return saved.text === entry.text &&
      saved.verdict?.verdict === entry.verdict.verdict && saved.verdict.why === entry.verdict.why;
  }
  return saved.putAway === true;
}

function copiedSuggestionFacts(
  entry: SuggestedEntry, ids: Readonly<Record<string, string>>, versions: ReadonlyMap<string, string>,
): SuggestedEntry[] {
  const { answer, answerVersion, question, text, order, proposed, putAway, verdict } = entry;
  const pair = {
    answer, question: ids[question] ?? question, text,
    ...(answerVersion ? { answerVersion: versions.get(answerVersion) ?? answerVersion } : {}),
  };
  const facts: SuggestedEntry[] = [];
  if (proposed) facts.push({ ...pair, proposed, order });
  if (putAway) facts.push({ ...pair, putAway });
  if (verdict) facts.push({ ...pair, verdict });
  return facts;
}

function pairedVersions(
  originals: Message[], copies: (Message | undefined)[], eventOf: ConversationStore['savedEvent'],
) {
  const versions = new Map<string, string>();
  if (!eventOf) return versions;
  for (const [index, original] of originals.entries()) {
    const before = eventOf(original);
    const copied = copies[index];
    const after = copied && eventOf(copied);
    if (before && after) versions.set(conversationVersion(before), conversationVersion(after));
  }
  return versions;
}

function keptOnPc(result: Result<void>) {
  return 'keptLocally' in result && result.keptLocally === true;
}

function withSuggestion(suggested: State['suggested'], { key, entry, mode }: SuggestionWrite): State['suggested'] {
  const entries = suggested[key] ?? [];
  const previous = entries.find((fact) => sameSuggestionPair(fact, entry));
  // #1120: A refused recovery write still fills gaps when the Store reloads facts from peers.
  if (mode === 'copy' && !missingCopiedFact(previous, entry)) return suggested;
  const facts = previous ? [entry, previous] : [entry];
  const folded = suggestionPair(entry, (matches) => facts.find(matches));
  return replaceSuggestion(suggested, key, folded);
}

function replaceSuggestion(suggested: State['suggested'], key: string, entry: SuggestedEntry) {
  const next = [...(suggested[key] ?? [])];
  const index = next.findIndex((previous) => sameSuggestionPair(previous, entry));
  next[index === -1 ? next.length : index] = entry;
  return { ...suggested, [key]: next };
}

/** Keeps the Store's conversation restore and save paths together. */
export class ConversationThreads {
  private readonly port: ConversationStore;
  private restore: Promise<Result<void>> | undefined;
  private reloaded: Promise<void> = Promise.resolve();
  private suggestionWork: Promise<unknown> = Promise.resolve();
  private readonly unsavedSuggestions = new Set<SuggestionWrite>();
  private deliveryNotice?: number;
  private historyNotice?: number;
  private readonly unsavedThreads = new Set<ThreadWrite>();
  private readonly interruptedReplies = new Set<string>();

  constructor(private readonly store: Store) {
    this.port = store.services.conversations ?? localConversations(store.services.local);
  }

  watch(onChange: () => void) {
    return this.port.watch?.(onChange);
  }

  /** Saved messages and suggestions that could not be read and are kept as saved (the chats command names them). */
  damage(): ConversationDamage[] {
    return this.port.damage?.() ?? [];
  }

  startRestore() {
    this.restore = this.load(true);
    return this.store.track(this.restore);
  }

  async restored(): Promise<Result<void>> {
    await this.reloaded;
    const restoring = this.restore ?? this.startRestore();
    const result = await restoring;
    // #1739: Let the next attempt retry unavailable history.
    if (!result.ok && this.restore === restoring) this.restore = undefined;
    return result;
  }

  /**
   * A locally kept message is shared when the folder is available again. If neither copy could be saved,
   * keep the accepted text with Retry, or report that the question was not saved.
   */
  async keep(key: string, content: Message[] | SuggestionWrite, intake = false,
    origin?: ReplyOrigin, retryWrite?: ThreadWrite): Promise<Result<void>> {
    const person = origin ? origin.person : this.store.get().user?.name;
    const r = Array.isArray(content)
      ? await this.saveThread(retryWrite ?? { key, messages: content, person, origin }, intake)
      : await this.saveSuggestion(content, person);
    return this.reportKeep(r, intake, person);
  }

  private reportKeep(r: Result<void>, intake: boolean, person: string | undefined): Result<void> {
    if (!samePerson(person, this.store.get().user?.name)) return r;
    this.showDelivery();
    if (r.ok) {
      this.keepFailed = false;
      return r;
    }
    const retry = intake ? undefined : noticeEffect(this.store, 'Retry', 'local', () =>
      this.store.track(this.retryKeeps(person)));
    if (!this.store.services.conversations) {
      this.store.toast('Conversation not saved — local storage is full.', 'warn', retry, true);
      return r;
    }
    // #1739: A bridge refusal can report unreachable before the PC copy has been written.
    if (!keptOnPc(r)) {
      const why = r.error.kind === 'failed' && r.error.reason === 'diskFull'
        ? 'the disk is full' : 'this PC’s copy can’t be written';
      const where = intake ? 'The question was not accepted.' : 'Your message is still here to copy or retry.';
      this.store.toast(`Conversation not saved — ${why}. ${where}`, 'warn', retry, true);
      return r;
    }
    if (!this.keepFailed) {
      const where = r.error.kind === 'storageFull'
        ? 'Conversation not saved for your other PCs — the disk is full. It is kept on this PC.'
        : 'Conversation not saved for your other PCs — the Punchlist folder can’t be reached. '
          + 'It is kept on this PC and saved when the folder is back.';
      this.store.toast(where, 'warn', undefined, true);
    }
    this.keepFailed = true;
    return ok(undefined);
  }

  private async saveThread(write: ThreadWrite, intake: boolean) {
    const { key, messages, origin } = write;
    const result = await settled(() => origin
      ? this.port.save(key, messages, origin.person, origin.followUp) : this.port.save(key, messages));
    if (result.ok || keptOnPc(result)) this.unsavedThreads.delete(write);
    else if (!intake) {
      write.refusal = result;
      this.unsavedThreads.add(write);
    }
    return result;
  }

  saveReply(key: string, message: Message, person: string | undefined, followUp?: ConversationFollowUpInput) {
    return this.store.track(this.complete(key, message, { person, followUp }));
  }

  private async complete(key: string, message: Message, origin: ReplyOrigin) {
    const saved = await this.keep(key, [message], false, origin);
    this.publishCommittedThread(key, origin.person);
    if (!saved.ok) return saved;
    const event = this.port.savedEvent?.(message);
    if (event && origin.followUp && samePerson(origin.person, this.store.get().user?.name)) {
      await runConversationFollowUps(this.store, event);
    }
    return ok(event);
  }

  private publishCommittedThread(key: string, person: string | undefined) {
    if (!samePerson(person, this.store.get().user?.name)) return;
    const saved = this.port.committedThread?.(key)?.map((message) => this.displayMessage(message, false));
    if (!saved) return;
    this.store.publishThread(key, versionedMessages(saved, this.unkeptMessages(key, person), this.port.savedEvent));
    this.resumeFollowUps('passive');
  }

  resumeAfterRestore() {
    this.store.track(this.restored().then(() => this.resumeFollowUps()));
  }

  resumeFollowUps(resume: FollowUpResume = 'explicit') {
    const store = this.store;
    if (store.get().boot.stage === 'ready' && this.port.followUps?.().length) {
      store.track(runConversationFollowUps(store, undefined, resume));
    }
  }

  private unkeptMessages(key: string, person: string | undefined) {
    return [...this.unsavedThreads].flatMap((write) =>
      write.key === key && samePerson(person, write.person) ? write.messages : []);
  }

  keepSuggested(key: string, entry: SuggestedEntry): Promise<Result<void>> {
    const person = this.store.get().user?.name;
    return this.inSuggestionOrder(() => this.keepSuggestionWrite({ key, entry }, person));
  }

  async copyThreads(dealId: string, ids: Readonly<Record<string, string>>) {
    const person = this.store.get().user?.name;
    for (const [key, messages] of Object.entries(this.store.get().threads)) {
      if (!samePerson(person, this.store.get().user?.name)) return;
      const scope = scopeOfKey(key);
      if (!scope || scope.kind === 'all' || scope.dealId !== dealId) continue;
      const moved = key.split(':').map((part) => ids[part] ?? part).join(':');
      if (moved === key) continue;
      const versions = await this.copyMessageVersions(moved, messages);
      if (!samePerson(person, this.store.get().user?.name)) return;
      await this.copySuggestions(key, moved, ids, versions);
    }
  }

  private async copyMessageVersions(key: string, messages: Message[]) {
    const eventOf = this.port.savedEvent;
    let copies = this.store.get().threads[key] ?? [];
    if (!copies.length) {
      copies = messages.map(({ event: _event, replaces: _replaces, contextEvents: _context, ...message }) => message);
      const saved = await this.store.setThread(key, copies);
      if (saved.ok) return pairedVersions(messages, copies, eventOf);
    }
    const matches = messages.map((message) => {
      const identical = copies.filter((copy) => sameMessageContent(copy, message));
      return identical.length === 1 ? identical[0] : undefined;
    });
    return pairedVersions(messages, matches, eventOf);
  }

  /** Recovery keeps the answer IDs and writes each folded suggestion as separate facts about the copied question. */
  private copySuggestions(
    original: string, key: string, ids: Readonly<Record<string, string>>, versions: ReadonlyMap<string, string>,
  ): Promise<void> {
    const person = this.store.get().user?.name;
    return this.inSuggestionOrder(async () => {
      const entries = this.store.get().suggested[original] ?? [];
      for (const entry of entries) {
        if (!samePerson(person, this.store.get().user?.name)) return;
        for (const fact of copiedSuggestionFacts(entry, ids, versions)) {
          await this.keepCopiedSuggestion(key, fact, person);
        }
      }
    });
  }

  /** A thread and its suggestion facts can be saved in different attempts. */
  private async keepCopiedSuggestion(key: string, entry: SuggestedEntry, person: string | undefined) {
    if (!samePerson(person, this.store.get().user?.name)) return;
    const saved = this.store.get().suggested[key]?.find((fact) => sameSuggestionPair(fact, entry));
    if (sameSuggestionFact(saved, entry)) {
      const pending = [...this.unsavedSuggestions].find((write) =>
        write.key === key && sameSuggestionPair(write.entry, entry) && sameSuggestionFact(write.entry, entry));
      if (pending) return this.keep(pending.key, pending);
    }
    if (missingCopiedFact(saved, entry)) return this.keep(key, { key, entry, mode: 'copy' });
  }

  /** A repeated dismissal is complete once kept. A refusal still has the exact write to retry. */
  private async keepSuggestionWrite(write: SuggestionWrite, person: string | undefined): Promise<Result<void>> {
    const { key, entry } = write;
    const state = this.store.get();
    if (!samePerson(person, state.user?.name)) return fail(signedOut('Sign in to save suggestions'));
    const sameDismissal = (fact: SuggestedEntry) => fact.putAway && sameSuggestionPair(fact, entry);
    if (entry.putAway && state.suggested[key]?.some(sameDismissal)) {
      const pending = [...this.unsavedSuggestions].find((write) => write.key === key && sameDismissal(write.entry));
      return pending ? this.keep(pending.key, pending) : ok(undefined);
    }
    return this.keep(write.key, write);
  }

  private async saveSuggestion(write: SuggestionWrite, person: string | undefined): Promise<Result<void>> {
    const { key, entry, mode } = write;
    const result: Awaited<ReturnType<ConversationStore['saveSuggested']>> = await settled(() =>
      mode ? this.port.saveSuggested(key, entry, mode) : this.port.saveSuggested(key, entry));
    const state = this.store.get();
    if (!samePerson(person, state.user?.name)) return fail(signedOut('Sign in to save suggestions'));
    if (result.ok || keptOnPc(result)) {
      this.retireSupersededVerdicts(write);
      this.unsavedSuggestions.delete(write);
    } else {
      this.unsavedSuggestions.add(write);
    }
    const suggested = result.ok && result.existing ? this.applyPeerSuggestion(state.suggested, key, result.existing)
      : withSuggestion(state.suggested, write);
    this.store.publishThreads(state.threads, suggested);
    return result;
  }

  /**
   * A saved verdict replaces an earlier unsaved verdict for the same answer and question (#1739). The set keeps
   * writes in the order they first failed, so a retried write retires only the pending writes before it.
   */
  private retireSupersededVerdicts(saved: SuggestionWrite) {
    const { key, entry } = saved;
    if (!entry.verdict) return;
    const pending = [...this.unsavedSuggestions];
    const position = pending.indexOf(saved);
    const older = position < 0 ? pending : pending.slice(0, position);
    for (const write of older) {
      if (write.key === key && write.entry.verdict && sameSuggestionPair(write.entry, entry)) {
        this.unsavedSuggestions.delete(write);
      }
    }
  }

  private applyPeerSuggestion(suggested: State['suggested'], key: string, existing: SuggestedEntry) {
    const saved = replaceSuggestion(suggested, key, existing);
    const pending = [...this.unsavedSuggestions].filter((write) =>
      write.key === key && sameSuggestionPair(write.entry, existing));
    return pending.reduce(withSuggestion, saved);
  }

  clearRetries() {
    this.clearDeliveryNotices();
    showHeldFollowUps(this.store);
    this.unsavedSuggestions.clear();
    this.interruptedReplies.clear();
  }

  /** One notice can replace an identical one. Its Retry keeps every exact suggestion still waiting. */
  private async retryKeeps(person: string | undefined) {
    for (const write of [...this.unsavedThreads]) {
      if (!samePerson(person, this.store.get().user?.name)) return;
      if (!samePerson(person, write.person)) continue;
      await this.keep(write.key, write.messages, false, write.origin, write);
      this.publishCommittedThread(write.key, person);
    }
    for (const write of [...this.unsavedSuggestions]) {
      await this.inSuggestionOrder(async () => {
        if (samePerson(person, this.store.get().user?.name) && this.unsavedSuggestions.has(write)) {
          await this.keep(write.key, write);
        }
      });
    }
  }

  private clearDeliveryNotices() {
    if (this.deliveryNotice !== undefined) this.store.hideToast(this.deliveryNotice);
    if (this.historyNotice !== undefined) this.store.hideToast(this.historyNotice);
    this.deliveryNotice = undefined;
    this.historyNotice = undefined;
  }

  private showDelivery(status = this.port.delivery?.()) {
    if (!status) return;
    if (!status.pending.length || status.incomplete === false) this.clearResolvedNotices(status);
    if (status.pending.length && this.deliveryNotice === undefined) this.showPendingDelivery(status);
    if (status.incomplete && (!status.pending.length || status.causes?.length) && this.historyNotice === undefined) {
      this.historyNotice = this.store.toast(HISTORY_ARRIVING, 'warn', undefined, 'stays', status.causes?.join('\n'));
    }
  }

  private clearResolvedNotices(status: ConversationDelivery) {
    if (!status.pending.length && this.deliveryNotice !== undefined) {
      this.store.hideToast(this.deliveryNotice);
      this.deliveryNotice = undefined;
    }
    if (!status.incomplete && this.historyNotice !== undefined) {
      this.store.hideToast(this.historyNotice);
      this.historyNotice = undefined;
    }
  }

  private showPendingDelivery(status: ConversationDelivery) {
    const check = this.port.checkDelivery?.bind(this.port);
    if (!check) return;
    const person = this.store.get().user?.name;
    const action = noticeIntentsFor(this.store).create('Check now', 'local', async () => {
      const result = await settled(check);
      if (!samePerson(person, this.store.get().user?.name)) return fail(signedOut('Sign in to check delivery'));
      if (!result.ok) return { ...result, keepNotice: true };
      this.showDelivery(result.value);
      if (result.value.pending.length) {
        return { ...fail({ kind: 'unreachable', message: 'Still checking conversation delivery.' }), keepNotice: true };
      }
      return ok({ kind: 'action', data: null });
    });
    const causes = [...new Set(status.pending.flatMap(({ cause }) => cause ? [cause] : []))].join('\n');
    this.deliveryNotice = this.store.toast(CHECKING_DELIVERY,
      'warn', action, 'stays', causes || undefined);
  }

  private keepFailed = false;

  /** A restore or peer read must publish before a queued suggestion write can update the same state. */
  private inSuggestionOrder<T>(work: () => Promise<T>): Promise<T> {
    const run = this.suggestionWork.then(work);
    this.suggestionWork = whenSettled(run);
    return run;
  }

  /** A pending answer from a session that ended is shown as failed, ready to retry. */
  load(resume = false): Promise<Result<void>> {
    const person = this.store.get().user?.name;
    const loading = this.inSuggestionOrder(() => this.loadThreads(person, resume));
    if (!resume) this.waitForReload(loading);
    void loading.then((result) => {
      if (result.ok) this.resumeFollowUps('passive');
    }).catch((error) => noted(error, 'recovering conversation follow-ups'));
    return loading;
  }

  /** #1120: Wait for refreshed suggestions, and keep the last restore result if a background read fails. */
  private waitForReload(loading: Promise<Result<void>>) {
    const restoring = this.restore;
    this.reloaded = loading.then((result) => {
      if (result.ok && (this.restore === restoring || this.restore === undefined)) this.restore = loading;
    }, (error) => noted(error, 'loading the conversations'));
  }

  private async loadThreads(person: string | undefined, resume: boolean): Promise<Result<void>> {
    const [result, suggested] = await readConversationParts(this.port);
    if (!result.ok) return result;
    // #1739: A read under the previous identity cannot publish into the active session.
    if (!samePerson(person, this.store.get().user?.name)) return fail(signedOut('Sign in to load conversations'));
    const current = this.store.get().threads;
    const threads: Record<string, Message[]> = {};
    const unkept: string[] = [];
    const keys = new Set([...Object.keys(current), ...Object.keys(result.value)]);
    this.addUnkeptKeys(keys, person);
    for (const key of keys) {
      const saved = (result.value[key] ?? []).map((message) => this.displayMessage(message, resume));
      if (this.port.savedEvent) {
        threads[key] = versionedMessages(saved, this.unkeptMessages(key, person), this.port.savedEvent);
        continue;
      }
      const combined = merged(saved, current[key] ?? []);
      threads[key] = combined.list;
      if (combined.unkept) unkept.push(key);
    }
    const entries = suggested.ok ? this.mergeUnsavedSuggestions(suggested.value) : undefined;
    this.store.publishThreads(threads, entries);
    this.showDelivery();
    if (resume) this.showUnsavedThread(person);
    for (const key of unkept) this.store.track(this.keep(key, threads[key]));
    return suggested.ok ? ok(undefined) : this.retrySuggestionRead(person);
  }

  private addUnkeptKeys(keys: Set<string>, person: string | undefined) {
    for (const write of this.unsavedThreads) {
      if (samePerson(write.person, person)) keys.add(write.key);
    }
  }

  private displayMessage(message: Message, resume: boolean): Message {
    if (message.state !== 'pending') return message;
    const event = message.event;
    const key = event && JSON.stringify([event.id, event.digest]);
    if (resume && key) this.interruptedReplies.add(key);
    if (resume || (key && this.interruptedReplies.has(key))) return { ...message, state: 'failed' };
    return message;
  }

  private showUnsavedThread(person: string | undefined) {
    const unsaved = [...this.unsavedThreads].find((write) => samePerson(person, write.person));
    if (unsaved?.refusal) this.reportKeep(unsaved.refusal, false, person);
  }

  private mergeUnsavedSuggestions(saved: State['suggested']) {
    return [...this.unsavedSuggestions].reduce(withSuggestion, saved);
  }

  /** #1120: Messages are already readable. A second refusal leaves the restore eligible for its usual retry. */
  private async retrySuggestionRead(person: string | undefined): Promise<Result<void>> {
    const suggested = await settled(() => this.port.loadSuggested());
    if (!suggested.ok) return suggested;
    const state = this.store.get();
    if (!samePerson(person, state.user?.name)) return fail(signedOut('Sign in to load conversations'));
    this.store.publishThreads(state.threads, this.mergeUnsavedSuggestions(suggested.value));
    return ok(undefined);
  }
}
