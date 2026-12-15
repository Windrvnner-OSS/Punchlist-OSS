import { applyMemoryChanges } from '../domain/dealMemory';
import { errorText, fail, ok, resultValue, type Result } from '../domain/result';
import type { AiService, CheckSummary } from '../ports';
import { noted } from '../ports/errorNotes';
import { combineCheckMemory, type CheckMemoryResult, type checkBatch } from './agentCheck';
import { agentLimits } from './agentKit';
import type { DealContext } from './aiRepositoryReads';
import { reserveCheckMemory } from './checkMemoryHandoff';
import {
  documentMemoryResult, documentMemoryRun, type DocumentMemoryRun, withDocumentMemoryFailure,
} from './documentMemoryRun';
import { memoryDirectoryFailure } from './memoryDirectory';
import { roundsEndedBy, view, type RLine } from './rounds';
import type { ConverseInput, Conversed, ModelService, TokenUse } from './service';
import { currentStopSignal } from './signInToken';
import { addUse } from './usageCount';

export function acceptReadMemory<T extends { cut: boolean; unusable: boolean | string; got: unknown }>(
  result: T, acceptMemory: (() => void) | undefined,
): T & { acceptMemory?: () => void } {
  if (!acceptMemory || result.cut || result.unusable) return result;
  if (!result.got) return { ...result, acceptMemory }; // JSON repair can still accept this attempt.
  acceptMemory();
  return result;
}

export function memoryReads(
  service: Pick<ModelService, 'converse' | 'release'>, turns: number | undefined,
  count: (kind: string, input: ConverseInput, raw: string, use: TokenUse | undefined) => void,
  answered: () => void, conversationReply: (reply: Conversed) => string,
  conversationFenceReason: (reply: Conversed) => string | false,
) {
  const memoryTurns = agentLimits({ turns }).turns;
  const memoryReadService = (kind: string) => ({
    release: service.release?.bind(service),
    converse: service.converse && (async (input: ConverseInput) => {
      let use: TokenUse | undefined;
      let raw = '';
      try {
        const reply = await service.converse!(input, (reported) => { use = addUse(use, reported); });
        answered();
        raw = conversationReply(reply);
        // #1105: Let the ordinary read retry the echoed fence before the tool can turn it into stored text.
        return reply.calls?.length && conversationFenceReason(reply)
          ? { text: raw, conversation: reply.conversation }
          : reply;
      } finally {
        count(kind, input, raw, use);
      }
    }),
  });
  function sendMemoryRead(kind: string, asked: ConverseInput, memory: DocumentMemoryRun) {
    const { model, system, prompt, files, shared, cacheDocuments } = asked;
    return memory.send({ model, system, prompt, files, shared, cacheDocuments, service: memoryReadService(kind) });
  }

  async function withDraftMemory<T extends object>(
    topics: DealContext['memory'], run: (memory: DocumentMemoryRun) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    const memory = documentMemoryRun(topics, memoryTurns);
    const result = await run(memory);
    if (result.ok) return ok({ ...result.value, ...documentMemoryResult(memory) });
    return withDocumentMemoryFailure(result, memory);
  }

  return { sendMemoryRead, withDraftMemory, turns: memoryTurns };
}

type ChatAnswer = Parameters<AiService['answer']>[0];

export function aiMemoryTopics(loadDealContext: (id: string) => Promise<Result<DealContext | null>>) {
  const memoryTopics = async (dealId: string) => resultValue(await loadDealContext(dealId))?.memory ?? [];

  /** the memory the chat may view, and a line for each deal whose memory could not be read just now (not dropped) */
  async function chatMemory(input: Pick<ChatAnswer, 'dealId' | 'files'>, deals: string[]) {
    if (input.dealId) return { memory: await memoryTopics(input.dealId), dealListing: '' };
    const unread: string[] = [];
    const memories = await Promise.all(deals.filter((id) => id !== input.files).map(async (id) => {
      try {
        const context = resultValue(await loadDealContext(id));
        return context && { id, name: context.about.name, memory: context.memory };
      } catch (error) {
        unread.push(`${id}: its memory could not be read just now (${errorText(error)})`);
        return null;
      }
    }));
    const available = memories.filter((memory) => memory !== null);
    const names = available.map(({ id, name }) => `${id}: ${name ?? ''}`);
    const dealListing = names.length || unread.length
      ? ['Deals by memory folder ID:', ...names, ...unread].join('\n') : '';
    return { memory: { deals: available }, dealListing };
  }

  return { chatMemory, memoryTopics };
}

class ForegroundCheck {
  roundId?: string;
  summarizedRound?: string;
  readonly rounds = new Set<string>();
  readonly finishedInBackground = new Set<string>();
  readonly stop = currentStopSignal();

  constructor(readonly dealId: string) {}

  join(round: string) {
    this.roundId = round;
    this.rounds.add(round);
  }

  leave() {
    this.roundId = undefined;
  }

  backgroundApplied(round: string) {
    return this.finishedInBackground.has(round);
  }

  summarized(round: string) {
    this.summarizedRound = round;
  }
}

export type CheckMemoryWaiter = Pick<ForegroundCheck, 'join' | 'leave' | 'backgroundApplied' | 'summarized'>;

type MemoryLine = RLine & { agentMemory?: CheckMemoryResult };
/** A background writer returns false when the deal refused the changes. */
export type BackgroundMemoryWriter = (dealId: string, result: CheckMemoryResult) => Promise<boolean | void>;

type CheckAgent = Parameters<typeof checkBatch>[0]['agent'];

export function checkRoundMemory(
  lines: (dealId: string) => Promise<MemoryLine[]>,
  say: (dealId: string, line: Pick<MemoryLine, 'round' | 'agentMemory'>, unguarded?: boolean) => Promise<unknown>,
  applyBackgroundMemory?: BackgroundMemoryWriter,
) {
  const roundMemory = makeRoundMemory();
  const handoff = checkMemoryHandoff(lines, roundMemory, applyBackgroundMemory);

  async function recordCheckMemory(
    dealId: string, round: string | undefined, result: CheckMemoryResult, acknowledgedAfterFailure = false,
  ) {
    const { memory, memoryNotes } = result;
    if (round && (memory?.length || memoryNotes?.length)) {
      // Edits acknowledged before a failure still belong to the round if it has since lost this batch's ownership.
      await say(dealId, { round, agentMemory: { memory, memoryNotes } }, acknowledgedAfterFailure);
    }
  }
  /** A shared round keeps its agent's edits for completion. A standalone run hands them to the app now. */
  async function completeDocumentMemory(
    dealId: string, result: CheckMemoryResult, roundId?: string, acknowledgedAfterFailure = false,
  ) {
    const { memory, memoryNotes } = result;
    if (!memory?.length && !memoryNotes?.length) return;
    if (roundId && !(acknowledgedAfterFailure && applyBackgroundMemory && await ended(dealId, roundId))) {
      await recordCheckMemory(dealId, roundId, result, acknowledgedAfterFailure);
      return;
    }
    await handoff.saveBackgroundMemory(dealId, result);
  }
  /** A PC can finish the round before a failed batch returns. Its summary will not pick up new journal entries. */
  async function ended(dealId: string, round: string): Promise<boolean> {
    try {
      return (await lines(dealId)).some((line) => roundsEndedBy(line).includes(round));
    } catch (error) {
      noted(error, 'looking for the end of a failed check round before saving memory');
      return false;
    }
  }

  /** Seed a retried check from the round's journal, even before those changes reach the deal record. */
  function retryTopics(topics: DealContext['memory'], all: RLine[], round: string | undefined) {
    if (!round) return topics;
    return applyMemoryChanges(topics, roundMemory(all, round).memory ?? []);
  }

  return {
    completeDocumentMemory, recordCheckMemory, roundMemory, ...handoff, retryTopics,
    ...checkMemoryRuns(completeDocumentMemory),
  };
}

function checkMemoryRuns(
  completeDocumentMemory: (
    dealId: string, result: CheckMemoryResult, roundId?: string, acknowledgedAfterFailure?: boolean,
  ) => Promise<void>,
) {
  function checkAgentWithMemory(agent: CheckAgent, dealId: string, round: string | undefined): CheckAgent {
    return {
      async check(question) {
        try {
          return await agent.check(question);
        } catch (error) {
          const memory = memoryDirectoryFailure(error);
          if (!(error instanceof Error) || !memory) throw error;
          await completeDocumentMemory(dealId, memory, round, true).catch((saveError) =>
            noted(saveError, 'recording acknowledged memory after a check agent failed'));
          // The round still receives the original error, including its recovery markers and cause.
          throw error.cause;
        }
      },
    };
  }

  async function withDocumentCheck<T>(
    dealId: string, topics: DealContext['memory'], round: string | undefined, turns: number,
    run: (memory: DocumentMemoryRun) => Promise<T>,
  ): Promise<T> {
    const memory = documentMemoryRun(topics, turns);
    let checked: T;
    try {
      checked = await run(memory);
    } catch (error) {
      await completeDocumentMemory(dealId, documentMemoryResult(memory), round, true).catch((saveError) =>
        noted(saveError, 'recording accepted memory after a check batch failed'));
      throw error;
    }
    await completeDocumentMemory(dealId, documentMemoryResult(memory), round);
    return checked;
  }

  return { checkAgentWithMemory, withDocumentCheck };
}

function makeRoundMemory() {
  // A stopped foreground request can hand off journal entries before its shared round finishes.
  const handedOffMemory = new Map<string, Map<string, number>>();
  return function roundMemory(lines: RLine[], roundId: string, releases?: (() => void)[]): CheckMemoryResult {
    const handedOff = handedOffMemory.get(roundId) ?? new Map<string, number>();
    const available = (lines as MemoryLine[]).filter(({ round, agentMemory, n, pc = '' }) =>
      round === roundId && agentMemory && (n === undefined || n > (handedOff.get(pc) ?? 0)));
    if (releases && available.length) {
      const reserved = new Map(handedOff);
      for (const { pc = '', n } of available) {
        if (n !== undefined) reserved.set(pc, Math.max(n, reserved.get(pc) ?? 0));
      }
      handedOffMemory.set(roundId, reserved);
      releases.push(() => {
        if (handedOffMemory.get(roundId) === reserved) handedOffMemory.set(roundId, handedOff);
      });
    }
    return combineCheckMemory(available.flatMap(({ agentMemory }) => agentMemory ? [agentMemory] : []));
  };
}

function checkMemoryHandoff(
  lines: (dealId: string) => Promise<MemoryLine[]>,
  roundMemory: ReturnType<typeof makeRoundMemory>,
  applyBackgroundMemory?: BackgroundMemoryWriter,
) {
  const foregroundChecks = new Set<ForegroundCheck>();
  // Keep acknowledged changes until the deal accepts them, even after their run has ended.
  const pending = new Map<string, CheckMemoryResult[]>();
  const applying = new Set<string>();

  async function retryBackgroundMemory(dealId: string) {
    const queue = pending.get(dealId);
    if (!applyBackgroundMemory || !queue || applying.has(dealId)) return;
    applying.add(dealId);
    try {
      while (queue.length) {
        if (await applyBackgroundMemory(dealId, queue[0]) === false) return;
        queue.shift();
      }
      pending.delete(dealId);
    } finally {
      applying.delete(dealId);
    }
  }

  async function saveBackgroundMemory(dealId: string, result: CheckMemoryResult) {
    if (!applyBackgroundMemory || (!result.memory?.length && !result.memoryNotes?.length)) return;
    const queue = pending.get(dealId) ?? [];
    queue.push(result);
    pending.set(dealId, queue);
    await retryBackgroundMemory(dealId);
  }

  /** The round is already done when a foreground save is refused, so the refused edits join the retry queue. */
  function retainRefusedMemory(dealId: string, result: Result<CheckSummary>) {
    const held = result.ok ? result.value : result.error.agentMemory;
    if (!held?.memory?.length || !applyBackgroundMemory) return;
    const { memory, memoryNotes } = held;
    reserveCheckMemory(memory, () => {
      const queue = pending.get(dealId) ?? [];
      queue.push({ memory, memoryNotes });
      pending.set(dealId, queue);
    });
  }

  async function withForegroundCheck(dealId: string, run: (check: CheckMemoryWaiter) => Promise<Result<CheckSummary>>) {
    const check = new ForegroundCheck(dealId);
    foregroundChecks.add(check);
    try {
      const result = await withInterruptedCheckMemory(check, await run(check), lines, roundMemory);
      retainRefusedMemory(dealId, result);
      return result;
    } finally {
      foregroundChecks.delete(check);
    }
  }

  async function finishRound(dealId: string, roundId: string, all: RLine[], save: () => Promise<unknown>) {
    const waiters = [...foregroundChecks].filter((check) => check.dealId === dealId);
    if (!applyBackgroundMemory || waiters.some((check) => check.roundId === roundId && !check.stop?.aborted)) {
      await save();
      return;
    }
    // A command resolving its join may still pick up this summary after the write of done.
    for (const check of waiters) check.finishedInBackground.add(roundId);
    try {
      await save();
    } catch (error) {
      for (const check of waiters) check.finishedInBackground.delete(roundId);
      throw error;
    }
    return async () => {
      // A failed batch may journal its acknowledged edits while another PC is writing done.
      const current = await lines(dealId).catch((error) => {
        noted(error, 'refreshing check memory after recording completion');
        return all;
      });
      await saveBackgroundMemory(dealId, roundMemory(current, roundId));
    };
  }

  return { withForegroundCheck, finishRound, saveBackgroundMemory, retryBackgroundMemory };
}

async function withInterruptedCheckMemory(
  waiter: ForegroundCheck, result: Result<CheckSummary>,
  lines: (dealId: string) => Promise<MemoryLine[]>, roundMemory: ReturnType<typeof makeRoundMemory>,
): Promise<Result<CheckSummary>> {
  const rounds = [...waiter.rounds].filter((round) => !waiter.finishedInBackground.has(round));
  if (!rounds.some((round) => round !== waiter.summarizedRound)) return result;
  try {
    const all = view(await lines(waiter.dealId)).lines;
    const releases: (() => void)[] = [];
    const memory = combineCheckMemory(rounds.flatMap((round) => {
      if (waiter.finishedInBackground.has(round)) return [];
      // The regular summary already contains the final joined round.
      if (round === waiter.summarizedRound) return [];
      return [roundMemory(all, round, releases)];
    }));
    if (!memory.memory?.length && !memory.memoryNotes?.length) return result;
    const combined = result.ok ? combineCheckMemory([memory, result.value]) : memory;
    reserveCheckMemory(combined.memory, () => { for (const release of releases.reverse()) release(); });
    return result.ok ? ok({ ...result.value, ...combined }) : fail({ ...result.error, agentMemory: combined });
  } catch (error) {
    noted(error, 'reading accepted memory from an interrupted check');
    return result;
  }
}
