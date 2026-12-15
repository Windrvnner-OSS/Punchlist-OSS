/**
 * The app's own summary of a long chat, for a service that does not compact conversations itself. It follows the way
 * Codex compacts a conversation (`run_compact_task_inner_impl` and `build_compacted_history` in
 * codex-rs/core/src/compact.rs): once the chat is too long, the model summarizes the whole of it, and what is sent
 * instead is the person's own most recent messages, as written, followed by that summary. The summary is kept on the
 * answer as a checkpoint, as Open WebUI keeps its own (backend/open_webui/utils/context_compaction.py). The full chat
 * stays saved; only what the model is sent is shorter.
 */
import { chained } from '../domain/errors';
import { control } from '../control';
import { estimateTokens } from './agentBudget';
import { modelSummary, summarizePart } from './agentCheckpoint';
import type { AgentKit } from './agentKit';
import { withDataRule } from './documentData';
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

const systemTokens = () => estimateTokens(withDataRule({ prompt: '', system: SYSTEM }).system);

/** where in the chat a kept summary's checkpoint is; -1 where it has none, or its message is no longer there */
export function checkpointAt(earlier: Earlier, summary: ChatSummary | undefined): number {
  return summary ? earlier.findIndex((message) => message.id === summary.upTo) : -1;
}

/** the summary as the chat carries it: the model's earlier-reply role, so a service fences it as data */
const summaryMessage = (text: string): Earlier[number] => ({ role: 'ai', text: `${SUMMARY_LABEL}\n${text}` });

/**
 * The person's most recent messages that fit `maxTokens`, as written and in order, and none of the replies. Codex
 * keeps these with its summary (`build_compacted_history` in codex-rs/core/src/compact.rs): newest first until the
 * budget is spent. A message that does not fit ends the walk; the summary covers it and the saved chat keeps it.
 */
export function keptUserMessages(earlier: Earlier, maxTokens: number): Earlier {
  const kept: Earlier = [];
  let left = maxTokens;
  for (const message of [...earlier].reverse()) {
    if (message.role !== 'me') continue;
    const tokens = estimateTokens(message.text);
    if (tokens > left) break;
    kept.push(message);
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

/** the fast model's summary of `older`; a summary it does not give fails the turn, with the model named */
export async function summarizeOlder(
  kit: Pick<AgentKit, 'models' | 'inputLimit' | 'askJson'>, older: Earlier,
): Promise<string> {
  const { fast } = await kit.models();
  const text = answerHistory(older);
  const summarize = modelSummary(kit, fast, new Set(promptIdsIn(text)), undefined, SYSTEM, 'chat summary');
  const limit = kit.inputLimit?.(fast) ?? control.limits.inputTokens;
  return summarizePart(text, limit, summarize, systemTokens())
    .catch((error: unknown) => { throw chained(`Cannot summarize the earlier conversation with ${fast}`, error); });
}
