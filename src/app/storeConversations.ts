import { fail, ok, signedOut, type Result } from '../domain/result';
import type { SuggestedEntry } from '../domain/suggested';
import { suggestionPair } from '../domain/suggestionPair';
import type { ConversationStore } from '../ports';
import { scopeOfKey } from './conversationScope';
import { settled } from './settled';
import type { Message, State } from './state';
import type { Store } from './store';
import { localConversations, merged } from './threads';

type SuggestionWrite = { key: string; entry: SuggestedEntry };

const samePair = (left: SuggestedEntry, right: SuggestedEntry) =>
  left.answer === right.answer && left.question === right.question;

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

/** #1120: Recovery fills missing facts without replacing a proposal or verdict kept on the copy. */
function missingCopiedFact(saved: SuggestedEntry | undefined, entry: SuggestedEntry) {
  if (!saved) return true;
  if (entry.putAway) return !saved.putAway;
  if (entry.proposed) return !saved.proposed && (!saved.verdict || saved.text === entry.text);
  return !saved.verdict && (!saved.proposed || saved.text === entry.text);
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

function withSuggestion(suggested: State['suggested'], { key, entry }: SuggestionWrite): State['suggested'] {
  const entries = suggested[key] ?? [];
  const index = entries.findIndex((previous) => samePair(previous, entry));
  const previous = entries[index];
  const facts = previous ? [entry, previous] : [entry];
  const folded = suggestionPair(entry, (matches) => facts.find(matches));
  const next = [...entries];
  next[index === -1 ? next.length : index] = folded;
  return { ...suggested, [key]: next };
}

/** Keeps the Store's conversation restore and save paths together. */
export class ConversationThreads {
  private readonly port: ConversationStore;
  private restore: Promise<Result<void>> | undefined;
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
    this.restore = this.store.track(this.load(true));
    return this.restore;
  }

  async restored(): Promise<Result<void>> {
    const restoring = this.restore ?? this.startRestore();
    const result = await restoring;
    // #1739: Refuse this intake and let the next attempt retry the unavailable history.
    if (!result.ok && this.restore === restoring) this.restore = undefined;
    return result;
  }

  /**
   * A locally kept message is shared when the folder is available again. If neither copy could be saved,
   * keep the text in the window with Retry, or in the composer when intake was refused.
   */
  async keep(key: string, messages: Message[], intake = false): Promise<Result<void>> {
    const person = this.store.get().user?.name;
    const r = await settled(() => this.port.save(key, messages));
    if (person !== this.store.get().user?.name) return r;
    if (r.ok || keptOnPc(r)) this.unsavedThreads.delete(key);
    else if (!intake) this.unsavedThreads.set(key, messages);
    return this.reportKeep(r, intake);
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
        if (person !== this.store.get().user?.name) return;
        for (const fact of copiedSuggestionFacts(entry, ids)) {
          await this.keepCopiedSuggestion(key, fact, person);
        }
      }
    });
  }

  /** A thread and its suggestion facts can be saved in different attempts. */
  private async keepCopiedSuggestion(key: string, entry: SuggestedEntry, person: string | undefined) {
    const saved = this.store.get().suggested[key]?.find((fact) => samePair(fact, entry));
    if (sameSuggestionFact(saved, entry)) {
      const pending = [...this.unsavedSuggestions].find((write) =>
        write.key === key && samePair(write.entry, entry) && sameSuggestionFact(write.entry, entry));
      if (pending) return this.saveSuggestion(pending, person);
    }
    if (missingCopiedFact(saved, entry)) return this.keepSuggestionWrite({ key, entry }, person);
  }

  /** A repeated dismissal is complete once kept. A refusal still has the exact write to retry. */
  private async keepSuggestionWrite(write: SuggestionWrite, person: string | undefined): Promise<Result<void>> {
    const { key, entry } = write;
    const state = this.store.get();
    const sameDismissal = (fact: SuggestedEntry) => fact.putAway && samePair(fact, entry);
    if (entry.putAway && person === state.user?.name && state.suggested[key]?.some(sameDismissal)) {
      const pending = [...this.unsavedSuggestions].find((write) => write.key === key && sameDismissal(write.entry));
      return pending ? this.saveSuggestion(pending, person) : ok(undefined);
    }
    return this.saveSuggestion(write, person);
  }

  private async saveSuggestion(write: SuggestionWrite, person: string | undefined): Promise<Result<void>> {
    if (person !== this.store.get().user?.name) return fail(signedOut('Sign in to save suggestions'));
    const result = await settled(() => this.port.saveSuggested(write.key, write.entry));
    const state = this.store.get();
    if (person !== state.user?.name) return fail(signedOut('Sign in to save suggestions'));
    if (result.ok || keptOnPc(result)) this.unsavedSuggestions.delete(write);
    else this.unsavedSuggestions.add(write);
    this.store.publishThreads(state.threads, withSuggestion(state.suggested, write));
    return this.reportKeep(result);
  }

  clearRetries() {
    this.unsavedSuggestions.clear();
    this.unsavedThreads.clear();
  }

  /** One notice can replace an identical one. Its Retry keeps every exact suggestion still waiting. */
  private async retryKeeps(person: string | undefined) {
    for (const [key, messages] of [...this.unsavedThreads]) {
      if (person !== this.store.get().user?.name) return;
      await this.keep(key, this.store.get().threads[key] ?? messages);
    }
    for (const write of [...this.unsavedSuggestions]) {
      await this.inSuggestionOrder(async () => {
        if (this.unsavedSuggestions.has(write)) await this.saveSuggestion(write, person);
      });
    }
  }

  private reportKeep(r: Result<void>, intake = false): Result<void> {
    if (r.ok) {
      this.keepFailed = false;
      return r;
    }
    const person = this.store.get().user?.name;
    const retry = intake ? undefined : { label: 'Retry', run: () => void this.store.track(this.retryKeeps(person)) };
    if (!this.store.services.conversations) {
      this.store.toast('Conversation not saved — browser storage is full.', 'warn', retry, true);
      return r;
    }
    // #1739: A bridge refusal can report unreachable before the PC copy has been written.
    if (!keptOnPc(r)) {
      const why = r.error.kind === 'failed' && r.error.reason === 'diskFull'
        ? 'the disk is full' : 'this PC’s copy can’t be written';
      const where = intake ? 'The question is still in the composer.' : 'Your message is still here to copy or retry.';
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
  private keepFailed = false;

  /** A restore or peer read must publish before a queued suggestion write can update the same state. */
  private inSuggestionOrder<T>(work: () => Promise<T>): Promise<T> {
    const run = this.suggestionWork.then(work);
    this.suggestionWork = run.catch(() => undefined);
    return run;
  }

  /** A pending answer from a session that ended is shown as failed, ready to retry. */
  load(resume = false): Promise<Result<void>> {
    const person = this.store.get().user?.name;
    return this.inSuggestionOrder(() => this.loadThreads(person, resume));
  }

  private async loadThreads(person: string | undefined, resume: boolean): Promise<Result<void>> {
    const [result, suggested] = await Promise.all([
      settled(() => this.port.load()), settled(() => this.port.loadSuggested()),
    ]);
    if (!result.ok) return result;
    if (!suggested.ok) return suggested;
    // #1739: A read under the previous identity cannot publish into the active session.
    if (person !== this.store.get().user?.name) return fail(signedOut('Sign in to load conversations'));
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
    const entries = [...this.unsavedSuggestions].reduce(withSuggestion, suggested.value);
    this.store.publishThreads(threads, entries);
    for (const key of unkept) this.store.track(this.keep(key, threads[key]));
    return ok(undefined);
  }
}
