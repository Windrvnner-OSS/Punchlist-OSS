import { samePerson } from '../domain/names';
import { noticeEffect } from './noticeIntents';
import { fail, ok, signedOut, type Result } from '../domain/result';
import type { SuggestedEntry } from '../domain/suggested';
import { missingCopiedFact, sameSuggestionPair, suggestionPair } from '../domain/suggestionPair';
import type { ConversationStore } from '../ports';
import type { ConversationSaveResult } from '../ports/conversations';
import { scopeOfKey } from './conversationScope';
import { settled } from './settled';
import type { Message, State } from './state';
import type { Store } from './store';
import { localConversations, merged } from './threads';
import { noted } from '../ports/errorNotes';
import { whenSettled } from '../domain/errors';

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

function copiedSuggestionFacts(entry: SuggestedEntry, ids: Readonly<Record<string, string>>): SuggestedEntry[] {
  const { answer, question, text, order, proposed, putAway, verdict } = entry;
  const pair = { answer, question: ids[question] ?? question, text };
  const facts: SuggestedEntry[] = [];
  if (proposed) facts.push({ ...pair, proposed, order });
  if (putAway) facts.push({ ...pair, putAway });
  if (verdict) facts.push({ ...pair, verdict });
  return facts;
}

function keptOnPc(result: Result<void>) {
  return 'keptLocally' in result && result.keptLocally === true;
}

function interruptedSaveNotice(result: ConversationSaveResult): string | undefined {
  if (result.localOutcomeUnknown) return 'Could not confirm which conversation messages were saved on this PC.';
  if (result.savedMessageIds?.length) return 'Conversation partly saved. The remaining messages were not saved.';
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
  private readonly unsavedThreads = new Map<string, Message[]>();

  constructor(private readonly store: Store) {
    this.port = store.services.conversations ?? localConversations(store.services.local);
  }

  watch(onChange: () => void) {
    return this.port.watch?.(onChange);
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
  async keep(key: string, content: Message[] | SuggestionWrite, intake = false): Promise<Result<void>> {
    const person = this.store.get().user?.name;
    const r: ConversationSaveResult = Array.isArray(content)
      ? await this.saveThread(key, content, intake, person)
      : await this.saveSuggestion(content, person);
    if (!samePerson(person, this.store.get().user?.name)) return r;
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
    const interrupted = interruptedSaveNotice(r);
    if (interrupted) {
      this.store.toast(interrupted, 'warn', retry, true);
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

  private async saveThread(key: string, messages: Message[], intake: boolean, person: string | undefined) {
    const result = await settled(() => this.port.save(key, messages));
    if (!samePerson(person, this.store.get().user?.name)) return result;
    if (result.ok || keptOnPc(result)) this.unsavedThreads.delete(key);
    else if (!intake) this.unsavedThreads.set(key, messages);
    return result;
  }

  keepSuggested(key: string, entry: SuggestedEntry): Promise<Result<void>> {
    const person = this.store.get().user?.name;
    return this.inSuggestionOrder(() => this.keepSuggestionWrite({ key, entry }, person));
  }

  async copyThreads(dealId: string, ids: Readonly<Record<string, string>>) {
    for (const [key, messages] of Object.entries(this.store.get().threads)) {
      const scope = scopeOfKey(key);
      if (!scope || scope.kind === 'all' || scope.dealId !== dealId) continue;
      const moved = key.split(':').map((part) => ids[part] ?? part).join(':');
      if (moved === key) continue;
      if (!this.store.get().threads[moved]?.length) this.store.setThread(moved, messages);
      await this.copySuggestions(key, moved, ids);
    }
  }

  /** Recovery keeps the answer IDs and writes each folded suggestion as separate facts about the copied question. */
  private copySuggestions(original: string, key: string, ids: Readonly<Record<string, string>>): Promise<void> {
    const person = this.store.get().user?.name;
    return this.inSuggestionOrder(async () => {
      const entries = this.store.get().suggested[original] ?? [];
      for (const entry of entries) {
        if (!samePerson(person, this.store.get().user?.name)) return;
        for (const fact of copiedSuggestionFacts(entry, ids)) {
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
    this.unsavedSuggestions.clear();
    this.unsavedThreads.clear();
  }

  /** One notice can replace an identical one. Its Retry keeps every exact suggestion still waiting. */
  private async retryKeeps(person: string | undefined) {
    for (const [key, messages] of [...this.unsavedThreads]) {
      if (!samePerson(person, this.store.get().user?.name)) return;
      await this.keep(key, this.store.get().threads[key] ?? messages);
    }
    for (const write of [...this.unsavedSuggestions]) {
      await this.inSuggestionOrder(async () => {
        if (samePerson(person, this.store.get().user?.name) && this.unsavedSuggestions.has(write)) {
          await this.keep(write.key, write);
        }
      });
    }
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
    const [result, suggested] = await Promise.all([
      settled(() => this.port.load()), settled(() => this.port.loadSuggested()),
    ]);
    if (!result.ok) return result;
    // #1739: A read under the previous identity cannot publish into the active session.
    if (!samePerson(person, this.store.get().user?.name)) return fail(signedOut('Sign in to load conversations'));
    const current = this.store.get().threads;
    const threads: Record<string, Message[]> = {};
    const unkept: string[] = [];
    for (const key of new Set([...Object.keys(current), ...Object.keys(result.value)])) {
      const saved = (result.value[key] ?? []).map((message): Message =>
        resume && message.state === 'pending' ? { ...message, state: 'failed' } : message);
      const combined = merged(saved, current[key] ?? []);
      threads[key] = combined.list;
      if (combined.unkept) unkept.push(key);
    }
    const entries = suggested.ok ? this.mergeUnsavedSuggestions(suggested.value) : undefined;
    this.store.publishThreads(threads, entries);
    for (const key of unkept) this.store.track(this.keep(key, threads[key]));
    return suggested.ok ? ok(undefined) : this.retrySuggestionRead(person);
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
