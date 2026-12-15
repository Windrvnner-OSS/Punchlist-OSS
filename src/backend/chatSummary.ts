/**
 * The app's own summary of a long chat, for a service that does not compact conversations itself. It follows the way
 * Codex compacts a conversation (`run_compact_task_inner_impl` and `build_compacted_history` in
 * codex-rs/core/src/compact.rs): once the chat is too long, the model summarizes the whole of it, and what is sent
 * instead is the person's own most recent messages, as written, followed by that summary. The summary is kept on the
 * answer as a checkpoint, as Open WebUI keeps its own (backend/open_webui/utils/context_compaction.py). The full chat
 * stays saved; only what the model is sent is shorter.
 */
import { chained, isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { control } from '../control';
import { modelSummary } from './agentCheckpoint';
import type { AgentKit } from './agentKit';
import { asData } from './documentData';
import { answerHistory } from './fencedPrompts';
import { promptIdsIn } from './recordIds';
import type { ChatSummary } from '../ports';
import type { Earlier } from './service';

/** how a summary is introduced to the model, in the prompt and as the first message sent to a service that compacts */
export const SUMMARY_LABEL = 'Summary of the earlier conversation:';

const SYSTEM = 'You are checkpointing a conversation between a person and an assistant, so that another model can '
  + 'carry it on. Write a handoff summary of all of it: progress so far and decisions made, what the person asked and '
  + 'still wants, their stated preferences and constraints, what remains to be done, and any facts or references '
  + 'needed to continue. Be concise and structured. Use only identifiers in the supplied text. '
  + 'Return a JSON object with a nonempty summary string.';


/** where in the chat a kept summary's checkpoint is; -1 where it has none, or its message is no longer there */
export function checkpointAt(earlier: Earlier, summary: ChatSummary | undefined): number {
  return summary ? earlier.findIndex((message) => message.id === summary.upTo) : -1;
}

/** the summary as the chat carries it: the model's earlier-reply role, so a service fences it as data */
const summaryMessage = (text: string): Earlier[number] => ({ role: 'ai', text: `${SUMMARY_LABEL}\n${text}` });

/** Codex's token estimate (`approx_bytes_for_tokens` in codex-rs/utils/string/src/truncate.rs): four UTF-8 bytes */
const BYTES_PER_TOKEN = 4;

const isContinuationByte = (byte: number): boolean => (byte & 0xc0) === 0x80;

/** the nearest character boundary of `bytes` at or after `at`, or before it when `forward` is false */
function characterBoundary(bytes: Buffer, at: number, forward: boolean): number {
  let boundary = at;
  while (boundary > 0 && boundary < bytes.length && isContinuationByte(bytes[boundary])) boundary += forward ? 1 : -1;
  return boundary;
}

/**
 * `text` cut in the middle to `tokens` (four bytes each), the first half and the second half of that around a marker
 * that counts what went, as Codex does (`plan_token_truncation` in codex-rs/utils/string/src/truncate.rs); the cuts
 * are moved to character boundaries.
 */
function truncatedMiddle(text: string, tokens: number): string {
  const bytes = Buffer.from(text);
  const budget = tokens * BYTES_PER_TOKEN;
  const head = characterBoundary(bytes, Math.floor(budget / 2), false);
  const tail = characterBoundary(bytes, bytes.length - (budget - Math.floor(budget / 2)), true);
  const removed = Math.ceil((bytes.length - budget) / BYTES_PER_TOKEN);
  return `${bytes.subarray(0, head).toString()}…${removed} tokens truncated…${bytes.subarray(tail).toString()}`;
}

/**
 * The person's most recent messages that fit `maxTokens`, as written and in order, and none of the replies, as Codex
 * keeps them with its summary (`build_compacted_history_with_limit` in codex-rs/core/src/compact.rs): newest first
 * until the budget is spent, and the message that does not fit is cut in the middle to what is left, ending the walk.
 */
export function keptUserMessages(earlier: Earlier, maxTokens: number): Earlier {
  const kept: Earlier = [];
  let left = maxTokens;
  for (const message of [...earlier].reverse()) {
    if (message.role !== 'me') continue;
    if (left <= 0) break;
    const tokens = Math.ceil(Buffer.byteLength(message.text) / BYTES_PER_TOKEN);
    kept.push(tokens <= left ? message : { ...message, text: truncatedMiddle(message.text, left) });
    left -= tokens;
  }
  return kept.reverse();
}

/** what a summary of the whole `earlier` chat leaves to send: the person's recent messages, then the summary */
export function summarized(earlier: Earlier, text: string): Earlier {
  return [...keptUserMessages(earlier, control.limits.chatKeepTokens), summaryMessage(text)];
}

/**
 * The chat with its kept summary in place of the messages before the checkpoint: the person's recent messages from
 * before it, the summary, then the chat from the checkpoint on (Codex's layout). A checkpoint whose message is no
 * longer in the chat is left out.
 */
export function withCheckpoint(earlier: Earlier, summary: ChatSummary | undefined): Earlier {
  const at = checkpointAt(earlier, summary);
  if (!summary || at < 0) return earlier;
  return [...summarized(earlier.slice(0, at), summary.text), ...earlier.slice(at)];
}

/**
 * The fast model's summary of `older`. A request the service refuses as too long is asked again without its oldest
 * message, as Codex does (`history.remove_first_item` in codex-rs/core/src/compact.rs); one left with a single message
 * fails. A summary it does not give fails the turn, with the model named.
 */
export async function summarizeOlder(kit: Pick<AgentKit, 'models' | 'askJson'>, older: Earlier): Promise<string> {
  const { fast } = await kit.models();
  for (let items = older; ; items = items.slice(1)) {
    const text = answerHistory(items);
    const summarize = modelSummary(kit, fast, new Set(promptIdsIn(text)), undefined, SYSTEM, 'chat summary');
    try {
      return await summarize(asData(text));
    } catch (error) {
      if (!isKind(error, 'toolong') || items.length <= 1) {
        throw chained(`Cannot summarize the earlier conversation with ${fast}`, error);
      }
      noted(error, 'asking for a summary again without the oldest message');
    }
  }
}
