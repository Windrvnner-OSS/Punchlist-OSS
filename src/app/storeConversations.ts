import { noticeEffect } from './noticeIntents';
import { fail, ok, signedOut, type Result } from '../domain/result';
import type { ConversationStore } from '../ports';
import { settled } from './settled';
import type { Message } from './state';
import type { Store } from './store';
import { localConversations, merged } from './threads';

/** Keeps the Store's conversation restore and save paths together. */
export class ConversationThreads {
  private readonly port: ConversationStore;
  private restore: Promise<Result<void>> | undefined;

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
    const r = await settled(() => this.port.save(key, messages));
    if (r.ok) {
      this.keepFailed = false;
      return r;
    }
    const retry = intake ? undefined : noticeEffect(this.store, 'Retry', 'local', () =>
      this.store.track(this.keep(key, this.store.get().threads[key] ?? messages)));
    if (!this.store.services.conversations) {
      this.store.toast('Conversation not saved — browser storage is full.', 'warn', retry, true);
      return r;
    }
    // #1739: A bridge refusal can report unreachable before the PC copy has been written.
    if (!('keptLocally' in r && r.keptLocally === true)) {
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

  /** A pending answer from a session that ended is shown as failed, ready to retry. */
  async load(resume = false): Promise<Result<void>> {
    const person = this.store.get().user?.name;
    const result = await settled(() => this.port.load());
    if (!result.ok) return result;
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
    this.store.publishThreads(threads);
    for (const key of unkept) this.store.track(this.keep(key, threads[key]));
    return ok(undefined);
  }
}
