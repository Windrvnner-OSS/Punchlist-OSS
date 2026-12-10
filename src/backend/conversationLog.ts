import { isDeepStrictEqual } from 'node:util';
import { chained, isKind } from '../domain/errors';
import { samePerson } from '../domain/names';
import { errorChainTextWithModel, failedAs, ok, fail, type Result } from '../domain/result';
import { decodeSuggested, type SuggestedEntry } from '../domain/suggested';
import { missingCopiedFact } from '../domain/suggestionPair';
import type { ConversationStore, KeptMessage } from '../ports';
import type { ConversationEvent, ConversationFollowUp, ConversationFollowUpInput } from '../ports/conversations';
import { noted } from '../ports/errorNotes';
import { ConversationDeliveryLog, type ConversationFolders } from './conversationDelivery';
import { suggestionLog } from './conversationLogSuggestions';
import { conversationRows, sealConversation, type MessageLine } from './conversationSave';
import {
  compareConversationVersions, conversationEventKey, nextConversationOrder, projectConversation,
} from './conversationReplay';
import { validConversationOrder } from './journalOrder';
import type { SealedSave } from './sealedSave';

type ConversationLogOptions = ConversationFolders & { user: () => string; clock?: () => string; pollMs?: number };

function loaded<Value>(read: () => Value): Result<Value> {
  try {
    return ok(read());
  } catch (error) {
    return failedAs('unreachable', 'The Punchlist folder could not be read', error);
  }
}

class ConversationReplay {
  private person?: string;
  private readonly saves = new Set<string>();
  private readonly messages = new Map<string, MessageLine[]>();
  private readonly projections = new Map<string, ReturnType<typeof projectConversation>>();
  private readonly missing = new Set<string>();
  private readonly messagesByEvent = new Map<string, MessageLine>();
  private readonly savedObjects = new WeakMap<KeptMessage, ConversationEvent>();
  private readonly floor = new Map<string, number>();
  readonly suggestions = suggestionLog();
  readonly readFailures = new Set<string>();
  changed = false;

  matchesPerson(person: string): boolean {
    return samePerson(person, this.person);
  }

  forPerson(person: string): boolean {
    if (samePerson(person, this.person)) return false;
    this.person = person;
    this.saves.clear();
    this.messages.clear();
    this.projections.clear();
    this.messagesByEvent.clear();
    this.missing.clear();
    this.floor.clear();
    this.readFailures.clear();
    this.suggestions.clear();
    this.changed = true;
    return true;
  }

  knows(digest: string) {
    return this.saves.has(digest);
  }

  take(save: SealedSave, person: string) {
    if (this.saves.has(save.sealedDigest)) return;
    this.saves.add(save.sealedDigest);
    try {
      this.replayRows(save, person);
    } catch (error) {
      this.recordReadFailure(save, error);
    }
  }

  private recordReadFailure(save: SealedSave, error: unknown) {
    const cause = chained(`Replaying conversation save ${save.saveId}`, error);
    this.readFailures.add(errorChainTextWithModel(cause));
    noted(cause, 'reading conversation history');
    this.changed = true;
  }

  private replayRows(save: SealedSave, person: string) {
    const rows = conversationRows(save, person, (error) => this.recordReadFailure(save, error));
    for (const row of rows) {
      if (validConversationOrder(row.order)) {
        this.floor.set(row.key, Math.max(this.floor.get(row.key) ?? 0, row.order));
      }
      if ('s' in row) this.suggestions.take(row);
      else this.takeMessage(row);
      this.changed = true;
    }
  }

  private takeMessage(row: MessageLine) {
    const messages = this.messages.get(row.key) ?? [];
    messages.push(row);
    this.messages.set(row.key, messages);
    this.projections.delete(row.key);
    const key = conversationEventKey(row.event);
    this.messagesByEvent.set(key, row);
    this.missing.delete(key);
    if (row.replaces && validConversationOrder(row.order)) {
      const target = conversationEventKey(row.replaces);
      if (!this.messagesByEvent.has(target)) this.missing.add(target);
    }
  }

  private projection(key: string) {
    const cached = this.projections.get(key);
    if (cached) return cached;
    const projected = projectConversation(this.messages.get(key) ?? []);
    this.projections.set(key, projected);
    return projected;
  }

  thread(key: string) {
    const { visible } = this.projection(key);
    return visible.map(({ message, event }) => ({ ...message, event }));
  }

  threads() {
    return Object.fromEntries([...this.messages.keys()].map((key) => [key, this.thread(key)]));
  }

  provesFollowUp(job: ConversationFollowUp) {
    const predecessor = this.messagesByEvent.get(conversationEventKey(job.replaces));
    if (predecessor?.key !== job.key || predecessor.message.state !== 'pending' || predecessor.message.role !== 'ai') {
      return false;
    }
    const event = job.message.event;
    const successors = this.projection(job.key).superseded.get(predecessor);
    return !!event && !!successors?.some((row) => row.event.id === event.id && row.event.digest === event.digest);
  }

  history(key: string) {
    const { visible, superseded } = this.projection(key);
    return [...visible, ...superseded.keys()].sort(compareConversationVersions).map((version) => ({
      message: version.message, event: version.event,
      supersededBy: superseded.get(version)?.map((row) => row.event) ?? [],
    }));
  }

  incomplete() {
    return this.missing.size > 0 || this.readFailures.size > 0;
  }

  nextOrder(key: string) {
    return nextConversationOrder(this.floor.get(key));
  }

  newMessages(key: string, messages: KeptMessage[]) {
    return messages.flatMap((input) => {
      const { event, replaces, ...message } = input;
      const remembered = this.savedObjects.get(input);
      const target = remembered ?? replaces ?? event;
      const previous = target && this.messagesByEvent.get(conversationEventKey(target));
      // A retry starts a new run even when the interrupted predecessor was also saved as pending.
      const retry = !remembered && replaces && message.role === 'ai' && message.state === 'pending';
      if (!retry && previous?.key === key && isDeepStrictEqual(previous.message, message)) return [];
      return [{ input, message, ...(target ? { replaces: target } : {}) }];
    });
  }
  savedEvent(message: KeptMessage) {
    return this.savedObjects.get(message) ?? message.event;
  }

  rememberInputs(save: SealedSave, inputs: KeptMessage[]) {
    for (const [index, input] of inputs.entries()) {
      this.savedObjects.set(input, { id: save.events[index].id, digest: save.sealedDigest });
    }
  }

}

function watchLog(poll: () => boolean, pollMs: number) {
  const watchers = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  function stop() {
    if (timer) clearInterval(timer);
    timer = undefined;
  }
  return {
    watch(onChange: () => void) {
      watchers.add(onChange);
      timer ??= setInterval(() => {
        try {
          if (poll()) for (const notify of watchers) notify();
        } catch (error) {
          noted(error, 'checking the conversation files');
        }
      }, pollMs);
      return () => {
        watchers.delete(onChange);
        if (!watchers.size) stop();
      };
    },
    close() {
      stop();
      watchers.clear();
    },
  };
}

function readyFollowUps(replay: ConversationReplay, delivery: ConversationDeliveryLog, person: string) {
  // A release permits the next resume. It isn't itself a reason to run a failed model again on every idle poll.
  const newlyReady = (id: string, effect: string) => {
    const status = delivery.followUpStatus(id, effect);
    return status.kind === 'ready' && status.cause === undefined;
  };
  return delivery.followUps(person).some((job) => replay.provesFollowUp(job) && (
    (job.input.taken.length > 0 && newlyReady(job.id, 'taken')) ||
    (job.input.suggestions.length > 0 && newlyReady(job.id, 'suggestions'))
  ));
}

function conversationSession(options: ConversationLogOptions) {
  const clock = options.clock ?? (() => new Date().toISOString());
  const delivery = new ConversationDeliveryLog(options);
  const replay = new ConversationReplay();
  let lastStatus = '';

  function refresh(explicit = false, person = options.user()) {
    replay.forPerson(person);
    for (const save of delivery.refresh(explicit)) replay.take(save, person);
    const status = JSON.stringify(deliveryStatus());
    if (status !== lastStatus) replay.changed = true;
    lastStatus = status;
  }

  function refreshNewPeers() {
    const person = options.user();
    for (const save of delivery.discoverPeerSaves((digest) => replay.knows(digest))) replay.take(save, person);
  }

  function deliveryStatus() {
    const status = delivery.status(options.user());
    const causes = [...new Set([...(status.causes ?? []), ...replay.readFailures])];
    return {
      ...status, incomplete: status.incomplete || replay.incomplete(),
      ...(causes.length ? { causes } : {}),
    };
  }

  function poll() {
    refresh();
    const changed = replay.changed || readyFollowUps(replay, delivery, options.user());
    replay.changed = false;
    return changed;
  }

  const save = (key: string, rows: () => Parameters<typeof sealConversation>[3],
    committed?: (sealed: SealedSave) => void, person = options.user(), followUp?: ConversationFollowUpInput) => {
    try {
      if (replay.forPerson(person)) refresh(false, person);
      const payload = rows();
      if (payload.length) {
        const input = followUp && options.install ? { ...followUp, install: options.install.id } : undefined;
        const sealed = sealConversation(person, key, clock(), payload, replay.nextOrder(key), input);
        delivery.commit(sealed, person);
        replay.take(sealed, person);
        committed?.(sealed);
      }
      return ok(undefined);
    } catch (error) {
      const cause = chained('This PC’s copy of the conversation could not be written', error);
      return fail({ kind: 'failed' as const, message: errorChainTextWithModel(cause),
        ...(isKind(cause, 'ENOSPC') ? { reason: 'diskFull' as const } : {}) });
    }
  };

  return { refresh, refreshNewPeers, deliveryStatus, poll, save, replay, delivery };
}

type FollowUpPort = Pick<ConversationStore, 'followUps' | 'followUpStatus' | 'dispatchFollowUp'>;
type ConversationLog = Required<Omit<ConversationStore, keyof FollowUpPort>> & FollowUpPort & { close(): void };

function followUpPort(
  options: ConversationLogOptions,
  { refresh, replay, delivery }: Pick<ReturnType<typeof conversationSession>, 'refresh' | 'replay' | 'delivery'>,
): FollowUpPort {
  if (!options.install) return {};
  return {
    followUps: () => delivery.followUps(options.user()),
    followUpStatus(id, effect) {
      const job = delivery.followUps(options.user()).find((item) => item.id === id);
      return job && replay.provesFollowUp(job) ? delivery.followUpStatus(id, effect)
        : { kind: 'held', cause: 'The exact completion and its pending predecessor are not verified.' };
    },
    async dispatchFollowUp(id, effect, run, ready) {
      const person = options.user();
      if (replay.forPerson(person)) refresh(false, person);
      const job = delivery.followUps(person).find((item) => item.id === id);
      if (!job || !replay.provesFollowUp(job)) return false;
      return delivery.dispatchFollowUp(person, id, effect, run,
        () => samePerson(job.by, options.user()) && ready());
    },
  };
}

function saveSuggestion(
  session: Pick<ReturnType<typeof conversationSession>, 'refreshNewPeers' | 'replay' | 'save'>,
  key: string, entry: SuggestedEntry, mode?: 'copy',
) {
  const { refreshNewPeers, replay, save } = session;
  const suggestion = decodeSuggested(entry);
  if (!suggestion) return fail({ kind: 'failed', message: 'The conversation suggestion could not be read.' });
  let existing: SuggestedEntry | undefined;
  const result = save(key, () => {
    if (mode === 'copy') refreshNewPeers();
    const previous = mode === 'copy' ? replay.suggestions.pair(key, suggestion) : undefined;
    if (previous && !missingCopiedFact(previous, suggestion)) {
      existing = previous;
      return [];
    }
    return [mode === 'copy' ? { s: suggestion, copy: true } : { s: suggestion }];
  });
  return result.ok && existing ? { ...result, existing } : result;
}

export function conversationLog(options: ConversationLogOptions): ConversationLog {
  const { refresh, refreshNewPeers, deliveryStatus, poll, save, replay, delivery } = conversationSession(options);

  return {
    ...followUpPort(options, { refresh, replay, delivery }),
    async history(key, refreshFirst = true) {
      return loaded(() => {
        if (refreshFirst) refresh();
        return replay.history(key);
      });
    },
    async load() {
      return loaded(() => {
        refresh();
        return replay.threads();
      });
    },
    async loadSnapshot() {
      return loaded(() => {
        refresh();
        return { threads: replay.threads(), suggestions: replay.suggestions.read() };
      });
    },
    async loadSuggested() {
      return loaded(() => {
        refresh();
        return replay.suggestions.read();
      });
    },
    committedThread: (key) => replay.matchesPerson(options.user()) ? replay.thread(key) : undefined,
    savedEvent: (message) => replay.savedEvent(message),
    async save(key, messages, person, followUp) {
      const inputs: KeptMessage[] = [];
      return save(key, () => replay.newMessages(key, messages).map(({ input, ...row }) => {
        inputs.push(input);
        return row;
      }), (sealed) => replay.rememberInputs(sealed, inputs), person, followUp);
    },
    saveSuggested: async (key, entry, mode) => saveSuggestion({ refreshNewPeers, replay, save }, key, entry, mode),
    delivery: deliveryStatus,
    async checkDelivery() {
      return loaded(() => {
        refresh(true);
        return deliveryStatus();
      });
    },
    ...watchLog(poll, options.pollMs ?? 5000),
  };
}
